// The Effect (ADR-0067): work a Machine does outside itself, as an ACTOR SLOT beside `agent()` —
// `actors: { tests: command(["pnpm", "test"]) }`, invoked as `src: "tests"`. Being an actor gives,
// from xstate and nothing new: the Effect stops when its state exits, a typed `onDone` output to
// route on, the input kept in the persisted snapshot, a `src` typo as a compile error, and
// `.provide()` as the unit-test seam.
//
// The kinds: `command`, run in the enclosing Workspace's Sandbox through its guest agent (the
// Harness's `/exec/<id>/calls/1`, command-effect.ts), or in a Command pod when it names a secret, pins a
// commit or names files (command-parts.ts, sandbox-effect.ts); `http`, run in
// the Instance Effector (http-effect.ts, ADR-0068); `push`, in the Effector of the Workspace's
// Custodian (sandbox-effect.ts); and `dispatch`, which starts a run
// of a registered Workflow, in the Orchestrator's own process or, toward another Orchestrator, in
// the Instance Effector (dispatch-effect.ts, ADR-0071). The work of a `script` and of a `query` is a function of the
// Workflow, which runs in a pod of its own (function-effect.ts, ADR-0090). This module has what the kinds share: the parts of a slot,
// its outputs, and its ledger row. It imports the value of no kind. What jr2 adds to xstate is what makes an Effect
// safe to restart:
//
//   - THE LEDGER. The run host keeps one row per Effect, in the run's blob beside the snapshot
//     (`RunBlob.effects`): an INTENT row written before the call — in the same persist as the
//     snapshot whose state invoked it, saved at the write — and a SETTLED row written with the
//     output, saved at the write before the transition it drives and kept by the save that carries
//     that transition. A restore reads the row, never guesses: settled → deliver the output;
//     intent → re-attach to the exec by id, or, when the Harness no longer knows it, settle
//     `unknown`; no row → nothing left, so it starts. A command in the Sandbox never runs twice: it
//     runs the Agent's code, which may spend a Stand-in. One in a Command pod runs again only when its
//     author marked it `idempotent`. No row of an Effect of a state is dropped, and a look keeps
//     those of its newest reads: the settled and aborted rows keep id, kind and outcome for the
//     run's life, the record of what the run's Effects did. A settled row's output tail is dropped once the save that carries its transition is on disk
//     (`dropSavedTails`): the full stream went to the feed, but not with `tail: 0`.
//   - D1. The Effect stops when its state exits — xstate stops the child, and this logic kills the
//     exec's process group: the kill is sent until the Harness keeps it, and a kill that arrives
//     before its start keeps that start from running (a fast exit). The abort goes to the ledger
//     and the feed, "outcome unknown"; the Machine does not get it, because the state that asked
//     has left. Two stops are NOT exits: the host parking the run (`hostStopping`, ADR-0024) and an
//     Orchestrator that dies (it stops no actor) — the Effect re-attaches on restore, or settles
//     `unknown`. There is no "finally": cleanup is a state.
//   - EVERY OUTCOME IS OUTPUT: `exited | invalid | timeout | killed | unknown`. `onError` is a jr2 or config
//     defect only — a command outside a Workspace, an argv slot with no value.

import type { ActorLogic, EventObject, Snapshot } from "xstate";
import type { z } from "zod";
import { type AmbientHandles } from "../turns/ambient.ts";
import type { HttpMethod, HttpOutput, McpOutput, TextPart, WireAuth } from "./effector-wire.ts";
import type { SyncAnswer } from "@jr2/agent-protocol/wire";
import { open } from "../turns/open.ts";
import { repoKey } from "../config/repo-identity.ts";
import type { FunctionWorkspace } from "./function-pods.ts";
import type { FunctionPlace } from "./function-run.ts";
import type { QueryParts } from "./query-effect.ts";
import type { FunctionOutput, ScriptParts } from "./script-effect.ts";
import type { WorktreeOutput } from "./worktree.ts";
import { type HandoffSource } from "./handoff.ts";

// --- Parts: what `jr2 up` and the Machine doc read off a slot, without running anything ---------

// ONE argument, whatever its bytes: never shell text.
/** One entry of a command's argv that the input of the Effect fills, as `arg("name")` makes it. It
 * is one argument, whatever its text. No shell reads it. */
export type Arg<N extends string = string> = { readonly arg: N };

/**
 * Mark one argv entry of a `command` that the input of the Effect fills. `arg("file")` is one
 * argument: the value of the `file` key of the input, whatever its characters. No shell reads it.
 *
 * The input of the Effect then has a string key for each `arg`. Give it in the `input` of the
 * `invoke`, or use `fromPick` to give it from a pick.
 *
 * When it starts, with no string in the input for an entry, the Effect fails (its `onError`
 * route): `command "<slot>": argv slot <<name>> has no string value in its input (got <type>) —
 * map it in the invoke's input`. The angle brackets around the name are in the text.
 *
 * In the `files` of a `command`, it takes the `from` path or the `sha256` of a file from the input in
 * the same way. It never fills a variable, stdin or the name of a file.
 *
 * @param name - The key of the input that fills this entry.
 * @returns The entry, for the argv list of `command`, or for `from` or `sha256` of a file.
 *
 * @example
 * ```ts
 * import {
 *   arg,
 *   command,
 *   fail,
 *   isReady,
 *   jr2Setup,
 *   workspace,
 *   worktree,
 *   type Workspaced,
 * } from "@jr2/orchestrator";
 *
 * type Input = Workspaced<{ file: string }, "app">;
 *
 * const lintTree = (context: Input) => `${context.workspace.repos.app}/lint` as const;
 *
 * const body = jr2Setup({
 *   types: {} as { context: Input; input: Input },
 *   actors: { cut: worktree(), lint: command(["npx", "eslint", arg("file")]), fail: fail() },
 * }).createMachine({
 *   id: "lint",
 *   context: ({ input }) => input,
 *   on: { "workspace.lost": ".lost" },
 *   initial: "cutting",
 *   states: {
 *     cutting: {
 *       invoke: {
 *         src: "cut",
 *         input: ({ context }) => ({ path: lintTree(context), branch: "lint" }),
 *         onDone: [{ guard: ({ event }) => isReady(event.output), target: "lint" }, { target: "notCut" }],
 *       },
 *     },
 *     lint: {
 *       invoke: {
 *         src: "lint",
 *         input: ({ context }) => ({ file: context.file, worktree: lintTree(context) }),
 *         onDone: "done",
 *       },
 *     },
 *     done: { type: "final" },
 *     notCut: { invoke: { src: "fail", input: { reason: "the Worktree was not cut" } } },
 *     lost: { invoke: { src: "fail", input: { reason: "the Sandbox is gone" } } },
 *   },
 * });
 *
 * export const machine = workspace(body, {
 *   repos: { app: { url: "https://github.com/you/app.git" } },
 * });
 * ```
 *
 * @see docs/concepts/effects.md
 * @see docs/guides/run-a-command-or-call-a-url.md
 * @see docs/reference/decisions/0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md
 */
export const arg = <const N extends string>(name: N): Arg<N> => ({ arg: name });

/** The full path of a file of a command's `files`, for an entry of `argv` or a value of `env`.
 * `fileAt("name")` makes it. */
export type FileAt<N extends string = string> = { readonly fileAt: N };

/**
 * The full path, in the Command pod, of a file of the same command's `files`: for an entry of
 * `argv`, or a value of `env`. `command` refuses a name that is no `to` of its `files`, and it
 * refuses a file as the program (`argv[0]`): the program is one of the image.
 *
 * @param to - The `to` of an entry of `files`.
 * @returns The entry for `argv` or `env`.
 *
 * @example
 * ```ts
 * import { arg, command, fileAt, secret } from "@jr2/orchestrator";
 *
 * export const announce = command(
 *   ["gh", "release", "create", arg("tag"), "--repo", "you/app", "--notes-file", fileAt("NOTES.md")],
 *   {
 *     secrets: { GH_TOKEN: secret("github-token") },
 *     files: [{ to: "NOTES.md", from: "NOTES.md", sha256: arg("notes") }],
 *   },
 * );
 * ```
 *
 * @see docs/guides/run-a-command-or-call-a-url.md
 * @see docs/concepts/effects.md
 * @see docs/reference/decisions/0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md
 */
