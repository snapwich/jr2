// The parts of a `command` Effect (ADR-0067, ADR-0068): its options and its input, the checks when a
// Machine loads, and what one run makes of them. command-effect.ts runs a command in the Sandbox, and
// sandbox-effect.ts runs one in a Command pod.

import { isUtf8 } from "node:buffer";
import type { z } from "zod";
import {
  echoed,
  runsOnCommit,
  inCommandPod,
  type Arg,
  type CommandFileParts,
  type AnyCommandOutput,
  type CommandOutput,
  type ParsedCommandOutput,
  type CommandParts,
  type Duration,
  type FileAt,
} from "./effect.ts";
import {
  CommandFileShape,
  MAX_COMMAND_FILES,
  MAX_COMMAND_STDOUT_BYTES,
  MAX_COMMAND_TAIL,
  MAX_PROGRAM_OUTPUT_BYTES,
  NO_SHA256,
  ScriptCallStateShape,
  type CommandFile as WireFile,
  type CommandPodOutput,
  type CommandPodStart,
} from "./effector-wire.ts";
import { OPEN_SECRET, openSecretsIn, secret, type OpenSecretIn, type Secret, type Text } from "./http-parts.ts";
import { outputMark, parseText } from "./output-schema.ts";
import type { AnyWorktreePath } from "./worktree.ts";

const DEFAULT_COMMAND_TIMEOUT_MS = 60 * 60_000;
const DEFAULT_TAIL = 4096;

/** `secret("x").path` in a command's `secrets`: the path of the secret's file in the Command pod,
 * never its value (ADR-0067, ADR-0068). */
export type SecretPath = Secret["path"];

/**
 * One entry of a command's `files`: `{ to, from, sha256? }` carries a file of the Worktree, and
 * `{ to, text }` is a text of the author.
 *
 * `to` is the name in the Command pod, relative to a folder that holds only these files. Write it as
 * a literal: a tool obeys a file by its name, such as `.npmrc`. `fileAt(to)` gives the full path. jr2
 * writes each file with the mode 0644, so no file of `files` runs by its own mode.
 */
export type CommandFile =
  | {
      /** The name in the Command pod: a relative path with no `.` and no `..`. Always a literal. */
      readonly to: string;
      /** The path of the file in the Worktree that the input names, or in `/work` in a Workspace with
       * no Repo Slot. An `arg("name")` takes it from the input. */
      readonly from: string | Arg;
      /** The expected sha256: 64 lowercase hex characters, or an `arg("name")`. When the bytes have
       * another sha256, or the value is missing or has another form, nothing runs. Take it from a
       * place apart from the Sandbox: one that a program of the Sandbox made proves nothing. */
      readonly sha256?: string | Arg;
      readonly text?: never;
    }
  | {
      /** The name in the Command pod: a relative path with no `.` and no `..`. Always a literal. */
      readonly to: string;
      /** The text of the file. With the `text` template it can hold a `secret("x")`, which the Command
       * pod fills in. Set `tail: 0` then: a tool can print the secret in a form that no scrub finds. */
      readonly text: string | Text;
      readonly from?: never;
      readonly sha256?: never;
    };

/** The options of `command()`: what the program gets, what its Command pod holds, how long it can
 * run, and how much of its output it keeps. A secret, `pin: true` or `files` puts the command in a
 * Command pod. With none of them it runs in the Sandbox, beside the Agent. */
