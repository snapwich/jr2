// The `script` Effect (ADR-0090): a function of the Workflow that starts programs in the Sandbox, decides, and
// returns one value. What it shares with a Query is in function-effect.ts, its start is in function-start.ts, and
// script-handler.ts does what the function asks for.

import type { ActorLogic, EventObject } from "xstate";
import type { z } from "zod";
import type { Duration, EffectSnapshot, LaterOutcome, Unknown } from "./effect.ts";
import {
  argumentsOf,
  flagOf,
  functionEffectLogic,
  optionalKeysOf,
  schemaKeysOf,
  timeoutOf,
  type ScriptDefinition,
} from "./function-effect.ts";
import { NO_SECRET } from "./script-env.ts";
import { scriptHandler } from "./script-handler.ts";
import type { AnyWorktreePath } from "./worktree.ts";

// --- Programs --------------------------------------------------------------------------------------

/** How a program of a Script ended. */
export type Program = {
  /** It exited with code 0. */
  readonly ok: boolean;
  /** `exited`; `timeout`, its own timeout passed; or `killed`, a signal ended it. */
  readonly outcome: "exited" | "timeout" | "killed";
  /** The exit code, or `null` when it did not exit. A program that is not found has 127. */
  readonly code: number | null;
  /** What the program wrote to its stdout, as text in UTF-8. At most the `maxOutput` of the program, 1 MiB by default. */
  readonly stdout: string;
  /** What the program wrote to its stderr, with the same bound. For a program that did not start, the reason. */
  readonly stderr: string;
  /** `stdout` or `stderr` was longer than the bound, and its middle is not there. */
  readonly cut: boolean;
};

/**
 * What `$` and `$.exec` throw when a program did not exit with code 0, or when its output was cut. It has the fields of
 * a {@link Program}. The function can catch it. `message` has the command line, how the program ended, and the last 1000
 * characters that it wrote. When you know that a program can fail, `$({ nothrow: true })` is shorter.
 *
 * @example
 * ```ts
 * import { ProgramError, script } from "@jr2/orchestrator";
 * import { z } from "zod";
 *
 * export const lint = script(
 *   async ($) => {
 *     try {
 *       await $`npx eslint .`;
 *       return { clean: true, report: "" };
 *     } catch (error) {
 *       // eslint exits with code 1 when it finds a fault. Each other code is a failure of eslint.
 *       if (error instanceof ProgramError && error.code === 1) return { clean: false, report: error.stdout };
 *       throw error;
 *     }
 *   },
 *   { output: z.object({ clean: z.boolean(), report: z.string() }) },
 * );
 * ```
 *
 * @see docs/concepts/effects.md
 * @see docs/guides/run-a-script.md
 */
export class ProgramError extends Error implements Program {
  override readonly name = "ProgramError";
  readonly ok: boolean;
  readonly outcome: Program["outcome"];
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly cut: boolean;
  constructor(message: string, program: Program) {
    super(message);
    this.ok = program.ok;
    this.outcome = program.outcome;
    this.code = program.code;
    this.stdout = program.stdout;
    this.stderr = program.stderr;
    this.cut = program.cut;
  }
}

/** A number of bytes, such as `"512Ki"` or `"16Mi"`. */
export type Bytes = `${number}Ki` | `${number}Mi`;

/** The options of one program. `$` refuses each other key: `$: "<option>" is not an option; the options are nothrow, cwd,
 * env, timeout, stdin, maxOutput`. */
export type ProgramOptions = {
  /** `true`: neither an exit code that is not 0, a timeout, a signal nor a cut output throws. Read `ok` and `cut`. */
  nothrow?: boolean;
  /** The folder where the program starts, relative to `$.cwd`. Default: `$.cwd`. */
  cwd?: string;
  /** Plain variables, added to those of the Sandbox. A Script holds no secret, so a `secret()` is refused. */
  env?: Readonly<Record<string, string>>;
  /** How long the program can run. Default: what is left of the timeout of the Script. */
  timeout?: Duration;
  /** What the program reads on its stdin, at most 16 MiB. Default: nothing. */
  stdin?: string | Uint8Array;
  /** The bound of each of `stdout` and `stderr`. Default `"1Mi"`, and at most `"16Mi"`. For more, write a file in the
   * Sandbox and work on it there with a program. */
  maxOutput?: Bytes;
};

