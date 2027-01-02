// The kinds of the Effector of a Sandbox's Custodian (ADR-0067, ADR-0068): an `http` whose body is
// a Worktree file, a `push`, and a `command` with a secret, a `pin` or `files`. Each is an actor slot.
// The Effector is a container of the Custodian of the Workspace whose body invokes it, outside the
// Sandbox: it holds the Effect secrets and the push credentials, and it reads the Sandbox only as data,
// through the guest agent. The Orchestrator reaches it at the Custodian's address, port 8444, on the
// mutual TLS of the placement, with the Effector's key that the status of the Workspace object gives
// (ADR-0058). Such a command runs in a Command pod, which the Effector drives.
//
//   publish: push({ sign: true }),
//   report:  http({ method: "PUT", url: "https://files.example.com/r", auth: bearer(secret("files")),
//                   input: z.object({ path: z.string() }), body: file(({ path }) => path) }),
//   deploy:  command(["terraform", "apply", "-auto-approve"], { secrets: { AWS_PROFILE_FILE: secret("aws").path } }),
//
// What this module adds to the Effector's wire (http-effect.ts has the http kind's):
//
//   - THE PIN. A push, and a command that runs on a commit, run against one commit: the Agent's branch
//     tip when the Effect starts — which the Effector reads as data and its answer names — or the
//     commit `pin` names (an approved one, from the Effect's input). It is written to the intent
//     row, so a restore repeats a push of only that commit.
//   - THE RESTORE RULE PER KIND. After an Orchestrator restart, or a start whose answer never came,
//     the Effect asks its Effector for its id: found, it is followed. Not found: a push is sent again
//     with only the pinned commit the intent row holds — its run is a function of the commit and its
//     credential, never of the Agent's tip now — and with none recorded settles `unknown`. A command
//     and a file-body http start at most one time: they settle `unknown`, unless their author marked
//     them `idempotent`. A command takes that mark only when its bytes are fixed (command-parts.ts).
//   - THE COMMAND OBJECT. Each start of a command writes one Command object (its
//     Workspace object, the command's id, a new random value), and the start tells the Effector the same
//     value (`command.value`), by which it knows the Command pod's guest agent. A second start of an
//     `idempotent` command writes a new object, in a new Command pod. The object's status is data for
//     the Settlement: a pod that could not start (Refused, an image that does not pull, no node in
//     the command's timeout) stops the Effect and settles `exited` 127, "could not start"; a pod
//     that ended or went while its command ran gives the Effector a grace to say the outcome, and
//     without its word settles `unknown`. The Orchestrator deletes the Effect's objects when it has
//     read the outcome, on a fault, and after the stop of an abort; the sweep deletes each one whose
//     run is not live (ADR-0068).
//   - THE PAIRS AND THE SYNC. A push sends every push of its Workspace and Repo Slot that published
//     (each one's published commit, source and `squashed`), oldest first, as `pairs`: the input of
//     the Effector's `pair` fallback and of its map before signing.
//     After every push whose published commit is not the Agent's own — signed copies, or one
//     squashed commit, signed or not — the Orchestrator relays the bundle of the published commits
//     to the Workspace's Harness, which moves the Agent's branch to them (`POST /sync`); its
//     answer rides the output as `sync`, a
//     field beside the push's outcome. When the newest push's sync did not finish, it is run again
//     before the next push. The push never trusts it.
//   - THE STREAM. What a command writes goes to the run's feed while it runs, as that of a command in the
//     Sandbox does: the Effector scrubs it and holds a bounded part of it, and effector-stream.ts reads it.
//   - D1. When its state exits, the Orchestrator stops polling and records the abort, "outcome
//     unknown". A command is stopped: one DELETE on its own path, and the Effector has
//     the Command pod's guest agent end its process group (SIGTERM, then SIGKILL past a grace); a
//     stop that reaches it before the command's start is kept there, and that start runs nothing.
//     A push and a file-body http are one request each and have no stop: the Effector runs them to
//     their end. A park is not an exit, and stops nothing.

import { errorOf, orchestratorLine } from "../lib/log.ts";
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import type { ActorLogic, AnyActorRef, EventObject } from "xstate";
import type { z } from "zod";
import { ambientHandlesFor, type AmbientHandles } from "../turns/ambient.ts";
import {
  cutRowOf,
  lastPushOf,
  needsASlot,
  publishedInRun,
  pushPairsOf,
  worktreePathFault,
  echoed,
  argvText,
  runsOnCommit,
  type AnyCommandOutput,
  type CommandOutput,
  type CommandParts,
  type Duration,
  type EffectLogic,
  type EffectMarker,
  type EffectRow,
  type EffectSnapshot,
  type HttpParts,
  type PushParts,
  type SchemaValue,
  type Unknown,
  type LaterOutcome,
  programsGone,
} from "./effect.ts";
import { followStream, type StreamFollower } from "./effector-stream.ts";
import {
  EffectorForged,
  EffectorMalformed,
  EffectorFull,
  EffectorNotSent,
  EffectorRefused,
  MAX_START_BYTES,
  effectorClientOf,
  type CommandPodOutput,
  type EffectorPort,
  type EffectorTarget,
  type EffectState,
  type HttpOutput,
  type HttpMethod,
  type HttpStartRequest,
  type HttpWireOutput,
  type Pair,
  type PushStartRequest,
  type PushWireOutput,
  type RepoRef,
  type StartRequest,
  type EffectorPortFactory,
} from "./effector-wire.ts";
import { argvFault, argvOf, commandFilesOf, commandStartOf, notStarted, podOutputOf } from "./command-parts.ts";
import { commandStarted, commandVerdict, followCommandWait, type CommandView } from "./command-pods.ts";
import {
  httpAnswerOf,
  httpParts,
  openHttpOf,
  startRequestOf,
  type AnyHttpDefinition,
  type FromInput,
  type HttpDefinition,
  type HttpOpenParts,
} from "./http-parts.ts";
import { open } from "../turns/open.ts";
import { effectWaits, machineOf } from "./effect-waits.ts";
import type { OpenOf } from "./open-effect.ts";
import { dropWhenSaved } from "./outcome-drop.ts";
import { boundRun, type AnyActorSystem } from "../turns/registration.ts";
import type { AnyWorktreePath } from "./worktree.ts";
import { harnessSyncPort, type SyncPortFactory } from "./sync-client.ts";
import type { SyncAnswer } from "@jr2/agent-protocol/wire";

/** The work root a Sandbox pod's Worktrees sit under (ADR-0004), as both containers mount it. */
const WORK_ROOT = "/work";

const DEFAULT_PUSH_TIMEOUT_MS = 5 * 60_000;
const RETRY_MAX_MS = 10_000;
/** How long an Effect waits for a host that has not read the status of its Workspace object yet. */
const UNKNOWN_TARGET_MS = 60_000;
const UNKNOWN_TARGET_STEP_MS = 500;

/** The real port factory: the Effector of a Sandbox's Custodian, on the target's own transport
 * (the mutual TLS of the placement, ADR-0058). */
export function sandboxEffectorPort(target: Parameters<EffectorPortFactory>[0]): ReturnType<EffectorPortFactory> {
  return effectorClientOf(target);
}

// --- Where a Repo Slot's repositories are in the pod ----------------------------------------------

/** The Repo Slot an Effect runs on: the one named, or the Workspace's only one. */
/** A full commit id: sha-1 (40 hex) or sha-256 (64 hex), as a Handoff's head is (ADR-0080). A pin
 * names the commit to publish, so a SHA-256 Repo pins with its own ids. */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function slotOf(kind: string, slot: string, named: string | undefined, ambient: AmbientHandles): string {
  const slots = Object.keys(ambient.repos);
  if (named !== undefined) {
    if (ambient.repos[named] === undefined) {
      throw new Error(
        `${kind} "${slot}" names Repo Slot "${named}", which its Workspace does not carry (${slots.join(", ") || "none"})`,
      );
    }
    return named;
  }
  if (slots.length === 1) return slots[0]!;
  const why = slots.length === 0 ? needsASlot(kind) : undefined;
  if (why !== undefined)
    throw new Error(`${kind} "${slot}" runs under a Workspace with no Repo Slot: ${why} (ADR-0051)`);
  throw new Error(
    `${kind} "${slot}" runs under a Workspace carrying ${slots.length === 0 ? "no" : "more than one"} Repo Slot ` +
      `(${slots.join(", ") || "none"}) — say which: { slot: "<slot>" } (ADR-0051)`,
  );
}