export const fileAt = <const N extends string>(to: N): FileAt<N> => ({ fileAt: to });

/** What an Effect's input takes: `required` keys, `optional` keys, and exactly one of `oneOf`.
 * `joins`: a key of `oneOf` that may come with the keys it names, which then do not count (a cut's
 * `handoff` with its `branch`). `handoffs`: the keys whose value is a Handoff, not a string.
 * `values`: the keys whose value is any JSON value, which an `input` schema reads (ADR-0070, ADR-0090).
 * `commits`: the keys whose value is a full commit id. */
export type InputShape = {
  readonly required: readonly string[];
  readonly optional: readonly string[];
  readonly oneOf?: readonly string[];
  readonly joins?: Readonly<Record<string, readonly string[]>>;
  readonly handoffs?: readonly string[];
  readonly values?: readonly string[];
  readonly commits?: readonly string[];
};

const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Is this value a full commit id? */
export const isCommitId = (value: unknown): value is string => typeof value === "string" && COMMIT_ID.test(value);

/** The form of a commit id, as a line for an Agent says it. */
export const COMMIT_ID_FORM = "40 or 64 characters, each 0 to 9 or a to f";

/** Does `given` hold exactly one key of the shape's `oneOf`, by its `joins`? True with no `oneOf`. */
export function oneOfHolds(shape: InputShape, given: readonly string[]): boolean {
  if (shape.oneOf === undefined) return true;
  const picked = shape.oneOf.filter((k) => given.includes(k));
  return picked.filter((k) => !picked.some((o) => shape.joins?.[o]?.includes(k))).length === 1;
}

/** One entry of a command's `files`, as plain data: a file of the Worktree, or a text of the author
 * in parts, where a secret is a name. */
export type CommandFileParts =
  | { readonly to: string; readonly from: string | Arg; readonly sha256?: string | Arg }
  | { readonly to: string; readonly text: readonly TextPart[] };

/** A `command` Effect's plain data. */
export type CommandParts = {
  readonly kind: "command";
  readonly argv: readonly (string | Arg | FileAt)[];
  /** The plain variables: each a literal, or the path of a file of `files`. */
  readonly env?: Readonly<Record<string, string | FileAt>>;
  /** The variables of `secrets`: each a secret's value, or its file's path (ADR-0067). */
  readonly secretEnv?: Readonly<Record<string, { readonly secret: string; readonly path?: true }>>;
  /** Every secret that the command names, in `secrets` or in the `text` of a file, once each, sorted:
   * what its Command pod holds (ADR-0068). */
  readonly secrets?: readonly string[];
  /** `secrets` names `secret(open)`, which the composer binds (ADR-0054): the command holds a secret
   * before the name is known, and `secretEnv` holds `OPEN_SECRET` in its place until then. */
  readonly openSecret?: true;
  readonly stdin?: string;
  /** Its input names the commit it runs against (`{ sha }`) in place of the Agent's branch tip. */
  readonly pin?: true;
  readonly files?: readonly CommandFileParts[];
  /** It starts in an empty folder of a Command pod, and its input names no Worktree. */
  readonly worktree?: false;
  /** It has an `output` schema, which reads the whole stdout. */
  readonly schema?: true;
  /** The kit's cut (`worktree()`): its `expect`, static, so that a Chart cannot change it. A command
   * with this is the kit's program, and its output is a `WorktreeOutput`. */
  readonly cut?: { readonly expect?: "new" | "existing" };
  /** It runs again after a loss: a cut by the kit's mark, and a command in a Command pod by its
   * author's, which only a command with fixed bytes takes (ADR-0067). */
  readonly idempotent?: true;
  readonly timeoutMs: number;
  /** Characters of the end of each of stdout and stderr kept in the output. The full stream goes to
   * the feed. 0 keeps neither, and nothing that the program wrote goes to the feed. */
  readonly tail: number;
};

/** What of a command decides where it runs. */
type CommandPlace = Pick<CommandParts, "secrets" | "openSecret" | "pin" | "files" | "worktree">;

/** Does this command name an Effect secret? */
const namesSecret = (parts: CommandPlace): boolean => (parts.secrets?.length ?? 0) > 0 || parts.openSecret === true;

/** Does this command run in a Command pod (ADR-0068): it names a secret, pins a commit or names files.
 * Else it runs in the Sandbox. */
export const inCommandPod = (parts: CommandPlace): boolean =>
  namesSecret(parts) || parts.pin === true || parts.files !== undefined;

/** Does this command run on a clone of one commit (ADR-0068): with `pin`, or with a secret and
 * neither `files` nor `worktree: false`? Such a one needs a Repo Slot. */
export const runsOnCommit = (parts: CommandPlace): boolean =>
  parts.pin === true || (namesSecret(parts) && parts.files === undefined && parts.worktree !== false);

/**
 * An `http` Effect's plain data (ADR-0068): what `jr2 up` and the Machine doc read — the method,
 * the fixed target (scheme, host, port), the url and headers as `text` parts (a secret is a part,
 * by name), the auth, the secret names, the input's keys, the timeout, the body bound, and whether
 * a restore may send it again.
 */
export type HttpParts = {
  readonly kind: "http";
  readonly method: HttpMethod;
  readonly target: { readonly scheme: "http" | "https"; readonly host: string; readonly port: number };
  readonly url: readonly TextPart[];
  readonly headers: Readonly<Record<string, readonly TextPart[]>>;
  readonly auth?: WireAuth;
  /** Every secret the definition names, once each, in order — what places it (ADR-0068). */
  readonly secrets: readonly string[];
  /** The auth or a header names `secret(open)`, which the composer binds (ADR-0054); they hold
   * `OPEN_SECRET` in its place until then. */
  readonly openSecret?: true;
  /** The keys of the input schema: what a pick param may fill (ADR-0067's load walk reads them). */
  readonly inputKeys: readonly string[];
  readonly timeoutMs: number;
  /** The author's bound on the body. Absent: the place of the Effect sets it (`maxBodyOf`). */
  readonly maxBody?: number;
  /** Marked by the author, or implied by `reads`: a restore that cannot find the Effect sends it again. */
  readonly idempotent: boolean;
  /** The author's statement that this `POST` changes nothing (ADR-0067, ADR-0090). */
  readonly reads?: true;
  /** The definition has an `output` schema: a good answer has `value` and no body. */
  readonly output?: true;
  /** The body is a Worktree file (`body: file(...)`, ADR-0067): the Effect runs in the Sandbox
   * Effector of the Workspace whose body invokes it. The input's `worktree` holds the file. Absent: a json, text or no body, in
   * the Instance Effector. */
  readonly file?: { readonly contentType?: string };
};

/**
 * A `push` Effect's plain data (ADR-0067, ADR-0075): a cut Worktree's branch to its Repo Slot's
 * Binding. `sign`, `squash`, `force` are the author's; `pin` says the Effect's input names the
 * commit (an approved one) instead of the branch's tip.
 */
export type PushParts = {
  readonly kind: "push";
  readonly slot?: string;
  readonly pin: boolean;
  readonly sign: boolean;
  readonly squash: boolean;
  readonly force: boolean;
  readonly timeoutMs: number;
  /** A push names no secret: its credential is the `git.credentials` entry its Binding matches. */
  readonly secrets: readonly string[];
  readonly inputKeys: readonly string[];
};

/** A `dispatch` Effect's target: another Orchestrator's origin and the secret that holds its
 * Instance token, by name (ADR-0071). */
