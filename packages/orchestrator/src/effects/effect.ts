// The Effect (ADR-0067): work a Machine does outside itself, as an ACTOR SLOT beside `agent()` —
// `actors: { tests: command(["pnpm", "test"]) }`, invoked as `src: "tests"`. Being an actor gives,
// from xstate and nothing new: the Effect stops when its state exits, a typed `onDone` output to
// route on, the input kept in the persisted snapshot, a `src` typo as a compile error, and
// `.provide()` as the unit-test seam.
//
// The kinds: `command`, run in the enclosing Workspace's Sandbox through its guest agent (the
// Harness's `/exec/:id`, command-effect.ts), or in a Command pod when it names a secret; `http`, run in
// the Instance Effector (http-effect.ts, ADR-0068); `push`, in the Effector of the Workspace's
// Custodian (sandbox-effect.ts); and `dispatch`, which starts a run
// of a registered Workflow, in the Orchestrator's own process or, toward another Orchestrator, in
// the Instance Effector (dispatch-effect.ts, ADR-0071). This module has what the kinds share: the parts of a slot,
// its outputs, and its ledger row. It imports the value of no kind. What jr2 adds to xstate is what makes an Effect
// safe to restart:
//
//   - THE LEDGER. The run host keeps one row per Effect, in the run's blob beside the snapshot
//     (`RunBlob.effects`): an INTENT row written before the call — in the same persist as the
//     snapshot whose state invoked it, saved at the write — and a SETTLED row written with the
//     output, saved at the write before the transition it drives and kept by the save that carries
//     that transition. A restore reads the row, never guesses: settled → deliver the output;
//     intent → re-attach to the exec by id, or, when the Harness no longer knows it, settle
//     `unknown`; no row → nothing left, so it starts. A command never runs twice: it runs the
//     Agent's code, which may spend a Stand-in. No row is dropped: the settled and aborted rows keep
//     id, kind and outcome for the run's life, the record of what the run's Effects did. A settled
//     row's output tail is dropped once the save that carries its transition is on disk
//     (`dropSavedTails`): the full stream is on the feed.
//   - D1. The Effect stops when its state exits — xstate stops the child, and this logic kills the
//     exec's process group: the kill is sent until the Harness keeps it, and a kill that arrives
//     before its start keeps that start from running (a fast exit). The abort goes to the ledger
//     and the feed, "outcome unknown"; the Machine does not get it, because the state that asked
//     has left. Two stops are NOT exits: the host parking the run (`hostStopping`, ADR-0024) and an
//     Orchestrator that dies (it stops no actor) — the Effect re-attaches on restore, or settles
//     `unknown`. There is no "finally": cleanup is a state.
//   - EVERY OUTCOME IS OUTPUT: `exited | timeout | killed | unknown`. `onError` is a jr2 or config
//     defect only — a command outside a Workspace, an argv slot with no value.

import type { ActorLogic, EventObject, Snapshot } from "xstate";
import { type AmbientHandles } from "../turns/ambient.ts";
import type { HttpMethod, HttpOutput, McpOutput, TextPart, WireAuth } from "./effector-wire.ts";
import type { ExecOutcome, ExecRead, ExecRequest, SyncAnswer } from "../turns/wire.ts";
import type { HarnessPinned } from "../turns/harness-transport.ts";
import { open } from "../turns/open.ts";
import { repoKey } from "../config/repo-identity.ts";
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
 * @param name - The key of the input that fills this entry.
 * @returns The argv entry, for the argv list of `command`.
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

/** What an Effect's input takes: `required` keys, `optional` keys, and exactly one of `oneOf`.
 * `joins`: a key of `oneOf` that may come with the keys it names, which then do not count (a cut's
 * `handoff` with its `branch`). `handoffs`: the keys whose value is a Handoff, not a string. */
export type InputShape = {
  readonly required: readonly string[];
  readonly optional: readonly string[];
  readonly oneOf?: readonly string[];
  readonly joins?: Readonly<Record<string, readonly string[]>>;
  readonly handoffs?: readonly string[];
};