/**
 * The cut behind an Effect's `worktree`, or why there is none. A push, a command in a Command pod and a
 * file body act outside the Sandbox, so a path alone does not name their target: the path must be a
 * Worktree a cut made in this Sandbox, and the branch is the cut's row. The row keeps the branch
 * that the Orchestrator sent to the cut, never the cut's answer, which a process of the Agents'
 * domain can write (ADR-0067). Nothing reads HEAD, and `git switch` in the Worktree moves nothing.
 */
export function cutTargetOf(
  worktree: unknown,
  ctx: Pick<KindContext, "ambient" | "binding">,
  opts: { repo?: string },
): { target: { repo: string; path: string; branch: string | null; expect?: "new" } } | { fault: string } {
  const bad = worktreePathFault(worktree, ctx.ambient);
  if (bad !== undefined) return { fault: bad };
  const row = cutRowOf(ctx.binding?.effectRows?.() ?? {}, ctx.ambient.sandbox, worktree);
  if (row === undefined) return { fault: `no cut made ${echoed(worktree)} in this Sandbox: cut it with worktree()` };
  if (opts.repo !== undefined && row.repo !== opts.repo) {
    return { fault: `${echoed(worktree)} is a Worktree of Repo Slot "${row.repo}", not of "${opts.repo}"` };
  }
  return { target: row };
}

/** The slot's repositories, relative to the work root: the Agent's common git dir is the
 * Sandbox's clone's, beside the branch Worktree (ADR-0004). */
export function repoRefOf(
  ambient: AmbientHandles,
  repoSlot: string,
  worktree: string = ambient.repos[repoSlot]!,
): RepoRef & { url: string } {
  const url = ambient.bindings?.[repoSlot];
  if (url === undefined) {
    throw new Error(`Repo Slot "${repoSlot}" has no Binding url in its Workspace's handles — a jr2 defect`);
  }
  const rel = posix.relative(WORK_ROOT, worktree);
  return {
    // The clone of the slot, read from the slot and not from the Worktree's folder.
    gitDir: posix.join(repoSlot, "default", ".git"),
    worktree: rel,
    url,
  };
}

// --- The definitions -------------------------------------------------------------------------------

/** The options of `push()`. */
export type PushOptions = {
  // A pinned commit the Agent pruned is refused by the remote, never substituted (ADR-0067).
  /**
   * `true`: the input of the Effect names the commit to push (`{ sha }`, a full commit id, for
   * example one that a Gate approved). Default: the tip of the Agent's branch when the Effect
   * starts. When the Agent removed that commit from its branch, the remote refuses the push. jr2
   * never pushes another commit in its place.
   *
   * When it starts, it refuses a `sha` that is not a full commit id: `push({ pin: true }): its
   * input's sha is not a full commit id (got <sha>)`.
   */
  pin?: boolean;
  /**
   * `true`: push signed copies of the commits. The `sign` field of the `git.credentials` entry that
   * the Binding matches names the key. Default `false`.
   *
   * At `jr2 up`, it refuses an entry with no `sign` field: `<push> signed, and git.credentials
   * entry "<match>" holds no sign field — add sign: { sshKey: { secretRef: { name: "<a Secret with identity>" } }, name:
   * "<committer name>", email: "<committer email>" } to it; the email must belong to the forge
   * account that holds the key (ADR-0051, ADR-0067)`. `<push>` names the push: `workflow
   * "<workflow>": push "<slot>" pushes Repo Slot "<name>" (<url>)`.
   */
  sign?: boolean;
  /**
   * `true`: push one commit that holds all the changes. The input of the Effect gives its message
   * (`{ message }`). Signed, its committer is the signer. Unsigned, it is the `committer` of the
   * `git.credentials` entry that the Binding matches. Default `false`.
   *
   * When it starts, it refuses an input with no message: `push({ squash: true }): its input
   * carries no message`.
   *
   * At `jr2 up`, it refuses an unsigned squash whose entry has no `sign` and no `committer`:
   * `<push> squashed without sign, and git.credentials entry "<match>" holds neither sign nor
   * committer — the squashed commit is new and needs a committer; add committer: { name:
   * "<committer name>", email: "<committer email>" } to it, or sign the push — push({ squash:
   * true, sign: true }) — and add sign: { sshKey: { secretRef: { name: "<a Secret with identity>" } }, name: "<committer
   * name>", email: "<committer email>" } to it (ADR-0051, ADR-0067)`.
   */
  squash?: boolean;
  /** `true`: replace what the remote branch holds. Default `false`. */
  force?: boolean;
  /**
   * The Repo Slot to push. Write it only when the Workspace has more than one.
   *
   * When it starts, it refuses:
   * - no `slot` under a Workspace with more than one Repo Slot: `push "<slot>" runs under a
   *   Workspace carrying more than one Repo Slot (<slots>) — say which: { slot: "<slot>" }
   *   (ADR-0051)`
   * - a `slot` that the Workspace does not have: `push "<slot>" names Repo Slot "<name>", which
   *   its Workspace does not carry (<slots>)`
   * - a Workspace with no Repo Slot: `push "<slot>" runs under a Workspace with no Repo Slot: a
   *   push publishes a Repo Slot's branch, and there is none — declare one: repos: { app: "<url>" }
   *   (ADR-0051)`. `jr2 up` refuses it first, with the same reason.
   */
  slot?: string;
  // Static, so that `jr2 up` places the credential per slot.
  /**
   * How long jr2 waits for the push: a number and a unit, such as `"90s"` or `"5m"`. Default
   * `"5m"`. With no answer in that time, the output is `unknown`. It refuses a value that is not a
   * positive duration: `timeout "<timeout>" is not a positive duration (like "30s", "5m")`.
   */
  timeout?: Duration;
};

/** The input of a `push` Effect: the Worktree that a cut made, `{ sha }` with `pin`, and
 * `{ message }` with `squash`. It names no branch: jr2 reads it from the cut's record, so no word of
 * a Chart reaches a remote branch. The other keys are refused by name, because each is a key of a
 * cut or a Turn, and a mapper's excess key is no compile error otherwise. */
export type PushInput<O extends PushOptions> = {
  /** The Worktree to push: `event.output.path` of its cut, of the push's Repo Slot. */
  worktree: O extends { slot: infer S extends string } ? `/work/${S}/${string}` : AnyWorktreePath;
  branch?: never;
  to?: never;
  cwd?: never;
  path?: never;
} & (O["pin"] extends true ? { sha: string } : unknown) &
  (O["squash"] extends true ? { message: string } : unknown);

/**
 * The sync's answer as a push's output carries it: a field beside the outcome, never the outcome.
 *
 * @internal
 */
export type SyncState = SyncAnswer["sync"];