export type DispatchTarget = { readonly url: string; readonly token: string };

/**
 * A `dispatch` Effect's plain data (ADR-0071): the Workflow it starts a run of, as `jr2 run` names
 * it (`review`, or `<wrapper>/<name>` for a named Chart), whether it waits for that run to end, the
 * bound on the start (or the wait), and the target. No target: it runs in the Orchestrator's own
 * process, through the run host, with no wire and no token. A target: it runs in the Instance
 * Effector, which holds the token as an Effect secret.
 */
export type DispatchParts = {
  readonly kind: "dispatch";
  readonly workflow: string;
  readonly wait: boolean;
  readonly timeoutMs: number;
  readonly target?: DispatchTarget;
  /** The keys of the slot's input schema: what a pick param may fill. Undefined with no schema:
   * the callee's door alone checks the body, so the load walk reads everything (ADR-0071). */
  readonly inputKeys: readonly string[] | undefined;
  /** `[target.token]`, or none in-process: what places the token (ADR-0068). */
  readonly secrets: readonly string[];
  /** Always false: a target's token is never `secret(open)` — the whole target is the Open part
   * (ADR-0071). */
  readonly openSecret: boolean;
};

/** What an `mcp` Effect asks of its server (ADR-0079): call a tool, read a resource, or get a
 * prompt. */
export type McpOp = "call" | "read" | "prompt";

/**
 * An `mcp` Effect's plain data (ADR-0067, ADR-0079): what `jr2 up` and the Machine doc read — the
 * operation, the server by its name in the `mcp` block of `jr2.config.ts`, the tool (a call), the
 * resource's uri (a read) or the prompt's name (a prompt), the input's keys, the author's timeout,
 * the bound on the output, and whether a restore may send it again. The server's url and secret
 * are the config's, never a part: `jr2 up` reads them from there, and the Instance Effector holds
 * them in its `effector.json` and its secrets.
 */
export type McpParts = {
  readonly kind: "mcp";
  readonly op: McpOp;
  readonly server: string;
  /** `mcp.call`'s tool. */
  readonly tool?: string;
  /** `mcp.read`'s resource uri. */
  readonly uri?: string;
  /** `mcp.prompt`'s prompt name. */
  readonly prompt?: string;
  /** The keys of the input schema: what a pick param may fill (ADR-0067's load walk reads them). */
  readonly inputKeys: readonly string[];
  /** The author's timeout, in milliseconds. Absent: the server's `timeout` in `jr2.config.ts`. */
  readonly timeoutMs?: number;
  /** The most bytes of `text`, and of `structured` as JSON, in the output. Absent: the place of the
   * Effect sets it (`maxBodyOf`). */
  readonly maxBody?: number;
  /** Marked by the author, or implied by `reads`: a restore that cannot find the Effect sends it
   * again. The server's `idempotentHint` is not read (ADR-0079). */
  readonly idempotent: boolean;
  /** The author's statement that this `call` changes nothing (ADR-0067, ADR-0090). */
  readonly reads?: true;
  /** The definition has an `output` schema: a good answer has `value`, and no text and no
   * structured value. */
  readonly output?: true;
  /** Always empty: an `mcp` Effect names no secret of its own. Its server's secret is placed in
   * the Instance Effector by `jr2 up`, from the config (ADR-0079). */
  readonly secrets: readonly string[];
  /** Never: the server, not a `secret(open)`, is what a package leaves Open (ADR-0054). */
  readonly openSecret?: never;
};

/** An `mcp` Effect whose server or tool a package left Open (ADR-0054, ADR-0079): the sentinel in
 * that place, until the composer binds it with `customize()`. */
export type OpenMcpParts = Omit<McpParts, "server" | "tool"> & {
  readonly server: string | typeof open;
  readonly tool?: string | typeof open;
};

/**
 * An Effect whose url or argv a package left Open (ADR-0054): the same parts with the sentinel in
 * that one place. The kind, the placement, the timeout and the secrets the other parts name are
 * fixed; the Open part — and an Open secret beside it (`openSecret`) — is the composer's to bind,
 * once, with `customize()` (open-effect.ts).
 */
export type OpenCommandParts = Omit<CommandParts, "argv"> & { readonly argv: typeof open };
export type OpenHttpParts = Omit<HttpParts, "url" | "target"> & {
  readonly url: typeof open;
  readonly target: typeof open;
};

/** A `dispatch` whose target a package left Open (ADR-0071): the composer binds the url and the
 * token together, once. */
export type OpenDispatchParts = Omit<DispatchParts, "target"> & { readonly target: typeof open };

/** Every kind's parts, bound or with an Open part. */
export type EffectParts =
  | CommandParts
  | HttpParts
  | PushParts
  | OpenCommandParts
  | OpenHttpParts
  | DispatchParts
  | OpenDispatchParts
  | McpParts
  | OpenMcpParts
  | ScriptParts
  | QueryParts;

/** The kinds, as their parts name them. */
export const EFFECT_KINDS: ReadonlySet<string> = new Set([
  "command",
  "http",
  "push",
  "dispatch",
  "mcp",
  "script",
  "query",
]);

/**
 * Where an Effect runs, derived from its kind and what it names, never authored (ADR-0067,
 * ADR-0068): a `command` with no secret, no `pin` and no `files` in the Sandbox of its Workspace; an
 * `http` Effect with no Worktree file in the Instance Effector; an `http` whose body is a Worktree
 * file and a `push` in the Effector of its Workspace's Custodian, and each other `command` in a
 * Command pod that this Effector drives; a
 * `dispatch` with no target in the Orchestrator's own process, and one with a target (an Open one
 * included: it has one once bound) in the Instance Effector (ADR-0071); an `mcp` Effect in the
 * Instance Effector, which calls remote servers only (ADR-0079); the function of a Script in a script pod, and that of a
 * Query in a query pod (ADR-0090), where the Effects in `uses` of a Query are in the Instance Effector.
 */
export type Placement = "harness" | "instance" | "sandbox" | "orchestrator" | "script-pod" | "query-pod";
export function placementOf(parts: EffectParts): Placement {
  switch (parts.kind) {
    case "dispatch":
      return parts.target === undefined ? "orchestrator" : "instance";
    case "http":
      return parts.file ? "sandbox" : "instance";
    case "push":
      return "sandbox";
    case "mcp":
      return "instance";
    case "command":
      return inCommandPod(parts) ? "sandbox" : "harness";
    case "script":
      return "script-pod";
    case "query":
      return "query-pod";
  }
}

/** The brand an Effect slot carries, as `definition` marks an Agent slot (ADR-0049). */
export type EffectSlot = { readonly effect: EffectParts };

/** Is this actor logic an Effect slot? A duck test on the brand, like `isAgent`. */
export function isEffect(logic: unknown): logic is EffectSlot {
  if (typeof logic !== "object" || logic === null) return false;
  const effect = (logic as { effect?: { kind?: unknown } }).effect;
  return (
    typeof effect === "object" && effect !== null && typeof effect.kind === "string" && EFFECT_KINDS.has(effect.kind)
  );
}

/** argv as text a reader can print: an argv slot reads `<name>`, a file of `files` reads
 * `<file name>`, and an Open argv reads `<open>`. */
export function argvText(argv: readonly (string | Arg | FileAt)[] | typeof open): string[] {
  if (argv === open) return ["<open>"];
  return argv.map((a) => (typeof a === "string" ? a : "fileAt" in a ? `<file ${a.fileAt}>` : `<${a.arg}>`));
}

/** An http Effect's target as text: `scheme://host` with the port when it is not the scheme's; an
 * Open url reads `<open>`. */
export function targetText(parts: { readonly target: HttpParts["target"] | typeof open }): string {
  if (parts.target === open) return "<open>";
  const { scheme, host, port } = parts.target;
  const standard = (scheme === "https" && port === 443) || (scheme === "http" && port === 80);
  return `${scheme}://${host.includes(":") ? `[${host}]` : host}${standard ? "" : `:${port}`}`;
}