/** Does `given` hold exactly one key of the shape's `oneOf`, by its `joins`? True with no `oneOf`. */
export function oneOfHolds(shape: InputShape, given: readonly string[]): boolean {
  if (shape.oneOf === undefined) return true;
  const picked = shape.oneOf.filter((k) => given.includes(k));
  return picked.filter((k) => !picked.some((o) => shape.joins?.[o]?.includes(k))).length === 1;
}

/** A `command` Effect's plain data. */
export type CommandParts = {
  readonly kind: "command";
  readonly argv: readonly (string | Arg)[];
  /** The env the author named (ADR-0067): each a secret's value, or its file's path. A command
   * that names a secret runs in a Command pod; one with none in the Sandbox. */
  readonly env?: Readonly<Record<string, { readonly secret: string; readonly path?: true }>>;
  /** The secrets `env` names, once each, sorted — what places them (ADR-0068). */
  readonly secrets?: readonly string[];
  /** `env` names `secret(open)`, which the composer binds (ADR-0054): it is a credentialed command
   * before the name is known, and `env` holds `OPEN_SECRET` in its place until then. */
  readonly openSecret?: true;
  /** A credentialed command's `pin`: its input names the commit (`{ sha }`, an approved one) in
   * place of the Agent's branch tip (ADR-0067). */
  readonly pin?: true;
  /** The kit's cut (`worktree()`): its `expect`, static, so that a Chart cannot change it. A command
   * with this is the kit's program, and its output is a `WorktreeOutput`. */
  readonly cut?: { readonly expect?: "new" | "existing" };
  /** Marked by the kit, on a cut alone: a restore or a Harness restart sends it again, under its
   * id. An author has no such option: a command is at most once (ADR-0067). */
  readonly idempotent?: true;
  readonly timeoutMs: number;
  /** Characters of the stream's end kept in the output. The full stream goes to the feed. */
  readonly tail: number;
};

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
  readonly maxBody: number;
  /** Marked by the author: a restore that cannot find the Effect sends it again. */
  readonly idempotent: boolean;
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
  /** The most bytes of `text`, and of `structured` as JSON, in the output. */
  readonly maxBody: number;
  /** Marked by the author: a restore that cannot find the Effect sends it again. The server's
   * `idempotentHint` is not read (ADR-0079). */
  readonly idempotent: boolean;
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
  | OpenMcpParts;

/** The kinds, as their parts name them. */
export const EFFECT_KINDS: ReadonlySet<string> = new Set(["command", "http", "push", "dispatch", "mcp"]);

/**
 * Where an Effect runs, derived from its kind and what it names, never authored (ADR-0067,
 * ADR-0068): a `command` that names no secret in the Sandbox of its Workspace; an `http` Effect
 * with no Worktree file in the Instance Effector; an `http` whose body is a Worktree file and a
 * `push` in the Effector of its Workspace's Custodian, and a `command` that names a secret in a
 * Command pod that this Effector makes; a
 * `dispatch` with no target in the Orchestrator's own process, and one with a target (an Open one
 * included: it has one once bound) in the Instance Effector (ADR-0071); an `mcp` Effect in the
 * Instance Effector, which calls remote servers only (ADR-0079).
 */
export type Placement = "harness" | "instance" | "sandbox" | "orchestrator";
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
      return (parts.secrets?.length ?? 0) > 0 || parts.openSecret ? "sandbox" : "harness";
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

/** argv as text a reader can print: an argv slot reads `<name>`; an Open argv reads `<open>`. */
export function argvText(argv: readonly (string | Arg)[] | typeof open): string[] {
  if (argv === open) return ["<open>"];
  return argv.map((a) => (typeof a === "string" ? a : `<${a.arg}>`));
}

/** An http Effect's target as text: `scheme://host` with the port when it is not the scheme's; an
 * Open url reads `<open>`. */