// The sync's bundle never reaches the Machine: `deliver` drops it from the output (ADR-0067).
/**
 * The output of a `push` Effect: what the `onDone` of its state gets as `event.output`. Every
 * outcome is output, so route on `outcome`:
 *
 * - `pushed`: the remote has the commit. `published` is the commit on the remote, and `source` is
 *   the Agent's commit that it comes from. They are the same commit, unless the push was signed or
 *   squashed. `previous` is what the remote had before, and `unchanged` is `true` when the remote
 *   had the commit already. `squashed` is `signed` or `unsigned` when the commit on the remote is
 *   one squashed commit. `via` tells how jr2 found the new commits after a signed push:
 *   `ancestry`, `pair`, `cherry` or `force`.
 * - `rejected`: git or the remote refused the push. `stage` tells where, `reason` tells why, and
 *   `detail` has the words of git.
 * - `diverged`: the commit on the remote is not in the history of the Agent's branch, and jr2
 *   could not pair it with a commit there. Nothing was pushed. `reason` tells why, and `published`
 *   and `source` name the two commits.
 * - `unknown`: jr2 cannot tell what the push did. `reason` tells why.
 *
 * Beside `pushed`, `sync` tells what jr2 did to the Agent's branch after the push:
 *
 * - `synced`: the commit on the remote is not the Agent's own, and jr2 moved the branch to the
 *   published commits.
 * - `already`: the branch has the published commit already.
 * - `skipped`: the remote has the Agent's own commit, so the branch does not move.
 * - `busy`: a rebase, merge, cherry-pick or revert of the branch is in progress. Nothing changed.
 * - `not-synced`: the branch did not move.
 *
 * With `busy` or `not-synced`, `syncReason` tells why, and jr2 tries again before the next push.
 *
 * The union is open (`LaterOutcome`): give the rest a last arm with no guard.
 *
 * @example
 * ```ts
 * import {
 *   fail,
 *   isReady,
 *   jr2Setup,
 *   passed,
 *   push,
 *   workspace,
 *   worktree,
 *   type PushOutput,
 *   type Workspaced,
 * } from "@jr2/orchestrator";
 *
 * type Input = Workspaced<{ branch: string; sha: string }, "app">;
 *
 * const releaseTree = (context: Input) => `${context.workspace.repos.app}/release` as const;
 *
 * // A push that did not happen (`rejected` or `diverged`) is a different problem from one jr2
 * // cannot see (`unknown`).
 * const notPushed = (output: PushOutput): boolean =>
 *   output.outcome === "rejected" || output.outcome === "diverged";
 *
 * const body = jr2Setup({
 *   types: {} as { context: Input; input: Input },
 *   actors: { cut: worktree({ expect: "existing" }), publish: push({ pin: true }), fail: fail() },
 * }).createMachine({
 *   id: "release",
 *   context: ({ input }) => input,
 *   on: { "workspace.lost": ".lost" },
 *   initial: "cutting",
 *   states: {
 *     cutting: {
 *       invoke: {
 *         src: "cut",
 *         input: ({ context }) => ({ path: releaseTree(context), branch: context.branch }),
 *         onDone: [{ guard: ({ event }) => isReady(event.output), target: "publishing" }, { target: "notCut" }],
 *       },
 *     },
 *     publishing: {
 *       invoke: {
 *         src: "publish",
 *         input: ({ context }) => ({ worktree: releaseTree(context), sha: context.sha }),
 *         onDone: [
 *           { guard: ({ event }) => passed(event.output), target: "published" },
 *           { guard: ({ event }) => notPushed(event.output), target: "notPushed" },
 *           { target: "unknown" },
 *         ],
 *       },
 *     },
 *     published: { type: "final" },
 *     // Not final states: each one fails the run, with its own reason.
 *     notPushed: { invoke: { src: "fail", input: { reason: "the remote refused the push" } } },
 *     unknown: { invoke: { src: "fail", input: { reason: "jr2 cannot tell if the push happened" } } },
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
 * @see docs/guides/push-and-sign-a-branch.md
 * @see docs/concepts/effects.md
 * @see docs/reference/decisions/0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md
 */
export type PushOutput =
  | Exclude<PushWireOutput, { outcome: "pushed" }>
  | (Omit<Extract<PushWireOutput, { outcome: "pushed" }>, "bundle"> & { sync: SyncState; syncReason?: string })
  | LaterOutcome;

export function pushParts(options: PushOptions = {}): PushParts {
  const inputKeys = ["worktree", ...(options.pin ? ["sha"] : []), ...(options.squash ? ["message"] : [])];
  return {
    kind: "push",
    pin: options.pin === true,
    sign: options.sign === true,
    squash: options.squash === true,
    force: options.force === true,
    timeoutMs: options.timeout === undefined ? DEFAULT_PUSH_TIMEOUT_MS : parseDuration(options.timeout),
    secrets: [],
    inputKeys,
    ...(options.slot !== undefined ? { slot: options.slot } : {}),
  };
}

/** The push's start for one run: the Binding and its base, the branch, the pin, the ledger's pairs. */
export function pushStartOf(
  parts: PushParts,
  ref: RepoRef & { url: string; base?: string },
  branch: string,
  input: { sha?: string; message?: string } | undefined,
  pairs?: readonly Pair[],
): PushStartRequest {
  const pin = parts.pin ? input?.sha : undefined;
  if (parts.pin && (typeof pin !== "string" || !COMMIT_ID.test(pin))) {
    throw new Error(`push({ pin: true }): its input's sha is not a full commit id (got ${JSON.stringify(pin)})`);
  }
  const message = parts.squash ? input?.message : undefined;
  if (parts.squash && (typeof message !== "string" || message.trim() === "")) {
    throw new Error("push({ squash: true }): its input carries no message");
  }
  return {
    kind: "push",
    push: {
      repo: { gitDir: ref.gitDir, worktree: ref.worktree },
      url: ref.url,
      branch,
      ...(pin ? { pin } : {}),
      ...(parts.sign ? { sign: true } : {}),
      ...(message ? { squash: message } : {}),
      ...(parts.force ? { force: true } : {}),
      ...(ref.base ? { base: ref.base } : {}),
      ...(pairs?.length ? { pairs: [...pairs] } : {}),
    },
    timeoutMs: parts.timeoutMs,
  };
}

/** A file-body http's start for one run (ADR-0067): the definition's parts, the url's segments, and
 * the Worktree file as the body. */
export function fileStartOf(
  parts: HttpParts,
  worktree: string,
  run: { path: string; segments?: readonly string[]; sha256?: string },
): HttpStartRequest {
  if (typeof run?.path !== "string") throw new Error("http: `file()` gave no path");
  if (run.segments !== undefined && !run.segments.every((s) => typeof s === "string")) {
    throw new Error("http: `file()`'s segments are not a list of strings");
  }
  const http = startRequestOf(parts, run.segments ? { path: run.segments } : {});
  const contentType = parts.file?.contentType;
  // Null is "the definition names none", and only that (ADR-0068).
  const file = { worktree, path: run.path, ...(contentType ? { contentType } : {}), sha256: run.sha256 ?? null };
  return { ...http, body: { file } };
}

// --- The actor logic -------------------------------------------------------------------------------

type Settle = { type: "jr2.effect.settle"; output: unknown };
type Fault = { type: "jr2.effect.error"; error: unknown };

/** What a kind's hooks get: the run's ledger, the Workspace, and the call's signal. */
type KindContext = {
  ambient: AmbientHandles;
  binding: ReturnType<typeof boundRun>;
  id: string;
  slot: string;
  signal: AbortSignal;
  mark: (marker: Omit<EffectMarker, "kind" | "slot" | "effect">) => void;
  input: unknown;
};

/** How one Sandbox kind builds its start and what a restore may send again. */
type KindSpec = {
  kind: "http" | "push" | "command";
  idempotent: boolean;
  /** A restore that finds no Effect sends it again with only the pinned commit. */
  repeatsPinned: boolean;
  label: (ambient: AmbientHandles) => string;
  /** The Repo Slot the Effect runs on, written to its settled row. */
  repoOf: (ambient: AmbientHandles, slot: string) => string;
  /** The start for this run; `pinned` is the commit the intent row recorded. */
  build: (
    input: unknown,
    ambient: AmbientHandles,
    slot: string,
    pinned?: string,
    extra?: StartExtra,
    binding?: ReturnType<typeof boundRun>,
  ) => StartRequest;
  /** Run before a start is sent (a push: the last sync again, and the ledger's pair). */
  before?: (ctx: KindContext) => Promise<StartExtra>;
  /** Run on the Effector's settled output before it is ledgered (a push: the sync; an http: its
   * `output` schema). */
  finish?: (output: unknown, ctx: KindContext) => Promise<unknown>;
  /** What the wire's output is for the author, before it is ledgered (a command: `exited` 127 for one
   * that could not start, and the `output` schema). */
  read?: (output: unknown) => unknown;
  /** What a settled output becomes for the Machine. */
  deliver?: (output: unknown) => unknown;
  /** Why this start cannot be sent, as the kind's own output: a word an Agent or a Chart can say.
   * It settles before any intent row: nothing went out. */
  refuse?: (ctx: KindContext) => unknown;
  /** The fields of the settled row that a later Effect reads. */
  rowFields?: (ctx: KindContext) => { branch?: string; worktree?: string; repo?: string; url?: string };
};

/** `fresh`: the push's cut had `expect: "new"`, and no push of this run, in any of its Workspaces,
 * published its branch of this Repo yet, so the remote must not hold the branch (ADR-0075). */
type StartExtra = { pairs?: readonly Pair[]; fresh?: true };

/** An Effect's run: its abort, and — for a command, once its Effector is known — the
 * port its stop goes through (ADR-0067). */
type Running = { controller: AbortController; port?: EffectorPort };
const running = new WeakMap<AnyActorRef, Running>();

/** How long a stop's DELETE may take: the Effector answers once the command's group is gone,
 * SIGTERM then SIGKILL past its grace, within its poll's hold. */
const STOP_WAIT_MS = 60_000;