export type CommandOptions = {
  /**
   * How long the command can run: a number and a unit, such as `"90s"`, `"10m"` or `"1h"`.
   * Default `"1h"`. When the time ends, jr2 kills the process group, and the output is
   * `timeout`. It refuses a value that is not a positive duration: `command: timeout "<timeout>"
   * is not a positive duration (like "90s", "10m", "1h")`.
   */
  timeout?: Duration;
  /**
   * The number of characters that the output keeps from the end of each of `stdout` and `stderr`.
   * Default 4096, at most 65536.
   *
   * The feed of the run gets all that the program writes while it runs, and each Caller with `read`
   * on the Workflow can read it.
   *
   * `0` keeps nothing of the two: the output says how the command ended, and nothing of what it
   * wrote. The feed of the run gets nothing of that too, only the start and the end of the command. With an
   * `output` schema, the two still have its `value`, or the reason why `stdout` does not give one. That
   * reason can quote a part of `stdout`.
   *
   * Set `0` on a command with a secret whose argv runs a file of the commit or of `files`, such as
   * `npm publish`, `make release` or a deploy script of the repository. The Agent writes that file, so
   * it can write a secret in a form that no scrub finds. A tail gives it to your Machine and to each
   * Agent that your Machine gives the output to, and the feed gives it to each of its readers
   * (ADR-0068).
   */
  tail?: number;
  /**
   * Plain environment variables: each value is a string, or `fileAt("name")` for the path of a file
   * of `files`. A value never comes from the input of the Effect. A secret goes in `secrets`. It
   * refuses a name that is not a variable name, a name that is also in `secrets`, and `PATH`, `HOME`
   * and `TMPDIR`.
   */
  env?: Readonly<Record<string, string | FileAt>>;
  // Naming a secret is the placement (ADR-0067, ADR-0068): there is no placement key.
  /**
   * Effect secrets as environment variables. `secret("x")` gives the value, and `secret("x").path`
   * gives the path of a file that holds the value. It puts the command in a Command pod, on a clone of
   * the tip of its Worktree's branch, unless you write `pin`, `files` or `worktree: false`. The names
   * have the rules of `env`.
   */
  secrets?: Readonly<Record<string, Secret | SecretPath>>;
  /** What the program reads on its stdin: a string of the definition, never a value of the input. */
  stdin?: string;
  /**
   * `true`: the command runs in a Command pod, on a clean clone of the commit that the input names
   * (`{ sha }`, a full commit id, for example one that a Gate approved). It needs no secret.
   *
   * It is refused with `worktree: false`, and with a `from` file that names no `sha256`. When it
   * starts, it refuses a `sha` that is not a full commit id: `command "<slot>" (pin): its input's sha
   * is not a full commit id`.
   */
  pin?: boolean;
  /**
   * Files that jr2 puts in a folder of the Command pod, at most 64. With no `pin` the Command pod
   * holds nothing else: no commit is there. With `pin` the folder is beside the clone.
   */
  files?: readonly CommandFile[];
  /**
   * `false`: the command starts in an empty folder of a Command pod, and its input names no
   * Worktree. Use it for a program that needs no file of the Workspace, such as `cosign sign` or
   * `psql`. It is refused with `pin`, with a `from` file, and on a command with no secret and no
   * `files`.
   */
  worktree?: false;
  /**
   * `true` when the command is safe to run again. After a loss, jr2 then starts it again in a new
   * Command pod. Without it, a command starts at most one time, and settles `unknown` after a loss.
   *
   * It needs a command in a Command pod whose bytes are fixed: with `pin: true`, `worktree: false`, or
   * `files` and no `pin`, and with a `sha256` on each `from` file. It is refused on each other
   * command, also on one in the Sandbox.
   */
  idempotent?: boolean;
  /**
   * The zod schema of `stdout`, as JSON. With exit code 0 the output then has `value` in place of
   * `stdout`, or it is `invalid`. jr2 parses the whole `stdout`, up to 1 MiB, before `tail` cuts it. It
   * is refused on a command with a secret.
   */
  output?: z.ZodType;
};

/** Options that no command can have together, and an image, which the Workspace states for all its Command pods
 * (ADR-0068): for the type of `command`, `never` at the key that is refused.
 *
 * @internal */
export type RefusedCommandOptions<Opt> = (Opt extends { readonly secrets: object } ? { output?: never } : unknown) &
  (Opt extends { readonly pin: true } ? { worktree?: never } : unknown) & { image?: never };

/** @internal */
type NamesIn<V> = V extends Arg<infer N> ? N : never;
/** @internal */
type FileNames<Opt> = Opt extends { readonly files: readonly (infer F)[] }
  ? F extends { readonly from: infer P }
    ? NamesIn<P> | (F extends { readonly sha256: infer H } ? NamesIn<H> : never)
    : never
  : never;
