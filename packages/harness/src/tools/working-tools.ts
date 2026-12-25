// Working tools (ADR-0027/0028): the file and shell tools that the Harness runs in the Sandbox,
// through the guest agent — what an Agent may DO (the Menu, read from the Orchestrator, is what it
// may SAY).
// `read`, `write`, `edit`, `bash` and `find` are pi-coding-agent's (`pi-tools.ts`), with jr2's
// operations (`tool-ops.ts`): their declarations and their texts are upstream's, at the pin. `grep`
// is jr2's: pi's own `grep` starts `rg` in this process, outside the domain, and can download rg.
// jr2's runs `rg` in the domain, with a plain-`grep` fallback when rg is absent. `rg` is vendored
// into the image at /opt/jr2/bin and reached off PATH, never by absolute path, so a user's own rg
// in a Sandbox Image wins (ADR-0037). Each tool closes over the Frame's `cwd` (ADR-0057). The
// definition's `workspace` filters the set: `"read"` withholds write and edit (ADR-0028) — bash
// stays, because the tool layer states intent and stops the honest path; the worktree layer keeps a
// stray write off the branch. Neither is a boundary between Agents: the Sandbox is. `"none"` withholds the whole set — the Menu-only Agent has no data plane at all.
//
// Every process a tool starts, and every file op, runs in the Sandbox, started by the guest agent
// with the domain's env (`children.ts`, `spawner.ts`, ADR-0084).
//
// pi's tools also look at a path in this process: `read` tries the variants of a name with
// `access`, and `write` and `edit` key their queue by `realpath`. On the guest agent's connection the
// Sandbox's files are not this process's (ADR-0084), so jr2 makes each of these choices itself, in
// the domain: `read` takes the variant that the spawner finds, whatever pi finds here, and `write` and
// `edit` wait in jr2's own queue, keyed by the real path in the Sandbox. And a long `bash` output's
// whole file, which pi writes in this process's output folder, is copied into the Sandbox
// (`copyOutputToSandbox`), so the path that the model is given is one that `read` and `bash` reach.

import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import type { TextContent } from "@earendil-works/pi-ai";
import { runIn, type ChildPolicy, type RunResult } from "../guest/children.ts";
import type { EngineTool, EngineToolResult } from "../engine/engine.ts";
import type { GuardOwner, MemoryKills } from "../guest/kill-board.ts";
import { copyOutputToSandbox, OutputFolder } from "./output-folder.ts";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  resolveToCwd,
  type PiToolDefinition,
} from "../pi/pi-tools.ts";
import type { AgentDefinition } from "@jr2/agent-protocol/wire";
import { thereIn, type FileOps, type Spawner } from "../guest/spawner.ts";
import { bashOps, editOps, findOps, ImageOmitted, readOps, writeOps, type ReadPin } from "./tool-ops.ts";

/** A Working tool, in the shape the engine runs (`engine.ts`). */
export type WorkingTool = EngineTool;

/** Output bound for grep — a search that would flood the context truncates, loudly. */
const MAX_LINES = 200;

/** The most characters of one matching line that grep answers: pi's own grep's bound
 * (`GREP_MAX_LINE_LENGTH`). A minified bundle or a log has lines of megabytes, of no use to a model. */
const GREP_LINE_CHARS = 500;

/** The most bytes of one grep answer: pi's bound for the answer of `read`, `bash` and its own grep
 * (`DEFAULT_MAX_BYTES`, 50 KB). The calls of one model answer to grep run at the same time, and each
 * answer stays in the conversation, so an answer with no byte bound could exhaust the Harness. */
const GREP_ANSWER_BYTES = 50 * 1024;

/** The most of one search process's output that the Harness keeps. Far above what the answer
 * holds: 200 lines of 500 characters. A search with more stops there, and the answer says so. */
const GREP_BUFFER = 4 * 1024 * 1024;