function sandboxLogic<I, O>(
  portFactory: EffectorPortFactory,
  parts: HttpParts | PushParts | CommandParts,
  spec: KindSpec,
): EffectLogic<I, O> {
  const logic: ActorLogic<EffectSnapshot<O, I>, EventObject, I> = {
    getInitialSnapshot: (_scope, input) => ({
      status: "active",
      output: undefined,
      error: undefined,
      input,
      effectId: randomUUID(),
    }),
    transition: (snapshot, event, { self, system }) => {
      if (snapshot.status !== "active") return snapshot;
      if (event.type === "jr2.effect.settle") {
        return { ...snapshot, status: "done", output: (event as Settle).output as O, input: undefined };
      }
      if (event.type === "jr2.effect.error") {
        return { ...snapshot, status: "error", error: (event as Fault).error, input: undefined };
      }
      if (event.type === "xstate.stop") {
        stopped(self, system, snapshot.effectId);
        return { ...snapshot, status: "stopped", input: undefined };
      }
      return snapshot;
    },
    start: (snapshot, { self, system }) => {
      if (snapshot.status !== "active") return;
      const controller = new AbortController();
      running.set(self, { controller });
      void drive(self, system, snapshot, spec, portFactory, controller.signal, parts).catch((error: unknown) => {
        if (controller.signal.aborted) return;
        // A fault ends the Effect: its Command objects go (ADR-0068).
        if (spec.kind === "command") releaseCommands(boundRun(system), snapshot.effectId);
        if (self.getSnapshot().status === "active") self.send({ type: "jr2.effect.error", error } as Fault);
      });
    },
    getPersistedSnapshot: (snapshot) => snapshot,
  };
  return Object.assign(logic, { effect: parts });
}

const slotName = (self: AnyActorRef): string => (typeof self.src === "string" ? self.src : self.id);

/** The Effector of the Workspace with this Sandbox. It rejects when there is none, which is a defect of the Instance or of
 * the config, and gives undefined when `signal` aborts first. `what`: the Effect, for the message. */
export async function effectorTargetOf(
  binding: ReturnType<typeof boundRun>,
  sandbox: string,
  what: string,
  signal: AbortSignal,
): Promise<EffectorTarget | undefined> {
  let target = binding?.effector?.({ sandbox: sandbox });
  // A host that has not read the status yet (a restart, a slow first list) knows no address and no
  // key, and none is missing: ask again, under a bound (ADR-0021: unknown is never loss).
  for (const until = Date.now() + UNKNOWN_TARGET_MS; target?.unknown !== undefined && Date.now() < until; ) {
    await sleep(UNKNOWN_TARGET_STEP_MS, signal);
    if (signal.aborted) return undefined;
    target = binding?.effector?.({ sandbox: sandbox });
  }
  if (target?.unknown !== undefined) {
    throw new Error(
      `${what} runs in the Effector of the Custodian of Sandbox "${sandbox}", and ` +
        `${target.unknown} after ${Math.round(UNKNOWN_TARGET_MS / 1000)}s; nothing was sent (ADR-0021, ADR-0068)`,
    );
  }
  if (!target) {
    throw new Error(
      `${what} runs in the Effector of the Custodian of Sandbox "${sandbox}", and this Orchestrator ` +
        "knows no address for it (ADR-0067)",
    );
  }
  // No key or no address of the Effector in the status: nothing can be sent, and no retry gives
  // one. A fault at once, never a loop (ADR-0058, ADR-0067).
  if (target.missing !== undefined) {
    throw new Error(
      `${what} runs in the Effector of the Custodian of Sandbox "${sandbox}", and ${target.missing}; ` +
        "nothing was sent (ADR-0058, ADR-0068)",
    );
  }
  return target;
}