/** @internal */
type PinName<Opt> = Opt extends { readonly pin: true } ? "sha" : never;

/** The Worktree of the input: none with `worktree: false`; required for a command that runs on a
 * commit; else optional here, and `jr2Setup` makes it required under a body with Repo Slots.
 *
 * @internal */
export type CommandWorktree<Opt> = Opt extends { readonly worktree: false }
  ? { worktree?: never }
  : Opt extends { readonly pin: true }
    ? { worktree: AnyWorktreePath }
    : Opt extends { readonly files: object }
      ? { worktree?: AnyWorktreePath }
      : Opt extends { readonly secrets: object }
        ? { worktree: AnyWorktreePath }
        : { worktree?: AnyWorktreePath };

/** The keys of a Turn and a cut, refused by name on an Effect's input: a mapper's excess key is no
 * compile error, and the Worktree would be lost.
 *
 * @internal */
export type NotWorktreeKeys = { cwd?: never; path?: never; branch?: never };

/** The input of a command: a string for each `arg()` of its argv and of its `files`, the commit with
 * `pin` (`{ sha }`), and its Worktree. */
export type CommandInput<A extends readonly unknown[], Opt = {}> = [
  NamesIn<A[number]> | FileNames<Opt> | PinName<Opt>,
] extends [never]
  ? (CommandWorktree<Opt> & NotWorktreeKeys) | (CommandWorktree<Opt> extends { worktree: string } ? never : void)
  : { [K in NamesIn<A[number]> | FileNames<Opt> | PinName<Opt>]: string } & CommandWorktree<Opt> &
      Omit<NotWorktreeKeys, NamesIn<A[number]> | FileNames<Opt>>;

// An Open argv's slots are the composer's (ADR-0054), so any key is one string — what the
// package's invoke hands it, read by the argv the composer binds.
/** The input of a `command(open)`: a string for each `arg()` of the argv that the Instance binds,
 * and with `pin`, the commit (`{ sha }`). The compiler cannot check the names. When the input has
 * no string for an `arg()`, the Effect fails when it starts. */
export type OpenCommandInput<Opt = {}> = Readonly<Record<string, string>> & {
  [K in FileNames<Opt> | PinName<Opt>]: string;
} & CommandWorktree<Opt>;

/** The output of a command with these options.
 *
 * @internal */
export type CommandOutputOf<Opt> = Opt extends { readonly output: infer O extends z.ZodType }
  ? ParsedCommandOutput<z.output<O>>
  : CommandOutput;

/** The Open part a command's options state (ADR-0054): its secret, when `secrets` holds
 * `secret(open)` or its `.path`.
 *
 * @internal
 */
export type SecretsOpenParts<Opt> = Opt extends { readonly secrets: infer E }
  ? OpenSecretIn<E extends Readonly<Record<string, infer V>> ? V : never>
  : never;

// --- The checks when a Machine loads ----------------------------------------------------------------

const refuse = (what: string): never => {
  throw new Error(`command: ${what}`);
};
const isArg = (v: unknown): v is Arg => typeof v === "object" && v !== null && typeof (v as Arg).arg === "string";
const isFileAt = (v: unknown): v is FileAt =>
  typeof v === "object" && v !== null && typeof (v as FileAt).fileAt === "string";
const isText = (v: unknown): v is string => typeof v === "string" && !v.includes("\0");
const SHA256 = /^[0-9a-f]{64}$/;