/** The keys an Effect's input has, read off its parts: a command's argv slot names, those of its
 * `files`, and `sha` with `pin`; an http Effect's input schema keys; a push's `sha` and `message`; a dispatch's input
 * schema keys. Undefined for an Open argv: its slots are the composer's, unknown until
 * `customize()` binds it (ADR-0054); and for a dispatch with no input schema: the callee's door is
 * the only check, so nothing here says what it reads (ADR-0071). */
export function inputKeysOf(parts: EffectParts): string[] | undefined {
  const shape = inputShapeOf(parts);
  return shape && [...shape.required, ...shape.optional, ...(shape.oneOf ?? [])];
}

/** The shape of a cut's input. */
const CUT_SHAPE: InputShape = {
  required: ["path"],
  optional: ["from"],
  oneOf: ["branch", "detach", "handoff"],
  joins: { handoff: ["branch"] },
  handoffs: ["handoff"],
};

/** The keys that the `input` schema of a Script or of a Query reads. */
function schemaShape({ inputKeys, optionalKeys = [] }: ScriptParts | QueryParts) {
  const required = inputKeys.filter((key) => !optionalKeys.includes(key));
  return { required, optional: [...optionalKeys], values: [...inputKeys] };
}

/** An Effect's input as a Chart's door and its start hold a Chart to it. Undefined where
 * {@link inputKeysOf} is. `worktree` is optional for a key the Workspace decides: the door makes it
 * required when it knows that the Workspace has Repo Slots, and a start refuses it then. */
export function inputShapeOf(parts: EffectParts): InputShape | undefined {
  if (parts.kind === "dispatch") {
    return parts.inputKeys === undefined ? undefined : { required: [...parts.inputKeys], optional: [] };
  }
  if (parts.kind === "script") {
    // A pinned Script takes its commit from a Worktree, so it names one in each Workspace.
    const { required, optional, values } = schemaShape(parts);
    return parts.pin
      ? { required: [...required, "sha", "worktree"], optional, values, commits: ["sha"] }
      : { required, optional: [...optional, "worktree"], values };
  }
  if (parts.kind === "query") return schemaShape(parts);
  if (parts.kind === "push" || parts.kind === "mcp") return { required: [...parts.inputKeys], optional: [] };
  if (parts.kind === "http") {
    return { required: [...parts.inputKeys], optional: parts.file ? ["worktree"] : [] };
  }
  if (parts.cut) return CUT_SHAPE;
  if (parts.argv === open) return undefined;
  const slots = [...parts.argv, ...(parts.files ?? []).flatMap((f) => ("from" in f ? [f.from, f.sha256] : []))];
  const named = slots.flatMap((v) => (typeof v === "object" && "arg" in v ? [v.arg] : []));
  const required = [...new Set([...named, ...(parts.pin ? ["sha"] : [])])];
  if (parts.worktree === false) return { required, optional: [] };
  // A command that runs on a commit takes it from a Worktree, so it names one in each Workspace.
  return runsOnCommit(parts)
    ? { required: [...required, "worktree"], optional: [] }
    : { required, optional: ["worktree"] };
}

// --- Output -------------------------------------------------------------------------------------

/** The output `{ outcome: "unknown", reason }`: the Effect may have acted, and jr2 cannot tell.
 * For example, the Harness lost the exec, or its state exited while it ran. Route on it. jr2 does
 * not run the Effect again. */
export type Unknown = { outcome: "unknown"; reason: string };

/** The outcome of an Effect whose `output` schema refused the answer, or whose answer was cut before
 * the parse (ADR-0067). The Effect ran: for a write, the write went out. */
export const INVALID = "invalid";

/** A value of `outcome` that this kit does not give. It stands in the union so that no author can
 * write an exhaustive check, so that a later outcome is no break: route on what you know, and give
 * the rest a last arm. */
export type LaterOutcome = { outcome: "(a later outcome)"; reason?: string };

/** The `T` of an output, for an `output` schema or none.
 *
 * @internal */
export type SchemaValue<O> = O extends z.ZodType ? z.output<O> : never;

declare const onlyReads: unique symbol;
/** The TYPE half of the rule of `uses` (ADR-0090): the slot logic of an `http` or an `mcp` that only reads has this mark.
 * Phantom. `query()` checks the parts at load.
 *
 * @internal */
export type OnlyReads = { readonly [onlyReads]: true };

// `dirty` is a credentialed command's alone (ADR-0067): it runs in a Command pod against the
// pinned commit, never the live Worktree.
/** The fields that each output of a `command` has, when jr2 knows how the command ended. */
type CommandRan = {
  /** The end of what the program wrote on its stderr, at most `tail` characters. A command that could
   * not start (`exited` 127) has the reason here, also with `tail: 0`: the reason is the word of jr2
   * and not of the program. */
  stderr: string;
  /** The sha256 of each `from` file of `files`, as jr2 carried it. */
  files?: readonly { to: string; sha256: string }[];
  /** The Worktree held edits that the command did not see. */
  dirty?: boolean;
};

/**
 * The output of a `command` Effect: what the `onDone` of its state gets as `event.output`. Every
 * outcome is output. A failed program is output too. Route on `outcome`:
 *
 * - `exited`: the program ended. `code` is its exit code, and `ok` is true for code 0. A command that
 *   could not start is `exited` with code 127, and `stderr` has the reason: no such program, a
 *   Worktree that is not there, or a file of `files` whose sha256 is not the expected one.
 * - `timeout`: the command ran past its `timeout`, and jr2 killed it.
 * - `killed`: a signal ended it. `signal` names the signal.
 * - `unknown`: jr2 cannot tell what the command did, for example because the Harness restarted
 *   while it ran. `reason` tells why. jr2 does not run it again, unless it is marked `idempotent`.
 *
 * `stdout` and `stderr` are the end of what the command wrote on each, at most the `tail` option of
 * `command` in characters. A command with an `output` schema gives {@link ParsedCommandOutput}
 * instead. `files` has the sha256 of each `from` file that a command in a Command pod got. `dirty` is
 * `true` when a command ran against a commit, and the Worktree held changes that it did not see.
 *
 * The union is open ({@link LaterOutcome}): give the rest a last arm with no guard.
 *
 * @example
 * ```ts
 * import {
 *   command,
 *   fail,
 *   isReady,
 *   jr2Setup,
 *   passed,
 *   workspace,
 *   worktree,
 *   type Workspaced,
 * } from "@jr2/orchestrator";
 *
 * type Input = Workspaced<{}, "app">;
 *
 * const testTree = (context: Input) => `${context.workspace.repos.app}/test` as const;
 *
 * const body = jr2Setup({
 *   types: {} as { context: Input; input: Input },
 *   actors: { cut: worktree(), tests: command(["npm", "test"], { timeout: "15m" }), fail: fail() },
 * }).createMachine({
 *   id: "tests",
 *   context: ({ input }) => input,
 *   on: { "workspace.lost": ".lost" },
 *   initial: "cutting",
 *   states: {
 *     cutting: {
 *       invoke: {
 *         src: "cut",
 *         input: ({ context }) => ({ path: testTree(context), branch: "tests" }),
 *         onDone: [{ guard: ({ event }) => isReady(event.output), target: "testing" }, { target: "notCut" }],
 *       },
 *     },
 *     testing: {
 *       invoke: {
 *         src: "tests",
 *         input: ({ context }) => ({ worktree: testTree(context) }),
 *         onDone: [
 *           { guard: ({ event }) => passed(event.output), target: "green" },
 *           { target: "red" },
 *         ],
 *       },
 *     },
 *     green: { type: "final" },
 *     // Not a final state: a final state means `done`, and the run ends `failed` here.
 *     red: { invoke: { src: "fail", input: { reason: "npm test did not pass" } } },
 *     notCut: { invoke: { src: "fail", input: { reason: "the Worktree was not cut" } } },
 *     lost: { invoke: { src: "fail", input: { reason: "the Sandbox is gone" } } },
 *   },
 * });
 *
 * export const machine = workspace(body, {
 *   repos: { app: { url: "https://github.com/you/app.git" } },
 * });
 * ```
 *
 * @see docs/concepts/effects.md
 * @see docs/guides/run-a-command-or-call-a-url.md
 * @see docs/reference/decisions/0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md
 */