async function drive<I, O>(
  self: AnyActorRef,
  system: AnyActorSystem,
  snapshot: EffectSnapshot<O, I>,
  spec: KindSpec,
  portFactory: EffectorPortFactory,
  signal: AbortSignal,
  parts: HttpParts | PushParts | CommandParts,
): Promise<void> {
  const binding = boundRun(system);
  const id = snapshot.effectId;
  const slot = slotName(self);
  const ambient = ambientHandlesFor(self);
  const now = (): string => new Date().toISOString();
  const mark = (marker: Omit<EffectMarker, "kind" | "slot" | "effect">): void =>
    binding?.marker?.({ kind: "effect", slot, ...machineOf(self), effect: id, ...marker });
  const settle = (output: unknown): void => {
    if (signal.aborted || self.getSnapshot().status !== "active") return;
    const saved = binding?.recordEffect?.(id, {
      state: "settled",
      kind: spec.kind,
      slot,
      ...machineOf(self),
      ...(ambient ? { sandbox: ambient.sandbox, ...repoField(spec, ambient, slot) } : {}),
      ...(ambient && spec.rowFields
        ? spec.rowFields({ ambient, binding, id, slot, signal, mark, input: snapshot.input })
        : {}),
      output,
      at: now(),
    });
    // Its Effector holds the answer of an http in a memory that each Effect there shares (ADR-0068).
    const sentTo = running.get(self)?.port;
    if (spec.kind === "http" && sentTo !== undefined) dropWhenSaved(sentTo, id, saved);
    mark({ stage: "settled", output: output as HttpOutput });
    self.send({ type: "jr2.effect.settle", output: spec.deliver ? spec.deliver(output) : output } satisfies Settle);
    // The outcome is read: the Effect's Command objects go, and the operator deletes their pods.
    if (spec.kind === "command") releaseCommands(binding, id);
  };
  const unknown = (reason: string): Unknown => ({ outcome: "unknown", reason });

  const row = binding?.effectRow?.(id);
  // A command whose outcome was read before a restart: a delete of its objects that the restart cut
  // is sent again.
  if (spec.kind === "command" && (row?.state === "settled" || row?.state === "aborted")) releaseCommands(binding, id);
  if (row?.state === "settled") {
    await Promise.resolve();
    if (!signal.aborted && self.getSnapshot().status === "active") {
      self.send({
        type: "jr2.effect.settle",
        output: spec.deliver ? spec.deliver(row.output) : row.output,
      } satisfies Settle);
    }
    return;
  }
  if (row?.state === "aborted") {
    settle(unknown("its state exited while it ran; not run again"));
    return;
  }

  if (!ambient) {
    throw new Error(
      `${spec.kind} "${slot}" runs in the Effector of a Workspace's Custodian, and its state is not inside a ` +
        "workspace() — invoke it from a Workspace's body (ADR-0067)",
    );
  }
  const target = await effectorTargetOf(binding, ambient.sandbox, `${spec.kind} "${slot}"`, signal);
  if (target === undefined) return;
  const pods = binding?.commandPods;
  const noPods = (): void => {
    if (spec.kind === "command" && pods === undefined) {
      throw new Error(
        `command "${slot}" runs in a Command pod, and this Orchestrator writes no Command object (ADR-0068)`,
      );
    }
  };
  const port = portFactory(target);
  // A command's stop, and the drop of the outcome of an http, go through this port (ADR-0067, ADR-0068).
  const run = running.get(self);
  if (run) run.port = port;
  const waits = effectWaits(binding, { self, id, slot });
  signal.addEventListener("abort", () => waits(undefined), { once: true });
  const ctx: KindContext = { ambient, binding, id, slot, signal, mark, input: snapshot.input };
  /** The Command object of the start in flight: its name and when it was written. */
  let pod: { name: string; since: number } | undefined;
  /** What the Command object's status has said while this Effect was followed (ADR-0068). */
  const watched = { seen: false, sawStart: false, endedAt: undefined as number | undefined, from: Date.now() };

  const find = async (): Promise<{ found: EffectState | undefined } | undefined> => {
    try {
      return { found: await retrying(() => port.find(id, signal), signal) };
    } catch (err) {
      if (signal.aborted || !(err instanceof EffectorForged)) throw err;
      settle(unknown(`${err.message}: the answer is not its Effector's; not run again`));
      return undefined;
    }
  };
  // The intent row keeps the time it was first written, as a dispatch's does: the row that names the
  // pinned commit is the same intent, and the Effect's time runs from its start.
  const intent = (pinned?: string): EffectRow => {
    const prior = binding?.effectRow?.(id);
    return {
      state: "intent",
      kind: spec.kind,
      slot,
      ...machineOf(self),
      placement: "sandbox",
      sandbox: ambient.sandbox,
      idempotent: spec.idempotent,
      ...(pinned ? { pinned } : {}),
      at: prior?.state === "intent" ? prior.at : now(),
    };
  };
  /** Not found where it was: the restore rule of the kind. */
  const notFound = async (pinned: string | undefined, why: string): Promise<void> => {
    if (spec.repeatsPinned && pinned) {
      mark({
        stage: "started",
        text: `${spec.label(ambient)} (sent again: only the pinned commit ${pinned.slice(0, 12)})`,
      });
      const extra = spec.before ? await spec.before(ctx) : {};
      if (signal.aborted) return;
      await send(spec.build(snapshot.input, ambient, slot, pinned, extra, binding), pinned);
      return;
    }
    if (spec.idempotent) {
      mark({ stage: "started", text: `${spec.label(ambient)} (sent again: it is idempotent)` });
      await send(spec.build(snapshot.input, ambient, slot, undefined, undefined, binding), undefined);
      return;
    }
    settle(unknown(`${why}; not run again`));
  };

  if (row?.state === "intent") {
    noPods();
    const pinned = "pinned" in row ? row.pinned : undefined;
    const asked = await find();
    if (!asked || signal.aborted) return;
    if (asked.found) {
      await follow(asked.found, pinned);
      return;
    }
    await notFound(pinned, "it was in flight when the Orchestrator restarted, and its Effector no longer holds it");
    return;
  }

  const refusal = spec.refuse?.(ctx);
  if (refusal !== undefined) {
    settle(refusal);
    return;
  }
  // A start that is refused needs no Command pod; one that is sent needs one.
  noPods();
  const extra = spec.before ? await spec.before(ctx) : {};
  if (signal.aborted) return;
  const req = spec.build(snapshot.input, ambient, slot, undefined, extra, binding);
  const big = tooLarge(req);
  if (big) {
    settle(big);
    return;
  }
  binding?.recordEffect?.(id, intent());
  mark({ stage: "started", text: spec.label(ambient) });
  await send(req, undefined);

  /** Write the Command object of one start, after the Effect's objects of an earlier start went;
   * the start carries its value. Undefined when the write failed: the Effect is settled then, as a
   * command that could not start. */
  async function commandFor(req: StartRequest): Promise<StartRequest | undefined> {
    if (req.kind !== "command" || pods === undefined) return req;
    try {
      await pods.release(id);
    } catch {
      // The sweep takes what this did not: a new object has a new value, so an old pod gives no
      // value that this start's Effector takes.
    }
    let made: { name: string; value: string };
    try {
      // The route of the Effect's Machine and its slot name the facts of the pod in the converged ConfigMap.
      const route = binding!.placementRoute!(self._parent);
      made = await pods.create({ workspace: ambient!.sandbox, route, slot, run: binding?.runId ?? "", effect: id });
    } catch (err) {
      if (signal.aborted) {
        // A create that the abort cut may have landed: its object goes too.
        releaseCommands(binding, id);
        return undefined;
      }
      settle(notStarted(`the Command object could not be written: ${(err as Error).message}`));
      return undefined;
    }
    if (signal.aborted) {
      // The abort came while the create was in flight: the stop's release ran before the object was
      // there and found none. Nothing will send its start, so it goes now (ADR-0068).
      releaseCommands(binding, id);
      return undefined;
    }
    pod = { name: made.name, since: Date.now() };
    // A new Command pod: what an earlier one said is not its word.
    Object.assign(watched, { seen: false, sawStart: false, endedAt: undefined, from: Date.now() });
    return { ...req, command: { ...req.command, value: made.value } };
  }

  async function send(first: StartRequest, pinned: string | undefined): Promise<void> {
    const req = await commandFor(first);
    if (req === undefined || signal.aborted) return;
    for (let wait = 250; ; wait = Math.min(wait * 2, RETRY_MAX_MS)) {
      let state: EffectState;
      try {
        state = await port.start(id, req, signal);
        waits(undefined);
      } catch (err) {
        if (signal.aborted) return;
        waits(err instanceof EffectorFull ? err.message : undefined);
        if (err instanceof EffectorRefused || err instanceof EffectorMalformed) throw err;
        if (!(err instanceof EffectorNotSent)) {
          const asked = await find();
          if (!asked || signal.aborted) return;
          if (asked.found) {
            await follow(asked.found, pinned);
            return;
          }
          await notFound(pinned, "its start may have reached its Effector, which does not hold it now");
          return;
        }
        await sleep(wait, signal);
        if (signal.aborted) return;
        continue;
      }
      await follow(state, pinned);
      return;
    }
  }

  /** Judge the Command object's status: true when it settled the Effect (or the Effect ended). */
  async function judged(stream: StreamFollower | undefined): Promise<boolean> {
    if (spec.kind !== "command" || pods === undefined) return false;
    const view: CommandView | undefined = pod ? pods.view(pod.name) : pods.ofEffect(id);
    if (view !== undefined && pod === undefined) pod = { name: view.name, since: view.created ?? watched.from };
    if (view !== undefined) watched.seen = true;
    watched.sawStart ||= commandStarted(view);
    const now = Date.now();
    const verdict = commandVerdict(view, {
      now,
      since: pod?.since ?? watched.from,
      timeoutMs: (parts as CommandParts).timeoutMs,
      synced: pods.synced,
      seen: watched.seen,
      sawStart: watched.sawStart,
    });
    if (verdict === undefined) return false;
    if (verdict.started) {
      // The command ran: the Effector's word on how it ended comes first, for a grace.
      watched.endedAt ??= now;
      if (now - watched.endedAt < COMMAND_TIMING.endGraceMs) return false;
    }
    mark({ stage: "output", by: "jr2", text: `${verdict.reason}: its Effector is asked to stop it\n` });
    const stopped = await port.stop(id, AbortSignal.timeout(STOP_WAIT_MS)).catch(() => undefined);
    await stream?.rest();
    if (signal.aborted) return true;
    const said = stopped?.state === "settled" ? stopped.output : undefined;
    const read = (raw: NonNullable<EffectState["output"]>): unknown => (spec.read ? spec.read(raw) : raw);
    if (verdict.started) {
      settle(said ? read(said) : unknown(`${verdict.reason}, and its Effector gave no outcome`));
    } else {
      // A command that did not start has the form of one that could not start (ADR-0067), unless the
      // Effector says that it ran.
      settle(said !== undefined && said.outcome !== "unknown" ? read(said) : notStarted(verdict.reason));
    }
    return true;
  }

  async function follow(first: EffectState, pinned: string | undefined): Promise<void> {
    if (spec.kind !== "command" || pods === undefined) return followed(first, pinned);
    const told = followCommandWait(() => (pod ? pods.view(pod.name) : pods.ofEffect(id)), waits);
    try {
      await followed(first, pinned);
    } finally {
      told();
    }
  }

  async function followed(first: EffectState, pinned: string | undefined): Promise<void> {
    let state = first;
    // The commit the Effector pinned goes to the intent row, saved at the write: a restore repeats
    // only it.
    if (state.pinned && state.pinned !== pinned) {
      pinned = state.pinned;
      binding?.recordEffect?.(id, intent(pinned));
    }
    // What a command writes goes to the feed while it runs. The outcome does not depend on it (effector-stream.ts).
    // With `tail: 0` nothing of it does: the Effector has no stream of such a command, and nobody asks for one (ADR-0068).
    const { replica } = state;
    const stream =
      spec.kind === "command" && (parts as CommandParts).tail > 0
        ? followStream((offset, own) => port.stream(replica, id, offset, own), mark, signal, [
            ["run", binding?.runId],
            ["effect", id],
          ])
        : undefined;
    try {
      for (;;) {
        if (state.state === "settled" && state.output) {
          await stream?.rest();
          if (signal.aborted) return;
          const raw = spec.read ? spec.read(state.output) : state.output;
          const output = spec.finish ? await spec.finish(raw, ctx) : raw;
          if (signal.aborted) return;
          settle(output);
          return;
        }
        if (state.state === "unknown") {
          const asked = await find();
          if (!asked || signal.aborted) return;
          if (!asked.found) {
            // A start that goes out again has a stream of its own.
            stream?.stop();
            await notFound(pinned, "its Effector no longer holds it (it restarted)");
            return;
          }
          state = asked.found;
          continue;
        }
        if (await judged(stream)) return;
        if (signal.aborted) return;
        try {
          state = await port.poll(state.replica, id, signal);
        } catch (err) {
          if (signal.aborted) return;
          if (err instanceof EffectorRefused || err instanceof EffectorMalformed) throw err;
          state = { effect: id, replica: state.replica, state: "unknown" };
        }
        if (signal.aborted) return;
      }
    } finally {
      stream?.stop();
    }
  }
}

/** How long the Effector has to say how a command ended, after its Command pod ended or went
 * (ADR-0068). A seam for the tests. */
export const COMMAND_TIMING = { endGraceMs: 30_000 };

/** Delete each Command object of an Effect, in the background: the sweep takes what a failed
 * delete leaves (ADR-0068). `done`: it runs after the delete, and never after one that failed. */
function releaseCommands(binding: ReturnType<typeof boundRun>, effect: string, done: () => void = () => {}): void {
  binding?.commandPods?.release(effect).then(done, (err: unknown) => {
    console.warn(
      orchestratorLine("command-delete-failed", ["run", binding?.runId], ["effect", effect], ["error", errorOf(err)]),
    );
  });
}