/** The options of `$.read` and `$.write`. */
export type FileOptions = {
  /** The bound of the file. A longer one throws. Default `"1Mi"`, and at most `"16Mi"`. */
  maxOutput?: Bytes;
};

/** A value in the text of `$`: one argument, or one for each entry of a list. The result of an earlier program is
 * refused: write `${r.stdout.trim()}`. */
export type ProgramValue = string | number | readonly (string | number)[];

/** The template form of a program. */
export type ProgramTemplate = (text: TemplateStringsArray, ...values: ProgramValue[]) => Promise<Program>;

/**
 * `$`, the first parameter of the function of a Script: what the Script reaches the Sandbox with, or for a pinned Script
 * its Command pod. It is no shell. The fixed text splits at spaces, and each value is one argument, whatever its text.
 * An array gives one argument for each entry. Thus text from the Sandbox cannot add an argument or a second program.
 *
 * `$` starts one program and waits for its end. It throws a {@link ProgramError} when the program did not exit with code
 * 0, or when its output was cut. With `nothrow: true` it returns the {@link Program} in each case. A program that is not
 * found has the code 127.
 *
 * The bounds: 8 programs and file calls run at one time, and the next one waits. One run of a Script makes at most 10,000
 * of them, and no option raises that: for many files, start one program that works on all of them. What is in flight at one
 * time, with the bound of each answer, has at most 32 MiB, and the next call waits. The Scripts with no `pin` of one
 * Workspace share one pod. The answers that jr2 sent to it and that no function read yet have at most 32 MiB together, and
 * the next answer waits. The outputs of all programs in the Sandbox of one Workspace have at most 64 MiB together, and the
 * next program waits.
 *
 * In a pinned Script, `$.read`, `$.write`, `$.exists` and the `cwd` of a program take only a path in the clone, in `TMPDIR`
 * or in `/tmp`. A file call for another path throws with the `code` `EACCES`, and a program with such a `cwd` does not
 * start: it has the code 127. The clone is of the commit, and a program of the commit is code that an Agent wrote. So read
 * each fact that you need before you start such a program.
 *
 * `$` refuses, and starts nothing:
 * - a shell word in the fixed text, one of `||`, `|`, `>`, `<`, `&&`, `;`, `*`, `$(`, `$NAME`, `~` and `&`: `$: the fixed
 *   text "<text>" has the shell word <word>, and $ is no shell`, and what to write
 * - a quote in the fixed text: `$: the fixed text "<text>" has a quote, and $ is no shell: a quote joins nothing`
 * - an array that touches fixed text or another value: `$: an array gives one argument for each entry, and fixed text or a
 *   value touches it`
 * - a value that is a call with no `await`, or the result of an earlier call: write `${r.stdout.trim()}`
 * - each other value that is not a string, a number or an array of them
 * - a variable before the program, such as `CI=1 npm test`: write `` $({ env: { CI: "1" } })`npm test` ``
 * - `cd` as the program: write `` $({ cwd: "web" })`npm test` ``
 * - call 10,001: `$: this Script made 10000 calls, its programs and its file calls together, and it can make no more`
 *
 * `$` expands no pattern: `?`, `[ab]` and `{a,b}` go to the program as they are. So do `$1`, `$?` and a `#` with the words
 * after it: write a value, read `code` of the {@link Program}, and write a comment of TypeScript.
 *
 * @example
 * ```ts
 * import { script } from "@jr2/orchestrator";
 * import { z } from "zod";
 *
 * export const changed = script(
 *   async ($, { base }) => {
 *     const diff = await $`git diff --name-only --diff-filter=d ${base} HEAD`;
 *     const files = diff.stdout.split("\n").filter((file) => file.endsWith(".ts"));
 *     if (files.length === 0) return { files, clean: true };
 *     $.log(`eslint reads ${files.length} files`);
 *     const lint = await $({ nothrow: true, timeout: "5m" })`npx eslint ${files}`;
 *     return { files, clean: lint.ok };
 *   },
 *   { input: z.object({ base: z.string() }), output: z.object({ files: z.array(z.string()), clean: z.boolean() }) },
 * );
 * ```
 *
 * @see docs/concepts/effects.md
 * @see docs/guides/run-a-script.md
 */