export type CommandOutput = ({ outcome: "exited"; ok: true; code: 0; stdout: string } & CommandRan) | CommandNoValue;

/** The outputs of a `command` that never have a `value`: a failed program, `unknown` and a later outcome. They are the
 * same with an `output` schema and with none. */
type CommandNoValue =
  | ({ outcome: "exited"; ok: false; code: number; stdout: string } & CommandRan)
  | ({ outcome: "timeout"; ok: false; stdout: string } & CommandRan)
  | ({ outcome: "killed"; ok: false; signal: string; stdout: string } & CommandRan)
  | Unknown
  | LaterOutcome;

/**
 * The output of a `command` Effect with an `output` schema. `T` is the type that the schema gives. Two
 * things are different from {@link CommandOutput}:
 *
 * - `exited` with `ok: true` has `value`, the parsed `stdout`, in place of `stdout`.
 * - `invalid`: the program ended with code 0, and the schema refused its `stdout`, or `stdout` was
 *   longer than 1 MiB. `reason` tells why, and `stdout` has the end of the text. The command ran: jr2
 *   does not run it again.
 *
 * @example
 * ```ts
 * import { command, type ParsedCommandOutput } from "@jr2/orchestrator";
 * import { z } from "zod";
 *
 * const Audit = z.object({ high: z.number() });
 * export const audit = command(["./audit.sh"], { output: Audit });
 *
 * export const clean = (output: ParsedCommandOutput<z.infer<typeof Audit>>): boolean =>
 *   output.outcome === "exited" && output.ok && output.value.high === 0;
 * ```
 *
 * @see docs/concepts/effects.md
 */
export type ParsedCommandOutput<T> =
  | ({ outcome: "exited"; ok: true; code: 0; value: T } & CommandRan)
  | ({ outcome: typeof INVALID; ok: true; code: 0; reason: string; stdout: string } & CommandRan)
  | CommandNoValue;

/** The output of a command whose schema is not known here: with none, or with one.
 *
 * @internal */
export type AnyCommandOutput = CommandOutput | ParsedCommandOutput<unknown>;

// Reach is output, as an http Effect's is (ADR-0067): a body a model wrote can be fixed through
// the Chain, so a refusal is output too.
/**
 * The output of a `dispatch` Effect. Route on `outcome`:
 *
 * - `started`: the Orchestrator accepted the new run. `run` is its id.
 * - `settled`: with `wait`, the new run ended. `status` is `done`, `failed`, `error`, `cancelled`,
 *   `lost` or `drifted`, and `output` is the output of its Machine. For `failed`, `output` is the
 *   Failure, `{ reason, detail? }`. `status` is `live` when the timeout came first, and the run
 *   continues.
 * - `refused`: the Orchestrator started no run. `status` is the HTTP status: 400 for an input that
 *   the Workflow does not take, 404 for a Workflow that it does not have, 409 for a named Chart that
 *   cannot run now, 422 for a Chart that it refuses. `report` holds the lines of the refusal.
 * - `unreachable`: the Orchestrator of the target did not answer. No run started.
 * - `unknown`: jr2 cannot tell if a run started.
 *
 * The union is open ({@link LaterOutcome}): give the rest a last arm with no guard.
 *
 * @see docs/concepts/effects.md
 */
export type DispatchOutput =
  | { outcome: "started"; run: string }
  | {
      outcome: "settled";
      run: string;
      status: "done" | "failed" | "error" | "cancelled" | "lost" | "drifted" | "live";
      output?: unknown;
    }
  | { outcome: "refused"; status: number; report: string[] }
  | { outcome: "unreachable"; reason: string }
  | Unknown
  | LaterOutcome;

// --- The ledger row (persisted in the run's blob, ADR-0007) --------------------------------------

/** One program that a Script started (ADR-0090), as the status of the run shows it. The output of the Script has no list of
 * its programs. */
export type ScriptProgram = {
  /** The number of its request in the run of the function. */
  n: number;
  /** The program (the first entry of its argv), bounded. */
  program: string;
  /** Its command line, as a person writes it in a shell, on one line, bounded. Its `env` and its `stdin` are nowhere in the
   * record. Absent: a row of an older jr2. */
  line?: string;
  /** How it ended. `timeout`: its own timeout. `killed`: a signal ended it. `not-started`: it is not found, or its folder is
   * not there. `unknown`: jr2 cannot tell. Absent: it runs, or, when the Script ended, jr2 ended it with the Script. */
  outcome?: "exited" | "timeout" | "killed" | "not-started" | "unknown";
  /** The exit code, of `exited`. */
  code?: number;
  /** The signal, of `killed`. */
  signal?: string;
};

/** The programs of one Script: which run of its function they are of (the newest run that started one), how many that run
 * started, and the newest {@link SCRIPT_PROGRAMS_KEPT} of them, oldest first. */
export type ScriptPrograms = { run: number; started: number; list: ScriptProgram[] };

/** How many programs of one Script a row keeps. */
export const SCRIPT_PROGRAMS_KEPT = 20;
/** How many ended Scripts of a run keep the list of their programs: a Script in a loop has a row for each pass. */
const SCRIPTS_WITH_PROGRAMS = 20;

/** Where the programs of an aborted Effect are, so that a restored run can end them (program-ends.ts). `sandbox`: at the
 * Harness of `placement`. `exec`: the id of its calls there, or of the one exec of a `cut`. `object`: of a Script, the
 * Function object of the script pod that its function runs in, which stays for the next Scripts. `command-pod`: in the Command
 * pod of the Effect, whose Effector is that of `sandbox`. `script`: the id of the run of a pinned Script; absent: a
 * command, which has the id of the Effect. */
export type ProgramsLeft =
  | { in: "sandbox"; endpoint: string; placement: string; exec: string; cut?: true; object?: string }
  | { in: "command-pod"; sandbox: string; script?: string };

/** The run of a function whose end the handler has not done yet: its id in the pod, and what the handler kept. */
export type FunctionEnds = { function: string; kept?: Record<string, unknown> };

/** What the row of a Script or of a Query keeps for the status of the run, also after its end (ADR-0090). */
export type FunctionSpent = {
  /** The Machine that invokes the function, by its actor path below the root of the run, joined by `/`. `""`: the root. */
  child?: string;
  /** How many runs of the function jr2 asked a pod for, from 1. Absent: none. */
  runs?: number;
  /** Of a Script. Absent: it started no program. */
  programs?: ScriptPrograms;
  /** How many programs or calls it started in all its runs, for its span (ADR-0087). Absent: none. A Query makes a call with
   * no write of the row, so a restart of the Orchestrator can lose some of its calls from this count. */
  parts?: number;
};

/**
 * One Effect's row. `intent` names where the call went — the Harness's URL and the placement whose
 * key reaches it — so a restore re-attaches without the Workspace's handles. `settled` keeps the
 * output: a restore whose transition was not saved delivers it; once that transition is saved, the
 * output less its tail is the record of what ran (`dropSavedTails`). `aborted`: its state exited
 * while it ran. A row replaces the one before it; that of an Effect of a state is never dropped. `look`: the Effect is a
 * read of the look of the Gate at this place, so jr2 can drop its row (ADR-0067). `child`: the Machine that invokes the
 * Effect, by its actor path below the root of the run, joined by `/`, for the status of the run. Absent: the root. The host
 * keeps it from the row before.
 */
export type EffectRow = RowByState & { look?: string; child?: string };