/** The settled row's Repo Slot, or none when the Workspace does not name one the kind can run on.
 */
function repoField(spec: KindSpec, ambient: AmbientHandles, slot: string): { repo?: string } {
  try {
    return { repo: spec.repoOf(ambient, slot) };
  } catch {
    return {};
  }
}

function stopped(self: AnyActorRef, system: AnyActorSystem, effectId: string): void {
  const run = running.get(self);
  run?.controller.abort();
  running.delete(self);
  const binding = boundRun(system);
  if (binding?.hostStopping) return;
  const row = binding?.effectRow?.(effectId);
  if (row?.state !== "intent" || !("sandbox" in row)) return;
  // A command is stopped where it runs: one DELETE on its own path, and its Effector
  // has the Command pod's guest agent end its process group (ADR-0067). A push and a file-body http are one request
  // each, and have no stop.
  // What the stop's answer says goes to the feed after the abort's line: the outcome the Effector
  // settled it with (`exited` with the signal), or that the stop did not reach it. It is sent at once,
  // while a start may still be on the wire: the Effector keeps a stop of an id it does not hold, and
  // the start that arrives after it runs nothing.
  const port = row.kind === "command" ? run?.port : undefined;
  // The Command objects go after the stop answered, or failed: the operator then deletes the pod,
  // and its guest agent's connection ends, which kills what still runs there (ADR-0068).
  const release = () => {
    // Each program is in the pod of the object, so the delete ends what the stop did not.
    if (row.kind === "command") releaseCommands(binding, effectId, () => programsGone(binding, effectId));
  };
  if (port === undefined) release();
  port
    ?.stop(effectId, AbortSignal.timeout(STOP_WAIT_MS))
    .finally(release)
    .then(
      (state) => {
        binding?.marker?.({
          kind: "effect",
          slot: row.slot,
          ...machineOf(self),
          effect: effectId,
          stage: "aborted",
          text: stoppedText(state),
        });
      },
      (err: unknown) => {
        binding?.marker?.({
          kind: "effect",
          slot: row.slot,
          ...machineOf(self),
          effect: effectId,
          stage: "aborted",
          text: `the stop did not reach its Effector (${err instanceof Error ? err.message : String(err)}); it may run until its timeout`,
        });
      },
    );
  const saved = binding?.recordEffect?.(
    effectId,
    {
      state: "aborted",
      kind: row.kind,
      slot: row.slot,
      ...(row.kind === "command" ? { left: { in: "command-pod", sandbox: row.sandbox } } : {}),
      at: new Date().toISOString(),
    },
    "with-transition",
  );
  binding?.marker?.({
    kind: "effect",
    slot: row.slot,
    ...machineOf(self),
    effect: effectId,
    stage: "aborted",
    text: port
      ? "its state exited while it ran: its Effector was asked to stop it; outcome unknown"
      : "its state exited while it ran: no longer followed; its Effector may still run it; outcome unknown",
  });
}

/** The feed's line for a stop's answer (ADR-0067): the outcome a stopped command settled with —
 * `exited` with the signal the stop sent last, and its code when the program caught SIGTERM; for
 * one stopped before its program started, `unknown` with the Effector's reason (it did not run);
 * for one that had ended first, that outcome. When no replica holds it, the start may not have
 * arrived yet: the Effector keeps the stop, and the line says that a start still on the way runs
 * nothing; one not settled within the stop's answer is said as such. */
function stoppedText(state: EffectState | undefined): string {
  if (state === undefined) {
    return "its Effector held no such Effect when asked to stop it; a start still on the way runs nothing";
  }
  const out = state.state === "settled" ? state.output : undefined;
  if (!out) return "its Effector had not settled it when the stop answered; outcome unknown";
  if (out.outcome === "exited" && "signal" in out) {
    return `its Effector stopped it: exited with ${out.signal}${out.code === undefined ? "" : `, code ${out.code}`}`;
  }
  if ((out.outcome === "unknown" || out.outcome === "not-started") && "reason" in out)
    return `its Effector stopped it: ${out.reason}`;
  return `its Effector stopped it: it had already ended (${out.outcome})`;
}

/** A start over the bytes an Effector reads is sent nowhere, and settles as its kind's own outcome
 * (ADR-0067): an http `refused`; a push `rejected` at stage `start` — nothing pushed; a command
 * `exited` 127 with the reason in its `stderr`, as each command that could not start. An Agent's pick parameter — a squash message, an argv part — can
 * reach the bound. */
function tooLarge(req: StartRequest): HttpOutput | PushWireOutput | CommandOutput | undefined {
  // A command's start carries its Command object's value too, written after this check: 200
  // characters at most (COMMAND_VALUE_PATTERN), with its field name.
  const bytes = Buffer.byteLength(JSON.stringify(req), "utf8") + (req.kind === "command" ? 216 : 0);
  if (bytes <= MAX_START_BYTES) return undefined;
  const reason = `the request is ${bytes} bytes, over the ${MAX_START_BYTES} bytes an Effector reads`;
  if (req.kind === "push") return { outcome: "rejected", stage: "start", reason: `${reason}; nothing was pushed` };
  if (req.kind === "command") return notStarted(reason);
  return { outcome: "refused", reason: `${reason}; nothing was sent` };
}