/** The parts of a command, checked: argv, options, and `cut` for the kit's `worktree()` alone. */
export function commandParts(
  argv: readonly (string | Arg | FileAt)[],
  options: CommandOptions = {},
  cut?: CommandParts["cut"],
): CommandParts {
  const { secretEnv, openSecret } = secretParts(options);
  const files = options.files === undefined ? undefined : fileParts(options.files);
  const named = [
    ...Object.values(secretEnv ?? {}).map((s) => s.secret),
    ...(files ?? []).flatMap((f) => ("text" in f ? f.text.flatMap((p) => ("secret" in p ? [p.secret] : [])) : [])),
  ].filter((name) => name !== OPEN_SECRET);
  const { tail = DEFAULT_TAIL } = options;
  if (!Number.isInteger(tail) || tail < 0 || tail > MAX_COMMAND_TAIL) {
    refuse(`tail is a whole number from 0 to ${MAX_COMMAND_TAIL}, got ${String(options.tail)}`);
  }
  if (options.stdin !== undefined && typeof options.stdin !== "string") {
    refuse("stdin is a string of the definition, never a value of the input (ADR-0067)");
  }
  if (options.worktree !== undefined && options.worktree !== false) {
    refuse("the option `worktree` is `false` or absent: the input names the Worktree (ADR-0067)");
  }
  if ("image" in options) {
    refuse(
      '"image" is not an option: the Workspace states one image for all its Command pods: ' +
        "workspace(body, { effector: { image } }) (ADR-0068, ADR-0090)",
    );
  }
  const env = envParts(options);
  const parts: CommandParts = {
    kind: "command",
    argv: [...argv],
    timeoutMs: options.timeout === undefined ? DEFAULT_COMMAND_TIMEOUT_MS : parseDuration(options.timeout),
    tail,
    ...(env ? { env } : {}),
    ...(secretEnv ? { secretEnv } : {}),
    ...(named.length > 0 || openSecret ? { secrets: [...new Set(named)].sort() } : {}),
    ...(openSecret ? { openSecret: true as const } : {}),
    ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
    ...(options.pin === true ? { pin: true as const } : {}),
    ...(files ? { files } : {}),
    ...(options.worktree === false ? { worktree: false as const } : {}),
    ...(outputMark("command({ output })", options.output).output ? { schema: true as const } : {}),
    ...(cut !== undefined ? { cut } : {}),
    ...(cut !== undefined || options.idempotent === true ? { idempotent: true as const } : {}),
  };
  checkArgv(parts);
  if (cut === undefined) checkTogether(parts);
  return parts;
}

function checkArgv(parts: CommandParts): void {
  const { argv } = parts;
  if (argv.length === 0) {
    throw new Error("command(argv): argv is a non-empty list — each entry one argument, never shell text");
  }
  for (const a of argv) {
    if (!isText(a) && !isArg(a) && !isFileAt(a)) {
      throw new Error(
        `command(argv): an argv entry is a string, arg("name") or fileAt("name"), got ${JSON.stringify(a)}`,
      );
    }
  }
  if (argv[0] === "") throw new Error("command(argv): argv[0] names the program, and it is empty");
  if (isFileAt(argv[0])) {
    throw new Error(
      `command(argv): argv[0] is fileAt(${JSON.stringify(argv[0].fileAt)}), and the program is one of the image, ` +
        "never a file of `files` (ADR-0068)",
    );
  }
  const names = new Set((parts.files ?? []).map((f) => f.to));
  for (const v of [...argv, ...Object.values(parts.env ?? {})]) {
    if (isFileAt(v) && !names.has(v.fileAt)) {
      refuse(`fileAt(${JSON.stringify(v.fileAt)}) names no \`to\` of its \`files\` (ADR-0068)`);
    }
  }
}

const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;
function checkName(option: "env" | "secrets", name: string): void {
  if (!VARIABLE.test(name)) refuse(`${option}: ${JSON.stringify(name)} is not the name of a variable`);
  if (["PATH", "HOME", "TMPDIR"].includes(name)) {
    refuse(`${option}: ${name} is not a variable that an author sets — PATH, HOME and TMPDIR are jr2's (ADR-0067)`);
  }
}

