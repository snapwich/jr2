// A conversation's directory (ADR-0031): jr2's own RECORD of it, written as it goes, and beside it
// the ENGINE PART — whatever the engine that runs the Turns keeps, opaque to the record and named
// by that engine. The record is the contract: it is written in the wire's shapes (wire.ts) and it
// is what a boot rebuilds the conversation from. The engine part is not: an engine that cannot read
// it (another engine, another version) continues from the record's history messages.
//
//   <root>/<agent>/<instance id>/conversation.json    who it is — the route's two parts, unencoded
//   <root>/<agent>/<instance id>/record/admitted.jsonl    one { submissionId } per Admission
//   <root>/<agent>/<instance id>/record/stream.jsonl      the stream log, one StreamEvent per line
//   <root>/<agent>/<instance id>/record/messages.jsonl    the history view's messages
//   <root>/<agent>/<instance id>/record/over.jsonl        one { submissionId } per run that ended
//                                                          because its Turn was over (ADR-0024)
//   <root>/<agent>/<instance id>/record/mcp-tools.json    the MCP tools the conversation offers,
//                                                          written once at its first Turn (ADR-0079)
//   <root>/<agent>/<instance id>/record/entries.jsonl     the kept conversation's entries, one per line,
//                                                          as sent to the Orchestrator (keep.ts, ADR-0023)
//   <root>/<agent>/<instance id>/record/keep.json         the last seq the Orchestrator took, and the slot
//   <root>/<agent>/<instance id>/engine/<engine>/         the engine part (for pi: engine/pi/transcript.jsonl)
//
// Append-only JSONL, written synchronously: the Conversation's appends are synchronous, and a line
// on disk before the append returns is what lets a rebuilt stream agree with every offset the
// Orchestrator was ever handed. A Harness writes a line per event, not per token, so the cost is
// small next to a Turn.
//
// A Settlement is recorded once, as its `submission-settled` line on the stream: the rebuild reads
// the history view's settlements off the stream, so no crash between two writes can leave a
// Settlement that is counted settled but never reaches a `wait`.

import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { HistoryMessage, Settlement, StreamEvent } from "@jr2/agent-protocol/wire";

/** What the Conversation writes as it goes (`conversation.ts`) — one call per record line. */
export type ConversationRecorder = {
  admitted(submissionId: string): void;
  appended(event: StreamEvent): void;
  said(message: HistoryMessage): void;
  /** The run ended because its Turn was over, and the Submission waits for the sweep (ADR-0024):
   * a rebuild settles it as the end of that wait does. */
  over?(submissionId: string): void;
};

/**
 * The seam between jr2's record and the engine that runs the Turns (ADR-0031). The engine gets a
 * directory it owns, named by it, and the record's history messages — what it continues from when
 * its own part is missing or unreadable. jr2 never reads what the engine writes.
 */
export type EngineSeat = {
  /** The engine's own directory for this conversation (`engine/<engine>`, created), or undefined:
   * this Harness keeps no conversation on disk, so the engine keeps its state in memory. */
  dir(engine: string): string | undefined;
  /** What was said in the conversation, as the record holds it. */
  history(): HistoryMessage[];
  /** What a write to the engine part that failed does: the record's own fault (`RecordFault`). The
   * engine part and the record are on one volume, so the next record write would fail too. */
  fault: RecordFault;
};

/**
 * What a record write that failed does — a full volume, a lost mount. It never returns: the
 * Conversation has already moved in memory (a Submission marked settled, an event on its log), so
 * a Harness that went on would answer from state its record does not hold, and a `wait` would park
 * on an event no reader was woken for. The process ends instead, and the boot after it rebuilds from
 * what is on disk — whatever was cut settles `failed`, `harness_restarted` (ADR-0031).
 */
export type RecordFault = (err: unknown, path: string) => never;

/** One MCP tool as the conversation offers it (ADR-0079): its name in the tools block, the server and
 * the server's own name for it, and the declaration the model reads, as the server gave it. */
export type RecordedMcpTool = {
  /** `mcp__<server>__<tool>`. */
  name: string;
  server: string;
  tool: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

/**
 * The MCP tools of one conversation (ADR-0079), kept in its record: read at the first Turn, written
 * once, and offered the same to the conversation's end, across a park and a Harness restart. The
 * tools lead the provider's prefix cache, so they never change in a conversation (ADR-0029).
 */
export type McpToolsSeat = {
  /** The tools that the conversation offers, or undefined before its first Turn wrote them. */
  read(): RecordedMcpTool[] | undefined;
  write(tools: RecordedMcpTool[]): void;
};

/** The MCP tools seat over a conversation directory, or over none: memory only. The file is written
 * whole, to a temporary name and then renamed, so a restart reads all of it or none of it. */
export function mcpToolsSeat(dir: string | undefined, fault: RecordFault): McpToolsSeat {
  let held: RecordedMcpTool[] | undefined;
  const path = dir === undefined ? undefined : join(dir, "record", "mcp-tools.json");
  return {
    read() {
      if (held !== undefined || path === undefined) return held;
      try {
        held = (JSON.parse(readFileSync(path, "utf8")) as { tools: RecordedMcpTool[] }).tools;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      return held;
    },
    write(tools) {
      held = tools;
      if (path === undefined) return;
      try {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(`${path}.tmp`, `${JSON.stringify({ tools })}\n`);
        renameSync(`${path}.tmp`, path);
      } catch (err) {
        fault(err, path);
      }
    },
  };
}

/** A conversation as its record rebuilds it. */
export type RecordedConversation = {
  agentName: string;
  instanceId: string;
  admitted: string[];
  /** The Submissions whose run ended because their Turn was over (`over.jsonl`). */
  over?: string[];
  log: StreamEvent[];
  messages: HistoryMessage[];
  settlements: Settlement[];
};

/** A path segment for a route part. `encodeURIComponent` keeps `/` out (an iid is hierarchical —
 * ADR-0015) but leaves `.`, and a part spelled `..` must not name a parent directory. */
function segment(part: string): string {
  return encodeURIComponent(part).replaceAll(".", "%2E");
}

/** The directory of the conversation `(agentName, instanceId)` under `root`. */
export function conversationDir(root: string, agentName: string, instanceId: string): string {
  return join(root, segment(agentName), segment(instanceId));
}

/**
 * Start a conversation's record, empty. Whatever the directory held is stale by construction —
 * this Harness holds no conversation at that key, so a record there is one the boot could not
 * read — and a new record appended onto it would rebuild as neither.
 */
export function startRecord(
  root: string,
  agentName: string,
  instanceId: string,
  fault: RecordFault,
): ConversationRecorder {
  const dir = conversationDir(root, agentName, instanceId);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "record"), { recursive: true });
  writeFileSync(join(dir, "conversation.json"), `${JSON.stringify({ agentName, instanceId })}\n`);
  return recorderAt(dir, fault);
}