type RowByState =
  /** A cut at a Handoff keeps what the ledger check found (ADR-0080): a restore asks the same
   * source, and the transport reads it here. */
  | {
      state: "intent";
      kind: "command";
      slot: string;
      endpoint: string;
      placement: string;
      handoff?: HandoffSource;
      at: string;
    }
  /** An http Effect's intent names its placement and no replica (ADR-0068): a restore asks every
   * replica. `idempotent` is the author's mark, which the restore rule reads. */
  | { state: "intent"; kind: "http" | "mcp"; slot: string; placement: "instance"; idempotent: boolean; at: string }
  /** An Effect of the Workspace's Effector (ADR-0067): its Sandbox, and — for a push or a command that
   * runs on a commit — that commit, written once the start's answer names it. A restore re-attaches by
   * id, or sends a push again with only that commit, and sends a command or an http with a Worktree
   * file body again only when it is marked idempotent. */
  | {
      state: "intent";
      kind: "http" | "push" | "command";
      slot: string;
      placement: "sandbox";
      sandbox: string;
      idempotent: boolean;
      pinned?: string;
      at: string;
    }
  /** A dispatch's intent (ADR-0071): where it runs, and — once the start's answer names it — the
   * run it started. A dispatch is idempotent by construction: its ledger id rides every start as
   * the door's key, so a restore sends it again and gets the same run. */
  | {
      state: "intent";
      kind: "dispatch";
      slot: string;
      placement: "orchestrator" | "instance";
      idempotent: true;
      wait: boolean;
      run?: string;
      at: string;
    }
  /** The intent of a Script or of a Query (ADR-0090), written before jr2 asks for its first pod and again with each new
   * `place`. `place`: where the function is and what it used: the Function object, which of its runs, the part of the
   * timeout that the runs before used, and when this run started. The id of the function in the pod is that of the Effect,
   * and for a later run `<id>.<run>`. A restore goes on with the function at its place and starts no second one; with no
   * place, nothing was sent, and the function starts. `workspace`: for a Script, the Workspace that it is in. `kept`: what
   * the handler of the function keeps for itself. `defect`: the message of the defect for which the state takes `onError`.
   * The function runs no more, and a restore gives the same defect. `child` and `programs` are for the status of the run; the
   * count of the runs is that of `place`. */
  | ({
      state: "intent";
      kind: "script" | "query";
      slot: string;
      place?: FunctionPlace;
      workspace?: FunctionWorkspace;
      kept?: Record<string, unknown>;
      defect?: string;
      at: string;
    } & Omit<FunctionSpent, "runs">)
  /** `sandbox`, `repo` and `branch`: the Workspace, the Repo Slot and the branch an Effect of the
   * Workspace's Effector ran on — every later push of its own (slot, branch) sends its pair, and the
   * newest push's unfinished sync runs again in `worktree`. `cut`: a `worktree()` that settled
   * `ready`: its path, branch and head as fields, because a settled row drops its tail. A push, a
   * command in a Command pod and a file body read their branch here, and a cut at a Handoff its head
   * (ADR-0080). A Script and a Query keep what they used ({@link FunctionSpent}). `ends`: it has its outcome, and jr2 has not
   * ended its programs yet. */
  | ({
      state: "settled";
      kind: EffectParts["kind"];
      slot: string;
      sandbox?: string;
      repo?: string;
      /** A push's Repo: its Repo Slot's Binding url (ADR-0051), so that a push of another
       * Workspace of the run is found by the Repo's identity. */
      url?: string;
      branch?: string;
      cut?: { path: string; branch: string | null; head?: string; expect?: "new" };
      ends?: FunctionEnds;
      output: unknown;
      at: string;
    } & FunctionSpent)
  /** `run`: for a dispatch, the run it started, kept past the abort — the callee runs on, and the
   * caller's row still names it (ADR-0071). `left`: of a command and of a Script, where its programs are, until their end
   * is done. */
  | ({
      state: "aborted";
      kind: EffectParts["kind"];
      slot: string;
      run?: string;
      left?: ProgramsLeft;
      at: string;
    } & FunctionSpent);

/** The programs that `rows` leaves: what a restore reads before it starts the run. */
export const programsLeftIn = (rows: Readonly<Record<string, EffectRow>>): Array<[string, ProgramsLeft]> =>
  Object.entries(rows).flatMap(([id, row]) =>
    row.state === "aborted" && row.left !== undefined ? [[id, row.left] as [string, ProgramsLeft]] : [],
  );

/** The halves of the ledger that a run's binding has. */
type Ledger = {
  effectRows?: () => Readonly<Record<string, EffectRow>>;
  effectRow?: (effect: string) => EffectRow | undefined;
  recordEffect?: (effect: string, row: EffectRow, save?: "now" | "with-transition") => unknown;
};

/** Write that the end of the programs is done, or that jr2 gave it up. A row that something else replaced stays. */
export function programsGone(binding: Ledger | undefined, effect: string): void {
  const row = binding?.effectRow?.(effect);
  if (row?.state !== "aborted" || row.left === undefined) return;
  const { left: _left, ...rest } = row;
  binding?.recordEffect?.(effect, rest, "with-transition");
}

/** jr2 deleted this Sandbox: the programs that the aborted Effects left in it, or in a Command pod of its Workspace, went
 * with it. */
export function programsGoneWith(binding: Ledger | undefined, sandbox: string): void {
  for (const [effect, left] of programsLeftIn(binding?.effectRows?.() ?? {})) {
    if ((left.in === "sandbox" ? left.placement : left.sandbox) === sandbox) programsGone(binding, effect);
  }
}

/** What the row of a Script or of a Query says that the function used, for the row that replaces it. */
export function functionSpent(row: EffectRow | undefined): FunctionSpent {
  if (row === undefined || (row.kind !== "script" && row.kind !== "query")) return {};
  const runs = row.state === "intent" ? ("place" in row ? row.place?.run : undefined) : row.runs;
  const { child, programs, parts } = row as FunctionSpent;
  return {
    ...(child !== undefined ? { child } : {}),
    ...(runs !== undefined ? { runs } : {}),
    ...(programs !== undefined ? { programs } : {}),
    ...(parts !== undefined ? { parts } : {}),
  };
}

/** Drop, in place, the list of the programs of each ended Script but the newest ones. Their count stays. */
function dropOldPrograms(effects: Record<string, EffectRow>): void {
  const ended = Object.entries(effects).flatMap(([id, row]) =>
    row.state !== "intent" && row.programs !== undefined ? [{ id, row, programs: row.programs }] : [],
  );
  ended.sort((a, b) => (a.row.at < b.row.at ? 1 : a.row.at > b.row.at ? -1 : 0));
  for (const { id, row, programs } of ended.slice(SCRIPTS_WITH_PROGRAMS)) {
    if (programs.list.length > 0) effects[id] = { ...row, programs: { ...programs, list: [] } };
  }
}

/**
 * Retention (ADR-0067): drop, in place, the output tail of every settled row once a save on disk
 * carries the transition its output drove — `persisted` is the snapshot that save held, and it no
 * longer holds the Effect running (its transition, or with no `onDone` the child done in place). A
 * restore reads a settled row's output only for an Effect its saved snapshot holds running, so
 * nothing reads the tail after that save; the full stream went to the feed, but not with `tail: 0`. An http
 * response's body and headers are its tail: the settled marker on the feed carries them whole. The `value` of each
 * kind goes by the same rule. The row keeps its
 * id, kind and outcome — a command's exit code, signal or reason; a response's status, content type
 * and size — for the run's life: the record of what ran. So an Effect in a loop grows the blob by
 * one short row per pass, never by its tails or its values.
 */