function envParts({ env, secrets }: CommandOptions): CommandParts["env"] {
  if (env === undefined || Object.keys(env).length === 0) return undefined;
  for (const [name, value] of Object.entries(env)) {
    checkName("env", name);
    if (secrets !== undefined && Object.hasOwn(secrets, name)) refuse(`${name} is in \`env\` and in \`secrets\``);
    if (isText(value) || isFileAt(value)) continue;
    if (isArg(value)) {
      refuse(`env: ${name} is an arg(), and a variable never comes from the input (ADR-0067) — pass it in argv`);
    }
    if (typeof value === "object" && value !== null && "secret" in value) {
      refuse(`env: ${name} is a secret, and \`env\` takes plain values — write it in \`secrets\` (ADR-0067)`);
    }
    refuse(`env: ${name} is a string or fileAt("name")`);
  }
  return { ...env };
}

function secretParts({ secrets }: CommandOptions): Pick<CommandParts, "secretEnv" | "openSecret"> {
  if (secrets === undefined || Object.keys(secrets).length === 0) return {};
  const secretEnv: Record<string, { secret: string; path?: true }> = {};
  for (const [name, ref] of Object.entries(secrets)) {
    checkName("secrets", name);
    if (typeof ref !== "object" || ref === null || typeof ref.secret !== "string") {
      refuse(`secrets: ${name} is secret("x") or secret("x").path — a plain value goes in \`env\``);
    }
    // `secret(open)` and its `.path` stand under OPEN_SECRET until the composer names it (ADR-0054).
    const named = ref.secret === OPEN_SECRET ? OPEN_SECRET : secret(ref.secret).secret;
    secretEnv[name] = (ref as { path?: unknown }).path === true ? { secret: named, path: true } : { secret: named };
  }
  return { secretEnv, ...(openSecretsIn(Object.values(secrets)) ? { openSecret: true as const } : {}) };
}

/** Of the wire's shape, each `to` and each literal value, so that a fault of the author is a refusal
 * when the Machine loads and never an output. */
const fileFault = (file: unknown): string | undefined => {
  const checked = CommandFileShape.safeParse(file);
  return checked.success ? undefined : "it is not in the form of a file: see `command`'s `files`";
};

function fileParts(files: readonly CommandFile[]): CommandFileParts[] {
  if (!Array.isArray(files) || files.length === 0 || files.length > MAX_COMMAND_FILES) {
    refuse(`files is a list of 1 to ${MAX_COMMAND_FILES} files`);
  }
  const names = new Set<string>();
  return files.map((file: CommandFile) => {
    const { to } = file;
    if (typeof to !== "string") refuse("files: `to` is a literal, and each file has one (ADR-0068)");
    const at = `files: ${JSON.stringify(to)}`;
    if (fileFault({ to, text: [] })) refuse(`${at} is not a relative path with no "." and no ".." part`);
    if (names.has(to)) refuse(`${at} is the \`to\` of two files`);
    names.add(to);
    const other = Object.keys(file).find((key) => !["to", "from", "sha256", "text"].includes(key));
    if (other !== undefined) refuse(`${at} has a key ${JSON.stringify(other)}, which no file has`);
    if ((file.from === undefined) === (file.text === undefined)) refuse(`${at} has one of \`from\` and \`text\``);
    if (file.from !== undefined) {
      const { from, sha256 } = file;
      if (!isArg(from) && fileFault({ to, from: { worktree: ".", path: from }, sha256: NO_SHA256 })) {
        refuse(`${at}: \`from\` is a path beneath the Worktree, with no "." and no ".." part, or arg("name")`);
      }
      // A key that is there with no value is a check that was lost on the way, never "no check".
      if ("sha256" in file && !isArg(sha256) && !(typeof sha256 === "string" && SHA256.test(sha256))) {
        refuse(`${at}: \`sha256\` is 64 lowercase hex characters or arg("name"), got ${JSON.stringify(sha256)}`);
      }
      return { to, from, ...(sha256 !== undefined ? { sha256 } : {}) };
    }
    if ("sha256" in file) refuse(`${at} is a text, and only a \`from\` file has a \`sha256\``);
    const text = typeof file.text === "string" ? [{ text: file.text }] : file.text!.text;
    if (Array.isArray(text) && text.some((part) => "secret" in part && part.secret === OPEN_SECRET)) {
      refuse(`${at} holds secret(open): an Open secret of a command goes in \`secrets\` (ADR-0054)`);
    }
    if (fileFault({ to, text })) refuse(`${at}: \`text\` is a string or a text\`…\` of at most 1 MiB`);
    return { to, text };
  });
}