async function retrying<T>(call: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let wait = 250; ; wait = Math.min(wait * 2, RETRY_MAX_MS)) {
    try {
      return await call();
    } catch (err) {
      if (
        signal.aborted ||
        err instanceof EffectorRefused ||
        err instanceof EffectorMalformed ||
        err instanceof EffectorForged
      ) {
        throw err;
      }
      await sleep(wait, signal);
      if (signal.aborted) throw err;
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms / 2 + Math.random() * (ms / 2));
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function parseDuration(d: Duration): number {
  const n = Number.parseFloat(d);
  if (!(n > 0)) throw new Error(`timeout "${d}" is not a positive duration (like "30s", "5m")`);
  return d.endsWith("h") ? n * 3_600_000 : d.endsWith("m") ? n * 60_000 : n * 1000;
}

// --- The constructors, over an injected port factory (the unit tests' seam) ----------------------

export function pushWith<const O extends PushOptions>(
  portFactory: EffectorPortFactory,
  options?: O,
  syncPorts: SyncPortFactory = harnessSyncPort,
): EffectLogic<PushInput<O>, PushOutput> {
  const parts = pushParts(options);
  const repoOf = (ambient: AmbientHandles, slot: string) => slotOf("push", slot, parts.slot, ambient);
  const syncOf = (ctx: KindContext) =>
    syncPorts(ctx.ambient.endpoint, ctx.binding?.harnessPinned?.(ctx.ambient.sandbox));
  const worktreeOf = (input: unknown) => (input as { worktree?: unknown } | undefined)?.worktree;
  /** The target of this push: the cut's row. `refuse` has run, so a build finds one; a restored push
   * finds it too, because a row outlives the restart. */
  const targetOf = (ctx: Pick<KindContext, "ambient" | "binding" | "input" | "slot">) => {
    const found = cutTargetOf(worktreeOf(ctx.input), ctx, { repo: repoOf(ctx.ambient, ctx.slot) });
    if ("fault" in found) throw new Error(`push "${ctx.slot}": ${found.fault}`);
    return found.target as { repo: string; path: string; branch: string; expect?: "new" };
  };
  return sandboxLogic(portFactory, parts, {
    kind: "push",
    idempotent: false,
    repeatsPinned: true,
    label: () => `push${parts.sign ? " (signed)" : ""}`,
    repoOf,
    // Anything a Chart or a pick can say, so it is output (ADR-0067): `rejected` at stage start.
    refuse: (ctx) => {
      const found = cutTargetOf(worktreeOf(ctx.input), ctx, { repo: repoOf(ctx.ambient, ctx.slot) });
      const fault =
        "fault" in found
          ? found.fault
          : found.target.branch === null
            ? `${found.target.path} is detached: a push publishes the branch of a Worktree, and it holds none`
            : undefined;
      if (fault === undefined) return undefined;
      return { outcome: "rejected", stage: "start", reason: `${fault}; nothing was pushed` };
    },
    rowFields: (ctx) => {
      const found = cutTargetOf(worktreeOf(ctx.input), ctx, { repo: repoOf(ctx.ambient, ctx.slot) });
      if ("fault" in found || found.target.branch === null) return {};
      const url = ctx.ambient.bindings?.[found.target.repo];
      return { branch: found.target.branch, ...(url !== undefined ? { url } : {}) };
    },
    build: (input, ambient, slot, pinned, extra, binding) => {
      const target = targetOf({ ambient, binding, input, slot });
      // The Binding's base names the LFS server that the push uploads to (ADR-0051, ADR-0067). It is
      // the run's own Binding's, never what the pod's attach reported: an Agent cannot choose it.
      const base = ambient.bindingBases?.[target.repo];
      const ref = { ...repoRefOf(ambient, target.repo, target.path), ...(base ? { base } : {}) };
      const req = pushStartOf(parts, ref, target.branch, input as { sha?: string; message?: string }, extra?.pairs);
      if (pinned) req.push.pin = pinned;
      if (extra?.fresh) req.push.fresh = true;
      return req;
    },
    // Every push of this Repo Slot's branch that published gives the Effector a pair, oldest first
    // (ADR-0067). The newest one's sync, when it did not finish, runs again first, in this push's
    // Worktree and from the bundle the row keeps while it is the newest
    // push and its sync did not finish (`dropSavedTails`); the push does not depend on it.
    before: async (ctx) => {
      const rows = ctx.binding?.effectRows?.() ?? {};
      const repo = repoOf(ctx.ambient, ctx.slot);
      const target = targetOf(ctx);
      const last = lastPushOf(rows, ctx.ambient.sandbox, repo, target.branch, ctx.id);
      // The cut's `expect: "new"` was checked in the Agents' domain, which can write the cut's
      // answer. So the first push of that branch in the run checks it again where no Agent writes:
      // the Effector's push refuses a branch that the remote holds (ADR-0075). A push of another
      // Workspace of the run (a nested one, or the one around it) that published the branch of this
      // Repo makes this push a later one.
      if (last === undefined) {
        if (target.expect !== "new") return {};
        const push = { url: ctx.ambient.bindings?.[repo], branch: target.branch };
        return publishedInRun(rows, push, ctx.id) ? {} : { fresh: true };
      }
      const { row, rowId, output } = last;
      if (output.sync === "busy" || output.sync === "not-synced") {
        const answer = await syncOf(ctx).sync(
          {
            worktree: target.path,
            branch: target.branch,
            published: output.published,
            source: output.source,
            ...(typeof output.bundle === "string" ? { bundle: output.bundle } : {}),
          },
          ctx.signal,
        );
        if (ctx.signal.aborted) return {};
        ctx.mark({
          stage: "output",
          by: "jr2",
          text: `the last push's sync, run again before this push: ${answer.sync}\n`,
        });
        ctx.binding?.recordEffect?.(rowId, { ...row, output: { ...output, ...syncFields(answer) } });
      }
      // Each row's `squashed` rides beside its pair: a push that maps the same commit names what it is.
      return { pairs: pushPairsOf(rows, ctx.ambient.sandbox, repo, target.branch, ctx.id) };
    },
    // After every pushed outcome whose published commit is not the Agent's own — signed copies, or
    // one squashed commit, signed or not (ADR-0067): the sync, in the Workspace's Harness, from the
    // bundle the Effector wrote, a push that published nothing new (a pair or cherry that mapped
    // the published tip) included. The decision keys on published != source, never on `sign`. A
    // push of the Agent's own commit is `skipped`, nothing to send.
    finish: async (output, ctx) => {
      const o = output as PushWireOutput;
      if (o.outcome !== "pushed") return o;
      if (o.published === o.source) return { ...o, sync: "skipped" satisfies SyncState };
      const target = targetOf(ctx);
      const answer = await syncOf(ctx).sync(
        {
          worktree: target.path,
          branch: target.branch,
          published: o.published,
          source: o.source,
          ...(o.bundle !== undefined ? { bundle: o.bundle } : {}),
        },
        ctx.signal,
      );
      return { ...o, ...syncFields(answer) };
    },
    deliver: (output) => {
      const o = output as PushWireOutput;
      if (o.outcome !== "pushed" || o.bundle === undefined) return o;
      const { bundle: _bundle, ...rest } = o;
      return rest;
    },
  }) as EffectLogic<PushInput<O>, PushOutput>;
}

/** The sync's answer as the output's fields: its state, and its reason when it moved nothing. */
function syncFields(answer: SyncAnswer): { sync: SyncState; syncReason?: string } {
  return {
    sync: answer.sync,
    ...("reason" in answer && answer.sync !== "skipped" ? { syncReason: answer.reason } : {}),
  };
}

export { lastPushOf };

/** An http whose body is a Worktree file (ADR-0067), over an injected port factory — the seam
 * `http()` and the unit tests share. It runs in the Effector of the Custodian of the Workspace whose
 * body invokes it. */
export function httpFileWith<
  S extends z.ZodType | undefined = undefined,
  const U extends HttpDefinition<S>["url"] = string,
  const A extends HttpDefinition<S>["auth"] = undefined,
  const H extends HttpDefinition<S>["headers"] = undefined,
  O extends z.ZodType | undefined = undefined,
>(
  portFactory: EffectorPortFactory,
  def: HttpDefinition<S, HttpMethod, O> & { url: U; auth?: A; headers?: H; output?: O },
): EffectLogic<S extends z.ZodType ? z.infer<S> : void, HttpOutput<SchemaValue<O>>, OpenOf<HttpOpenParts<U, A, H>>>;
export function httpFileWith<S extends z.ZodType | undefined = undefined>(
  portFactory: EffectorPortFactory,
  def: AnyHttpDefinition<S>,
): EffectLogic<S extends z.ZodType ? z.infer<S> : void, HttpOutput<unknown>> {
  // Open parts (ADR-0054), as http's own: the unbound logic binds by building this Effect again,
  // whole, with the composer's url or secret — a file body changes where it runs, not how it binds.
  const unbound = openHttpOf(def, (bound) => httpFileWith(portFactory, bound));
  if (unbound) return unbound as EffectLogic<S extends z.ZodType ? z.infer<S> : void, HttpOutput<unknown>>;
  const parts = httpParts(def);
  const body = def.body!.file;
  const fromInput = <T>(v: FromInput<S, T> | undefined, input: unknown): T | undefined =>
    typeof v === "function" ? (v as (i: unknown) => T)(input) : v;
  return sandboxLogic(portFactory, parts, {
    kind: "http",
    idempotent: parts.idempotent,
    repeatsPinned: false,
    // With no Repo Slot the file is in `/work`, which is no Worktree (ADR-0051).
    label: (ambient) =>
      `http ${parts.method} ${parts.target.scheme}://${parts.target.host} ` +
      (Object.keys(ambient.repos).length === 0 ? "(a file of /work)" : "(a Worktree file)"),
    repoOf: (ambient, slot) => slotOf("http", slot, undefined, ambient),
    // The same row check as a push: a word of a Chart must not choose what leaves the Sandbox with a
    // credential. `refused`, the kind's own form.
    refuse: (ctx) => {
      const named = (ctx.input as { worktree?: unknown } | undefined)?.worktree;
      if (Object.keys(ctx.ambient.repos).length === 0) {
        return named === undefined
          ? undefined
          : { outcome: "refused", reason: `no Worktree in a Workspace with no Repo Slot; nothing was sent` };
      }
      if (named === undefined) {
        throw new Error(
          `http "${ctx.slot}" reads a Worktree file, under a Workspace with Repo Slots, and its input names no \`worktree\``,
        );
      }
      const found = cutTargetOf(named, ctx, {});
      return "fault" in found ? { outcome: "refused", reason: `${found.fault}; nothing was sent` } : undefined;
    },
    build: (input, ambient, slot) => {
      const { worktree: named, ...rest } = (input ?? {}) as { worktree?: string };
      let value: unknown = rest;
      if (def.input !== undefined) {
        const parsed = def.input.safeParse(rest);
        if (!parsed.success) throw new Error(`http "${slot}": its input does not match the definition's input schema`);
        value = parsed.data;
      }
      // With no Repo Slot the file is in `/work`, which its steps share (ADR-0051).
      const worktree = named === undefined ? "." : posix.relative(WORK_ROOT, named);
      const segments = fromInput<readonly string[]>(body.segments, value);
      return fileStartOf(parts, worktree, {
        path: fromInput<string>(body.path, value)!,
        ...(segments !== undefined ? { segments } : {}),
        // As text whatever the function gives: the Effector refuses `undefined` as it does each value
        // that is no sha256, and a lost value is never "no check" (ADR-0067, ADR-0068).
        ...(body.sha256 !== undefined ? { sha256: String(fromInput<string>(body.sha256, value)) } : {}),
      });
    },
    finish: async (output) => httpAnswerOf(def.output, parts, output as HttpWireOutput),
  });
}

/** A command with a secret, a `pin` or `files`: it runs in a Command pod, and the Effector of its
 * Workspace's Custodian drives it (ADR-0068). `schema` is its `output` schema. */
export function podCommandWith(
  portFactory: EffectorPortFactory,
  parts: CommandParts,
  schema?: z.ZodType,
): EffectLogic<unknown, AnyCommandOutput> {
  /** What this run starts, or why it cannot start: a word that an Agent or a Chart can say, so it is
   * output, as a command that could not start (ADR-0067). A defect of the Machine is a throw. */
  const runOf = ({ ambient, binding, input, slot }: Pick<KindContext, "ambient" | "binding" | "input" | "slot">) => {
    const given = (input ?? {}) as { worktree?: unknown; sha?: unknown };
    const slots = Object.keys(ambient.repos);
    if (slots.length === 0 && runsOnCommit(parts)) {
      throw new Error(
        `command "${slot}" runs under a Workspace with no Repo Slot: ${needsASlot("command", { commit: true, pin: parts.pin })} (ADR-0051)`,
      );
    }
    // With no Repo Slot a `from` file is in `/work`, which its steps share (ADR-0051).
    let worktree = ".";
    let clone: { repo: RepoRef; url: string; branch: string; pin?: string } | undefined;
    if (given.worktree !== undefined && (parts.worktree === false || slots.length === 0)) {
      const why = parts.worktree === false ? "it is `worktree: false`" : "its Workspace has no Repo Slot";
      return { fault: `its input names the Worktree ${echoed(given.worktree)}, and ${why}` };
    }
    if (parts.worktree !== false && slots.length > 0) {
      if (given.worktree === undefined) {
        throw new Error(
          `command "${slot}" runs under a Workspace with Repo Slots (${slots.join(", ")}) and its input names no ` +
            "`worktree`: say which, a Worktree that a cut gave (ADR-0067)",
        );
      }
      const found = cutTargetOf(given.worktree, { ambient, binding }, {});
      if ("fault" in found) return found;
      const { url, ...repo } = repoRefOf(ambient, found.target.repo, found.target.path);
      worktree = repo.worktree;
      if (runsOnCommit(parts)) {
        const { branch } = found.target;
        if (branch === null)
          return { fault: `${found.target.path} is detached, and the command runs on a commit of a branch` };
        if (parts.pin && !(typeof given.sha === "string" && COMMIT_ID.test(given.sha))) {
          throw new Error(`command "${slot}" (pin): its input's sha is not a full commit id`);
        }
        clone = { repo, url, branch, ...(parts.pin ? { pin: given.sha as string } : {}) };
      }
    }
    const argv = argvOf(slot, parts, input);
    const bad = argvFault(argv);
    if (bad !== undefined) return { fault: bad };
    const files = commandFilesOf(slot, parts, input, worktree);
    return "fault" in files ? files : { argv, ...files, ...(clone ? { clone } : {}) };
  };
  return sandboxLogic(portFactory, parts, {
    kind: "command",
    idempotent: parts.idempotent === true,
    repeatsPinned: false,
    label: () => argvText(parts.argv).join(" "),
    repoOf: (ambient, slot) => slotOf("command", slot, undefined, ambient),
    refuse: (ctx) => {
      const run = runOf(ctx);
      return "fault" in run ? notStarted(run.fault) : undefined;
    },
    build: (input, ambient, slot, _pinned, _extra, binding) => {
      const run = runOf({ input, ambient, slot, binding });
      if ("fault" in run) throw new Error(`command "${slot}": ${run.fault}`);
      return commandStartOf(parts, run);
    },
    read: (output) => podOutputOf(parts, schema, output as CommandPodOutput),
  });
}

/**
 * Make a `push` Effect: it pushes the branch of a Worktree to the Binding of its Repo Slot.
 * Put it in `actors`, and invoke it from the body of a `workspace()`: `actors: { publish: push({
 * sign: true }) }`.
 *
 * Its input names the Worktree: `{ worktree }`. It has no branch. jr2 reads the branch from the
 * `worktree()` cut of that path, so an Agent that moves `HEAD` does not change what jr2 pushes.
 *
 * It runs in the Effector of the Workspace's Custodian, with the push credential of the
 * `git.credentials` entry that the Binding matches. The Agent never reads that credential. It
 * pushes one commit: the tip of the Agent's branch when the Effect starts, or, with `pin`, the
 * commit that the input names. After an Orchestrator restart, jr2 pushes only that same commit
 * again. With `sign` or `squash`, the commit on the remote is not the Agent's own. Then jr2 moves
 * the Agent's branch to it.
 *
 * Every outcome is output (`PushOutput`): `pushed`, `rejected`, `diverged` or `unknown`. A
 * `worktree` that no cut made in this Sandbox, a Worktree of another Repo Slot, and a detached
 * Worktree are `rejected` at `stage` `start`, and nothing is pushed. Each field of
 * {@link PushOptions} tells what it refuses. When it starts, it also refuses a push
 * outside a Workspace: `push "<slot>" runs in the Effector of a Workspace's Custodian, and its state is
 * not inside a workspace() — invoke it from a Workspace's body (ADR-0067)`.
 *
 * @param options - Optional. Each field tells what it does.
 * @returns An Effect, for `actors`.
 *
 * @example
 * ```ts
 * import { z } from "zod";
 * import {
 *   agent,
 *   defineEvent,
 *   fail,
 *   isReady,
 *   jr2Setup,
 *   passed,
 *   push,
 *   workspace,
 *   worktree,
 *   type Workspaced,
 * } from "@jr2/orchestrator";
 *
 * const committed = defineEvent({
 *   name: "committed",
 *   description: "Say that the fix is committed.",
 *   input: z.object({}),
 * });
 *
 * type Input = Workspaced<{}, "app">;
 *
 * const fixTree = (context: Input) => `${context.workspace.repos.app}/fix` as const;
 *
 * const body = jr2Setup({
 *   types: {} as { context: Input; input: Input },
 *   events: [committed],
 *   actors: {
 *     coder: agent({
 *       model: "anthropic/claude-haiku-5-5",
 *       instructions: "You are a careful engineer.",
 *     }),
 *     cut: worktree(),
 *     publish: push({ sign: true }),
 *     fail: fail(),
 *   },
 * }).createMachine({
 *   id: "fix-test",
 *   context: ({ input }) => input,
 *   on: { "workspace.lost": ".failed", "agent.fault": ".failed" },
 *   initial: "cutting",
 *   states: {
 *     cutting: {
 *       invoke: {
 *         src: "cut",
 *         input: ({ context }) => ({ path: fixTree(context), branch: "fix-test" }),
 *         onDone: [{ guard: ({ event }) => isReady(event.output), target: "coding" }, { target: "notCut" }],
 *       },
 *     },
 *     coding: {
 *       invoke: {
 *         src: "coder",
 *         input: ({ context }) => ({ prompt: "Fix the failing test, and commit the fix.", cwd: fixTree(context) }),
 *       },
 *       // The Agent moves the Machine on with a pick. An Agent's actor never ends, so `onDone`
 *       // never fires.
 *       on: { committed: "publishing" },
 *     },
 *     publishing: {
 *       invoke: {
 *         src: "publish",
 *         // jr2 reads the branch from the cut of this Worktree.
 *         input: ({ context }) => ({ worktree: fixTree(context) }),
 *         onDone: [
 *           { guard: ({ event }) => passed(event.output), target: "done" },
 *           { target: "failed" },
 *         ],
 *       },
 *     },
 *     done: { type: "final" },
 *     notCut: { invoke: { src: "fail", input: { reason: "the Worktree was not cut" } } },
 *     // Not a final state: the run ends `failed`, and the Workspace deletes the Sandbox.
 *     failed: { invoke: { src: "fail", input: { reason: "the fix was not pushed" } } },
 *   },
 * });
 *
 * export const machine = workspace(body, {
 *   repos: { app: { url: "https://github.com/you/app.git" } },
 * });
 * ```
 *
 * @see docs/guides/push-and-sign-a-branch.md
 * @see docs/concepts/effects.md
 * @see docs/guides/give-the-cluster-git-credentials.md
 * @see docs/reference/decisions/0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md
 * @see docs/reference/decisions/0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md
 */
export function push<const O extends PushOptions>(options?: O): EffectLogic<PushInput<O>, PushOutput> {
  // After an Orchestrator restart, a push is sent again with only the commit its intent row holds
  // (ADR-0067): a run is a function of the commit, never of the Agent's tip now.
  return pushWith(sandboxEffectorPort, options);
}