export interface Shell {
  (text: TemplateStringsArray, ...values: ProgramValue[]): Promise<Program>;
  /** One program with options. The options come first: `` $({ nothrow: true })`npm test` ``. */
  (options: ProgramOptions): ProgramTemplate;
  /** The same with a list of arguments, for a program whose arguments the function makes. It refuses a value
   * that is not a list of strings: ``$.exec(argv): `argv` is a list of texts: $.exec(["npm", "test"])``. It also refuses an
   * empty list, and a list whose first entry is empty: `$: there is no program to start`. */
  exec(argv: readonly string[], options?: ProgramOptions): Promise<Program>;
  /** The content of a file, as bytes or as text in UTF-8. A path is relative to `$.cwd`, or absolute. It throws when the
   * file is not there, with the `code` `ENOENT`, and when the file is longer than `maxOutput`, 1 MiB by default. */
  read(path: string, options: FileOptions & { bytes: true }): Promise<Uint8Array>;
  read(path: string, options?: FileOptions & { bytes?: false }): Promise<string>;
  /** Write a file whole. It makes the missing folders. A new file has no execute bit. In
   * a pinned Script each file that it writes has the mode 0644, also one that it replaces. It throws when the content is longer
   * than `maxOutput`, 1 MiB by default, and in a pinned Script for a path outside the clone, `TMPDIR` and `/tmp`, with the
   * `code` `EACCES`. */
  write(path: string, content: string | Uint8Array, options?: FileOptions): Promise<void>;
  /** Is there a file or a folder at the path? */
  exists(path: string): Promise<boolean>;
  /** Write a text to the feed of the run, one line for each line of it. `console.log` in the function does the same. jr2
   * cuts a line at 4096 characters, and takes 100 lines in one second: it drops the rest, and a line says how many. It
   * removes each control character and each format character, such as one with no width. */
  log(text: string): void;
  /** Wait, for a duration such as `"30s"`. The wait counts in the timeout of the Script. */
  sleep(time: Duration): Promise<void>;
  /** The working directory: the Worktree of the input, `/work` in a Workspace with no Repo Slot, or the clone of a pinned
   * Script. */
  readonly cwd: string;
}

// --- The output --------------------------------------------------------------------------------------

/**
 * The output of a Script and of a Query. Route on `outcome`, or use `passed`, `returnedOf` and `faultOf`:
 *
 * - `returned`: the function returned `value`, and the `output` schema accepted it.
 * - `threw`: the function threw. `message` is the message of the error.
 * - `invalid`: the `output` schema refused the value, or the value is above 1 MiB as JSON.
 *   Also the input of the state: the `input` schema refused it, or its `worktree` names no Worktree. Then nothing ran.
 * - `timeout`: the function ran past its timeout.
 * - `unknown`: jr2 cannot tell how the function ended, for example because its pod is gone. `reason` tells why.
 *
 * The union is open ({@link LaterOutcome}): give the rest a last arm with no guard.
 *
 * @see docs/concepts/effects.md
 * @see docs/guides/run-a-script.md
 */