/** The options that do not go together (ADR-0067, ADR-0068). */
function checkTogether(parts: CommandParts): void {
  const secrets = (parts.secrets?.length ?? 0) > 0 || parts.openSecret === true;
  const from = (parts.files ?? []).filter((f) => "from" in f);
  const unnamed = from.find((f) => f.sha256 === undefined);
  if (parts.worktree === false) {
    if (parts.pin)
      refuse("`worktree: false` starts in an empty folder, and `pin: true` on a commit — write one of them");
    if (from.length > 0) {
      refuse(`\`worktree: false\` names no Worktree, and files: ${JSON.stringify(from[0]!.to)} is read \`from\` one`);
    }
    if (!secrets && parts.files === undefined) {
      refuse(
        "`worktree: false` is for a command in a Command pod, and this one names no secret and no `files`, so it runs " +
          "in the Sandbox (ADR-0067) — drop `worktree: false`",
      );
    }
  }
  if (parts.pin && unnamed) {
    refuse(
      `\`pin: true\` runs an approved commit, and files: ${JSON.stringify(unnamed.to)} is the Agent's file and names no ` +
        "`sha256` (ADR-0068) — name its expected `sha256`",
    );
  }
  if (parts.schema && secrets) {
    refuse(
      "an `output` schema takes no command with a secret: its `value` can hold the secret in a form that no scrub " +
        "finds (ADR-0067) — route on the exit code, or give the program no secret",
    );
  }
  if (!parts.idempotent) return;
  if (!inCommandPod(parts)) {
    refuse(
      "`idempotent: true` is for a command in a Command pod whose bytes are fixed, and this one runs in the Sandbox, " +
        "where it starts at most one time (ADR-0067) — drop it, or name its commit with `pin: true`",
    );
  }
  if (runsOnCommit(parts) && !parts.pin) {
    refuse(
      "`idempotent: true` needs fixed bytes, and this command runs on the tip of a branch, which moves (ADR-0067) — " +
        "name the commit with `pin: true`, or write `worktree: false` or `files`",
    );
  }
  if (unnamed) {
    refuse(
      `\`idempotent: true\` needs fixed bytes, and files: ${JSON.stringify(unnamed.to)} names no \`sha256\` (ADR-0067)`,
    );
  }
}

function parseDuration(d: Duration): number {
  const n = Number.parseFloat(d);
  if (!(n > 0)) throw new Error(`command: timeout "${d}" is not a positive duration (like "90s", "10m", "1h")`);
  // A whole number: the wires take no part of a millisecond.
  return Math.ceil(d.endsWith("h") ? n * 3_600_000 : d.endsWith("m") ? n * 60_000 : n * 1000);
}

// --- What one run makes of the parts ----------------------------------------------------------------

/** The value of an `arg()` in the input. A missing one is a defect of the Machine: a throw, and
 * `onError` (ADR-0067). */
function argIn(slot: string, where: string, name: string, input: unknown): string {
  const value = ((input ?? {}) as Record<string, unknown>)[name];
  if (typeof value !== "string") {
    throw new Error(
      `command "${slot}": ${where} <${name}> has no string value in its input ` +
        `(got ${value === undefined ? "nothing" : typeof value}) — map it in the invoke's input`,
    );
  }
  return value;
}

/** argv with each slot filled from the input — one argument per entry. */
export function argvOf(slot: string, parts: CommandParts, input: unknown): (string | FileAt)[] {
  return parts.argv.map((a) => (isArg(a) ? argIn(slot, "argv slot", a.arg, input) : a));
}

/** Why a filled argv cannot start, or undefined: a word that an Agent or a Chart can say, so it is
 * output (ADR-0067). */
export function argvFault(argv: readonly (string | FileAt)[]): string | undefined {
  if (argv[0] === "") return "argv[0] names the program, and it is empty";
  return argv.some((a) => typeof a === "string" && a.includes("\0")) ? "an argument holds a NUL" : undefined;
}

