// `$`, the first parameter of the function of a Script (ADR-0090): it starts programs in the Sandbox of the Workspace, or
// in the Command pod of a pinned Script, and it reads and writes files there. Each call is one request to the
// Orchestrator. Nothing here protects the Sandbox: the Orchestrator reads each request again.
//
// When jr2 cannot tell how a program ended, no answer comes: the Orchestrator sends the `end` of the function, and the
// process ends with it. So a function cannot catch that.

import type { ScriptAnswer, ScriptCall } from "../effects/effector-wire.ts";
import { DEFAULT_PROGRAM_OUTPUT_BYTES, MAX_PROGRAM_OUTPUT_BYTES, MAX_SCRIPT_CALLS } from "../effects/effector-wire.ts";
import {
  ProgramError,
  type FileOptions,
  type Program,
  type ProgramOptions,
  type Shell,
} from "../effects/script-effect.ts";
import { envFault } from "../effects/script-env.ts";
import { cutText, type Answered, type Asks } from "./asks.ts";
import { freeBytes } from "../effects/function-wire.ts";
import { argvOf } from "./template.ts";

/** What `$` needs of the process around it. */
export type ShellParts = {
  readonly asks: Asks;
  readonly log: (text: string) => void;
  /** `$.cwd`. */
  readonly cwd: string;
  /** The milliseconds that are left of the timeout of the Script: the most that a program can have. */
  readonly leftMs: () => number;
};

const NO_BYTES = new Uint8Array(0);
/** The longest delay that one timer holds: Node clamps a longer one to 1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** The most characters of a command line, and of what a program wrote, in the message of an error. */
const MAX_LINE = 200;
const MAX_SAID = 1000;

const PROGRAM_OPTIONS = ["nothrow", "cwd", "env", "timeout", "stdin", "maxOutput"];