/**
 * The Working tools for one definition, rooted at `cwd` — the Turn's Frame, resolved (ADR-0057:
 * where a Turn works rides the Turn, never the definition, because a worktree path exists only
 * once a run does). Full set (default `workspace: "write"`): read, write, edit, bash, grep, find.
 * `workspace: "read"` withholds write and edit; `workspace: "none"` withholds everything — the
 * Agent converses and picks from its Menu alone (ADR-0028). That field IS the definition's own
 * (`spec.ts`, mirroring the Orchestrator's `AgentDefinition`): what an Agent may do is identity.
 * `guard` is the process's memory guard, which watches every `bash` call (ADR-0061); `owner` is
 * the conversation the tools serve (ADR-0062). `children` is the domain: where the tools start a
 * process and do their file I/O (ADR-0076). `output` is the Harness's output folder, which each
 * `bash` call prunes when it ends (`output-folder.ts`, ADR-0076). A Harness with none (the Instance Harness) gives Working
 * tools to no Agent, and says so.
 */
export function workingToolsFor(
  definition: AgentDefinition,
  cwd: string,
  opts: {
    guard?: MemoryKills | undefined;
    owner?: GuardOwner | undefined;
    children?: ChildPolicy | undefined;
    output?: OutputFolder | undefined;
  } = {},
): WorkingTool[] {
  if (definition.workspace === "none") return [];
  const children = opts.children;
  if (children === undefined) {
    throw new Error(
      `this Harness has no Sandbox to run a tool in, so it gives no Working tool: workspace "${definition.workspace ?? "write"}" ` +
        "needs the Harness of a Sandbox's Custodian (ADR-0031, ADR-0084)",
    );
  }
  const files = children.spawner;
  const home = children.env.HOME ?? "/";
  // No resize: pi's resize decodes the whole image in this process (ADR-0061).
  const readIn = (pin?: ReadPin) =>
    createReadToolDefinition(cwd, { operations: readOps(files, pin), autoResizeImages: false });
  const read = omitting(pinnedRead(readIn, files, cwd, home));
  const write = queued(
    engineTool(createWriteToolDefinition(cwd, { operations: writeOps(files) }), home),
    files,
    cwd,
    home,
  );
  const edit = queued(
    engineTool(createEditToolDefinition(cwd, { operations: editOps(files) }), home),
    files,
    cwd,
    home,
  );
  const piBash = engineTool(
    createBashToolDefinition(cwd, { operations: bashOps(children), exposeSessionEnvironment: false }),
    home,
  );
  // The Sandbox does not see this process's output folder: each whole output is copied into a
  // folder of the Agents' TMPDIR, which is pruned as this one is.
  const sandboxOutput = sandboxOutputOf(files, children.env.TMPDIR ?? "/tmp");
  const bash = pruning(
    pruning(guarded(copying(piBash, files, sandboxOutput.dir), opts.guard, opts.owner), opts.output),
    sandboxOutput.folder,
  );
  const find = engineTool(createFindToolDefinition(cwd, { operations: findOps(children) }), home);
  const grep = grepTool(cwd, children);
  // `read`, `grep` and `find` change nothing, so the calls of one model answer to them run at the
  // same time (`EngineTool.shared`, the order rule of ADR-0027). The other tools are exclusive.
  const reads = { read: shareable(read), grep: shareable(grep), find: shareable(find) };
  return definition.workspace === "read"
    ? [reads.read, bash, reads.grep, reads.find]
    : [reads.read, write, edit, bash, reads.grep, reads.find];
}

/** A tool that changes nothing, marked so: it runs beside the other shared calls of a model answer. */
function shareable<T extends { shared?: true }>(tool: T): T {
  return { ...tool, shared: true };
}

const UNICODE_SPACES = /[  -   　]/g;

/**
 * `~` in a tool's `path` as the domain's HOME (ADR-0076). pi expands `~` to this process's HOME,
 * which is the Harness's own under `/run/jr2`: the domain cannot reach it, and `bash` expands `~`
 * to the domain's. So jr2 expands it first, after pi's own two rules that come before `~` (the
 * Unicode spaces become a plain space, and a leading `@` goes).
 */
export function homePath(path: string, home: string): string {
  const spaced = path.replace(UNICODE_SPACES, " ");
  const bare = spaced.startsWith("@") ? spaced.slice(1) : spaced;
  if (bare === "~") return home;
  if (bare.startsWith("~/")) return join(home, bare.slice(2));
  return path;
}

