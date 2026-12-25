// The session of a guest harness (ADR-0086): Claude Code keeps it, its engine part, in the Sandbox
// under the image user's `~/.claude`, in one project folder for each conversation
// (`CLAUDE_CODE_PROJECT_DIR_NAME`), whatever the Turn's cwd. The Harness keeps the session's id in its
// own state, so the next Submission of the conversation resumes the session, also after a restart of
// the Harness.
//
// When the session's file is lost depends on the seat (ADR-0037). An image that declares a user keeps
// its HOME in the container's own files: a restart of the Sandbox's container (a kernel kill of the
// container on the node's kernel, ADR-0061) or a new pod loses the file. The fallback seat's HOME is an
// emptyDir volume of the pod: a restart of the container keeps the file, and only a new pod loses it.
// So at the end of each Turn the Harness copies the session's file into the Custodian, as bytes that
// it does not read: Claude Code's format is its own. Before a resume, when the file is not in the
// Sandbox, the Harness puts the copy back through the guest agent. Each copy is a stream, so the
// Harness holds a few windows of the file, never all of it: its container is small, and the Turns of
// several Agents can copy at the same time.
//
//   <conversation dir>/engine/claude-code/state.json        { sessionId }
//   <conversation dir>/engine/claude-code/<session-id>.jsonl the copy

import { logLine } from "@jr2/agent-protocol/log-line";
import { createHash } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { ChildPolicy } from "../guest/children.ts";
import type { RecordFault } from "../engine/record.ts";
import { thereIn, TOO_LARGE } from "../guest/spawner.ts";

/** The engine part's folder name in the conversation's record (`EngineSeat.dir`). */
export const CLAUDE_ENGINE_DIR = "claude-code";

/** The largest session file that the Harness copies: its container is small, and the bytes are data
 * of the Sandbox. For a larger session the Harness keeps no copy, not an earlier one either, so a
 * loss of the file in the Sandbox (see the module comment) loses the session, and the next Turn
 * starts a new one. */
export const MAX_SESSION_BYTES = 64 * 1024 * 1024;

/**
 * The time for one whole copy of a session file, out or back. A copy of `MAX_SESSION_BYTES` over the
 * guest agent takes some seconds; the bytes and the frames are the Sandbox's, so one deadline holds
 * the whole copy, whatever its frames do (H-9). A copy that passes it fails as any copy that fails.
 */
export const SESSION_COPY_MS = 120_000;