export function targetText(parts: { readonly target: HttpParts["target"] | typeof open }): string {
  if (parts.target === open) return "<open>";
  const { scheme, host, port } = parts.target;
  const standard = (scheme === "https" && port === 443) || (scheme === "http" && port === 80);
  return `${scheme}://${host.includes(":") ? `[${host}]` : host}${standard ? "" : `:${port}`}`;
}

/** The keys an Effect's input has, read off its parts: a command's argv slot names (and `sha` with
 * `pin`); an http Effect's input schema keys; a push's `sha` and `message`; a dispatch's input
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

/** An Effect's input as a Chart's door and its start hold a Chart to it. Undefined where
 * {@link inputKeysOf} is. `worktree` is optional for a key the Workspace decides: the door makes it
 * required when it knows that the Workspace has Repo Slots, and a start refuses it then. */
export function inputShapeOf(parts: EffectParts): InputShape | undefined {
  if (parts.kind === "dispatch") {
    return parts.inputKeys === undefined ? undefined : { required: [...parts.inputKeys], optional: [] };
  }
  if (parts.kind === "push" || parts.kind === "mcp") return { required: [...parts.inputKeys], optional: [] };
  if (parts.kind === "http") {
    return { required: [...parts.inputKeys], optional: parts.file ? ["worktree"] : [] };
  }
  if (parts.cut) return CUT_SHAPE;
  if (parts.argv === open) return undefined;
  const keys = [...parts.argv.flatMap((a) => (typeof a === "string" ? [] : [a.arg])), ...(parts.pin ? ["sha"] : [])];
  // A command with an Effect secret runs on a commit of a Worktree, so it names one in each Workspace.
  const credentialed = (parts.secrets?.length ?? 0) > 0 || parts.openSecret === true;
  return credentialed ? { required: [...keys, "worktree"], optional: [] } : { required: keys, optional: ["worktree"] };
}

// --- Output -------------------------------------------------------------------------------------

/** The output `{ outcome: "unknown", reason }`: the Effect may have acted, and jr2 cannot tell.
 * For example, the Harness lost the exec, or its state exited while it ran. Route on it. jr2 does
 * not run the Effect again. */
export type Unknown = { outcome: "unknown"; reason: string };

/** A value of `outcome` that this kit does not give. It stands in the union so that no author can
 * write an exhaustive check, so that a later outcome is no break: route on what you know, and give
 * the rest a last arm. */
export type LaterOutcome = { outcome: "(a later outcome)"; reason?: string };

// `dirty` is a credentialed command's alone (ADR-0067): it runs in a Command pod against the
// pinned commit, never the live Worktree.
/**
 * The output of a `command` Effect: what the `onDone` of its state gets as `event.output`. Every
 * outcome is output. A failed program is output too. Route on `outcome`:
 *
 * - `exited`: the program ended. `code` is its exit code. A program that the container does not
 *   have is `exited` with code 127.
 * - `timeout`: the command ran past its `timeout`, and jr2 killed it.
 * - `killed`: a signal ended it. `signal` names the signal.
 * - `unknown`: jr2 cannot tell what the command did, for example because the Harness restarted
 *   while it ran. `reason` tells why. jr2 does not run it again.
 *
 * `tail` is the end of what the command wrote, at most the `tail` option of `command` in
 * characters. `dirty` is `true` when a command that names an Effect secret ran against a commit,
 * and the Worktree held changes that it did not see.
 *
 * The union is open ({@link LaterOutcome}): give the rest a last arm with no guard.
 *
 * @example
 * ```ts
 * import {
 *   command,
 *   type CommandOutput,
 *   fail,
 *   isReady,
 *   jr2Setup,
 *   workspace,
 *   worktree,
 *   type Workspaced,
 * } from "@jr2/orchestrator";
 *
 * type Input = Workspaced<{}, "app">;
 *
 * const testTree = (context: Input) => `${context.workspace.repos.app}/test` as const;
 *
 * const passed = (output: CommandOutput): boolean =>
 *   output.outcome === "exited" && output.code === 0;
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
export type CommandOutput = (ExecOutcome & { dirty?: boolean }) | Unknown | LaterOutcome;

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

/**
 * One Effect's row. `intent` names where the call went — the Harness's URL and the placement whose
 * key reaches it — so a restore re-attaches without the Workspace's handles. `settled` keeps the
 * output: a restore whose transition was not saved delivers it; once that transition is saved, the
 * output less its tail is the record of what ran (`dropSavedTails`). `aborted`: its state exited
 * while it ran. A row replaces the one before it; none is dropped.
 */