/**
 * pi's tool definition in the shape the engine runs. The model reads the name, the description and
 * the parameters; `prepareArguments` stays (`edit`'s legacy form). The label, the renderers, the
 * prompt snippet and guidelines (jr2's system prompt is its own, ADR-0062) and
 * `constrainedSampling` go: each provider request keeps its shape, with no strict tool schema. A
 * result that pi marks `isError` is a throw with its text, which the engine makes the error result
 * that the model reads.
 */
function engineTool(definition: PiToolDefinition, home: string): EngineTool {
  return {
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters,
    ...(definition.prepareArguments ? { prepareArguments: definition.prepareArguments } : {}),
    async execute(toolCallId, params, signal) {
      const args = params as Record<string, unknown>;
      const at = typeof args.path === "string" ? { ...args, path: homePath(args.path, home) } : args;
      // pi's tools read the context only for its cwd and its model, and fall back on their own.
      const result = await definition.execute(toolCallId, at, signal, undefined, undefined as never);
      const content = result.content as EngineToolResult["content"];
      if (result.isError) throw new Error(textOf(content));
      return { content };
    },
  };
}

/** pi's variants of a name that `read` tries, in pi's order (`path-utils.js`, at the pin): the name,
 * with a narrow no-break space before AM/PM, in NFD, with a curly quote, and NFD with a curly quote. */