/** Make `$`. */
export function shellOf(parts: ShellParts): Shell {
  const { asks, log, cwd, leftMs } = parts;
  let asked = 0;

  const ask = async (what: string, call: ScriptCall, body: Uint8Array, most: number): Promise<Answered> => {
    if (asked >= MAX_SCRIPT_CALLS) {
      throw new Error(
        `${what}: this Script made ${MAX_SCRIPT_CALLS} calls, its programs and its file calls together, and it can make ` +
          "no more. Start one program that works on many files, such as `xargs` with their names on its `stdin` (ADR-0090)",
      );
    }
    asked += 1;
    try {
      return await asks.ask(call, body, most);
    } catch (error) {
      throw new Error(`${what}: ${(error as Error).message}`);
    }
  };

  const program = async (argv: readonly string[], options: ProgramOptions = {}): Promise<Program> => {
    refuseUnknown("$", options, PROGRAM_OPTIONS);
    const { nothrow, env, timeout, stdin } = options;
    if (nothrow !== undefined && typeof nothrow !== "boolean") throw new Error("$: `nothrow` is true or false");
    if (argv.length === 0 || argv[0] === "") throw new Error("$: there is no program to start (ADR-0090)");
    const bytes = stdin === undefined ? NO_BYTES : bytesOf("$: `stdin`", stdin);
    if (bytes.length > MAX_PROGRAM_OUTPUT_BYTES) {
      throw new Error(
        `$: \`stdin\` has ${bytes.length} bytes, and its bound is 16 MiB: make the file in the Sandbox with a program ` +
          "(ADR-0090)",
      );
    }
    const fault = envFault(env);
    if (fault !== undefined) throw new Error(`$: ${fault}`);
    const maxOutput = boundOf("$", options.maxOutput);
    const left = Math.max(1, Math.ceil(leftMs()));
    const call: ScriptCall = {
      call: "program",
      argv: [...argv],
      ...(env !== undefined ? { env: { ...env } } : {}),
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(stdin !== undefined ? { stdin: true } : {}),
      timeoutMs: timeout === undefined ? left : Math.min(left, durationOf("$: `timeout`", timeout)),
      maxOutput,
    };
    const got = await ask("$", call, bytes, 2 * maxOutput + bytes.length);
    if ("refused" in got) throw new Error(`$: jr2 did not start the program: ${got.refused}`);
    const ended = programOf(got.answer as ScriptAnswer, got.body);
    freeBytes(got.body);
    if (nothrow !== true && (!ended.ok || ended.cut)) {
      throw new ProgramError(messageOf(argv, ended, got.answer as ScriptAnswer, maxOutput), ended);
    }
    return ended;
  };

  /** A file call: its answer, or an error with the code of the system (`ENOENT`). */
  const file = async (call: Exclude<ScriptCall, { call: "program" }>, body: Uint8Array, most: number) => {
    const what = `$.${call.call}(${JSON.stringify(cutText(String(call.path), MAX_LINE))})`;
    const got = await ask(what, call, body, most);
    if ("refused" in got) throw new Error(`${what}: jr2 did not make the call: ${got.refused}`);
    const answer = got.answer as ScriptAnswer;
    if (answer.call === "failed") {
      throw Object.assign(new Error(`${what}: ${answer.reason}`), { code: answer.error });
    }
    if (answer.call !== call.call) throw new Error(`${what}: the answer is one of a ${answer.call} (a defect of jr2)`);
    return { answer, body: got.body };
  };

  const $ = (first: TemplateStringsArray | ProgramOptions, ...values: unknown[]) => {
    if (isTemplate(first)) return (async () => program(argvOf(first, values)))();
    if (typeof first !== "object" || first === null || Array.isArray(first)) {
      throw new Error(
        "$ is a template: $`npm test`, or $({ nothrow: true })`npm test`. For a list of arguments, use $.exec([...]) " +
          "(ADR-0090)",
      );
    }
    return async (text: TemplateStringsArray, ...more: unknown[]) => {
      if (!isTemplate(text)) throw new Error("$(options) takes a template: $({ nothrow: true })`npm test` (ADR-0090)");
      return program(argvOf(text, more), first);
    };
  };

  return Object.freeze(
    Object.assign($, {
      exec: async (argv: unknown, options?: ProgramOptions) => {
        if (!Array.isArray(argv) || !argv.every((a) => typeof a === "string")) {
          throw new Error('$.exec(argv): `argv` is a list of texts: $.exec(["npm", "test"]) (ADR-0090)');
        }
        return program(argv, options);
      },
      read: async (path: string, options: FileOptions & { bytes?: boolean } = {}) => {
        refuseUnknown("$.read", options, ["maxOutput", "bytes"]);
        const maxOutput = boundOf("$.read", options.maxOutput);
        const { body } = await file({ call: "read", path, maxOutput }, NO_BYTES, maxOutput);
        if (options.bytes === true) return new Uint8Array(body);
        const text = Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString("utf8");
        freeBytes(body);
        return text;
      },
      write: async (path: string, content: string | Uint8Array, options: FileOptions = {}) => {
        refuseUnknown("$.write", options, ["maxOutput"]);
        const max = boundOf("$.write", options.maxOutput);
        const bytes = bytesOf("$.write(path, content): `content`", content);
        if (bytes.length > max) {
          throw new Error(
            `$.write: the content has ${bytes.length} bytes, and its bound is ${max}: raise \`maxOutput\`, to at most ` +
              '"16Mi" (ADR-0090)',
          );
        }
        await file({ call: "write", path }, bytes, bytes.length);
      },
      exists: async (path: string) => {
        const { answer } = await file({ call: "exists", path }, NO_BYTES, 0);
        return answer.call === "exists" && answer.exists;
      },
      log: (text: string) => log(String(text)),
      sleep: async (time: string) => {
        const ms = durationOf("$.sleep", time);
        await new Promise<void>((resolve) => setTimeout(resolve, ms));
      },
      cwd,
    }),
  ) as unknown as Shell;
}

const isTemplate = (value: unknown): value is TemplateStringsArray =>
  Array.isArray(value) && Array.isArray((value as { raw?: unknown }).raw);