export function dropSavedTails(effects: Record<string, EffectRow>, persisted: unknown): void {
  const running = new Set<string>();
  const walk = (snapshot: unknown): void => {
    const children = (snapshot as { children?: Record<string, { snapshot?: unknown } | undefined> } | null)?.children;
    if (!children || typeof children !== "object") return;
    for (const child of Object.values(children)) {
      const { effectId, status } = (child?.snapshot ?? {}) as { effectId?: unknown; status?: unknown };
      if (typeof effectId === "string" && status === "active") running.add(effectId);
      walk(child?.snapshot);
    }
  };
  walk(persisted);
  dropOldPrograms(effects);
  const newest = newestPushesOf(effects);
  for (const [id, row] of Object.entries(effects)) {
    if (row.state !== "settled" || running.has(id)) continue;
    const output = row.output as Record<string, unknown> | null;
    if (typeof output !== "object" || output === null) continue;
    // A command's streams; an http response's body and headers. What stays is short: the outcome, and
    // a response's status, content type and size.
    const long = tailsOf(row.kind, output, newest.has(id)).filter((field) => field in output);
    if (long.length === 0) continue;
    const outcome = Object.fromEntries(Object.entries(output).filter(([field]) => !long.includes(field)));
    effects[id] = { ...row, output: outcome };
  }
}

/** The fields of a settled output that `dropSavedTails` drops, by kind. */
const TAILS: Record<EffectRow["kind"], readonly string[]> = {
  command: ["stdout", "stderr"],
  http: ["body", "headers"],
  // A push row keeps its pair whole (`published`, `source`, `squashed`) and its sync's answer:
  // every later push of its Repo Slot sends the pair (`pushPairsOf`), and the newest push's sync
  // runs again when it did not finish. The sync's bundle and git's words are its tail.
  push: ["bundle", "detail"],
  // A dispatch's tail is the callee's output, which `GET /runs/<id>` serves for as long as the run
  // is kept, and a refusal's report, which can carry the callee door's whole schema: the feed's
  // settled marker carries both whole. The row keeps the outcome, the run id, its status and the
  // door's HTTP status (ADR-0071).
  dispatch: ["output", "report"],
  // An mcp answer's text and its structured value: the feed's settled marker carries both whole.
  // The row keeps the outcome, `isError` and `truncated` (ADR-0079).
  mcp: ["text", "structured"],
  // The value alone, which each kind drops. The row keeps the outcome, a `message` and a `reason`.
  script: [],
  query: [],
};

/** A kind's tail for one output, and the `value` that an `output` schema gave (ADR-0067). The NEWEST push of its Repo Slot whose sync did not finish (`busy`,
 * `not-synced`) keeps its bundle: the sync that runs again before the next push of that slot moves
 * the branch from it, and the Agent's store may not hold the published commits without it. Once a
 * sync finished, or once a newer push of the slot published, the bundle goes: only the newest
 * push's sync runs again (`lastPushOf`), so an older bundle has no reader. */
function tailsOf(kind: EffectRow["kind"], output: Record<string, unknown>, newest: boolean): readonly string[] {
  if (kind === "push" && newest && (output.sync === "busy" || output.sync === "not-synced")) return ["detail"];
  return [...TAILS[kind], "value"];
}

/** A settled push row that published: its pair, and its sync's answer and bundle when it has them.
 */
export type PushedRow = { published: string; source: string; sync?: SyncAnswer["sync"]; bundle?: string } & Record<
  string,
  unknown
>;

/** The ledger's last push of a (slot, branch) of a Workspace that published: its row, by `at`, never
 * this Effect's (`self`). Each (slot, branch) has its own pairs: one branch on one remote. */
export function lastPushOf(
  rows: Readonly<Record<string, EffectRow>>,
  sandbox: string,
  repo: string,
  branch: string,
  self?: string,
): { rowId: string; row: Extract<EffectRow, { state: "settled" }>; output: PushedRow } | undefined {
  let best: { rowId: string; row: Extract<EffectRow, { state: "settled" }>; output: PushedRow } | undefined;
  for (const [rowId, row] of Object.entries(rows)) {
    if (rowId === self || row.state !== "settled" || row.kind !== "push") continue;
    if (row.sandbox !== sandbox || row.repo !== repo || row.branch !== branch) continue;
    const output = row.output as Partial<PushedRow> & { outcome?: unknown };
    if (output?.outcome !== "pushed" || typeof output.published !== "string" || typeof output.source !== "string") {
      continue;
    }
    if (best === undefined || row.at > best.row.at) best = { rowId, row, output: output as PushedRow };
  }
  return best;
}

/**
 * Whether a push of this run published `branch` of this Repo already (ADR-0075): a settled push
 * row that published, never this Effect's (`self`), whose Binding url is the same Repo (one
 * identity, ADR-0051), from any Workspace of the run. The first push of the run to the branch of a
 * cut with `expect: "new"` asks for a branch that the remote does not hold; a later one does not,
 * also when a nested Workspace or the Workspace around it made the first. The caller asks only when
 * `lastPushOf` found no push of its own Workspace's Repo Slot, so a row of that slot never decides
 * here. A row with no url names no Repo, and matches nothing.
 */
export function publishedInRun(
  rows: Readonly<Record<string, EffectRow>>,
  push: { url: string | undefined; branch: string },
  self?: string,
): boolean {
  const key = (url: string | undefined): string | undefined => {
    if (url === undefined) return undefined;
    try {
      return repoKey(url);
    } catch {
      return undefined;
    }
  };
  const mine = key(push.url);
  if (mine === undefined) return false;
  return Object.entries(rows).some(([rowId, row]) => {
    if (rowId === self || row.state !== "settled" || row.kind !== "push" || row.branch !== push.branch) return false;
    if ((row.output as { outcome?: unknown } | undefined)?.outcome !== "pushed") return false;
    return key(row.url) === mine;
  });
}

/** Every pair the ledger holds for a (slot, branch) of a Workspace (ADR-0067): each settled push row
 * that published, oldest first by `at`, never this Effect's (`self`) — its published commit, its
 * source, and its own `squashed`. What a push start carries, so the Effector sees every push's pair. */
export function pushPairsOf(
  rows: Readonly<Record<string, EffectRow>>,
  sandbox: string,
  repo: string,
  branch: string,
  self?: string,
): Array<{ published: string; source: string; squashed?: "signed" | "unsigned" }> {
  const found: Array<{ at: string; pair: { published: string; source: string; squashed?: "signed" | "unsigned" } }> =
    [];
  for (const [rowId, row] of Object.entries(rows)) {
    if (rowId === self || row.state !== "settled" || row.kind !== "push") continue;
    if (row.sandbox !== sandbox || row.repo !== repo || row.branch !== branch) continue;
    const output = row.output as Partial<PushedRow> & { outcome?: unknown; squashed?: unknown };
    if (output?.outcome !== "pushed" || typeof output.published !== "string" || typeof output.source !== "string") {
      continue;
    }
    const squashed = output.squashed === "signed" || output.squashed === "unsigned" ? output.squashed : undefined;
    found.push({
      at: row.at,
      pair: { published: output.published, source: output.source, ...(squashed ? { squashed } : {}) },
    });
  }
  return found.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).map((f) => f.pair);
}

/** The row id of each (slot, branch)'s newest push that published (`lastPushOf`), over the ledger. */
function newestPushesOf(effects: Readonly<Record<string, EffectRow>>): Set<string> {
  const ids = new Set<string>();
  const seen = new Set<string>();
  for (const row of Object.values(effects)) {
    if (row.state !== "settled" || row.kind !== "push" || row.sandbox === undefined || row.repo === undefined) continue;
    if (row.branch === undefined) continue;
    const key = JSON.stringify([row.sandbox, row.repo, row.branch]);
    if (seen.has(key)) continue;
    seen.add(key);
    const last = lastPushOf(effects, row.sandbox, row.repo, row.branch);
    if (last !== undefined) ids.add(last.rowId);
  }
  return ids;
}

/** The cut that made `path` in this Sandbox: the newest settled `ready` row, whatever its Repo Slot.
 * What a push, a command in a Command pod and a file body read. A row of another Sandbox says nothing
 * of this one: a re-provision has an empty `/work`. */