export function readPathVariants(resolved: string): string[] {
  const nfd = resolved.normalize("NFD");
  const curly = (p: string) => p.replace(/'/g, "\u2019");
  const all = [resolved, resolved.replace(/ (AM|PM)\./gi, "\u202F$1."), nfd, curly(resolved), curly(nfd)];
  return [...new Set(all)];
}

/**
 * `read` whose name variant is chosen in the domain (ADR-0084): the first variant that the spawner
 * finds, in pi's order, else the name as pi resolves it. pi still looks in this process's files, so
 * the operations of the call are pinned: each variant of the name is the chosen one.
 */
function pinnedRead(
  readIn: (pin?: ReadPin) => PiToolDefinition,
  files: FileOps,
  cwd: string,
  home: string,
): EngineTool {
  const shape = engineTool(readIn(), home);
  return {
    ...shape,
    async execute(toolCallId, params, signal) {
      const args = params as Record<string, unknown>;
      if (typeof args.path !== "string") return shape.execute(toolCallId, params, signal);
      const variants = readPathVariants(resolveToCwd(homePath(args.path, home), cwd));
      let chosen = variants[0]!;
      for (const v of variants) {
        if (await thereIn(files, v)) {
          chosen = v;
          break;
        }
      }
      return engineTool(readIn({ variants: new Set(variants), path: chosen }), home).execute(
        toolCallId,
        params,
        signal,
      );
    },
  };
}

/** The calls of `write` and `edit` that wait, by the real path of their file in the Sandbox. */
const mutationQueues = new WeakMap<FileOps, Map<string, Promise<unknown>>>();

/**
 * `write` or `edit` in jr2's queue (ADR-0084): two calls for one file, by any name, run one after the
 * other. The key is the real path in the Sandbox, which the spawner's `stat` gives; a file that is
 * not there yet is keyed by its name. pi's own queue keys by `realpath` in this process's files.
 */
function queued(tool: EngineTool, files: FileOps, cwd: string, home: string): EngineTool {
  return {
    ...tool,
    async execute(toolCallId, params, signal) {
      const args = params as Record<string, unknown>;
      if (typeof args.path !== "string") return tool.execute(toolCallId, params, signal);
      const resolved = resolveToCwd(homePath(args.path, home), cwd);
      const key = await files.stat(resolved).then(
        (s) => s.realpath,
        () => resolved,
      );
      let queues = mutationQueues.get(files);
      if (queues === undefined) mutationQueues.set(files, (queues = new Map()));
      const before = queues.get(key) ?? Promise.resolve();
      const run = before.then(() => tool.execute(toolCallId, params, signal));
      const settled = run.then(
        () => {},
        () => {},
      );
      queues.set(key, settled);
      void settled.then(() => {
        if (queues.get(key) === settled) queues.delete(key);
      });
      return run;
    },
  };
}

/** The Sandbox's folder for the whole outputs of one domain, and its bound (ADR-0084). */
const sandboxOutputs = new WeakMap<Spawner, { dir: string; folder: OutputFolder }>();

function sandboxOutputOf(spawner: Spawner, tmp: string): { dir: string; folder: OutputFolder } {
  let out = sandboxOutputs.get(spawner);
  if (out === undefined) {
    const dir = join(tmp, "jr2-output");
    out = { dir, folder: new OutputFolder(dir, undefined, spawner) };
    sandboxOutputs.set(spawner, out);
  }
  return out;
}

/** `bash` whose whole output, which pi writes in this process's output folder (its TMPDIR), is
 * copied into the Sandbox's folder `dir`, and named there in the answer (ADR-0084). */
function copying(bash: EngineTool, files: FileOps, dir: string): EngineTool {
  return {
    ...bash,
    async execute(toolCallId, params, signal) {
      const local = tmpdir();
      let result: EngineToolResult;
      try {
        result = await bash.execute(toolCallId, params, signal);
      } catch (err) {
        if (!(err instanceof Error)) throw err;
        throw new Error(await copyOutputToSandbox(err.message, local, dir, files));
      }
      const content = await Promise.all(
        result.content.map(async (c) =>
          c.type === "text" ? { ...c, text: await copyOutputToSandbox(c.text, local, dir, files) } : c,
        ),
      );
      return { ...result, content };
    },
  };
}

/** `read` with a BMP's answer: the text alone, and no image (`ImageOmitted`). */
function omitting(read: EngineTool): EngineTool {
  return {
    ...read,
    async execute(toolCallId, params, signal) {
      try {
        return await read.execute(toolCallId, params, signal);
      } catch (err) {
        if (err instanceof ImageOmitted) return { content: [{ type: "text", text: err.message }] };
        throw err;
      }
    },
  };
}

function textOf(content: EngineToolResult["content"]): string {
  return content
    .filter((c): c is TextContent => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

/** `bash` that prunes the Harness's output folder when it ends (`output-folder.ts`, ADR-0076). */
export function pruning(bash: EngineTool, output: OutputFolder | undefined): EngineTool {
  if (output === undefined) return bash;
  return {
    ...bash,
    async execute(toolCallId, params, signal) {
      const end = output.call();
      try {
        return await bash.execute(toolCallId, params, signal);
      } finally {
        end();
      }
    },
  };
}

/** The status lines of pi's `bash` that a memory kill makes: the exit code is the kill's. */
const KILLED_STATUS =
  /(?:^|\n\n)(?:\(no output\)\n\n)?Command (?:exited with code \d+|terminated without an exit code)$/;

/**
 * `bash` under the memory guard (ADR-0061): the guard watches while the call runs; when it fires,
 * the call answers its `killed: memory limit …` text, after what the Agent saw of the command. The
 * exit status goes (the kill made it); an abort or a timeout stays. The answer is the model's
 * now: its conversation was told of the kill (ADR-0062).
 */
export function guarded(
  bash: EngineTool,
  guard: Pick<MemoryKills, "watch"> | undefined,
  owner: GuardOwner | undefined,
): EngineTool {
  if (guard === undefined) return bash;
  return {
    ...bash,
    async execute(toolCallId, params, signal) {
      const watch = guard.watch(owner);
      let outcome: { result: EngineToolResult } | { error: unknown };
      try {
        outcome = { result: await bash.execute(toolCallId, params, signal) };
      } catch (error) {
        outcome = { error };
      } finally {
        watch.end();
      }
      const verdict = watch.verdict();
      if (verdict === undefined) {
        if ("error" in outcome) throw outcome.error;
        return outcome.result;
      }
      const seen =
        "error" in outcome
          ? outcome.error instanceof Error
            ? outcome.error.message
            : String(outcome.error)
          : textOf(outcome.result.content);
      const kept = seen
        .replace(KILLED_STATUS, "")
        .replace(/^\(no output\)$/, "")
        .trimEnd();
      watch.told();
      throw new Error(kept ? `${kept}\n\n${verdict}` : verdict);
    },
  };
}

const grepSchema = Type.Object({
  pattern: Type.String({ description: "Regular expression to search file contents for" }),
  path: Type.Optional(
    Type.String({ description: "File or directory to search, relative to the working directory (default: all of it)" }),
  ),
});

function grepTool(cwd: string, children: ChildPolicy): EngineTool<typeof grepSchema> {
  return {
    name: "grep",
    description:
      "Search file contents for a regular expression. Answers matching lines as file:line:text, " +
      `first ${MAX_LINES} matches or ${GREP_ANSWER_BYTES / 1024}KB. Long lines are truncated to ${GREP_LINE_CHARS} chars.`,
    parameters: grepSchema,
    execute: async (_id, { pattern, path }, signal) => {
      const target = path ?? ".";
      let r = await run(children, "rg", ["-n", "--no-heading", "--", pattern, target], cwd, signal);
      if (spawnFailed(r)) r = await run(children, "grep", ["-rn", "--", pattern, target], cwd, signal);
      if (r.code === 0 || overflowed(r)) return text(bounded(r.stdout, overflowed(r)));
      if (r.code === 1 && !r.stderr) return text("no matches");
      throw new Error(r.stderr.trim() || r.error?.message || `search exited ${r.code}`);
    },
  };
}

/** One search process, in the domain (ADR-0076), as `execFile` ran it: a program the domain's PATH
 * does not hold is a spawn that never ran. */
function run(
  children: ChildPolicy,
  file: string,
  args: string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<RunResult> {
  return runIn(children, [file, ...args], { cwd, ...(signal ? { signal } : {}), maxBuffer: GREP_BUFFER });
}

/** The command never ran (code is a string like ENOENT, not an exit code) and was not aborted —
 * the rg-absent case the grep fallback exists for. A search whose output passed the buffer ran. */
function spawnFailed(r: RunResult): boolean {
  return r.code === null && !(r.error && r.error.name === "AbortError") && !overflowed(r);
}

/** The search's output passed `GREP_BUFFER`: the process was stopped there. */
function overflowed(r: RunResult): boolean {
  return r.error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
}

/**
 * The answer: at most `MAX_LINES` lines and `GREP_ANSWER_BYTES`, each line cut at
 * `GREP_LINE_CHARS`, with pi's words for each cut. `stopped`: the output passed the buffer, so its
 * last line is a part of one, and more lines came after it.
 */
function bounded(out: string, stopped = false): string {
  const all = out.split("\n");
  if (stopped) all.pop();
  const lines = all.filter(Boolean);
  const kept: string[] = [];
  let bytes = 0;
  let byBytes = false;
  let longLines = false;
  for (const line of lines) {
    if (kept.length === MAX_LINES) break;
    const short = cutLine(line);
    if (short !== line) longLines = true;
    const size = Buffer.byteLength(short, "utf8") + 1;
    if (bytes + size > GREP_ANSWER_BYTES) {
      byBytes = true;
      break;
    }
    kept.push(short);
    bytes += size;
  }
  const more = lines.length - kept.length;
  const notices: string[] = [];
  if (more > 0 || stopped) {
    const count = stopped ? "more" : `${more} more`;
    const limit = byBytes ? ` (${GREP_ANSWER_BYTES / 1024}KB limit)` : "";
    notices.push(`… ${count} lines truncated${limit} — narrow the search`);
  }
  if (longLines) notices.push(`Some lines truncated to ${GREP_LINE_CHARS} chars. Use read tool to see full lines`);
  return [...kept, ...notices].join("\n");
}

/** One line cut at `GREP_LINE_CHARS`, as pi's grep cuts it (`truncateLine`), never in a pair of
 * UTF-16 surrogates. */
function cutLine(line: string): string {
  if (line.length <= GREP_LINE_CHARS) return line;
  let end = GREP_LINE_CHARS;
  const last = line.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${line.slice(0, end)}... [truncated]`;
}

function text(t: string): EngineToolResult {
  return { content: [{ type: "text", text: t }] };
}