/** The files of a start, or why it cannot start: a path or a sha256 of the input that has not the
 * form of one settles the command, and never means "no check" (ADR-0068). `worktree` is relative to
 * the work root. */
export function commandFilesOf(
  slot: string,
  parts: CommandParts,
  input: unknown,
  worktree: string,
): { files?: WireFile[] } | { fault: string } {
  if (parts.files === undefined) return {};
  const files: WireFile[] = [];
  for (const file of parts.files) {
    if ("text" in file) {
      files.push({ to: file.to, text: [...file.text] });
      continue;
    }
    const path = isArg(file.from)
      ? argIn(slot, `\`from\` of files ${JSON.stringify(file.to)}`, file.from.arg, input)
      : file.from;
    const sha256 = isArg(file.sha256)
      ? ((input ?? {}) as Record<string, unknown>)[file.sha256.arg]
      : (file.sha256 ?? NO_SHA256);
    if (file.sha256 !== undefined && !(typeof sha256 === "string" && SHA256.test(sha256))) {
      return { fault: `the expected sha256 of ${file.to} is not 64 lowercase hex characters` };
    }
    const wire = { to: file.to, from: { worktree, path }, sha256: sha256 as string };
    if (fileFault(wire)) return { fault: `${JSON.stringify(echoed(path))} is not a path beneath the Worktree` };
    files.push(wire);
  }
  return { files };
}

/** The start of a command in a Command pod for one run. Its `value` is the one of the Command object,
 * which is written after it. */
export function commandStartOf(
  parts: CommandParts,
  run: {
    argv: readonly (string | FileAt)[];
    clone?: CommandPodStart["command"]["clone"];
    files?: WireFile[];
    value?: string;
  },
): CommandPodStart {
  return {
    kind: "command",
    command: {
      argv: run.argv as CommandPodStart["command"]["argv"],
      ...(parts.env ? { env: { ...parts.env } } : {}),
      ...(parts.secretEnv ? { secrets: { ...parts.secretEnv } } : {}),
      ...(parts.stdin !== undefined ? { stdin: parts.stdin } : {}),
      ...(run.clone ? { clone: run.clone } : {}),
      ...(run.files ? { files: run.files } : {}),
      tail: parts.tail,
      ...(parts.schema ? { maxOutput: MAX_COMMAND_STDOUT_BYTES } : {}),
      value: run.value ?? "",
    },
    timeoutMs: parts.timeoutMs,
  };
}

// --- The output --------------------------------------------------------------------------------------

/** What a command that could not start gives (ADR-0067): `exited` 127, with the reason in `stderr`,
 * also with `tail: 0`, because the reason is the word of jr2. */
export function notStarted(reason: string): CommandOutput {
  return { outcome: "exited", ok: false, code: 127, stdout: "", stderr: `jr2: ${reason}; nothing was run\n` };
}

/** The end of a text: at most `tail` characters, and never half of a surrogate pair. */
export function tailOf(text: string, tail: number): string {
  const cut = text.slice(Math.max(0, text.length - tail));
  if (tail === 0) return "";
  const first = cut.charCodeAt(0);
  return cut.length < text.length && first >= 0xdc00 && first <= 0xdfff ? cut.slice(1) : cut;
}

/** The output of exit code 0 under an `output` schema: the `value`, or `invalid` (ADR-0067). `whole`
 * is false when `stdout` is not what the program wrote (it is cut, or it is not UTF-8), so nothing is parsed. */
export function parsedOutput(
  schema: z.ZodType,
  ran: {
    stdout: string;
    whole: boolean;
    tail: number;
    stderr: string;
    files?: { to: string; sha256: string }[];
    dirty?: boolean;
  },
): AnyCommandOutput {
  const { stdout, whole, tail, ...rest } = ran;
  const invalid = (reason: string): AnyCommandOutput => ({
    outcome: "invalid",
    ok: true,
    code: 0,
    reason,
    stdout: tailOf(stdout, tail),
    ...rest,
  });
  if (!whole) return invalid(`stdout is longer than ${MAX_COMMAND_STDOUT_BYTES} bytes, or it is not UTF-8`);
  const parsed = parseText(schema, "stdout", stdout);
  return "value" in parsed
    ? { outcome: "exited", ok: true, code: 0, value: parsed.value, ...rest }
    : invalid(parsed.reason);
}