/** The record's files, each one JSONL. */
const RECORD_FILES = ["admitted.jsonl", "stream.jsonl", "messages.jsonl", "over.jsonl"];

/** Append to an existing record — the one a boot rebuilt. The torn write a restart may have left
 * at a file's end is cut first: the read dropped it, and a line appended onto it would join the
 * two into a middle line that does not parse, so the NEXT boot could not read the conversation. */
export function recorderAt(dir: string, fault: RecordFault): ConversationRecorder {
  for (const file of RECORD_FILES) cutTornTail(join(dir, "record", file));
  const line = (file: string, value: unknown) => {
    const path = join(dir, "record", file);
    try {
      appendFileSync(path, `${JSON.stringify(value)}\n`);
    } catch (err) {
      fault(err, path);
    }
  };
  return {
    admitted: (submissionId) => line("admitted.jsonl", { submissionId }),
    appended: (event) => line("stream.jsonl", event),
    said: (message) => line("messages.jsonl", message),
    over: (submissionId) => line("over.jsonl", { submissionId }),
  };
}

/** The engine seat over a conversation directory (or over none: memory only). */
export function engineSeat(dir: string | undefined, history: () => HistoryMessage[], fault: RecordFault): EngineSeat {
  return {
    fault,
    dir: (engine) => {
      if (dir === undefined) return undefined;
      const own = join(dir, "engine", engine);
      mkdirSync(own, { recursive: true });
      return own;
    },
    history,
  };
}

/** Every conversation directory under `root`, whether or not its record reads. */
export function conversationDirs(root: string): string[] {
  const dirs: string[] = [];
  for (const agent of entries(root)) {
    for (const instance of entries(join(root, agent))) dirs.push(join(root, agent, instance));
  }
  return dirs;
}

/** Read one conversation's record. Throws on a record that does not parse — the caller decides
 * what an unreadable conversation costs. */
export function readRecord(dir: string): RecordedConversation {
  const identity = JSON.parse(readFileSync(join(dir, "conversation.json"), "utf8")) as {
    agentName?: unknown;
    instanceId?: unknown;
  };
  if (typeof identity.agentName !== "string" || typeof identity.instanceId !== "string") {
    throw new Error(`${join(dir, "conversation.json")} names no conversation`);
  }
  const log = jsonl<StreamEvent>(join(dir, "record", "stream.jsonl"));
  return {
    agentName: identity.agentName,
    instanceId: identity.instanceId,
    admitted: jsonl<{ submissionId: string }>(join(dir, "record", "admitted.jsonl")).map((a) => a.submissionId),
    over: jsonl<{ submissionId: string }>(join(dir, "record", "over.jsonl")).map((a) => a.submissionId),
    log,
    messages: jsonl<HistoryMessage>(join(dir, "record", "messages.jsonl")),
    settlements: log.flatMap((event): Settlement[] =>
      event.type === "submission-settled"
        ? [
            {
              submissionId: event.submissionId,
              outcome: event.outcome,
              ...(event.error ? { error: event.error } : {}),
              ...(event.usage ? { usage: event.usage } : {}),
              ...(event.report ? { report: event.report } : {}),
            },
          ]
        : [],
    ),
  };
}

/** Remove a conversation's directory — record and engine part together — and its Agent's, once
 * that holds no other conversation. */
export function freeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
  try {
    rmdirSync(dirname(dir));
  } catch {
    // Another conversation of the same Agent is still held.
  }
}

/** Truncate a JSONL file to its last newline — every line is written whole with its newline, so
 * whatever follows the last one is a torn write (see `jsonl`). A missing file has no tail. The
 * engine part's transcript has the same rule (`transcript.ts`). */
export function cutTornTail(path: string): void {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  const kept = bytes.lastIndexOf(0x0a) + 1;
  if (kept < bytes.length) truncateSync(path, kept);
}

function entries(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** One JSON value per line. A last line with no newline is a write the restart cut short: it was
 * never acknowledged, so it is dropped. Any other line that does not parse is a record that cannot
 * be trusted, and throws. A missing file is an empty one. */
function jsonl<T>(path: string): T[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  // Every line is written whole with its newline, so whatever follows the last newline is the torn
  // write (or nothing).
  const lines = text.split("\n").slice(0, -1);
  return lines.filter((line) => line.length > 0).map((line) => JSON.parse(line) as T);
}