export type FunctionOutput<T> =
  | { outcome: "returned"; value: T }
  | { outcome: "threw"; message: string }
  | { outcome: "invalid"; message: string }
  | { outcome: "timeout" }
  | Unknown
  | LaterOutcome;
/** The output of a Script. See {@link FunctionOutput}. */
export type ScriptOutput<T> = FunctionOutput<T>;

/** A value that a function can return for a schema: the input of the schema, where each list and object can be
 * readonly, so that `as const` needs no copy.
 *
 * @internal */
export type Returnable<T> = T extends string | number | boolean | null | undefined
  ? T
  : T extends readonly (infer E)[]
    ? readonly Returnable<E>[]
    : T extends object
      ? { readonly [K in keyof T]: Returnable<T[K]> }
      : T;

/** What a function returns for its `output` schema. A function always returns a value, so `undefined` is none of them, also
 * when the schema takes it.
 *
 * @internal */
export type Returned<S extends z.ZodType> = Returnable<Exclude<z.input<S>, undefined | void>>;

// --- The parts, the input and the options --------------------------------------------------------------

/** A `script` Effect's plain data (ADR-0067, ADR-0090): what `jr2 up` and the Machine doc read. */
export type ScriptParts = {
  readonly kind: "script";
  /** Its programs run in a Command pod on the commit of the input. */
  readonly pin: boolean;
  readonly idempotent: boolean;
  readonly timeoutMs: number;
  /** The keys of the input schema, without `worktree` and `sha`. */
  readonly inputKeys: readonly string[];
  /** Those of them that the state can leave out. Absent: none. */
  readonly optionalKeys?: readonly string[];
  /** Always empty: a Script holds no secret. */
  readonly secrets: readonly [];
};

// `jr2Setup` makes `worktree` required under a body with Repo Slots, as it does for a `command`.
/** The input of the state of a Script: that of its schema, with `worktree`, and with `pin` the commit (`sha`).
 *
 * @internal */
export type ScriptInput<I, Pin extends boolean = false> = Pin extends true
  ? I & { worktree: AnyWorktreePath; sha: string }
  : (I & { worktree?: AnyWorktreePath }) | ({} extends I ? void : never);

/** What the function gets: the input without `worktree`.
 *
 * @internal */
export type ScriptFunctionInput<I, Pin extends boolean> = Pin extends true ? I & { sha: string } : I;

/** The timeout of a Script whose definition states none (ADR-0090). */
const DEFAULT_SCRIPT_TIMEOUT_MS = 60 * 60_000;

/** What a Script does not take, and what to write (ADR-0090). */
const NOT_OF_A_SCRIPT = {
  uses:
    "a Script makes no call: a call that reads goes into a Query, and a write is a state of the Machine, also when it " +
    "is safe to repeat",
  secrets: NO_SECRET,
  env: `each program has its own, in the options of \`$\`, and each value there is a plain value, never a secret() — ${NO_SECRET}`,
  image:
    "the Workspace states one image for all its Command pods, and a pinned Script gets it too: " +
    "workspace(body, { effector: { image } })",
};