export type EffectRow =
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
  /** An Effect of the Workspace's Effector (ADR-0067): its Sandbox, and — for a push or a credentialed
   * command — the commit it runs against, written once the start's answer names it. A restore
   * re-attaches by id, or sends a push or a credentialed command again with only that commit, and
   * sends an http with a Worktree file body again only when it is marked idempotent. */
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
  /** `sandbox`, `repo` and `branch`: the Workspace, the Repo Slot and the branch an Effect of the
   * Workspace's Effector ran on — every later push of its own (slot, branch) sends its pair, and the
   * newest push's unfinished sync runs again in `worktree`. `cut`: a `worktree()` that settled
   * `ready`: its path, branch and head as fields, because a settled row drops its tail. A push, a
   * credentialed command and a file body read their branch here, and a cut at a Handoff its head
   * (ADR-0080). */
  | {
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
      output: unknown;
      at: string;
    }
  /** `run`: for a dispatch, the run it started, kept past the abort — the callee runs on, and the
   * caller's row still names it (ADR-0071). */
  | { state: "aborted"; kind: EffectParts["kind"]; slot: string; run?: string; at: string };

/**
 * Retention (ADR-0067): drop, in place, the output tail of every settled row once a save on disk
 * carries the transition its output drove — `persisted` is the snapshot that save held, and it no
 * longer holds the Effect running (its transition, or with no `onDone` the child done in place). A
 * restore reads a settled row's output only for an Effect its saved snapshot holds running, so
 * nothing reads the tail after that save; the full stream is on the feed. An http response's body
 * and headers are its tail: the settled marker on the feed carries them whole. The row keeps its
 * id, kind and outcome — a command's exit code, signal or reason; a response's status, content type
 * and size — for the run's life: the record of what ran. So an Effect in a loop grows the blob by
 * one short row per pass, never by its tails.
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
  const newest = newestPushesOf(effects);
  for (const [id, row] of Object.entries(effects)) {
    if (row.state !== "settled" || running.has(id)) continue;
    const output = row.output as Record<string, unknown> | null;
    if (typeof output !== "object" || output === null) continue;
    // A command's tail; an http response's body and headers. What stays is short: the outcome, and
    // a response's status, content type and size.
    const long = tailsOf(row.kind, output, newest.has(id)).filter((field) => field in output);
    if (long.length === 0) continue;
    const outcome = Object.fromEntries(Object.entries(output).filter(([field]) => !long.includes(field)));
    effects[id] = { ...row, output: outcome };
  }
}

/** The fields of a settled output that `dropSavedTails` drops, by kind. */
const TAILS: Record<EffectRow["kind"], readonly string[]> = {
  command: ["tail"],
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
};

/** A kind's tail for one output. The NEWEST push of its Repo Slot whose sync did not finish (`busy`,
 * `not-synced`) keeps its bundle: the sync that runs again before the next push of that slot moves
 * the branch from it, and the Agent's store may not hold the published commits without it. Once a
 * sync finished, or once a newer push of the slot published, the bundle goes: only the newest
 * push's sync runs again (`lastPushOf`), so an older bundle has no reader. */