/** The output of a command in a Command pod, from the one on the wire (ADR-0067, ADR-0068). */
export function podOutputOf(
  parts: CommandParts,
  schema: z.ZodType | undefined,
  raw: CommandPodOutput,
): AnyCommandOutput {
  if (raw.outcome === "unknown") return raw;
  if (raw.outcome === "not-started") return notStarted(raw.reason);
  if (raw.outcome !== "exited") return raw;
  if (raw.ok) {
    const { cut, outcome: _outcome, ok: _ok, code: _code, ...ran } = raw;
    if (schema === undefined) return { outcome: "exited", ok: true, code: 0, ...ran };
    return parsedOutput(schema, { ...ran, whole: cut !== true, tail: parts.tail });
  }
  if (!("signal" in raw)) return raw;
  // A stop of jr2's ended it. A program that caught the signal and ended with 0 did not end well, so
  // its code is not read as a success.
  const { signal, code, outcome: _outcome, ...ran } = raw;
  return code === undefined || code === 0 ? { outcome: "killed", signal, ...ran } : { outcome: "exited", code, ...ran };
}

/** The bound of each stream of a command in the Sandbox: the end of it holds the tail, and with a schema
 * a stdout of the most bytes that jr2 parses is whole. */
export function sandboxOutputBound(parts: CommandParts): number {
  // The Harness keeps the last half of the bound, and a UTF-16 character has at most 3 bytes of UTF-8.
  const forTail = 2 * (3 * parts.tail + 4);
  return Math.min(MAX_PROGRAM_OUTPUT_BYTES, Math.max(forTail, parts.schema ? MAX_COMMAND_STDOUT_BYTES + 1 : 0));
}

/** The output of a command in the Sandbox, from the answer of its call. Undefined: it still runs. An
 * answer that has not the wire's form is `unknown`: jr2 cannot tell what the command did. */
export function sandboxOutputOf(
  parts: CommandParts,
  schema: z.ZodType | undefined,
  answer: { head: unknown; bytes: Uint8Array },
): AnyCommandOutput | undefined {
  const checked = ScriptCallStateShape.safeParse(answer.head);
  const malformed = { outcome: "unknown", reason: "the answer of the Harness has not the form of one" } as const;
  if (!checked.success) return malformed;
  const state = checked.data;
  if (state.state === "running") return undefined;
  if (state.state === "unknown") return { outcome: "unknown", reason: state.reason };
  const end = state.answer;
  if (end.call !== "program") return malformed;
  if (end.outcome === "not-started") return notStarted(end.reason);
  if (end.stdout + end.stderr !== answer.bytes.length) return malformed;
  const text = (bytes: Uint8Array): string => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  const stdout = text(answer.bytes.subarray(0, end.stdout));
  const { tail } = parts;
  const stderr = tailOf(text(answer.bytes.subarray(end.stdout)), tail);
  if (end.outcome === "exited" && end.code === 0) {
    if (schema === undefined) return { outcome: "exited", ok: true, code: 0, stdout: tailOf(stdout, tail), stderr };
    const whole = end.stdout <= MAX_COMMAND_STDOUT_BYTES && isUtf8(answer.bytes.subarray(0, end.stdout));
    return parsedOutput(schema, { stdout, stderr, tail, whole });
  }
  const ran = { ok: false as const, stdout: tailOf(stdout, tail), stderr };
  if (end.outcome === "exited") return { outcome: "exited", ok: false, code: end.code, stdout: ran.stdout, stderr };
  return end.outcome === "timeout" ? { outcome: "timeout", ...ran } : { outcome: "killed", signal: end.signal, ...ran };
}