/** `work`, or a rejection after `ms`: then `work`'s signal aborts, and `work` stops its streams. */
async function withDeadline<T>(work: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`the copy did not end within ${ms / 1000} s`);
      ctrl.abort(err);
      reject(err);
    }, ms);
  });
  try {
    const done = work(ctrl.signal);
    // After the deadline, the end of `work` is no one's.
    done.catch(() => {});
    return await Promise.race([done, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The id of a Claude Code session: a UUID, as Claude Code makes them. Anything else names no file. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The project folder of one conversation: one name for each `(Agent name, Instance ID)`. */
export function projectDirName(agentName: string, instanceId: string): string {
  return `jr2-${createHash("sha256").update(`${agentName}\0${instanceId}`).digest("hex").slice(0, 24)}`;
}

/** The config folder of Claude Code in the Sandbox: the image user's `~/.claude`. */
export function claudeConfigDir(home: string): string {
  return `${home.replace(/\/+$/, "")}/.claude`;
}

/** The session file's path beneath the image user's home. */
export function sessionPathInHome(projectDir: string, sessionId: string): string {
  return `.claude/projects/${projectDir}/${sessionId}.jsonl`;
}

/** One conversation's session: its id, kept in the Harness's state, and the copy of its file. */
export class ClaudeSession {
  readonly projectDir: string;
  #dir: string | undefined;
  #id: string | undefined;
  #log: (line: string) => void;
  #fault: RecordFault | undefined;

  /** `dir` is the engine part's folder (`EngineSeat.dir`), or undefined: the id is kept in memory, and
   * no copy is kept. `fault` is what a write of the id that failed does (`EngineSeat.fault`). */
  constructor(dir: string | undefined, projectDir: string, log: (line: string) => void, fault?: RecordFault) {
    this.#dir = dir;
    this.projectDir = projectDir;
    this.#log = log;
    this.#fault = fault;
    if (dir !== undefined) {
      try {
        const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as { sessionId?: unknown };
        if (typeof state.sessionId === "string" && SESSION_ID.test(state.sessionId)) this.#id = state.sessionId;
      } catch {
        // No state yet: a new conversation.
      }
    }
  }

  /** The session to resume, or undefined for a new one. */
  get id(): string | undefined {
    return this.#id;
  }

  /** The session that the guest harness said it runs (its `system/init`). An id of another form is
   * data of the Sandbox that names no file: it is not kept. */
  set(sessionId: string): void {
    if (!SESSION_ID.test(sessionId) || sessionId === this.#id) return;
    this.#id = sessionId;
    if (this.#dir === undefined) return;
    const file = join(this.#dir, "state.json");
    try {
      writeFileSync(`${file}.tmp`, JSON.stringify({ sessionId }));
      renameSync(`${file}.tmp`, file);
    } catch (err) {
      // The engine part is on the record's volume: a write that fails is the record's fault.
      if (this.#fault) this.#fault(err, file);
      this.#log(
        logLine("harness", [
          ["action", "session-not-kept"],
          ["session", sessionId],
          ["error", err instanceof Error ? err.message : String(err)],
          ["msg", "the Harness did not keep the guest harness's session id (ADR-0086)"],
        ]),
      );
    }
  }

  /** Copy the session's file out of the Sandbox, into the Custodian. A failure is said and changes
   * nothing: the next resume uses the file in the Sandbox, or the last copy. */
  async copyOut(children: ChildPolicy, home: string): Promise<void> {
    const id = this.#id;
    if (id === undefined || this.#dir === undefined) return;
    const file = join(this.#dir, `${id}.jsonl`);
    try {
      await withDeadline(async (signal) => {
        const { opened, body } = children.spawner.readStream(home, sessionPathInHome(this.projectDir, id), {
          max: MAX_SESSION_BYTES,
        });
        // The deadline cancels the read.
        signal.addEventListener("abort", () => body.destroy(signal.reason as Error), { once: true });
        await opened;
        try {
          await pipeline(body, createWriteStream(`${file}.tmp`), { signal });
        } catch (err) {
          // The last copy stays: a part of the file is no copy.
          rmSync(`${file}.tmp`, { force: true });
          throw err;
        }
      }, SESSION_COPY_MS);
      renameSync(`${file}.tmp`, file);
      // The copies of other sessions go, and the part of a copy that a kill of the Harness left.
      for (const old of this.#files()) if (old !== `${id}.jsonl`) rmSync(join(this.#dir, old), { force: true });
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === TOO_LARGE) {
        // An earlier copy of this session holds only the first Turns. A resume from it would lose the
        // later Turns and not say so: so there is no copy.
        for (const old of this.#files()) rmSync(join(this.#dir, old), { force: true });
      }
      this.#log(
        code === TOO_LARGE
          ? logLine("harness", [
              ["action", "session-too-large"],
              ["session", id],
              ["max_bytes", MAX_SESSION_BYTES],
              [
                "msg",
                "the guest harness's session is too large, so the Harness keeps no copy of it: a loss of the file in the Sandbox loses the session (ADR-0086)",
              ],
            ])
          : logLine("harness", [
              ["action", "session-not-copied"],
              ["session", id],
              ["error", err instanceof Error ? err.message : String(err)],
              ["msg", "the Harness did not copy the guest harness's session (ADR-0086)"],
            ]),
      );
    }
  }

  /**
   * Before a resume: when the session's file is not in the Sandbox, put the copy back. The answer
   * says where the session is now: `"in-place"`, the file that `claude` wrote is in the Sandbox;
   * `"put-back"`, the copy of the end of the last Turn is there, which does not hold the work of a
   * Turn that was cut; `"none"`, there is no session to resume.
   */
  async restore(children: ChildPolicy, home: string): Promise<"in-place" | "put-back" | "none"> {
    const id = this.#id;
    if (id === undefined) return "none";
    const inHome = sessionPathInHome(this.projectDir, id);
    if (await thereIn(children.spawner, `${home.replace(/\/+$/, "")}/${inHome}`)) return "in-place";
    const copy = this.#dir === undefined ? undefined : join(this.#dir, `${id}.jsonl`);
    if (copy === undefined || !existsSync(copy)) return "none";
    try {
      await withDeadline(async (signal) => {
        await children.spawner.mkdir(home, `.claude/projects/${this.projectDir}`);
        const { body, done } = children.spawner.writeStream(home, inHome);
        // A read of the copy that fails, or the deadline, destroys `body`: the write is cancelled,
        // and the guest agent removes the part of the file.
        signal.addEventListener("abort", () => body.destroy(signal.reason as Error), { once: true });
        await pipeline(createReadStream(copy), body, { signal });
        await done;
      }, SESSION_COPY_MS);
      this.#log(
        logLine("harness", [
          ["action", "session-put-back"],
          ["session", id],
          ["msg", "the guest harness's session was not in the Sandbox: the Harness put its copy back (ADR-0086)"],
        ]),
      );
      return "put-back";
    } catch (err) {
      this.#log(
        logLine("harness", [
          ["action", "session-not-put-back"],
          ["session", id],
          ["error", err instanceof Error ? err.message : String(err)],
          ["msg", "the Harness did not put back the guest harness's session (ADR-0086)"],
        ]),
      );
      return "none";
    }
  }

  /** Forget the session: the next Turn starts a new one. */
  forget(): void {
    this.#id = undefined;
    if (this.#dir !== undefined) rmSync(join(this.#dir, "state.json"), { force: true });
  }

  /** The copies in the engine part's folder, and the part of a copy that was not completed. */
  #files(): string[] {
    if (this.#dir === undefined) return [];
    try {
      return readdirSync(this.#dir).filter((n) => n.endsWith(".jsonl") || n.endsWith(".jsonl.tmp"));
    } catch {
      return [];
    }
  }
}