/** How the program ended, as the author reads it. One that did not start has the exit code of a shell for it, 127. */
function programOf(answer: ScriptAnswer, body: Uint8Array): Program {
  if (answer.call !== "program") {
    throw new Error(`$: the answer of a program is one of a ${answer.call} (a defect of jr2)`);
  }
  if (answer.outcome === "not-started") {
    return { ok: false, outcome: "exited", code: 127, stdout: "", stderr: answer.reason, cut: false };
  }
  const text = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  const code = answer.outcome === "exited" ? answer.code : null;
  return {
    ok: code === 0,
    outcome: answer.outcome,
    code,
    stdout: text.toString("utf8", 0, answer.stdout),
    stderr: text.toString("utf8", answer.stdout),
    cut: answer.cut,
  };
}

/** Why a program throws: its command line, how it ended, and the end of what it wrote. */
function messageOf(argv: readonly string[], ended: Program, answer: ScriptAnswer, maxOutput: number): string {
  const line = `\`${cutText(argv.join(" "), MAX_LINE)}\``;
  if (ended.ok) {
    return (
      `${line} wrote more than its bound of ${maxOutput} bytes, and the middle of it is not here: raise \`maxOutput\`, ` +
      'to at most "16Mi", or write a file in the Sandbox (ADR-0090)'
    );
  }
  const wrote = cutText((ended.stderr.trim() || ended.stdout.trim()).trim(), MAX_SAID, "end");
  const how =
    "outcome" in answer && answer.outcome === "not-started"
      ? "did not start"
      : ended.outcome === "timeout"
        ? "ran past its timeout"
        : ended.outcome === "killed"
          ? `was killed${"signal" in answer ? ` by ${answer.signal}` : ""}`
          : `ended with exit code ${ended.code}`;
  return wrote === "" ? `${line} ${how}` : `${line} ${how}: ${wrote}`;
}

function refuseUnknown(what: string, options: object, known: readonly string[]): void {
  if (typeof options !== "object" || options === null) throw new Error(`${what}: the options are an object`);
  const unknown = Object.keys(options).find((key) => !known.includes(key));
  if (unknown === undefined) return;
  throw new Error(`${what}: "${unknown}" is not an option; the options are ${known.join(", ")} (ADR-0090)`);
}

function bytesOf(what: string, content: unknown): Uint8Array {
  if (typeof content === "string") return Buffer.from(content, "utf8");
  if (content instanceof Uint8Array) return content;
  throw new Error(`${what} is a text or a Uint8Array, and this one is ${typeof content} (ADR-0090)`);
}

/** A bound as the author writes it, `"512Ki"` or `"16Mi"`, in bytes. */
function boundOf(what: string, value: unknown): number {
  if (value === undefined) return DEFAULT_PROGRAM_OUTPUT_BYTES;
  const m = typeof value === "string" ? /^(\d+(?:\.\d+)?)(Ki|Mi)$/.exec(value) : null;
  const bytes = m === null ? 0 : Math.floor(Number(m[1]) * (m[2] === "Mi" ? 1 << 20 : 1 << 10));
  if (bytes >= 1 && bytes <= MAX_PROGRAM_OUTPUT_BYTES) return bytes;
  throw new Error(
    `${what}: \`maxOutput\` is a number of bytes such as "512Ki" or "4Mi", at most "16Mi", and this one is ` +
      `${JSON.stringify(value)}. For more, write a file in the Sandbox and work on it there (ADR-0090)`,
  );
}

function durationOf(what: string, value: unknown): number {
  const m = typeof value === "string" ? /^(\d+(?:\.\d+)?)(s|m|h)$/.exec(value) : null;
  const ms = m === null ? 0 : Math.round(Number(m[1]) * (m[2] === "h" ? 3_600_000 : m[2] === "m" ? 60_000 : 1000));
  if (ms >= 1 && ms <= MAX_TIMER_MS) return ms;
  throw new Error(`${what}: ${JSON.stringify(value)} is not a positive duration (like "30s", "2m", "1h") (ADR-0090)`);
}