function tailsOf(kind: EffectRow["kind"], output: Record<string, unknown>, newest: boolean): readonly string[] {
  if (kind === "push" && newest && (output.sync === "busy" || output.sync === "not-synced")) return ["detail"];
  return TAILS[kind];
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
 * What a push, a credentialed command and a file body read. A row of another Sandbox says nothing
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

/** One Effect line on the run's feed (Instance-token band, like the Turn markers). `output` lines
 * carry the stream; `aborted` and an `unknown` settle say the outside world may have acted. */
export type EffectMarker = {
  kind: "effect";
  slot: string;
  effect: string;
  stage: "started" | "output" | "settled" | "aborted";
  text?: string;
  output?: CommandOutput | WorktreeOutput | HttpOutput | DispatchOutput | McpOutput;
};

// --- The port -----------------------------------------------------------------------------------

/** The Harness's exec, as the Effect drives it. `read` answers undefined for an exec the Harness
 * does not know (404): it restarted, and jr2 settles `unknown`. `start` rejects with `ExecNotSent`
 * only when the request certainly never reached the Harness — the one failure it is sent again on.
 */
export interface ExecPort {
  start(id: string, req: ExecRequest, signal: AbortSignal): Promise<void>;
  read(id: string, offset: number | undefined, signal: AbortSignal): Promise<ExecRead | undefined>;
  kill(id: string): Promise<void>;
  forget(id: string): Promise<void>;
}
/** An exec port for one Workspace's Harness: on its mutual TLS when `pinned` is given, otherwise
 * on the plain path (ADR-0058). */
export type ExecPortFactory = (endpoint: string, pinned?: HarnessPinned) => ExecPort;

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
 * @internal
 */
export type EffectLogic<I, O> = ActorLogic<EffectSnapshot<O, I>, EventObject, I> & EffectSlot;

/** A length of time: a positive number and a unit, `s`, `m` or `h`. For example `"90s"`, `"10m"`
 * or `"1h"`. */
export type Duration = `${number}s` | `${number}m` | `${number}h`;

/**
 * Why an Effect kind cannot run in a Workspace with no Repo Slot (ADR-0051, ADR-0067), or undefined
 * when it can: a `push` and a credentialed `command` run on a commit of a slot's branch, and a
 * `worktree` makes a Worktree of a slot's clone, and that Workspace has none. The invoke and the
 * `jr2 up` walk refuse with the same words.
 */
export function needsASlot(kind: string): string | undefined {
  if (kind === "worktree") {
    return 'a cut makes a Worktree of a Repo Slot, and there is none — declare one: repos: { app: "<url>" }';
  }
  if (kind === "push")
    return 'a push publishes a Repo Slot\'s branch, and there is none — declare one: repos: { app: "<url>" }';
  if (kind === "command") {
    return (
      "a command with an Effect secret runs against one commit of a Repo Slot's branch, and there is none — " +
      "declare a Repo Slot, or name no secret in its env, and it runs in /work beside the Agent"
    );
  }
  return undefined;
}

/**
 * Why `path` is not a Worktree of this Workspace, or undefined when it is. Exactly
 * `/work/<slot>/<name>`, of one of its Repo Slots, one segment that starts with neither `.` nor `-`.
 * `default` is a Worktree (the clone), and with `cut` it is not one a cut makes.
 */
export function worktreePathFault(
  path: unknown,
  ambient: AmbientHandles,
  opts: { cut?: boolean } = {},
): string | undefined {
  const match = typeof path === "string" ? path.match(/^\/work\/([^/]+)\/([^/]+)$/) : null;
  if (match === null) {
    return `${JSON.stringify(path)} is not a Worktree path: /work/<slot>/<name>, with one segment in <name>`;
  }
  const [, slot, name] = match as unknown as [string, string, string];
  if (name.startsWith(".") || name.startsWith("-")) return `"${path}": a Worktree's name starts with neither . nor -`;
  if (opts.cut && name === "default") return `"${path}" is the clone: it stays as the attach left it; cut a sibling`;
  const slots = Object.keys(ambient.repos);
  if (!slots.includes(slot)) {
    return `"${path}" names Repo Slot "${slot}", which its Workspace does not carry (${slots.join(", ") || "none"})`;
  }
  return undefined;
}

/** The Harness refused the request itself (a 4xx other than 404): a jr2 defect, never retried. */
export class ExecRefused extends Error {}

/** The request certainly never reached the Harness (the connection was refused, the name did not
 * resolve): a start that failed so is safe to send again. Any other transport failure may have
 * reached it. */
export class ExecNotSent extends Error {}