/** The options of `script`. */
export type ScriptOptions<S extends z.ZodType, I = {}, Pin extends boolean = false, In = I> = {
  /** The zod schema of the value that the function returns. It is required: ``script(): `output` is required, and it is a
   * zod schema``. The value is plain JSON of at most 1 MiB. A larger one, and one that the schema refuses, is `invalid`. It refuses
   * a schema that accepts only `undefined`: ``script(): `output` accepts no value, and a function always returns one``. */
  output: S;
  /** The zod schema of the input, a `z.object` without `worktree` and `sha`. The state gives what the schema reads, and the
   * function gets what the schema gives: plain JSON of at most 1 MiB. So a `z.coerce.date()` is `invalid`: give the date as
   * a text. With no schema the function gets `{}`, and no other key that the state gives. It refuses a schema of another
   * form: ``script(): `input` is a z.object, and jr2 cannot read the keys of this schema``. It also refuses the key
   * `worktree`, or with a `pin` the key `sha`: ``script(): `input` has the key "<key>", which jr2 reads itself``. */
  input?: z.ZodType<I, In>;
  /** How long the function can run, each run of it together. The wait for its pod does not count. Default `"1h"`. At most
   * 596 hours. It refuses another value: `script(): timeout "<timeout>" is not a positive duration (like "90s", "10m",
   * "2h") of at most 596 hours`. With a `pin`, `jr2 up` refuses a timeout above 604500 seconds: ``workflow "<workflow>": the
   * script "<slot>" runs in a Command pod with a timeout of <n> s, and the longest is 604500 s (7 days less 5 minutes).
   * Give it a shorter `timeout` ``. */
  timeout?: Duration;
  /** `true`: each program and each file call runs in a Command pod with no secret, on a clean clone of the commit that
   * the input names (`sha`). It needs a Workspace with a Repo Slot. The Command pod has the image, the Size and the Egress
   * list of the Workspace, and the clone has no installed packages. At most 8 pinned Scripts of one Workspace run at
   * one time, and the next one waits. The Workspace has at most 8 Command pods at one time, and a `command` that runs in
   * one counts too. So a Script or a `command` can also wait for a Command pod, and that wait is in its `timeout`. No key
   * of the config changes the two bounds. Default `false`: they run in the Sandbox, and
   * at most 4 such Scripts of one Workspace run at one time. The next one waits, and that wait is not in its `timeout`. */
  pin?: Pin;
  /** `true` when the whole Script is safe to run again, each of its programs too. After a loss jr2 then runs it again, at
   * most 3 times in all. Default `false`: the output is `unknown`. */
  idempotent?: boolean;
};

/** The slot logic of a Script. */
export type ScriptEffect<I, T, Pin extends boolean = false> = ActorLogic<
  EffectSnapshot<ScriptOutput<T>, ScriptInput<I, Pin>>,
  EventObject,
  ScriptInput<I, Pin>
> & { readonly effect: ScriptParts };

/**
 * Make a Script: an Effect whose work is `fn($, input)`, a function of the Workflow. It starts programs in the Sandbox of
 * the Workspace that encloses its state, reads and writes files there, decides, and returns one value. It holds no secret
 * and makes no call outside: a call that reads goes into a Query, and a write is a state of the Machine.
 *
 * The function runs in a script pod, apart from the Sandbox. There it has Node, the packages of the Instance and a
 * temporary folder, and no network. {@link Shell} tells what `$` does, and its bounds. A value that comes from the Sandbox
 * is the word of the Sandbox: an Agent can change what a program there prints.
 *
 * jr2 refuses a registered Machine with a Script that no `workspace()` encloses. In a Workspace with Repo Slots the state
 * gives the `worktree`, and in one with none the Script works in `/work`. With `pin: true` the state also gives the
 * commit, as `sha`. The `worktree` is one that a cut made, or `/work/<slot>/default`, which needs no
 * cut. With `pin: true` it only says the Repo Slot: the programs work in a clean clone of the commit.
 *
 * Every outcome is output for `onDone`: {@link ScriptOutput} tells each one. After an Orchestrator restart, jr2 goes on
 * with the function in its pod. When the pod is gone, the output is `unknown`, unless the Script is `idempotent`. When the
 * state exits, jr2 ends the function and each of its programs.
 *
 * It refuses, when you call it:
 * - an option that it does not know: `script(): "<option>" is not an option`. For `uses`, `secrets`, `env` and `image`, the
 *   text says what to write
 * - a wrong value of an option: each field of {@link ScriptOptions} tells its own.
 *
 * And when it starts, as `onError`:
 * - outside a `workspace()`: `script "<slot>" is in no Workspace, and a Script starts its programs in the Sandbox of one`
 * - no `worktree` under Repo Slots: `` script "<slot>" runs under a Workspace with Repo Slots (<slots>) and its input names
 *   no `worktree` ``, and what to name
 * - with a `pin`, an input `sha` that is not a full commit id: `script "<slot>" (pin): its input's sha is not a full commit
 *   id`
 * - a Script that was made at run time, and not at the top of a file: `script "<slot>" has no address in the Machine of its
 *   run, so no pod can find its function`
 *
 * @param fn - The function. To end with a failure, throw.
 * @param options - `output` is required.
 * @returns An Effect, for a key of `actors`. Its output is a {@link ScriptOutput}.
 *
 * @example
 * ```ts
 * import { jr2Setup, passed, script, workspace } from "@jr2/orchestrator";
 * import { z } from "zod";
 *
 * const size = script(
 *   async ($, { most }) => {
 *     const { stdout } = await $`du -sb dist`;
 *     const bytes = Number(stdout.split("\t")[0]);
 *     return { bytes, small: bytes <= most };
 *   },
 *   { input: z.object({ most: z.number() }), output: z.object({ bytes: z.number(), small: z.boolean() }) },
 * );
 *
 * const body = jr2Setup({ actors: { size } }).createMachine({
 *   id: "size",
 *   on: { "workspace.lost": ".failed" },
 *   initial: "measuring",
 *   states: {
 *     measuring: {
 *       invoke: {
 *         src: "size",
 *         input: { most: 5_000_000 },
 *         onDone: [{ guard: ({ event }) => passed(event.output), target: "done" }, { target: "failed" }],
 *       },
 *     },
 *     done: { type: "final" },
 *     failed: { type: "final" },
 *   },
 * });
 *
 * export const machine = workspace(body, {});
 * ```
 *
 * @see docs/concepts/effects.md
 * @see docs/guides/run-a-script.md
 * @see docs/reference/decisions/0090-a-workflows-logic-runs-as-a-script-or-a-query-and-a-write-is-a-state.md
 */