export function cutRowOf(
  rows: Readonly<Record<string, EffectRow>>,
  sandbox: string,
  path: unknown,
): { repo: string; path: string; branch: string | null; expect?: "new" } | undefined {
  let best: { at: string; repo: string; path: string; branch: string | null; expect?: "new" } | undefined;
  for (const row of Object.values(rows)) {
    if (row.state !== "settled" || row.cut === undefined || row.sandbox !== sandbox) continue;
    if (row.cut.path !== path || row.repo === undefined) continue;
    if (best === undefined || row.at > best.at) {
      best = {
        at: row.at,
        repo: row.repo,
        path: row.cut.path,
        branch: row.cut.branch,
        ...(row.cut.expect === "new" ? { expect: "new" as const } : {}),
      };
    }
  }
  if (best === undefined) return undefined;
  const { at: _at, ...found } = best;
  return found;
}

/** One Effect line on the run's feed, for each Caller with `read` on the Workflow, like the Turn markers. `output`
 * lines carry the stream of a program of the author: a command with `tail: 0` has none, and a cut has none, because its
 * program is jr2's own; `aborted` and an `unknown` settle say the outside world may have acted. */
export type EffectMarker = {
  kind: "effect";
  slot: string;
  /** The Machine that invokes the Effect, by its path below the root Machine, as `child` of `RunStatus.functions` names it.
   * Absent for the root. Two workers of a Pool have one slot, and the path tells them apart. */
  child?: string;
  effect: string;
  stage: "started" | "output" | "settled" | "aborted";
  text?: string;
  /** `function`: the text is a line that the function of a Script or of a Query wrote (ADR-0090): the word of the function.
   * `jr2`: a sentence of jr2 about the Effect, and not what its program wrote. */
  by?: "function" | "jr2";
  /** The text is of this program of a Script (ADR-0090): its command line after `$ `, or what it wrote. It is the number of
   * the call of `$` in this run of the function, as `n` of a program in `functions` of the status. A file call has a number
   * too, so the numbers of the programs can have gaps. */
  program?: number;
  /** How much of the output is lost before the text: the program wrote more than the Effector (ADR-0068) or the Harness
   * holds for the Orchestrator. It counts bytes for a program in a Command pod, and characters for one in the Sandbox. The
   * output of the outcome does not depend on it. */
  dropped?: number;
  output?:
    | AnyCommandOutput
    | WorktreeOutput
    | HttpOutput<unknown>
    | DispatchOutput
    | McpOutput<unknown>
    | FunctionOutput<unknown>;
};

// --- The logic of a slot -------------------------------------------------------------------------

export type EffectSnapshot<O, I> = Snapshot<O> & {
  input: I | undefined;
  /** Minted once per invocation and persisted with the child: a restored Effect finds its row,
   * and a state entered again gets a new one. */
  effectId: string;
};

/** An Effect slot's logic: xstate `ActorLogic`, typed by its input and output, branded with its
 * parts. The brand is a runtime property (`isEffect`) and part of the type, as `definition` is
 * not on an Agent's: nothing substitutes a fake for an Effect's parts.
 *
 * `Mark`: the type half of what a constructor adds (its Open parts, `OnlyReads`). It is a parameter and never an
 * intersection with this type: TypeScript flattens that one and forgets this name, and the declaration of an export then
 * needs the parts of it, which no entry point of this package or of xstate exports (TS2742).
 *
 * @internal
 */
export type EffectLogic<I, O, Mark = unknown> = ActorLogic<EffectSnapshot<O, I>, EventObject, I> & EffectSlot & Mark;

/** A length of time: a positive number and a unit, `s`, `m` or `h`. For example `"90s"`, `"10m"`
 * or `"1h"`. */
export type Duration = `${number}s` | `${number}m` | `${number}h`;

/**
 * Why an Effect cannot run in a Workspace with no Repo Slot (ADR-0051, ADR-0067), or undefined when
 * it can: a `push`, a pinned Script and a `command` with a clone run on a commit of a slot's branch, and a `worktree`
 * makes a Worktree of a slot's clone, and that Workspace has none. The invoke and the `jr2 up` walk
 * refuse with the same words. `command`: whether a `command` runs on a commit ({@link runsOnCommit}),
 * and whether `pin` names it, of a Script too.
 */
export function needsASlot(kind: string, command: { commit?: boolean; pin?: boolean } = {}): string | undefined {
  if (kind === "worktree") {
    return 'a cut makes a Worktree of a Repo Slot, and there is none — declare one: repos: { app: "<url>" }';
  }
  if (kind === "push")
    return 'a push publishes a Repo Slot\'s branch, and there is none — declare one: repos: { app: "<url>" }';
  if (kind !== "script" && (kind !== "command" || !command.commit)) return undefined;
  if (kind === "script" && !command.pin) return undefined;
  if (command.pin) {
    return (
      `a ${kind === "script" ? "Script" : "command"} with \`pin: true\` runs against one commit of a Repo Slot, and there ` +
      "is none — declare one: " +
      'repos: { app: "<url>" }'
    );
  }
  return (
    "a command with an Effect secret runs against one commit of a Repo Slot's branch, and there is none — " +
    "write `worktree: false`, and it starts in an empty folder, or name the files of /work that it reads in " +
    "`files`, or declare a Repo Slot"
  );
}

/** The most characters of a value of the input that a fault repeats. */
const MAX_ECHOED = 300;

/** A value of the input, as a fault repeats it: bounded, because an Agent can give one of any length, and the fault
 * goes to the settled row, to the feed and back to the Agent. */
export function echoed(value: unknown): string {
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
  return text.length <= MAX_ECHOED ? text : `${text.slice(0, MAX_ECHOED)}…`;
}

/** {@link echoed} for a value of any type: a string has its quotes, and a value that nests too deep to write is named so. */
export function echoedValue(value: unknown): string {
  try {
    return typeof value === "string" ? JSON.stringify(echoed(value)) : echoed(value);
  } catch {
    return "a value that nests too deep";
  }
}

/** A character that no name of a Repo Slot or of a Worktree has: a newline, and each other control character. */
const CONTROL = /[\x00-\x1f\x7f]/; // eslint-disable-line no-control-regex

/** The Repo Slot and the name in a Worktree path, `/work/<slot>/<name>`, or undefined for a text of another form. */
export function worktreePathParts(path: string): { slot: string; name: string } | undefined {
  const match = CONTROL.test(path) ? null : path.match(/^\/work\/([^/]+)\/([^/]+)$/);
  return match === null ? undefined : { slot: match[1]!, name: match[2]! };
}

/**
 * Why `path` is not a Worktree of this Workspace, or undefined when it is. Exactly
 * `/work/<slot>/<name>`, of one of its Repo Slots, one segment that starts with neither `.` nor `-`,
 * with no control character.
 * `default` is a Worktree (the clone), and with `cut` it is not one a cut makes.
 */
export function worktreePathFault(
  path: unknown,
  ambient: AmbientHandles,
  opts: { cut?: boolean } = {},
): string | undefined {
  const parts = typeof path === "string" ? worktreePathParts(path) : undefined;
  if (parts === undefined) {
    return `${echoedValue(path)} is not a Worktree path: /work/<slot>/<name>, with one segment in <name>`;
  }
  const { slot, name } = parts;
  const shown = echoed(path);
  if (name.startsWith(".") || name.startsWith("-")) return `"${shown}": a Worktree's name starts with neither . nor -`;
  if (opts.cut && name === "default") return `"${shown}" is the clone: it stays as the attach left it; cut a sibling`;
  const slots = Object.keys(ambient.repos);
  if (!slots.includes(slot)) {
    return `"${shown}" names Repo Slot "${echoed(slot)}", which its Workspace does not carry (${slots.join(", ") || "none"})`;
  }
  return undefined;
}