export function script<
  S extends z.ZodType,
  I = {},
  const Pin extends boolean = false,
  const V extends Returned<S> = Returned<S>,
  In = I,
>(
  // Only a schema gives the type of the input: a type that the author writes on the parameter is not one that jr2 reads.
  fn: ($: Shell, input: ScriptFunctionInput<NoInfer<I>, Pin>) => Promise<V>,
  options: ScriptOptions<S, I, Pin, In>,
): ScriptEffect<In, z.output<S>, Pin> {
  const known = ["output", "input", "timeout", "pin", "idempotent"];
  const shared = argumentsOf("script", fn, options, known, NOT_OF_A_SCRIPT);
  const pin = flagOf("script", "pin", options.pin);
  const inputKeys = schemaKeysOf(shared.input);
  if (inputKeys === undefined) {
    throw new Error(
      "script(): `input` is a z.object, and jr2 cannot read the keys of this schema: the state gives an object, with the " +
        "`worktree` beside the keys of the schema. Write z.object({ ... }) (ADR-0090)",
    );
  }
  const taken = inputKeys.find((key) => key === "worktree" || (pin && key === "sha"));
  if (taken !== undefined) {
    throw new Error(
      `script(): \`input\` has the key "${taken}", which jr2 reads itself: the state gives it beside the input of the ` +
        "schema, so leave it out of the schema (ADR-0090)",
    );
  }
  const parts: ScriptParts = {
    kind: "script",
    pin,
    idempotent: flagOf("script", "idempotent", options.idempotent),
    timeoutMs: timeoutOf("script", options.timeout, DEFAULT_SCRIPT_TIMEOUT_MS),
    inputKeys,
    ...optionalKeysOf(shared.input),
    secrets: [],
  };
  const definition: ScriptDefinition = { kind: "script", fn, ...shared };
  return functionEffectLogic<ScriptInput<In, Pin>, ScriptOutput<z.output<S>>, ScriptParts>(
    parts,
    definition,
    scriptHandler(),
  ) as ScriptEffect<In, z.output<S>, Pin>;
}
