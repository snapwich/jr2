// `workspace(body, { input, image, user, repos, resources, workGroup })` (ADR-0012, ADR-0049, ADR-0051,
// ADR-0060, ADR-0075): the jr2-owned wrapper Machine that owns ONLY Sandbox lifecycle — provision the Sandbox
// (out of the STATIC `image`/`user`/`repos`/`resources` options it carries) + clone each Repo
// Slot, run the author's body Machine inside it as the named slot `body`, with
// `{ workspace: { repos } }` appended to its input (the mechanism-facing endpoint/sandbox
// are published ambiently — ADR-0016, ambient.ts), and destroy the Sandbox when the body reaches a
// final state or fails (ADR-0073). Teardown lives INSIDE the
// wrapper's own states because an xstate stop is synchronous — multi-step async cleanup must be
// states the machine transitions through itself, which forces the thing that provisions to also
// observe the body's completion (the ADR's load-bearing argument). There is no retain policy: a
// body that parks in a non-final state keeps its Sandbox alive by construction; agent-sandbox's
// delete at the shutdown time that the last Lease set is the backstop for the paths no machine can
// cover (kill -9, body error).
//
// The SandboxPort is HOST infrastructure reached via the run binding (like the registration
// table): one cluster per orchestrator instance, so the port rides `RunHostOptions.sandbox`,
// never workflow code — `workspace` stays a plain static import (ADR-0011 doctrine) and unit
// tests bind a fake port. Every port operation is invoked from a state that RE-RUNS on restore
// (invoked actors re-execute from persisted input), so every operation must be idempotent.
//
// The lifecycle (ADR-0012, ADR-0064): `placing` writes the Sandbox and waits, with no deadline,
// for its pod to be scheduled; `provisioning` waits for Ready under a budget that starts there;
// `attaching` runs the Harness's attach; `running` runs the body; `teardown` destroys. A Failure from
// the body (ADR-0073) goes to `failing`, which destroys as `teardown` does and then sends the same
// Failure up; a defect has no `onError` here, so it goes up at once. When no Machine catches it, the
// run faults and the Sandbox stays as evidence; when a Machine above catches it, the host deletes the
// Sandbox after the step (run-host.ts), so the next invoke of the same name does not take over the old
// pod.
//
// Restore-reconcile (ADR-0012, ADR-0021): every state from `placing` to `running` co-invokes the
// lease, and in `running` the lease judges Continuity from the Orchestrator's watch for its
// Sandbox (ADR-0063). Invoked callback actors restart on every (re)entry — including snapshot
// restore — so after an orchestrator restart the watch's first list is the reconcile: present and
// not Lost → nothing (agent admissions re-attach — ADR-0016); gone or Lost → the pod-local clone
// and any unpushed commits are gone, so it delivers `workspace.lost` INTO the restored body (same
// channel as `agent.fault`) and the body's policy decides. Never silently re-provision.

import { orchestratorLine } from "../lib/log.ts";
import { createHash } from "node:crypto";
import {
  assign,
  fromCallback,
  fromPromise,
  sendTo,
  setup,
  type AnyActorRef,
  type AnyStateMachine,
  type InputFrom,
  type OutputFrom,
  type StateMachine,
} from "xstate";
import type { z } from "zod";
import { registerAmbientHandles, type AmbientHandles } from "../turns/ambient.ts";
import { isAgent } from "../turns/agent.ts";
import { isEffect, programsGoneWith } from "../effects/effect.ts";
import { failLogic, failurePayload, isFailure, type Failure, type FailureInput } from "../turns/fail.ts";
import { refuseUnroutedLost } from "./mechanism-routes.ts";
import {
  actorRoute,
  actorSlotPath,
  assertNodeClass,
  assertRepoSlot,
  attachSandboxParts,
  attachWrapperBody,
  composesSandbox,
  customizeLine,
  open,
  repoSlotState,
  sandboxPartsOf,
  wrapperBodyOf,
  type Binding,
  type JR2Repos,
  type JR2Wrapper,
  type RepoSlot,
  type SandboxParts,
  type WrapperActors,
} from "./parts.ts";
import type { HarnessPinned } from "../turns/harness-transport.ts";
import {
  actorPath,
  runBindingOf,
  type AnyActorSystem,
  type FinalRead,
  type RunBinding,
  type PlacingWait,
  type ReplacementWait,
} from "../turns/registration.ts";
import { containerEndIncident, incidentKey, restartIncidents } from "../turns/incidents.ts";
import type { PlacingOutcome, WorkspaceStartOutcome } from "../turns/tap.ts";
import { sweptReadsDone, sweptReadsLost, type HarnessRestarts, type MemoryKill } from "../turns/actor.ts";
import { assertSize, assertUserSeat, userSeatOf, type Size, type UserContainer } from "../config/size.ts";
import { assertDockerAccess, dockerSeatOf, type DockerDaemon } from "../config/docker.ts";
import { parseEgressList, type EgressEntry } from "../config/egress.ts";
import {
  attachInputSchema,
  declaresRunInput,
  inputSchemaOf,
  parsedNestedDoor,
  invokingMachine,
  type HostInjectedInput,
} from "../turns/vocabulary.ts";
import type { PlacementRoute } from "../config/held-secrets.ts";

/** Lease cadence when the backend names none. Well inside the 30m that each renewal moves the
 * shutdown time on (ADR-0001), so a
 * few missed renewals in a row are survivable. It bounds only how long an orphan waits to be
 * reaped: loss is the watch's news, within seconds (ADR-0021, ADR-0063). */
export const DEFAULT_LEASE_INTERVAL_MS = 5 * 60_000;

/** Each renewal lands at the interval ±20% (ADR-0021), so Leases restored together after an
 * Orchestrator restart never renew in lockstep. */
const LEASE_JITTER = 0.2;

/**
 * When the lease renews next (ADR-0021), for a draw `random` in [0, 1]: every renewal at the
 * interval ±20%, and the FIRST within a fifth of it — spread, like the rest, but soon, because a
 * restore may follow an Orchestrator that was away for a while and the shutdown time has been
 * coming nearer since its last renewal. Exported for the tests; the lease draws `Math.random()`.
 */
export function leaseDelay(interval: number, which: "first" | "next", random: number): number {
  if (which === "first") return interval * LEASE_JITTER * random;
  return interval * (1 - LEASE_JITTER + 2 * LEASE_JITTER * random);
}

// What the workspace hands the BODY (ADR-0012, ADR-0016): worktree geography only, keyed by Repo
// Slot (ADR-0051) — so a path a prompt names is right in every Instance that consumes the Machine.
// `endpoint` and `sandbox` are mechanism-internal — the Agent actor resolves them ambiently from
// the enclosing wrapper (ambient.ts), so a workflow can no longer forget to thread them (the
// baba71f incident: `sandbox` omitted, every tool call 403'd, fail-closed but silent).
//
// `TSlots` has NO default on purpose (ADR-0050): a body names the slots it reads, and
// `workspace()` holds those names to the ones the wrapper declares. A default of `string` would
// type `repos` as `Record<string, string>`, under which a misspelled slot reads as a path — the
// silent widening the slot key exists to refuse. `string` WRITTEN is a different statement: the
// body names no slot at all — it enumerates them, in the order the composer wrote — which is the
// body under a wrapper that declares its map Open (`repos: open`, ADR-0051), where the slots are
// the composer's words and no body could name them.
/**
 * What the body of a `workspace()` gets as `input.workspace`: the folder of each Repo Slot. A path
 * is correct in each Instance that registers the Machine.
 *
 * `TSlots` is the names of the Repo Slots that the body reads. `workspace()` refuses a body that
 * names a slot that the Workspace does not have. Write `string` for a body that names no slot and
 * reads the folders in the order of `repos`, as under `repos: open`. Write `never` for a
 * Workspace with no Repo Slot: its handles are `{ repos: {} }`, and its Agents work in `/work`.
 */
// `[TSlots] extends [never]`, not `TSlots extends never`: a bare `never` would distribute to `never`.
export type WorkspaceHandles<TSlots extends string> = [TSlots] extends [never]
  ? { repos: Record<never, string> }
  : SlotHandles<TSlots>;

/** The handles of a Workspace that declares Repo Slots. @internal */
type SlotHandles<TSlots extends string> = {
  /** The folder of each Repo Slot, `/work/<slot>`, in the order that `repos` declares the slots.
   * `${handle}/default` is the clone, on the Binding's base. Any other Worktree is one the Machine
   * cut with `worktree()`. */
  repos: { [K in TSlots]: `/work/${K}` };
};

// The composition is the whole reason the door is declared on the wrapper and not on the body
// (ADR-0033): `Workspaced<RunInput, Slot>` is what the body receives, `RunInput` is what a caller
// may send, and no caller can send `workspace` (the handles do not exist until a Sandbox is
// provisioned and attached). Naming it here keeps the body from hand-copying
// {@link WorkspaceHandles}, which drifts. The slot argument is required, never defaulted, so
// `workspace.repos.<slot>` is typed by the same keys the wrapper declares (ADR-0050, ADR-0051).
//
// The wrapper passes its input through UNTOUCHED, so a ROOT-placed wrapper's body also receives
// what the host injected beside the door — `HostInjectedInput` today (the run's `instanceId`).
// That is outside this type on purpose: it depends on where the wrapper sits, and `Workspaced` is
// the composition the WRAPPER makes.
/**
 * The input of a `workspace()` body: the run input, plus `workspace`, the handles that the
 * Workspace adds (`workspace.repos`, the folder of each Repo Slot). Use it as the type of
 * the body's input.
 *
 * The first argument is the run input: the `input` schema of the `workspace()`. The second is the
 * Repo Slots that the body reads, by name (`"app"` or `"app" | "docs"`). Under `repos: open`, write
 * `string`: the body cannot know the names, so it reads the slots in order. For a `workspace()`
 * with no `repos`, write `never`. The second argument has no default.
 *
 * A body under a root `workspace()` also gets the fields of `HostInjectedInput`. Add them when the
 * body reads them: `Workspaced<HostInjectedInput & RunInput, "app">`.
 *
 * Its fields are the fields of the run input, and `workspace`. The run input can have no fields:
 * `Workspaced<z.infer<typeof door>, "app">` for the door `z.object({})` holds only `workspace`.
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
 *   workspace,
 *   worktree,
 *   type Workspaced,
 * } from "@jr2/orchestrator";
 *
 * const done = defineEvent({
 *   name: "done",
 *   description: "Call this when REVIEW.md is written.",
 *   input: z.object({}),
 * });
 * const runInput = z.object({ sha: z.string() });
 * type BodyInput = Workspaced<z.infer<typeof runInput>, "app">;
 *
 * // A handle is the slot's folder: `/work/app`. A helper returns `as const`, so that the compiler
 * // sees the slot.
 * const reviewTree = (context: BodyInput) => `${context.workspace.repos.app}/review` as const;
 *
 * const body = jr2Setup({
 *   types: {} as { input: BodyInput; context: BodyInput },
 *   events: [done],
 *   actors: {
 *     reviewer: agent({
 *       model: "anthropic/claude-haiku-5-5",
 *       instructions: "You review one commit and write REVIEW.md.",
 *       workspace: "read",
 *     }),
 *     cut: worktree(),
 *     fail: fail(),
 *   },
 * }).createMachine({
 *   id: "review",
 *   context: ({ input }) => input,
 *   on: { "workspace.lost": ".lost", "agent.fault": ".failed" },
 *   initial: "cutting",
 *   states: {
 *     cutting: {
 *       invoke: {
 *         src: "cut",
 *         input: ({ context }) => ({ path: reviewTree(context), detach: context.sha }),
 *         onDone: [{ guard: ({ event }) => isReady(event.output), target: "reviewing" }, { target: "notCut" }],
 *       },
 *     },
 *     reviewing: {
 *       invoke: {
 *         src: "reviewer",
 *         input: ({ context }) => ({
 *           prompt: `Review commit ${context.sha}.`,
 *           cwd: reviewTree(context),
 *         }),
 *       },
 *       on: { done: "finished" },
 *     },
 *     finished: { type: "final" },
 *     notCut: { invoke: { src: "fail", input: { reason: "the Worktree was not cut" } } },
 *     failed: { invoke: { src: "fail", input: { reason: "the Agent's Turn could not go on" } } },
 *     lost: { invoke: { src: "fail", input: { reason: "the Sandbox is gone" } } },
 *   },
 * });
 *
 * export const machine = workspace(body, {
 *   input: runInput,
 *   repos: { app: "https://github.com/you/app.git" },
 * });
 * ```
 *
 * @see docs/concepts/workspaces.md
 * @see docs/guides/write-a-workflow.md
 * @see docs/reference/decisions/0012-workspace-wrapper-machine.md
 * @see docs/reference/decisions/0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md
 */
export type Workspaced<TInput, TSlots extends string> = WithoutEmptyIndex<TInput> & {
  workspace: WorkspaceHandles<TSlots>;
};

// `z.infer` of a door with no fields, `z.object({})`, is `Record<string, never>`: an index signature
// that says each key holds `never`. Intersected with the handles, it makes each assign of a body
// context fail (`n: number` is not `never`) with a diagnostic that does not name the cause. This
// removes that index signature, and only one whose value is `never`, so the named fields stay
// (`HostInjectedInput & Record<string, never>` keeps `instanceId: string`) and an input that is a
// real map (`Record<string, string>`) is not changed. The alternative, a separate type for the empty
// door, makes the author choose between two names for one statement.
// It is not `@internal`: the Reference then shows this TSDoc, so a reader of `Workspaced` sees that
// these are the fields of the run input. As plumbing, its page showed only the declaration.
/**
 * The fields of the run input `T`. A string index signature whose value is `never` is not one of
 * them: `z.infer` gives `Record<string, never>` for `z.object({})`, and this type makes it `{}`. The
 * named fields of `T` stay. A different `T` does not change.
 */
type WithoutEmptyIndex<T> = string extends keyof T
  ? [T[string & keyof T]] extends [never]
    ? { [K in keyof T as string extends K ? never : number extends K ? never : K]: T[K] }
    : T
  : T;

/**
 * What the watch says about a workspace (ADR-0021, ADR-0063): gone, or present — and, once its one
 * pod is gone or terminal, `lost` with the reason and the pod's own words. A Sandbox has one pod for
 * its life, so a Lost Sandbox never comes back; the watch judges identity by the pod UID that it
 * recorded on the CR before the attach.
 */
export type Continuity = ({ present: false } | { present: true; lost?: SandboxLoss }) & {
  /** The UID of the Sandbox's pod, or of the Workspace object when no pod was seen: the key of a
   * loss's Incident (ADR-0087). Absent when the port cannot tell. */
  uid?: string;
};

/** Why a Sandbox is Lost (ADR-0021): the pod's own reason (`Evicted`, `NodeShutdown`, ...) or the
 * watch's (`PodDeleted`, `NodeLost`, `PodFailed`, `PodSucceeded`), and its message. */
export type SandboxLoss = { reason: string; message: string };

/** What the port writes when a Workspace is placed (ADR-0012, ADR-0064). */
export type PlaceRequest = {
  name: string;
  runId: string;
  workflow: string;
  /** The Workspace's path in the run's Machine: the wrapper's actor ids joined by `/` (ADR-0012).
   * The port writes it on the CR, where the `jr2 workspace` verbs read it (ADR-0009). */
  path: string;
  /** The placement route from the registered Machine to this `workspace()` (`actorRoute`). With
   * `workflow`, it names the Custodian whose Held secrets and Effector `jr2 up` placed (ADR-0059). */
  route: PlacementRoute;
  image?: string;
  user?: string;
  workGroup?: number;
  /** The Held secrets the `workspace()`'s `secrets` list names (ADR-0059): the ones the Harness may
   * put in a confined child's env, by Stand-in (ADR-0076). Names, never a value. Absent → none. */
  secrets?: string[];
  repos: ProvisionedRepo[];
  resources?: Size;
  userResources?: Size;
  /** How far up the Harness reads an Agent's context files (ADR-0062). Absent → `"worktree"`. */
  projectContext?: "worktree" | "workspace";
  /** True when the Workspace has Docker access (ADR-0085): the pod gets the container `dockerd`,
   * whose daemon runs as root in the guest. Absent: no Docker daemon. */
  docker?: true;
  /** The Docker daemon's split of the Size (ADR-0085), as stated. Absent → no limit of its own. */
  dockerResources?: Size;
  /** The hash of the Assembly the run holds (ADR-0069). When it is not the current one, an image
   * the map lacks fails naming it. Absent for a run no Assembly started. */
  assembly?: string;
};

/** One Repo Slot as the port receives it at provision (ADR-0051): resolved to a Binding, and
 * flagged when the run — not the Machine — chose the url, because that is what the credentials
 * fence keys on. */
export type ProvisionedRepo = { slot: string; url: string; ref?: string; perRun: boolean };

/** A Sandbox that the operator makes again one time, because its first pod never started (ADR-0021):
 * that pod's UID, when the operator judged it (an ISO time), and the operator's words. */
export type SandboxReplacement = { uid?: string; at?: string; message: string };

/** What a provision tells of a Sandbox that is made again (ADR-0021). */
export type ReplacementListener = {
  /** The wait, each time that its words change. `undefined`: no replacement goes on, also after one that
   * the operator took back because the first pod started after all. */
  onWait: (wait: ReplacementWait | undefined) => void;
  /** The replacement itself, at most once in one provision. */
  onReplaced: (replacement: SandboxReplacement) => void;
};

/**
 * The Sandbox backend a host supplies (`RunHostOptions.sandbox`) — the seam between the
 * workspace Machine and the cluster. Every operation MUST be idempotent: the invoking
 * states re-run on snapshot restore (create-if-absent, attach-if-absent, delete-if-present).
 */
export interface SandboxPort {
  /**
   * Write the Sandbox (its token Secret, then the CR, labeled with its run, its Workflow and its
   * path for `jr2 workspace ls`) and wait, with NO deadline, until its pod is scheduled (ADR-0064). `image`/`user` are the wrapper's static image options
   * (ADR-0037/0005/0049) — a `file:` context or a registry ref,
   * the port resolves both, and a context the last converge did not build fails here rather than
   * converge-time. `repos` are the wrapper's slots, resolved, in declaration order (ADR-0051): the
   * port names each Repo on the CR so the cluster mounts its cache, and refuses a per-run url no
   * `git.credentials` entry admits. `workGroup` is the pod's `fsGroup`; the port owns the default.
   * `resources` is the Size the Machine states and `userResources` the User Container's split of it
   * (ADR-0060), both as stated — the port resolves the rest of the chain and splits the Size inside
   * the pod.
   *
   * While the pod has no node, `onWait` hears why, each time the reason changes. A Sandbox that is
   * Lost, or deleted, before it is placed rejects. `signal` ends the wait: the promise rejects once
   * any write in flight has settled, so a caller that deletes after it never races the apply.
   */
  place(req: PlaceRequest, opts: { onWait: (wait: PlacingWait) => void; signal?: AbortSignal }): Promise<void>;
  /**
   * Wait for the placed Sandbox's `phase: Ready` under the port's budget, which starts NOW — the
   * pod is scheduled, so it measures only what jr2 controls: the image pull, the Harness start, the
   * Repos (ADR-0064). Resolves with the Harness endpoint the orchestrator can reach. Lost, or gone,
   * rejects naming why. `opts` hears that the operator makes the Sandbox again, because its first
   * pod never started (ADR-0021).
   */
  provision(name: string, opts?: ReplacementListener): Promise<{ endpoint: string }>;
  /** Post-Ready attach (ADR-0004): per slot, a clone of the Repo through `proxy` and the
   * Instance's cache (the `default/` checkout, ADR-0053). A Machine cuts each Worktree (ADR-0075).
   * Resolves with the folder of each slot; `stale` names the slots whose clone the cache served
   * with no remote fetch that passed, with git's own error (ADR-0051: freshness degrades, absence
   * does not). `signal` ends
   * the attach early, rejecting with its reason, and closes its request to the Harness. `harness`,
   * given, is the mutual TLS of the Sandbox's Harness in a Custodian: the attach goes over it and
   * sends no bearer (ADR-0058). */
  attach(
    req: { name: string; repos: Array<{ slot: string; url: string; ref?: string }> },
    opts?: { signal?: AbortSignal; harness?: HarnessPinned },
  ): Promise<{
    repos: Record<string, string>;
    bases?: Record<string, string>;
    stale?: Record<string, string>;
  }>;
  /**
   * Renew this workspace's Lease — a WRITE, and only that (ADR-0021, ADR-0063). Nothing in the
   * cluster represents a run (ADR-0001), so the Lease is the Orchestrator's assertion: it moves
   * the CR's `shutdownTime`, at which agent-sandbox deletes an orphan. It learns nothing:
   * Continuity is the watch's. Idempotent, called on a jittered timer; a failure rejects and the
   * caller shrugs — the next renewal is minutes away and the end it set is thirty.
   */
  renew(name: string): Promise<void>;
  /**
   * Mark the Sandbox as held by no run (ADR-0021): the Lease stopped for the body's final state, a
   * fault, a cancel or a parent that left the Workspace — never for a park or a process shutdown.
   * `jr2 workspace rm` reads the mark with the cluster alone (ADR-0009). A write, and only that; a
   * failure rejects and the caller shrugs.
   */
  releaseHold(name: string): Promise<void>;
  /**
   * Mark every Sandbox of a run as held by no run (ADR-0021), found by its `jr2.dev/run` label: a
   * restore ended the run `drifted` or `lost` without hosting it, so no Lease runs to release them.
   * A write for each, and only that; a failure rejects and the caller shrugs. Optional: a port
   * with no cluster has nothing to mark.
   */
  releaseRun?(runId: string): Promise<void>;
  /**
   * The names of every Sandbox of a run, found by its `jr2.dev/run` label: a restore ended the run
   * with no read of its snapshot (ADR-0007, the busy mark), so its Sandboxes are deleted by name.
   * Optional: a port with no cluster has none.
   */
  runSandboxes?(runId: string): Promise<string[]>;
  /**
   * Hear this workspace's Continuity from the watch (ADR-0021, ADR-0063): once the watch has
   * listed, what it holds now, then again on every change the cluster reports — a Sandbox gone, or
   * one whose pod is gone or ended (Lost). A dropped watch reports NOTHING: unknown is never loss, and the
   * listener never hears a fabricated `{present: false}`. Returns the unsubscribe.
   */
  continuity(name: string, listener: (seen: Continuity) => void): () => void;
  /**
   * Hear the restarts of the `harness` container of this Workspace's Custodian (ADR-0021): once the watch has
   * listed, then on every change. A Turn records the count at its admission, and a count above it
   * means the conversation it waits on is gone. Silent for a name the watch does not hold — the
   * Instance Harness is a StatefulSet, not a Sandbox. Returns the unsubscribe.
   */
  harnessRestarts(name: string, listener: (seen: HarnessRestarts) => void): () => void;
  /**
   * Name a memory kill (ADR-0061, layer 5): when the Sandbox's own container last ended
   * `OOMKilled` at or after `since`, the kill — its fault reason, starting with the fixed prefix
   * `memory limit`, and the data the next Turn's notice is made of (ADR-0062) — else undefined.
   * Asked when a Turn faults on a lost conversation; it may wait a moment for the kubelet's word,
   * which can trail the restart. Asked too, for the limit that the notice of a restart names, when
   * the watch shows a new last end `OOMKilled` of the Sandbox's container (`sandboxLastTerminated`),
   * with `since` that end (ADR-0061, layer 5; ADR-0062).
   * A backend that cannot see the container answers undefined, and every lost conversation stays
   * lost — never an optional method (ADR-0021).
   */
  memoryFault(name: string, since: Date): Promise<MemoryKill | undefined>;
  /**
   * Wait for the operator's verdict that this Workspace is lost (ADR-0021): its object gone, or
   * `Lost` with the pod, its reason and its words. Resolves the loss as `workspace.lost` carries
   * it, or undefined when no verdict came in `withinMs`, and at once with undefined for a name that
   * the watch does not hold. Never rejects. Asked when a Turn's fault can be the loss of the
   * Workspace's pods: the Harness settles the Turn before its pod ends, so the fault comes before
   * the verdict. Optional: a backend with no operator has no verdict to wait for.
   */
  lossVerdict?(name: string, withinMs: number): Promise<SandboxLoss | undefined>;
  /**
   * The read before the delete of a Sandbox (ADR-0087): its Harness's last report (`GET /report`),
   * the kills that its pod keeps (`GET /memory-kills`) and its pod's UID. `signal` bounds the read:
   * it resolves with what came, and never rejects. A Harness that answers 403 or 404 has no report.
   * Optional: a backend with no Harness to read answers nothing.
   */
  finalRead?(name: string, opts: { signal: AbortSignal }): Promise<FinalRead>;
  /** Delete the Sandbox CR. Absent is success. */
  destroy(name: string): Promise<void>;
  /** How often to renew. Must be well inside the end that a renewal sets, since a lapsed Lease is
   * what lets agent-sandbox delete the Sandbox. */
  readonly leaseIntervalMs?: number;
}

/** Resolve the host's Sandbox backend, failing with a pointed message on a host without one. */
export function sandboxOf(system: AnyActorSystem): SandboxPort {
  const port = runBindingOf(system).sandbox;
  if (!port) {
    throw new Error(
      "this orchestrator has no Sandbox backend — a Workspace is always a real Sandbox (ADR-0012); " +
        "this process is not deployed in a cluster (JR2_NAMESPACE unset). `jr2 up` the instance and run there.",
    );
  }
  return port;
}

const nameSlug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/**
 * The Sandbox CR name for one workspace invocation: DNS-1123, at most 63 characters. It is `ws-`,
 * the start of the run id and a slug of the wrapper's {@link workspaceId}, cut to fit, then 12 hex
 * digits of a sha256 of the run id and the id. The slug and the cut can make two ids read alike;
 * the hash tells them apart. The wrapper computes it once, when it starts, and keeps it in its
 * context (`sandbox`), so a restore names the SAME CR, and the lease and a re-run provision find
 * it. A parent that invokes the same Machine again from the same state gives the new wrapper the
 * same path, and so the same name (ADR-0064, ADR-0073).
 */
export function workspaceName(runId: string, wsId: string): string {
  const hash = createHash("sha256").update(`${runId}\0${wsId}`).digest("hex").slice(0, 12);
  const base = `ws-${nameSlug(runId).slice(0, 8)}-${nameSlug(wsId)}`
    .replace(/-+/g, "-")
    .slice(0, 50)
    .replace(/-+$/, "");
  return `${base}-${hash}`;
}

/**
 * A Workspace's stable identity in its run (ADR-0012): the wrapper's actor path below the run's
 * root, each actor id with `%` written `%25` and `/` written `%2F`, then joined by `/`. So two
 * paths never have one spelling, an actor id that holds a `/` (a Pool item's id can) included. A
 * Workspace that is the run's root has no path, and its id is its own actor id. The path, and not
 * the wrapper's own id, because an invoke id is local to the Machine that invokes it: a
 * `workspace()` invoked inside each worker of a Pool has the same invoke id in every worker, and
 * only the worker's id (its item's id) above it tells the two apart. Read once, when the wrapper
 * starts, and kept in its context. The `jr2.dev/workspace-path` annotation holds the path as it
 * is, joined by `/` with no escape: a person reads it.
 */
export function workspaceId(wrapper: AnyActorRef): string {
  const path = actorPath(wrapper).map((id) => id.replaceAll("%", "%25").replaceAll("/", "%2F"));
  return path.join("/") || wrapper.id;
}

/** When the placement of each Workspace that this process placed started, by its wrapper (ADR-0087).
 * A restored Workspace has no entry: its placement started in another process, or a restore
 * placed it again. */
const placementStarts = new WeakMap<AnyActorRef, number>();

/** Tell the run's tap that a Workspace that this process placed is ready, once (ADR-0087). A count
 * never throws to the Workspace. The registrar that calls it runs in `running`, which only
 * `attaching` enters and which leaves only for `teardown` or `failing`: so a wrapper calls it once,
 * and the delete below keeps it once also if a later change of the Machine enters `running` again. */
function tellReady(wrapper: AnyActorRef, system: AnyActorSystem): void {
  const startedAt = placementStarts.get(wrapper);
  if (startedAt === undefined) return;
  placementStarts.delete(wrapper);
  try {
    runBindingOf(system).tap?.({ type: "workspace-ready", at: Date.now(), startedAt, labels: {} });
  } catch {
    // A count changes nothing that the Workspace does.
  }
}

/** The Workspaces whose start this process told (ADR-0087): a start ends once. */
const startsTold = new WeakSet<AnyActorRef>();

/** Tell the run's tap that a Workspace's start ended (ADR-0087): from the placement's start that
 * its context holds to now, with how it ended. A context with no start tells nothing: a Workspace
 * saved before its context held the start, or one whose start was told already (the transition to
 * `running` clears it). A count never throws to the Workspace. */
function tellStarted(
  wrapper: AnyActorRef,
  system: AnyActorSystem,
  context: WsContext | undefined,
  outcome: WorkspaceStartOutcome,
): void {
  try {
    const startedAt = context?.placementStartedAt;
    if (context === undefined || startedAt === undefined || startsTold.has(wrapper)) return;
    startsTold.add(wrapper);
    runBindingOf(system).tap?.({
      type: "workspace-started",
      at: Date.now(),
      startedAt,
      name: context.sandbox,
      outcome,
      labels: {},
    });
  } catch {
    // A count changes nothing that the Workspace does.
  }
}

/** The arguments of a step of a Workspace's start (`place`, `provision`, `attach`). */
type StartStepArgs<O, I> = Parameters<Parameters<typeof fromPromise<O, I>>[0]>[0];

/**
 * A step of a Workspace's start: `work`, which also tells the start's end when the step ends it
 * (ADR-0087). A step that fails ends it `failed`; a stop of the step ends it `aborted`, at the stop.
 * The host's stop is not an end: a restore runs the step again. A step that succeeds tells nothing:
 * the transition to `running` tells the start's end.
 */
function startStep<O, I>(work: (args: StartStepArgs<O, I>) => Promise<O>) {
  return fromPromise<O, I>(async (args) => {
    const { self, system, signal } = args;
    const wrapper = self._parent;
    if (wrapper === undefined) return work(args);
    const end = (outcome: WorkspaceStartOutcome): void => {
      try {
        if (runBindingOf(system).hostStopping) return;
      } catch {
        return;
      }
      tellStarted(wrapper, system, (wrapper.getSnapshot() as { context?: WsContext } | undefined)?.context, outcome);
    };
    const onAbort = () => end("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      return await work(args);
    } catch (err) {
      if (!signal.aborted) end("failed");
      throw err;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  });
}

/** What names a Workspace's Sandbox, as each of its actors takes it as input. */
type WsKey = { wsId: string; sandbox: string };
const wsKeyOf = (ctx: WsContext): WsKey => ({ wsId: ctx.wsId, sandbox: ctx.sandbox });

/** The full mechanism-facing handles: what the registrar publishes for ambient resolution
 * (ambient.ts). The body sees only the {@link WorkspaceHandles} subset. */
type MechanismHandles = AmbientHandles;

/** One slot as the run resolved it (ADR-0051): the Binding, and whether the run's input chose
 * it. Persisted, so the attach after a restore reuses exactly what was provisioned — a per-run
 * mapper is not re-evaluated against an input that may since have been re-parsed. */
export type ResolvedBinding = { url: string; ref?: string; perRun: boolean };

/**
 * A Workspace's wait as its context holds it, for capacity (ADR-0064) or for a Sandbox that the
 * operator makes again (ADR-0021): the reason as the port last heard it, and when the wait began.
 * `since` survives a changed reason and a restart — it is how long the Workspace has waited, which is
 * what the feed's closing line reports.
 */
export type WorkspaceWait = (PlacingWait | ReplacementWait) & { since: string };

/** The context key the wait rides under — what `RunStatus.waiting` reads off a Workspace's
 * snapshot, live or persisted. */
export const WORKSPACE_WAIT_KEY = "wait";

type WsContext = {
  /** The wrapper's input, which the body gets (plus `workspace`). Under a parent, `place` replaces
   * it with the door's parsed value. */
  runInput: Record<string, unknown>;
  /** This invocation's stable identity in the run ({@link workspaceId}). */
  wsId: string;
  /** Its Sandbox's name ({@link workspaceName}), computed once when the wrapper starts. */
  sandbox: string;
  /** Every slot's resolved Binding, by slot, in declaration order — assigned at provision. */
  bindings?: Record<string, ResolvedBinding>;
  endpoint?: string;
  /** Why the Sandbox waits for a node, while `placing` (ADR-0064), or why the operator makes it again,
   * while `provisioning` (ADR-0021) — persisted, so a restart keeps when the wait began and
   * `RunStatus.waiting` reads it off the snapshot. Cleared at the end of each of the two states. */
  wait?: WorkspaceWait;
  /** Persisted in context so the registrar can re-publish them on restore. */
  handles?: MechanismHandles;
  output?: unknown;
  /** The body's Failure (ADR-0073), as plain data: kept while `failing` destroys, so a restore
   * there sends the same Failure up. */
  failure?: FailureInput;
  /** When the placement started, in milliseconds since the epoch (ADR-0087): persisted, so the span
   * of the Workspace's start keeps its start across a restart. Cleared when the body starts. */
  placementStartedAt?: number;
};

/**
 * What `workspace()` returns: a Machine erased to the parameters that carry meaning across the
 * seam — the door a run of it starts with, the body's output, which the wrapper forwards verbatim
 * (ADR-0012), and the wrapper's own actor slots. Everything else is the wrapper's own business,
 * so it stays `any`: a generic `setup()` over the body does not infer (report-xstate.md §3),
 * which is why the implementation is loosely typed and only the public signature is precise.
 *
 * The slots are stated because the wrapper is TRANSPARENT to its body (ADR-0049): `body` holding
 * the body's own type is what lets `customize(machine, { agents })` offer the BODY's Agents
 * through the wrapper, without the composer ever spelling `body`. {@link JR2Wrapper} is what SAYS
 * it is a wrapper — the type twin of the `attachWrapperBody` stamp `workspace()` writes below — so
 * `customize()` reaches the body because this Machine IS one, never because a slot is spelled
 * `body`: that name is an author's to choose too (parts.ts).
 *
 * No parameter defaults (ADR-0050, as {@link Workspaced}): an annotation names the body and the
 * Repo Slots it carries, because a default would widen exactly where the phantom exists to refuse
 * — `JR2Repos<string>` offers `customize()` every key, and `AnyStateMachine` as the body offers no
 * Agent at all. `PoolMachine` names its worker the same way.
 *
 * @internal
 */
export type WorkspaceMachine<TInput, TOutput, TBody extends AnyStateMachine, TSlots extends string> = StateMachine<
  any,
  any,
  any,
  WrapperActors<"body", TBody, "place" | "provision" | "attach" | "registrar" | "lease" | "destroy" | "fail">,
  any,
  any,
  any,
  any,
  any,
  TInput,
  TOutput,
  any,
  any,
  any
> &
  JR2Wrapper<TBody> &
  JR2Repos<TSlots>;

/**
 * The door CONSTRAINS the body (ADR-0033), in one direction only: the body may not demand more
 * than the wrapper will hand it, which is the door plus the injected handles ({@link Workspaced}).
 * A body that demands LESS is safe — it is fed a superset — so this is an assignability test, not
 * an equality one.
 *
 * {@link HostInjectedInput} is added to the PROVIDED side, not subtracted from the demanded one.
 * `RunHost.start` hands the ROOT machine `{ ...runInput, instanceId }` and the wrapper passes its
 * input through untouched, so a root-placed wrapper feeds its body that field too — while a nested
 * one does not, and no type can see which. Of the two answers a type can give, this takes the
 * permissive one: holding the body to the door alone rejects one that declares the field honestly
 * (`e2e/kind-instance/workflows/*.ts` do) with a diagnostic telling the author to widen the
 * door — the wrong fix, since the field is host-supplied, never sent, and never served as JSON
 * Schema (ADR-0033).
 *
 * Widening the provided side is what keeps the carve-out from becoming a hole. SUBTRACTING the
 * keys instead (`Omit<InputFrom<TBody>, keyof HostInjectedInput>`) drops them from the comparison
 * entirely, which loses two cases claim 1 owns: a body declaring `instanceId: number` passes,
 * because the key it got wrong is the key that was removed; and a body whose input is a UNION is
 * checked against the union's SHARED keys only, so every member could demand a field the door
 * never carries and still compile. Stated on the provided side, both are rejected, and the admit
 * set is otherwise identical.
 *
 * The failure is spelled as an object type whose single key is the sentence to read: TypeScript
 * prints the key of the property it could not satisfy, so the diagnostic on a rejected body names
 * the fix instead of a structural diff. Pinning the body's TInput slot instead would NOT work —
 * `StateMachine`'s members include methods, and method parameters are bivariant, so a body
 * demanding MORE than the door provides compiles. Both directions are pinned by
 * `test/authoring/door-types.test.ts`, which the typecheck gate runs.
 */
// The handles are keyed by the wrapper's DECLARED slots (ADR-0051), so a body demanding a slot the
// wrapper never declared is refused here too; demanding fewer is fine, as with any other field.
//
// The provided side holds the raw door AND its `Workspaced` form. `Workspaced` removes the
// `Record<string, never>` that `z.infer` gives the empty door, so `Workspaced` alone no longer
// satisfies a body that writes that type itself (`z.infer<typeof door>`, alone or with the
// handles). The raw door keeps those bodies legal, and the stripped form keeps a body that
// declares `Workspaced<…>` legal. A key that the door does not carry is still refused.
/** The input of a door-less Workspace: the body's, without the handles. `unknown` when the body
 * asks for nothing else, and with `undefined` added when each field it asks for is optional. In
 * both cases a parent has nothing that it must give, and xstate makes an invoke's `input` optional
 * only for a type that holds `undefined`.
 * @internal */
type DoorlessInput<TBody extends AnyStateMachine> =
  unknown extends InputFrom<TBody>
    ? unknown
    : [keyof Omit<InputFrom<TBody>, "workspace">] extends [never]
      ? unknown
      : {} extends Omit<InputFrom<TBody>, "workspace">
        ? Omit<InputFrom<TBody>, "workspace"> | undefined
        : Omit<InputFrom<TBody>, "workspace">;

/** @internal */
type BodyAcceptsDoor<TBody extends AnyStateMachine, TDoor, TSlots extends string> =
  TDoor & Workspaced<TDoor, TSlots> & HostInjectedInput extends InputFrom<TBody>
    ? BodyNamesNoSlotUnderOpenMap<TBody, TSlots>
    : { "the body's declared input must accept the door plus the injected handles": Workspaced<TDoor, TSlots> };

/**
 * The one case assignability cannot see (ADR-0051): a wrapper that declares its map Open
 * (`repos: open`) hands the body `Record<string, string>`, and TypeScript relates that to a body's
 * `Record<"target", string>` — an index signature satisfies a mapped type's named keys — so the
 * check above would pass a body that names a slot the composer may never write. Under an Open
 * map the body must name NO slot: its handles' keys are `string`, which is how a body says "I
 * enumerate whatever is attached". A body that names one is refused here,
 * where the wrapper is written.
 */
type BodyNamesNoSlotUnderOpenMap<TBody extends AnyStateMachine, TSlots extends string> = string extends TSlots
  ? InputFrom<TBody> extends { workspace: { repos: infer THandles } }
    ? string extends keyof THandles
      ? unknown
      : {
          "a body under an Open slot map (repos: open) names no slot — its handles are Workspaced<…, string>": keyof THandles;
        }
    : unknown
  : unknown;

/**
 * The handles half of {@link BodyAcceptsDoor} alone, for the wrapper with NO declared door. The
 * door is unchecked there because it is unknown (ADR-0033) — but the Repo Slots are declared on
 * this path exactly as on the other, so a body naming a slot the wrapper never declared is refused
 * here too (ADR-0051): it would read `workspace.repos.<slot>`, a path that never exists. The test
 * is the same one-direction assignability, on the `workspace` field alone: the handles the wrapper
 * will inject must satisfy what the body declares for them, so a body that names fewer slots, or
 * no handles at all, is fed a superset and passes, as ever.
 *
 * @internal
 */
type BodyAcceptsSlots<TBody extends AnyStateMachine, TSlots extends string> =
  InputFrom<TBody> extends { workspace: infer THandles }
    ? WorkspaceHandles<TSlots> extends THandles
      ? BodyNamesNoSlotUnderOpenMap<TBody, TSlots>
      : { "the body's declared handles must accept the Repo Slots the wrapper declares": WorkspaceHandles<TSlots> }
    : unknown;

// What the Sandbox is MADE OF (ADR-0037, ADR-0005) and which Repos it attaches (ADR-0051), as
// STATIC options on the wrapper rather than a function of the run input (ADR-0049). Static is the
// whole point: `jr2 up` walks the registered Machines to find every `file:` context and build it,
// every bound Repo and warm it, every open slot and refuse it (parts.ts) — and no walk can evaluate a
// function of run input. They are also never persisted — the provisioning state
// re-reads them off the Machine it was invoked as, so a restore, a `provide()` and a `customize()`
// all get the image and the slots the Machine carries NOW.
//
// Each image is one string in ADR-0037's two shapes: a `file:` URL to a docker context the
// Machine's module ships (`import.meta.resolve("./image")`), or a registry ref its owner baked and
// hosts.
//
// `TSlots` has no default, here and on the two option types below (ADR-0050): a value annotated
// with a `string` slot set types `repos` as `Record<string, RepoSlot>`, under which a body naming
// any slot passes the wrapper's check — the widening WorkspaceHandles refuses for the
// same reason. The `workspace()` overloads infer it; an annotation names it.
/** The options of a `workspace()` that say what its Sandbox is made of and which Repos it
 * clones. They are the same for each run. */
export type SandboxOptions<TSlots extends string, TInput = unknown> = {
  /** The Sandbox Image: the image of the container where the Agent's Working tools and
   * `command` Effects run. A `file:` URL to a docker context that your module ships
   * (`import.meta.resolve("./image")`), which `jr2 up` builds, or a registry ref. Its floor is a
   * POSIX shell, git and a `HOME` that its user can write; jr2 adds its own runtime at `/opt/jr2`.
   * Default: the Instance's `images/default`, then jr2's stock Sandbox Image. */
  image?: string;
  // A gid is a fact of the images, so it is static.
  /** The group id that owns the files in `/work`. Default: 2000. A non-negative integer. */
  workGroup?: number;
  // The widening ADR-0005 foresaw: `{ image, resources }` states the seat's split of the Size
  // (ADR-0060). There is no default, because the seat's whole identity is "what jr2 does not own"
  // and jr2 has nothing to put there. Env and ports are deliberately not forwarded.
  /** The User Container: a container of its own in the Sandbox, for a service that must run beside the
   * Agent, such as an sshd. Its image, in the same two forms as `image`, or `{ image, resources }`
   * to give it a part of the Size. It runs its own entrypoint, with `/work` mounted. jr2 adds
   * nothing to it. Default: none. Without `resources`, it has no limit of its own and shares the
   * Size of the Sandbox. */
  user?: string | UserContainer;
  // Agent Substrate's template size (ADR-0060), so the Workspace moves there unchanged. A fact of
  // the Machine, like its image: the author knows the toolchain, the runner, the worker count.
  /**
   * The Size: the memory and cpu limit of the whole Sandbox, `{ limits: { memory, cpu } }`, such as
   * `{ limits: { memory: "4Gi", cpu: "2" } }`. jr2 reserves all of it on the node: each request
   * equals its limit. jr2 also enforces the cpu limit. Only `limits`,
   * and in it only `memory` and `cpu`, are accepted. Default: the Instance's `sandbox.resources`,
   * then 2Gi and 1 cpu. Under a Size that you give, a field you leave out takes the kit's value,
   * not the Instance's. The Instance that registers the Machine can change it with
   * `customize(machine, { resources })`.
   */
  resources?: Size;
  // ADR-0052: a name and never a label, because a node label is the cluster's fact and a package cannot
  // know it. Static, as the image and the Size are: `jr2 up` reads it off the Machine before any run.
  /**
   * The Node class: your Machine's name for the kind of node that its Sandbox needs, such as
   * `"highmem"`. The Instance maps the name to nodes with `sandbox.nodeClasses` in `jr2.config.ts`,
   * and `jr2 up` and `jr2 check` refuse a name that it does not map. The Sandbox and the Command pods
   * of this Workspace run on those nodes, in place of the nodes of `sandbox.nodeSelector` and
   * `sandbox.tolerations`. It says only where the Sandbox runs: it gives no device, and the Size
   * stays `resources`. A nested `workspace()` does not take the class of the one around it. The
   * Instance that registers the Machine can change the name with `customize(machine, { nodeClass })`.
   * Default: none, which is the Instance's `sandbox.nodeSelector` and `sandbox.tolerations`.
   */
  nodeClass?: string;
  // The handles keep this map's order, and the kit reads nothing into it (ADR-0051). Required
  // here, at least one; a Workspace with no Repo Slot leaves it out, which is the
  // `NoSlotWorkspaceOptions` overload, not an empty map. `repos: open` is the shape a packaged
  // Machine takes when its body enumerates its checkouts rather than naming them
  // (`@jr2/machines`'s `task`, whose first slot is the one the coder edits).
  /**
   * The Repo Slots: the repositories that the Sandbox clones, each under a name of your Machine's
   * choice. The name is the key of `workspace.repos` in the body and the directory under `/work`.
   * At least one slot. Leave `repos` out for a Workspace with no Repo Slot (see
   * {@link NoSlotWorkspaceOptions}). Each value is one of:
   * - a url, or `{ url, ref }`, where `ref` is the branch, the tag or the commit that the clone
   *   stays on, and that a new branch starts from (default: the Repo's default branch);
   * - `open`, for the Instance that registers the Machine to bind with `customize()`;
   * - a function of the run input, `({ input }) => url` or `{ url, ref }`, when each run chooses.
   *
   * Or `repos: open` for the whole map: the Machine names no slot, and the Instance that registers
   * it names each one with `customize()`. The body's input is then `Workspaced<RunInput, string>`.
   */
  repos: Record<TSlots, RepoSlot<TInput>> | typeof open;
  // Naming is placement (ADR-0059): a pod gets the Held secrets something in it names — this
  // list, and the model keys of the Agents whose Turns run here, which their providers claim
  // without being listed.
  /**
   * The Held secrets that this Sandbox can use: names from the `secrets` list in `jr2.config.ts`.
   * The Sandbox's Custodian holds each value and puts it into requests to the hosts of that Held
   * secret. Listing a name also gives its Stand-in to the Agent's programs — each `bash` call, test,
   * build and `command` — in their env under that name, so code in `/work` can spend it (ADR-0076).
   * You need not list the model key of an Agent that runs here: its provider claims it, and the
   * Harness gives it to the model calls alone. List the model key only when code in `/work` must
   * call the model itself: such a call is outside the Turn's usage record. Each name once.
   */
  secrets?: readonly string[];
  // ADR-0084: the Workspace's own list replaces the Instance's, whole. Not a seat of `customize()`:
  // what a Workspace's code may reach is the Machine author's fact, as its `secrets` are.
  /**
   * The Egress list of this Sandbox: the names that its code may reach. An address is never an
   * entry. It replaces the Instance's `egress` for this Workspace, whole: an empty list permits no
   * entry. Default: the Instance's `egress`. The entries have the forms of the Instance's list
   * ({@link EgressEntry}): `"host"`, `"host:port"`, `"*.example.com"`, `"*"`, and
   * `{ host, port?, intercept: true }`. A host that a Held secret that this `workspace()` grants is
   * bound to needs no entry, and neither does a host that jr2 itself calls (a model endpoint, an MCP
   * server, an Effect's target). The list is checked when the module loads, in-cluster also, where
   * `.env` is absent: write each entry as a literal.
   */
  egress?: readonly EgressEntry[];
  // The image of the Command pods (ADR-0068). The operator makes one Command pod for each run of such a command.
  /**
   * The image of each Command pod of this Workspace. A `command` with an Effect secret, a `pin` or
   * `files` runs in a Command pod, and no `command` states an image of its own. The pod gets the
   * Effect secrets that the command names, and the Sandbox does not. Give an image when such a
   * command needs tools that you keep out of the Sandbox Image, such as `terraform`. The image needs
   * `git` on its `PATH`. A `file:` URL or a registry ref, as for `image`. Default: the Sandbox Image.
   */
  effector?: { image: string };
  // ADR-0062: the bound of the project context's walk. The Harness enforces it on what the child
  // that loads the files gives back; nothing above `/work` is read with either value.
  /**
   * Which context files (`AGENTS.md`, `CLAUDE.md`) an Agent of this Workspace reads, by how far up
   * from its working directory the search goes:
   * - `"worktree"` (default): up to the root of the Agent's Worktree (`/work/<slot>/<name>`). So a
   *   file that another Agent writes in `/work` or in `/work/<slot>` does not get into the prompt
   *   of an Agent in a Worktree. An Agent whose working directory is `/work` or `/work/<slot>`
   *   reads that folder alone, and so reads that folder's file with either value.
   * - `"workspace"`: up to `/work`. A `/work/AGENTS.md` or a `/work/<slot>/AGENTS.md` is then read
   *   by each Agent of the Workspace. Such a file is in no Worktree, so it is in no diff that a
   *   reviewer reads, and any Agent of the Workspace can write it into the prompt of each other
   *   Agent. Choose it only when you accept that.
   *
   * The skills stay `<cwd>/.pi/skills` with either value.
   */
  projectContext?: "worktree" | "workspace";
  // ADR-0085: a fact of the Machine, like its image, and never of a run. The daemon is a container
  // of the pod that is privileged in the guest, so only a Sandbox on a kernel of its own has it.
  /**
   * Docker access: whether the Sandbox has a Docker daemon that its Agents' programs can use.
   * - `false` (default): no Docker daemon.
   * - `true`: a Docker daemon in a container of the Sandbox, as root in the Sandbox's kernel. A
   *   container that the Agents' programs start can be root in that kernel and reach each file and
   *   process of the Sandbox: `/work`, and the Stand-in of each secret that the `workspace()`
   *   grants, which its code can read without Docker. No key of jr2's is in the Sandbox. With a
   *   User Container, it can also reach a person's session there, so `jr2 up` warns at each
   *   converge.
   * - `{ enabled: true, resources }`: `true`, and the daemon's part of the Size (see
   *   {@link DockerDaemon}).
   *
   * The daemon listens on Docker's own socket, `/var/run/docker.sock`, where each tool looks for it,
   * with no setting. The Sandbox Image brings the `docker` CLI: jr2 adds none, and the Sandbox does
   * not start without it. The daemon mounts `/work` at the same path, so `-v /work/...:/...` names
   * the same files. A file that a container of the daemon writes under a Repo Slot's folder on
   * `/work` is root's, with the work group, and group-writable, so the Agent can change it;
   * elsewhere it has the mode that the container gives it. An image pull goes through the Egress
   * list: list each name of the registry, for Docker Hub `registry-1.docker.io`, `auth.docker.io`
   * and `production.cloudfront.docker.com`. A registry cannot be an Intercepted host.
   *
   * Docker access needs a Sandbox on a kernel of its own: when no Sandbox node has the Proof of one,
   * `jr2 up` refuses the Machine. Without a part of the Size, the daemon's containers use the Size of the Sandbox;
   * `docker run --memory` limits them. The Instance that registers the Machine can change the value
   * with `customize(machine, { docker })`.
   */
  docker?: boolean | DockerDaemon;
};

// How a Workspace with a declared door is configured (ADR-0012, ADR-0033) — the wrapper's own
// run-input schema, what the pod is made of, and the mapping from what comes through the door to
// workspace vocabulary.
/** The options of a `workspace()` that declares the input that starts a run. */
export type WorkspaceOptions<TSchema extends z.ZodObject, TSlots extends string> = SandboxOptions<
  TSlots,
  z.infer<TSchema>
> & {
  // Deliberately NOT the body's schema (ADR-0033): the body is fed the run input PLUS the injected
  // `workspace` handles ({@link Workspaced}), which no caller can send, so the body's contract is
  // the door plus something that does not exist yet. Symmetric with `PoolSpec.input`.
  /** The input that starts a run, as a `z.object`. jr2 checks each start against it. It also types
   * the `input` of a per-run Repo Slot, and the body must accept it plus the
   * `workspace` handles. Write it here, not on the body. */
  input: TSchema;
};

// How a Workspace with NO declared door is configured: absence is permissive (ADR-0033), so jr2
// has nothing to infer from and says `unknown` rather than `any` — an honest "jr2 does not know",
// which the mapper must narrow before it reads a field.
/**
 * The options of a `workspace()` with no `input`: it starts with any input. The `input` of a
 * per-run Repo Slot is then `unknown`, and the mapper must check it before it reads a field.
 *
 * Use it for a Workspace that a Pool or another Machine starts. The body's `input` type says what
 * that input is, and that also types the input of the Workspace. For a Workspace that a caller
 * starts, declare `input`.
 */
export type PermissiveWorkspaceOptions<TSlots extends string, TInput = unknown> = SandboxOptions<TSlots, TInput> & {
  // Spelled out so a declared schema can never fall through to the permissive overload, where the
  // body's door would go unchecked.
  /** Not present: a `workspace()` without `input` starts with any input. */
  input?: never;
};

// A Workspace with no Repo Slot (ADR-0051): a Sandbox for one unit of work whose Agents and
// Effects share `/work`, and no Worktree is in it — the steps of one job. Its own option types, not a
// conditional on `TSlots`, because the slot overloads infer `TSlots` from `repos`, and no
// inference reaches through a conditional type.
/** The options of a `workspace()` with no Repo Slot that declares the input that starts a run.
 * `repos` is left out. */
export type NoSlotWorkspaceOptions<TSchema extends z.ZodObject> = Omit<SandboxOptions<never>, "repos"> & {
  /** Not present: the Workspace has no Repo Slot. Its Agents work in `/work`. */
  repos?: never;
  /** The input that starts a run, as a `z.object`, as in {@link WorkspaceOptions}. */
  input: TSchema;
};

/** The options of a `workspace()` with no Repo Slot and no `input`: it starts with any input. */
export type PermissiveNoSlotWorkspaceOptions = Omit<SandboxOptions<never>, "repos"> & {
  /** Not present: the Workspace has no Repo Slot. Its Agents work in `/work`. */
  repos?: never;
  /** Not present: a `workspace()` without `input` starts with any input. */
  input?: never;
};

/**
 * Run a body Machine in a Sandbox: a pod of its own, with a clone of each Repo Slot. The result is
 * a Machine. Register it as a Workflow, or invoke it from another Machine as
 * an actor slot.
 *
 * When a run enters it, the Workspace makes the Sandbox and waits for room on a node, with no
 * deadline. It clones each Repo Slot to `/work/<slot>/default`, on the Binding's base, and makes no
 * Worktree: the body cuts each Worktree that it needs with `worktree()`. A slot that is only read
 * needs no cut. No work happens in `default/`. Then it runs the body with the run input plus
 * `workspace`, the handles (see {@link Workspaced}). The Agents with Working tools and the `command` Effects in the body run in that Sandbox. An Agent
 * with `workspace: "none"` runs on the Instance Harness. When the body reaches a final state, the
 * Workspace deletes the Sandbox, and its output is the body's output. Push each branch before
 * then: jr2 deletes the Sandbox's commits with it.
 *
 * The author chooses how many Agents work in a Workspace. Agents in one Worktree share git, as
 * people in one checkout do. Each coder that needs its own branch gets its own Worktree of the one
 * clone.
 *
 * Leave out `repos` for a Workspace with no Repo Slot: its Agents and `command` Effects share
 * `/work`, as the steps of one job share a folder. The body's input is then `Workspaced<RunInput,
 * never>`. An `http` Effect sends a file of `/work` with `file(path)`. A `worktree()`, a `push`, and a
 * `command` that runs on a commit need a Repo Slot, so jr2 refuses them there. A `command` runs on a
 * commit with a `pin`, or with an Effect secret and neither `files` nor `worktree: false`. jr2 deletes
 * `/work` with the Sandbox: send what must stay before the body ends.
 *
 * Give each run a different branch, so that two runs do not push to one branch. Make it from a
 * field of the run input, or from `instanceId` when the run input has no field that is different
 * for each run: ``branch: `fix/${context.instanceId}` `` in the input of the cut. Add
 * `HostInjectedInput` to the body's input type to read it. Only a root `workspace()` gets `instanceId` from jr2. A `workspace()` that a different Machine invokes gets
 * it only when its parent gives it.
 *
 * The Sandbox is Lost when its pod is evicted or its node goes. Then the body gets the event
 * `workspace.lost`, and the body decides what to do. jr2 does not make the Lost Sandbox again.
 *
 * When the body fails (it invokes a `fail()` slot), the Workspace deletes the Sandbox, and then the
 * same Failure goes up to the parent. With no parent to catch it, the run ends `failed`. When the
 * body has a defect (an error that is not a Failure), the defect goes up to the parent. When no
 * Machine catches it, the run faults: it ends `error`, and the Sandbox stays for you to inspect,
 * until agent-sandbox deletes it at the end that its last Lease set. When a Machine above catches it (an
 * `onError`), jr2 deletes the Sandbox after that step, as for a Workspace that its parent stops. Only
 * an invoke again in the step that catches it takes over the old Sandbox.
 *
 * Give the run input to `input`, not to the body: a body with an `input` schema of its own is
 * refused. The types refuse a body whose input does not accept the run input plus the handles,
 * with the message `the body's declared input must accept the door plus the injected handles`.
 *
 * It refuses, when you call it:
 * - a body with a state that is not final, when that state and each state above it have no
 *   `workspace.lost` route: ``workspace(): the body "<id>" has a state "<state>" that is not final,
 *   and no route for "workspace.lost" is on it or on a state above — jr2 sends workspace.lost to the
 *   body when its Sandbox is gone, and with no route the run faults: route it on the body's root,
 *   as on: { "workspace.lost": "<the state that handles it>" } (ADR-0074)``
 * - a body with its own `input`: ``workspace(): the body "<id>" declares its own run input, which
 *   nothing will ever serve or enforce — the wrapper feeds the body the run input PLUS the injected
 *   `workspace` handles, so the body's schema is not the door. Move it to the wrapper:
 *   workspace(body, { input }) (ADR-0033).``
 * - an empty `image`: ``workspace(): `image` must be a non-empty string (got <value>) — either a
 *   `file:` URL to a docker context this module ships (`import.meta.resolve("./image")`) or a
 *   registry ref (ADR-0037).``
 * - an empty `repos`: ``workspace(): `repos: {}` names no Repo Slot — leave `repos` out for a
 *   Workspace with no Repo Slot, or name a slot: `repos: { app: "https://…" }` (ADR-0051).``
 * - a `repos` that is not a map or `open`: ``workspace(): `repos` must be a map of Repo Slots —
 *   `repos: { app: "https://…" }` — or `open` whole, for a map the consumer names; leave it out
 *   for a Workspace with no Repo Slot (ADR-0051).``
 * - a bad Repo Slot name or value (see {@link RepoSlot})
 * - a `workGroup` that is not a gid: ``workspace(): `workGroup` must be a gid (got <value>)``
 * - a bad `secrets` list: ``workspace(): `secrets` must be a list of distinct names from
 *   jr2.config.ts's `secrets` list (got <value>) — secrets: ["JIRA_TOKEN"] (ADR-0059).``
 * - a bad `egress` entry: ``workspace(): egress[<i>] "<entry>" <problem> — an entry is "host",
 *   "host:port", "*.domain", "*", or { host, port?, intercept: true } (ADR-0084)``.
 *   The problem is one of: an address (IPv4 or IPv6) or a range, a URL, a name whose last label is
 *   a number, a loopback name, a name in `jr2.internal`, or a wildcard with `intercept: true`.
 * - a `projectContext` that is not `"worktree"` or `"workspace"`: ``workspace(): `projectContext` is
 *   "worktree" or "workspace" (got <value>) (ADR-0062).``
 * - a `docker` that is not a boolean or a {@link DockerDaemon}: ``workspace(): `docker` is true,
 *   false or { enabled: true, resources? } (got <value>) — …`` (ADR-0085), and the refusals of
 *   {@link DockerDaemon}
 * - a bad `effector`: ``workspace(): `effector` is { image } — a `file:` URL to a docker context
 *   or a registry ref (got <value>) — effector: { image: import.meta.resolve("./effector") }
 *   (ADR-0068).``
 * - a `user` that is not an image or `{ image, resources? }`: ``workspace(): `user` must be a
 *   non-empty string (an image), or { image, resources? } (got <value>) — either a `file:` URL to a
 *   docker context this module ships (`import.meta.resolve("./image")`) or a registry ref
 *   (ADR-0037, ADR-0060).``, or ``workspace(): user.<key> is not accepted — the User Container is {
 *   image, resources? } (ADR-0005, ADR-0060)`` (see {@link UserContainer})
 * - a `resources` key other than `limits` or `requests`: ``workspace(): resources.<key> is not accepted — a
 *   Size is { limits: { memory?, cpu? } } and nothing else — Agent Substrate's template size
 *   (ADR-0060)``, or the same text for `resources.limits.<key>`. The other texts are in
 *   {@link Size}.
 * - an empty `nodeClass`: ``workspace(): `nodeClass` must be a non-empty string (got <value>) — a name
 *   that sandbox.nodeClasses of jr2.config.ts maps to nodes (ADR-0052).``
 *
 * And when a run enters it, a per-run Repo Slot's mapper that gives no `url`, or a bad `ref`:
 * ``workspace invalid: repos.<slot> mapper returned <fields> — the mapper derives from run
 * input; does `jr2 run --input` carry every field this workflow's workspace() slot reads?``
 *
 * @param body - The Machine to run in the Sandbox. Its input is `Workspaced<RunInput, Slots>`.
 * @param options - What the Sandbox is made of (`image`, `user`, `resources`, `effector`, `docker`), where
 *   it runs (`nodeClass`), the Repo Slots it clones (`repos`), the Held secrets it can use (`secrets`), the pod's `fsGroup`
 *   (`workGroup`), and the run input (`input`).
 * @returns A Machine whose input is the run input and whose output is the body's output.
 *
 * @example
 * ```ts
 * import { z } from "zod";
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
 * const runInput = z.object({ ticket: z.string(), repo: z.string() });
 * type BodyInput = Workspaced<z.infer<typeof runInput>, "app" | "docs">;
 *
 * // The Worktree of this run. An Agent or a command that only reads `docs` uses `/work/docs/default`.
 * const buildTree = (context: BodyInput) => `${context.workspace.repos.app}/build` as const;
 *
 * const body = jr2Setup({
 *   types: {} as { input: BodyInput; context: BodyInput },
 *   actors: {
 *     cut: worktree(),
 *     build: command(["npm", "run", "build"]),
 *     fail: fail(),
 *   },
 * }).createMachine({
 *   id: "build",
 *   context: ({ input }) => input,
 *   on: { "workspace.lost": ".lost" },
 *   initial: "cutting",
 *   states: {
 *     cutting: {
 *       invoke: {
 *         src: "cut",
 *         input: ({ context }) => ({ path: buildTree(context), branch: `fix/${context.ticket}` }),
 *         onDone: [{ guard: ({ event }) => isReady(event.output), target: "building" }, { target: "notCut" }],
 *       },
 *     },
 *     building: {
 *       invoke: {
 *         src: "build",
 *         input: ({ context }) => ({ worktree: buildTree(context) }),
 *         onDone: [
 *           { guard: ({ event }) => passed(event.output), target: "built" },
 *           { target: "broken" },
 *         ],
 *       },
 *     },
 *     built: { type: "final" },
 *     broken: { invoke: { src: "fail", input: { reason: "npm run build did not pass" } } },
 *     notCut: { invoke: { src: "fail", input: { reason: "the Worktree was not cut" } } },
 *     lost: { invoke: { src: "fail", input: { reason: "the Sandbox is gone" } } },
 *   },
 * });
 *
 * export const machine = workspace(body, {
 *   input: runInput,
 *   image: "docker.io/library/node:24",
 *   resources: { limits: { memory: "4Gi", cpu: "2" } },
 *   repos: {
 *     app: ({ input }) => input.repo,
 *     docs: { url: "https://github.com/you/docs.git", ref: "main" },
 *   },
 * });
 * ```
 *
 * @example
 * ```ts
 * import { z } from "zod";
 * import {
 *   command,
 *   fail,
 *   isReady,
 *   jr2Setup,
 *   passed,
 *   workspace,
 *   worktree,
 *   type HostInjectedInput,
 *   type Workspaced,
 * } from "@jr2/orchestrator";
 *
 * // The run input has no field that is different for each run, so the branch comes from
 * // `instanceId`.
 * const runInput = z.object({});
 * type BodyInput = Workspaced<z.infer<typeof runInput> & HostInjectedInput, "app">;
 *
 * const nightlyTree = (context: BodyInput) => `${context.workspace.repos.app}/nightly` as const;
 *
 * const body = jr2Setup({
 *   types: {} as { input: BodyInput; context: BodyInput },
 *   actors: { cut: worktree(), test: command(["npm", "test"]), fail: fail() },
 * }).createMachine({
 *   id: "nightly",
 *   context: ({ input }) => input,
 *   on: { "workspace.lost": ".lost" },
 *   initial: "cutting",
 *   states: {
 *     cutting: {
 *       invoke: {
 *         src: "cut",
 *         input: ({ context }) => ({ path: nightlyTree(context), branch: `nightly/${context.instanceId}` }),
 *         onDone: [{ guard: ({ event }) => isReady(event.output), target: "testing" }, { target: "notCut" }],
 *       },
 *     },
 *     testing: {
 *       invoke: {
 *         src: "test",
 *         input: ({ context }) => ({ worktree: nightlyTree(context) }),
 *         onDone: [
 *           { guard: ({ event }) => passed(event.output), target: "tested" },
 *           { target: "red" },
 *         ],
 *       },
 *     },
 *     tested: { type: "final" },
 *     red: { invoke: { src: "fail", input: { reason: "npm test did not pass" } } },
 *     notCut: { invoke: { src: "fail", input: { reason: "the Worktree was not cut" } } },
 *     lost: { invoke: { src: "fail", input: { reason: "the Sandbox is gone" } } },
 *   },
 * });
 *
 * export const machine = workspace(body, {
 *   input: runInput,
 *   image: "docker.io/library/node:24",
 *   repos: { app: "https://github.com/you/app.git" },
 * });
 * ```
 *
 * @see docs/concepts/workspaces.md
 * @see docs/guides/write-a-workflow.md
 * @see docs/guides/size-a-workspace.md
 * @see docs/guides/add-tools-to-the-sandbox.md
 * @see docs/reference/decisions/0012-workspace-wrapper-machine.md
 * @see docs/reference/decisions/0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md
 */
// `TSlots` defaults to `never`: with `repos` left out there is nothing to infer it from, and the
// Workspace has no Repo Slot (ADR-0051). The no-slot options are a union member, not overloads of
// their own, so a call with slots reports its error where it always did.
export function workspace<TSchema extends z.ZodObject, TBody extends AnyStateMachine, TSlots extends string = never>(
  body: TBody & BodyAcceptsDoor<TBody, z.infer<TSchema>, TSlots>,
  options: WorkspaceOptions<TSchema, TSlots> | NoSlotWorkspaceOptions<TSchema>,
  // The input is the door without the empty door's `Record<string, never>` (`{}` for `z.object({})`), so
  // a parent can give `instanceId` to a nested body that reads it (ADR-0033).
): WorkspaceMachine<WithoutEmptyIndex<z.infer<TSchema>>, OutputFrom<TBody>, TBody, TSlots>;
/**
 * Run a body Machine in a Sandbox, with no `input` schema: the Workspace starts with any input. Use
 * it for a Workspace that a Pool or another Machine starts. {@link workspace} tells the rest, and
 * what it refuses.
 *
 * @param body - The Machine to run in the Sandbox. Its input is the input of the Workspace plus
 *   `workspace`, the handles.
 * @param options - The options of the Sandbox. There is no `input`.
 * @returns A Machine whose input is the run input and whose output is the body's output.
 *
 * @see docs/concepts/workspaces.md
 * @see docs/reference/decisions/0033-a-machine-declares-the-input-that-starts-it.md
 */
export function workspace<
  TBody extends AnyStateMachine,
  TSlots extends string = never,
  // Nothing else annotates the input of a door-less Workspace, so the body says it.
  TInput = DoorlessInput<TBody>,
>(
  body: TBody & BodyAcceptsSlots<TBody, TSlots>,
  // `undefined` is for the invoke alone: a run with no input gives a mapper `{}`.
  options: PermissiveWorkspaceOptions<TSlots, Exclude<TInput, undefined>> | PermissiveNoSlotWorkspaceOptions,
): WorkspaceMachine<TInput, OutputFrom<TBody>, TBody, TSlots>;
export function workspace(
  body: AnyStateMachine,
  options: Omit<SandboxOptions<string, any>, "repos"> & {
    repos?: SandboxOptions<string, any>["repos"];
    input?: z.ZodObject;
  },
): AnyStateMachine {
  // The body receives the wrapper's input plus the handles — `Workspaced<TInput, TSlots>`, which is also what the
  // declared door checks the body against. A Failure of the body is caught: the wrapper destroys
  // the Sandbox and fails again with the same payload (ADR-0073). Every other body error (a defect)
  // is not caught here: it goes up. Uncaught above too, it faults the run (RunStatus.fault) and leaves
  // the Sandbox until the end that its last Lease set, so the trail stays as evidence. Caught above, the
  // host deletes the Sandbox after the step (ADR-0012).
  //
  // A body that still declares its own run input is a dead declaration under the door design: the
  // wrapper never serves it, never validates against it, and feeds the body something it does not
  // describe. Silence would leave an author believing a contract that nothing enforces (ADR-0033).
  // A body that `setup()` made keeps its zod `input` in the config with no door attached, so the
  // check reads the config too: else the author loses the door with no message.
  if (declaresRunInput(body)) {
    throw new Error(
      `workspace(): the body "${body.id}" declares its own run input, which nothing will ever ` +
        "serve or enforce — the wrapper feeds the body the run input PLUS the injected `workspace` " +
        "handles, so the body's schema is not the door. Move it to the wrapper: " +
        "workspace(body, { input }) (ADR-0033).",
    );
  }
  // A body state that cannot route `workspace.lost` (ADR-0074): with no route, the body would show
  // healthy on the feed with no Sandbox. Here, because `workspace()` is the one place that knows
  // that a Machine is a body. A body that is the kit's own wrapper (a `workspace()`, a `pool()`) is
  // not judged: its states are jr2's, and the walk refuses a Workspace below a Workspace (ADR-0059).
  if (!composesSandbox(body) && wrapperBodyOf(body) === undefined) refuseUnroutedLost(body);
  // Static, so checkable NOW rather than at the first provision — an empty or non-string image is
  // a derives-from-a-typo bug, and this catches it one build earlier.
  const image = options.image;
  if (image !== undefined && (typeof image !== "string" || !image)) {
    throw new Error(
      `workspace(): \`image\` must be a non-empty string (got ${JSON.stringify(image)}) — either a \`file:\` ` +
        'URL to a docker context this module ships (`import.meta.resolve("./image")`) or a registry ref ' +
        "(ADR-0037).",
    );
  }
  if (options.user !== undefined) assertUserSeat("workspace()", options.user);
  // The Size, refused by field where it is written (ADR-0060): only the two limits. A request, or
  // any key Substrate would refuse, is a dependency the move to it would drop.
  if (options.resources !== undefined) assertSize("workspace(): resources", options.resources);
  if (options.nodeClass !== undefined) assertNodeClass("workspace()", options.nodeClass);
  // The slots, checked NOW for the same reason (ADR-0051): every value is one of the three forms,
  // and every key is a directory name. Left out, the Workspace has no Repo Slot and its steps share
  // `/work`; written empty, it is refused, so "no slot" has one spelling and an empty map never
  // reads as a map someone forgot to fill. An Open map defers all of that to the `customize` that
  // fills it, which still asks for at least one: an Open map says the composer names the slots.
  const repos = options.repos ?? {};
  if (repos !== open) {
    if (typeof repos !== "object" || repos === null || Array.isArray(repos)) {
      throw new Error(
        'workspace(): `repos` must be a map of Repo Slots — `repos: { app: "https://…" }` — or `open` whole, ' +
          "for a map the consumer names; leave it out for a Workspace with no Repo Slot (ADR-0051).",
      );
    }
    if (options.repos !== undefined && Object.keys(repos).length === 0) {
      throw new Error(
        "workspace(): `repos: {}` names no Repo Slot — leave `repos` out for a Workspace with no Repo Slot, " +
          'or name a slot: `repos: { app: "https://…" }` (ADR-0051).',
      );
    }
    for (const [slot, value] of Object.entries(repos)) assertRepoSlot("workspace()", slot, value);
  }
  // The Held secrets it names (ADR-0059), checked NOW: each a name, each once. Whether the list
  // holds the name is `jr2 up`'s to say — the config is not here.
  const secrets = options.secrets;
  if (secrets !== undefined) {
    const names = Array.isArray(secrets) ? (secrets as unknown[]) : undefined;
    const bad = names?.find((n) => typeof n !== "string" || !n);
    if (names === undefined || bad !== undefined || new Set(names).size !== names.length) {
      throw new Error(
        `workspace(): \`secrets\` must be a list of distinct names from jr2.config.ts's \`secrets\` list (got ` +
          `${JSON.stringify(secrets)}) — secrets: ["JIRA_TOKEN"] (ADR-0059).`,
      );
    }
  }
  // The Egress list it states (ADR-0084), checked NOW: an entry here is a literal.
  const egress = options.egress;
  if (egress !== undefined) parseEgressList("workspace(): egress", egress);
  const effector = options.effector;
  if (
    effector !== undefined &&
    (typeof effector !== "object" ||
      effector === null ||
      typeof effector.image !== "string" ||
      !effector.image ||
      Object.keys(effector).some((k) => k !== "image"))
  ) {
    throw new Error(
      `workspace(): \`effector\` is { image } — a \`file:\` URL to a docker context or a registry ref (got ` +
        `${JSON.stringify(effector)}) — effector: { image: import.meta.resolve("./effector") } (ADR-0068).`,
    );
  }
  const workGroup = options.workGroup;
  assertWorkGroup(workGroup);
  const projectContext = options.projectContext;
  if (projectContext !== undefined && projectContext !== "worktree" && projectContext !== "workspace") {
    throw new Error(
      `workspace(): \`projectContext\` is "worktree" or "workspace" (got ${JSON.stringify(projectContext)}) (ADR-0062).`,
    );
  }
  const docker = options.docker;
  if (docker !== undefined) assertDockerAccess("workspace()", docker);
  if (repos === open || Object.keys(repos).length > 0) refuseUnnamedWorktrees(body);
  const wrapper = buildWorkspaceMachine(body);
  // The wrapper is TRANSPARENT to its body (ADR-0049): `customize(machine, { agents })` on a
  // Workspace means the Machine inside, so the composer never spells `body` and never has to know
  // that jr2 wrapped anything.
  attachWrapperBody(wrapper, "body");
  // What the pod is MADE of and which Repos it attaches ride the Machine (ADR-0049, ADR-0051),
  // keyed on `machine.config` like the vocabulary — so a `provide()` clone keeps them, and the
  // provisioning state reads them back off the Machine it was invoked as instead of closing over
  // these values. That is also what lets `jr2 up` find every `file:` context, every bound Repo and
  // every open slot by walking the registered Machines (parts.ts).
  attachSandboxParts(wrapper, {
    ...(options.image !== undefined ? { image: options.image } : {}),
    ...(options.user !== undefined ? { user: options.user } : {}),
    repos: repos === open ? open : { ...repos },
    ...(options.resources !== undefined ? { resources: options.resources } : {}),
    ...(options.nodeClass !== undefined ? { nodeClass: options.nodeClass } : {}),
    ...(workGroup !== undefined ? { workGroup } : {}),
    ...(secrets !== undefined ? { secrets: [...secrets] } : {}),
    ...(egress !== undefined ? { egress: [...egress] } : {}),
    ...(effector !== undefined ? { effector: { image: effector.image } } : {}),
    ...(projectContext !== undefined ? { projectContext } : {}),
    ...(docker !== undefined ? { docker } : {}),
  });
  // The body's vocabulary stays the BODY's (ADR-0011, ADR-0049): the wrapper declares no events
  // of its own and merges none, because the actors that use the body's names resolve against the
  // Machine that invoked them — the body — at any nesting depth. Propagating them up was what
  // made a nested Machine's events its parent's problem to re-declare.
  //
  // The door does NOT propagate from the body either (ADR-0033): the wrapper hands the body the run
  // input plus the injected `workspace` field, so the body's declared input would be the door
  // plus a field no caller can send — declaring it there 400s every valid start. The wrapper
  // declares its own, exactly as a pool does.
  if (options.input) attachInputSchema(wrapper, options.input);
  return wrapper;
}

/**
 * Each Turn and each Effect that works in a Worktree says which, in a Workspace with Repo Slots: the
 * walk's half of what `jr2Setup` refuses by type, for a plain `setup()`, for a nested key, and for a
 * body with no typed handles. It sees an invoke with no input and a literal input. A mapper's answer
 * is its start's to refuse. A Machine below the body is walked too: a child, and a Pool's worker,
 * which is no invoke, so each Machine in `actors` is walked. A nested Workspace is not: its own
 * `workspace()` call walks it, by its own Repo Slots.
 */
function refuseUnnamedWorktrees(body: AnyStateMachine): void {
  const faults: string[] = [];
  const seen = new Set<AnyStateMachine>();
  const walk = (machine: AnyStateMachine): void => {
    if (seen.has(machine) || (machine !== body && composesSandbox(machine))) return;
    seen.add(machine);
    const actors = (machine.implementations.actors ?? {}) as Record<string, unknown>;
    for (const logic of Object.values(actors)) if (isMachineLogic(logic)) walk(logic);
    const nodes = [machine.root as unknown as InvokeNode];
    for (const node of nodes) {
      nodes.push(...Object.values(node.states));
      const configs = [node.config.invoke ?? []].flat() as Array<{ input?: unknown } | undefined>;
      node.invoke.forEach((inv, i) => {
        const logic = typeof inv.src === "string" ? actors[inv.src] : inv.src;
        if (isMachineLogic(logic)) walk(logic);
        const key = keyOf(logic);
        if (key === undefined) return;
        const given = configs[i]?.input;
        const written = (given as { consumerInput?: unknown } | undefined)?.consumerInput ?? given;
        if (typeof written === "function") return;
        if (typeof written === "object" && written !== null && key in written) return;
        faults.push(
          `state "${node.id}": "${typeof inv.src === "string" ? inv.src : inv.id}" names no \`${key}\`, and a Workspace ` +
            'with Repo Slots says where each Turn and Effect works: a Worktree, or `cwd: "/work"` for a Turn',
        );
      });
    }
  };
  walk(body);
  if (faults.length) throw new Error(`workspace(): ${faults.join("; ")} (ADR-0057)`);
}

const isMachineLogic = (logic: unknown): logic is AnyStateMachine =>
  typeof logic === "object" && logic !== null && "implementations" in logic;

type InvokeNode = {
  id: string;
  states: Record<string, InvokeNode>;
  config: { invoke?: unknown };
  invoke: Array<{ src: unknown; id: string }>;
};

/** The key that says where this logic works, or undefined when it works nowhere in `/work`. */
function keyOf(logic: unknown): "cwd" | "worktree" | undefined {
  if (isAgent(logic)) return (logic.definition as { workspace?: unknown }).workspace === "none" ? undefined : "cwd";
  if (!isEffect(logic)) return undefined;
  const parts = logic.effect;
  if (parts.kind === "command") return parts.cut || parts.worktree === false ? undefined : "worktree";
  if (parts.kind === "script") return "worktree";
  return parts.kind === "http" && parts.file ? "worktree" : undefined;
}

/** A gid, so an integer: a float or a negative is a pod the API server rejects at admission. */
function assertWorkGroup(workGroup: unknown): void {
  if (workGroup !== undefined && (typeof workGroup !== "number" || !Number.isInteger(workGroup) || workGroup < 0)) {
    throw new Error(`workspace(): \`workGroup\` must be a gid (got ${JSON.stringify(workGroup)})`);
  }
}

/**
 * Resolve every Repo Slot to a Binding, in declaration order (ADR-0051). A bound slot is its
 * Binding; a per-run slot is its mapper called over the run input, validated like the static forms
 * because it derives from `jr2 run --input` ; an open slot nobody bound is
 * a fault BEFORE the port, naming the `customize` line that fixes it — the run-time twin of the
 * refusal `jr2 up`'s walk makes for a registered Machine, reached here only by a Machine that was
 * never registered as itself (a test seam, a nested invoke of an unbound import). The Machine is
 * named as the walk names it: the Workflow it runs under, and the slot chain (`path`) from that
 * root to this wrapper — which is the `actors` nesting of the line, so it pastes.
 */
function resolveBindings(
  where: { workflow: string; path: string[] | undefined },
  slots: SandboxParts["repos"],
  runInput: unknown,
): Record<string, ResolvedBinding> {
  const unbound = (slot: string | undefined): Error => {
    const fix =
      where.path === undefined
        ? "no customize() reaches a Machine invoked inline; declare it under setup({ actors }) and bind the slots there"
        : `bind them where the Machine is registered: export const machine = ${customizeLine("<import>", where.path, slot)}`;
    const what =
      slot === undefined ? "Repo Slots are open — nobody named any" : `Repo Slot "${slot}" is open — nobody bound it`;
    return new Error(`workflow "${where.workflow}": ${what}; ${fix} (ADR-0051)`);
  };
  if (slots === open) throw unbound(undefined);
  const bindings: Record<string, ResolvedBinding> = {};
  for (const [slot, value] of Object.entries(slots)) {
    const state = repoSlotState(value);
    if (state.kind === "open") throw unbound(slot);
    if (state.kind === "bound") {
      bindings[slot] = { ...state.binding, perRun: false };
      continue;
    }
    const mapped = state.mapper({ input: runInput });
    const binding: Binding | undefined =
      typeof mapped === "string" ? { url: mapped } : typeof mapped === "object" && mapped !== null ? mapped : undefined;
    const bad: string[] = [];
    if (typeof binding?.url !== "string" || !binding.url)
      bad.push(`url (got ${JSON.stringify(binding === undefined ? mapped : binding.url)})`);
    if (binding?.ref !== undefined && (typeof binding.ref !== "string" || !binding.ref))
      bad.push(`ref (got ${JSON.stringify(binding.ref)})`);
    if (bad.length) {
      throw new Error(
        `workspace invalid: repos.${slot} mapper returned ${bad.join("; ")} — the mapper derives from run ` +
          "input; does `jr2 run --input` carry every field this workflow's workspace() slot reads?",
      );
    }
    bindings[slot] = { ...binding!, perRun: true };
  }
  return bindings;
}

/** The port-facing view of the persisted bindings, in declaration order. */
function attachedRepos(bindings: Record<string, ResolvedBinding>): Array<{ slot: string; url: string; ref?: string }> {
  return Object.entries(bindings).map(([slot, b]) => ({
    slot,
    url: b.url,
    ...(b.ref !== undefined ? { ref: b.ref } : {}),
  }));
}

function buildWorkspaceMachine(body: AnyStateMachine): AnyStateMachine {
  /**
   * `placing` (ADR-0064): write the Sandbox and wait, with no deadline, for its pod to be
   * scheduled. jr2 cannot tell "full now" from "never fits", so a bound is the Machine's own
   * `after` on the state that holds the Workspace.
   *
   * The wait is said, never sent to the body: each reason the port hears is assigned into this
   * wrapper's context (`workspace.waiting`, where `RunStatus.waiting` reads it), and the feed gets
   * two lines — the wait starting, with its reason, and the wait ending ("placed after …"). A
   * changed reason updates the context and adds no line. A restart re-enters here: the apply is
   * idempotent, the watch's first list answers at once, and `since` is read back off the
   * wrapper's context, so neither line is said twice.
   *
   * Delete what never ran: stopped before its pod has a node — a parent `after`, a cancelled run, a
   * run faulted elsewhere — this Sandbox is deleted at once, because nothing on it can be inspected
   * and left alone it could take a node later for nobody. xstate's stop is synchronous, so the
   * delete rides the abort, after any write in flight has settled. A wait that fails on its own —
   * the Sandbox Lost before its node, a write that half landed — is the same end: the delete comes
   * before the fault, and the fault carries the reason. The host stopping the run for a restart is
   * not an end: the restored run re-enters `placing` and keeps its place. Nor is a name that a live
   * Workspace of the run holds when the delete would run: a parent that re-enters the state, or
   * catches a Failure and invokes the same Machine again, gives its new Workspace the same actor
   * path, and so the same name, which that Workspace has placed again by then (ADR-0073).
   *
   * A stop past `placing` is the host's to delete (ADR-0012, `RunHost.workspaceStopped`). When that
   * delete of this name is not done, the write waits for it, so the delete does not remove the
   * Sandbox written here.
   */
  const place = startStep<
    { bindings: Record<string, ResolvedBinding>; runInput: Record<string, unknown> },
    WsKey & { runInput: Record<string, unknown> }
  >(async ({ input, self, system, signal }) => {
    const binding = runBindingOf(system);
    // The images and the slots come off the WRAPPER, at invoke time, not out of context and not
    // out of a build-time closure (ADR-0049, ADR-0051). This state re-runs on every restore, so
    // the re-read is the whole mechanism: a redeployed instance provisions what the Machine
    // carries NOW, and no snapshot ever holds an image name — let alone a resolved
    // content-addressed tag, which would outlive the image it names. The RESOLVED bindings are
    // persisted, because a per-run mapper's answer is this run's fact.
    const parts = sandboxPartsOf(invokingMachine(self));
    const wrapper = self._parent;
    // RunHost parsed a root run's door and added `instanceId`, so that value is final: a second
    // parse would refuse the added key under a strict door and transform a value twice. A parent's
    // input is parsed here, and a door value that is wrong costs no pod (ADR-0033).
    const door = wrapper?._parent ? inputSchemaOf(invokingMachine(self)!) : undefined;
    const runInput = door
      ? parsedNestedDoor(door, input.runInput, ["instanceId"], "workspace input invalid, before any pod")
      : input.runInput;
    const user = userSeatOf(parts.user);
    const docker = dockerSeatOf(parts.docker);
    const path = actorSlotPath(self._parent);
    // Read before the port: a Workspace no walk can see placed nothing, and is refused with the slot form.
    const route = actorRoute(self._parent);
    const bindings = resolveBindings({ workflow: binding.workflow, path }, parts.repos, runInput);
    const port = sandboxOf(system);
    const name = input.sandbox;
    const child = wrapper ? actorPath(wrapper).join("/") : "";
    // A wait opened before a restart is the same wait: its start is in the wrapper's persisted
    // context, never in this actor's input, which a restore replays as it was first invoked.
    const opened = (): string | undefined =>
      ((wrapper?.getSnapshot() as { context?: WsContext } | undefined)?.context?.wait as WorkspaceWait | undefined)
        ?.since;
    let since: string | undefined;
    /** When THIS actor opened the wait, on the monotonic clock: `after` is a duration, and two
     * wall-clock reads go negative when the host's clock steps back between them. */
    let openedAt: number | undefined;
    let heard: PlacingWait | undefined;
    const onWait = (wait: PlacingWait) => {
      if (signal.aborted || (heard?.on === wait.on && heard.message === wait.message)) return;
      heard = wait;
      since ??= opened();
      if (since === undefined) {
        since = new Date().toISOString();
        openedAt = performance.now();
        binding.marker?.({ kind: "placing", child, on: wait.on, message: wait.message, since });
      }
      wrapper?.send({ type: "workspace.waiting", wait: { ...wait, since } });
    };
    // The end of the wait for capacity (ADR-0087), on each path: from `since`, with what it last
    // waited on, under the span of the Workspace's start. A wait that never opened tells nothing,
    // nor does the host's stop: a restore waits on. A count never throws to the Workspace.
    const tellPlaced = (outcome: PlacingOutcome): void => {
      try {
        const ctx = (wrapper?.getSnapshot() as { context?: WsContext } | undefined)?.context;
        const from = since ?? ctx?.wait?.since;
        const on = heard?.on ?? ctx?.wait?.on;
        const placementStartedAt = ctx?.placementStartedAt;
        if (from === undefined || on === undefined || on === "replacement" || placementStartedAt === undefined) return;
        if (binding.hostStopping) return;
        const startedAt = Date.parse(from);
        if (!Number.isFinite(startedAt)) return;
        binding.tap?.({
          type: "workspace-placed",
          at: Date.now(),
          startedAt,
          placementStartedAt,
          name,
          on,
          outcome,
          labels: {},
        });
      } catch {
        // A count changes nothing that the Workspace does.
      }
    };
    // A Sandbox of the same name that the host deletes goes first.
    await binding.sandboxDeleting?.(name);
    if (signal.aborted) {
      tellPlaced("aborted");
      throw signal.reason;
    }
    // This placement is a new Sandbox: the loss verdict of an earlier one of the name, which no
    // delete forgot (a re-invoke after a defect holds the name), is not its verdict (ADR-0087).
    binding.sweptReads?.lost.delete(name);
    const placed = port.place(
      {
        name,
        runId: binding.runId,
        workflow: binding.workflow,
        path: child || input.wsId,
        route,
        // The image strings straight through (ADR-0037/0005) — the port owns resolution, and the
        // work group's default (ADR-0005 puts it in pod composition, where the pod is built).
        ...(parts.image !== undefined ? { image: parts.image } : {}),
        ...(user.image !== undefined ? { user: user.image } : {}),
        ...(parts.workGroup !== undefined ? { workGroup: parts.workGroup } : {}),
        // The Held secrets the `workspace()` grants its confined children (ADR-0076): names only.
        ...(parts.secrets?.length ? { secrets: [...parts.secrets] } : {}),
        repos: Object.entries(bindings).map(([slot, b]) => ({ slot, ...b })),
        // The Size as the Machine states it, re-read here like the images (ADR-0060): a redeploy
        // that retuned it reaches the next provision, and no snapshot holds it.
        ...(parts.resources !== undefined ? { resources: parts.resources } : {}),
        ...(user.resources !== undefined ? { userResources: user.resources } : {}),
        ...(parts.projectContext !== undefined ? { projectContext: parts.projectContext } : {}),
        // Re-read like the images (ADR-0049): a `customize()` that changed it reaches this provision.
        ...(docker !== undefined ? { docker: true as const } : {}),
        ...(docker?.resources !== undefined ? { dockerResources: docker.resources } : {}),
        ...(binding.assembly !== undefined ? { assembly: binding.assembly } : {}),
      },
      { onWait, signal },
    );
    signal.addEventListener(
      "abort",
      () => {
        if (binding.hostStopping) return;
        // The host's delete, after the write in flight: recorded, so a restore redoes it, and a
        // Workspace that places the name again waits for it (ADR-0012).
        if (binding.deleteSandbox) return binding.deleteSandbox(name, placed);
        void placed
          .catch(() => {})
          .then(() => (binding.heldSandboxes?.().has(name) ? undefined : port.destroy(name)))
          .catch(() => {}); // a delete that fails leaves the CR to agent-sandbox at its shutdown time
      },
      { once: true },
    );
    try {
      await placed;
    } catch (err) {
      tellPlaced(signal.aborted ? "aborted" : "failed");
      // An abort is the listener's to delete; a failure of the wait itself is deleted here.
      if (!signal.aborted && !binding.hostStopping) await port.destroy(name).catch(() => {});
      throw err;
    }
    since ??= opened();
    if (since !== undefined) {
      // A wait opened before a restart has only its stored wall-clock start, so its duration is two
      // wall-clock reads; it is clamped at zero, as a clock that stepped back since the start would
      // make it negative.
      const after =
        openedAt !== undefined ? Math.round(performance.now() - openedAt) : Math.max(0, Date.now() - Date.parse(since));
      binding.marker?.({ kind: "placed", child, since, after });
    }
    tellPlaced(signal.aborted ? "aborted" : "placed");
    return { bindings, runInput };
  });

  /** `provisioning`: the placed pod's Ready, under the port's budget, which starts here (ADR-0064). */
  const provision = startStep<{ endpoint: string }, WsKey>(async ({ input, self, system, signal }) => {
    const wrapper = self._parent;
    const binding = runBindingOf(system);
    const onWait = (wait: ReplacementWait | undefined) => {
      if (wrapper === undefined || signal.aborted) return;
      // Open already: a changed reason, or a restart of the Orchestrator during the wait.
      let since = (wrapper.getSnapshot() as { context?: WsContext }).context?.wait?.since;
      if (wait === undefined) {
        // The operator kept the first pod after all: nothing waits for a replacement now.
        if (since !== undefined) wrapper.send({ type: "workspace.waiting", wait });
        return;
      }
      if (since === undefined) {
        since = new Date().toISOString();
        const child = actorPath(wrapper).join("/");
        binding.marker?.({ kind: "replacing", child, message: wait.message, since });
      }
      wrapper.send({ type: "workspace.waiting", wait: { ...wait, since } });
    };
    const onReplaced = ({ uid, at, message }: SandboxReplacement) => {
      if (signal.aborted) return;
      binding.incident?.(incidentKey.sandboxReplaced(uid ?? input.sandbox), {
        kind: "sandbox-replaced",
        at: at ?? new Date().toISOString(),
        workspace: input.sandbox,
        message,
      });
    };
    return sandboxOf(system).provision(input.sandbox, { onWait, onReplaced });
  });

  const attach = startStep<
    { repos: Record<string, string>; bases?: Record<string, string>; stale?: Record<string, string> },
    WsKey & { bindings: Record<string, ResolvedBinding> }
  >(async ({ input, system, signal }) => {
    // No Repo Slot, nothing to clone (ADR-0051): the Harness's attach would refuse an empty list,
    // and `/work` needs nothing from it — the pod's `fsGroup` already makes it the work group's.
    if (Object.keys(input.bindings).length === 0) return { repos: {} };
    const port = sandboxOf(system);
    const name = input.sandbox;
    // The attach is loss-aware (ADR-0021): a Sandbox gone or Lost under it fails the attach at
    // once and by name, as it fails the placing and the provisioning — never a transport error
    // one attach window later. Only the cluster's word: a dropped watch says nothing.
    // The attach that loses the race is ended, not left behind: its request to the Harness closes.
    const ended = new AbortController();
    let unsubscribe = (): void => {};
    const loss = new Promise<never>((_, reject) => {
      unsubscribe = port.continuity(name, (seen) => {
        const lost = !seen.present ? GONE : seen.lost;
        if (lost === undefined) return;
        const what = seen.present ? "is Lost" : "is gone";
        recordLoss(runBindingOf(system), name, seen.uid, lost);
        const err = new Error(
          `Sandbox "${name}" ${what} while it attached: ${lost.reason}: ${lost.message} (ADR-0021)`,
        );
        reject(err);
        ended.abort(err);
      });
    });
    loss.catch(() => {});
    const onAbort = () => {
      unsubscribe();
      ended.abort(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    let out: Awaited<ReturnType<typeof port.attach>>;
    try {
      // The Harness's wire of this placement (ADR-0058): its mutual TLS when the seam has it.
      const harness = runBindingOf(system).harnessPinned?.(name);
      const attaching = port.attach(
        { name, repos: attachedRepos(input.bindings) },
        { signal: ended.signal, ...(harness ? { harness } : {}) },
      );
      attaching.catch(() => {});
      out = await Promise.race([attaching, loss]);
    } finally {
      unsubscribe();
      signal.removeEventListener("abort", onAbort);
    }
    // Announced, never persisted (ADR-0051): a stale clone is a degraded attach that the run
    // proceeds through on the objects that the Instance's cache holds. It lasts until the next
    // fetch that anyone in the Sandbox runs: `origin` asks the cache, and the cache asks the remote
    // (ADR-0053). It is a notice, not a fact of the run.
    for (const [slot, error] of Object.entries(out.stale ?? {})) {
      console.error(
        orchestratorLine(
          "stale-attach",
          ["run", runBindingOf(system)?.runId],
          ["workspace", name],
          ["slot", slot],
          ["error", error],
          ["msg", "the Repo Slot attached from a stale cache"],
        ),
      );
    }
    return out;
  });

  // The ambient registrar (ADR-0016): publishes this wrapper's handles for the parent-chain
  // walk the Agent actor does. An INVOKED actor, co-invoked in `running` beside the body — invoked
  // actors restart on snapshot restore (entry actions do not), so the publication is
  // restore-safe by construction; and it is listed FIRST, so the handles are readable before
  // the body's first Agent turn starts.
  //
  // The run-narrative echo (ADR-0023) rides the same seat: attaching here IS "at workspace
  // attach" — the host replays the run's feed-so-far to this Workspace's Harness (the log opens
  // with its preamble) and tees live thereafter — and the invoked-actor lifetime makes the tee
  // restore-safe and self-detaching for free. Per-run binding, so the tee carries the OWNING
  // run's lineage only, never a sibling run's.
  const registrar = fromCallback<{ type: string }, { handles: MechanismHandles }>(({ input, self, system }) => {
    const wrapperRef = self._parent;
    if (!wrapperRef) return;
    // The Workspace is ready: its body starts now (ADR-0087).
    tellReady(wrapperRef, system as AnyActorSystem);
    const { nodeClass, docker } = sandboxPartsOf(invokingMachine(self));
    const nodes = { ...(nodeClass !== undefined ? { nodeClass } : {}), docker: dockerSeatOf(docker) !== undefined };
    const disposeHandles = registerAmbientHandles(wrapperRef, { ...input.handles, nodes });
    const detachEcho = runBindingOf(system as AnyActorSystem).echo?.(input.handles.endpoint, input.handles.sandbox);
    return () => {
      detachEcho?.();
      disposeHandles();
    };
  });

  /**
   * The lease (ADR-0021). One actor owns both halves of the exchange with the cluster for one
   * workspace: it ASSERTS liveness with a write (nothing in the cluster represents a run, so the
   * Orchestrator must keep saying "still mine" or agent-sandbox deletes the Sandbox at its shutdown time — ADR-0001), and it
   * LISTENS to the watch for whether what the body attached to is still there (ADR-0063).
   *
   * Being an INVOKED actor is the whole design. It is invoked beside the work of every state from
   * `placing` to `running`, so the renewal covers the Sandbox from its write to its teardown — a
   * Sandbox that waits for capacity is never reaped as abandoned (ADR-0064) — and there is one at
   * a time, because a state's invocations stop when it exits. It re-invokes on snapshot restore (so
   * a restart reconciles for free: the watch's first list is the first thing it hears), and it
   * stops on every exit — body final, run stopped, run faulted. That last one is why there is no
   * `release()`: a faulted run stops its actors, the lease stops with them, and the abandoned pod
   * ends at its shutdown time on its own.
   *
   * Continuity is JUDGED only in `running`, once there is an attached pod: before that, a Sandbox
   * that is Lost or gone fails the placing, the provisioning or the attach, by name, on its own. The two halves
   * share no call: loss arrives within seconds of the cluster saying so; the renewal is a merge
   * patch every interval ±20%, whose only job is to keep the Sandbox from being reaped.
   */
  const lease = fromCallback<{ type: string }, WsKey & { judging: boolean }>(({ input, self, system, sendBack }) => {
    const port = sandboxOf(system);
    const name = input.sandbox;
    let stopped = false;
    let lost = false;
    // What went wrong in the pods while the Workspace lives (ADR-0087), between Turns too.
    const unwitness = witnessPods(port, runBindingOf(system), name);

    const unwatch = input.judging
      ? port.continuity(name, (seen) => {
          if (stopped || lost) return;
          // Two ways to lose a workspace, one event. Gone: reaped, deleted, namespace cleared. Lost:
          // the CR survived but its one pod did not — evicted, its node lost or shut down — so
          // every name still resolves over an empty `work` volume, and the admission policy
          // jr2-sandbox-created-once refuses it a second pod (ADR-0021). Re-provisioning either
          // silently would resume into an inconsistent world — the body decides (ADR-0012).
          const loss: SandboxLoss | undefined = !seen.present ? GONE : seen.lost;
          if (loss !== undefined) {
            lost = true; // once: the body has been told, and the workspace does not come back
            recordLoss(runBindingOf(system), name, seen.uid, loss);
            sendBack({ type: "workspace.lost", reason: loss.reason, message: loss.message });
          }
        })
      : () => {};
    const unsubscribe = (): void => {
      unwatch();
      unwitness();
    };

    // The assertion, jittered from the first renewal on (see `leaseDelay`).
    const interval = port.leaseIntervalMs ?? DEFAULT_LEASE_INTERVAL_MS;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = (ms: number) => {
      timer = setTimeout(() => {
        if (stopped) return;
        // A Workspace that ended in error stopped processing without stopping its children (xstate
        // does not), and a parent that handled the error only stops what still processes: so this
        // lease is never stopped, and its cleanup below never runs. The lease asks, asserts nothing
        // for a Workspace that is over, and releases the hold mark here, once: no run holds the
        // Sandbox now (ADR-0021). A host that stops writes nothing, as below.
        if (self._parent?.getSnapshot().status !== "active") {
          if (runBindingOf(system).hostStopping) return;
          stopped = true;
          unsubscribe();
          // A parent that caught the defect can invoke the same Machine again: the new Workspace
          // has the same actor path, so the same Sandbox name, and its own Lease holds it now.
          if (runBindingOf(system).heldSandboxes?.().has(name)) return;
          port.releaseHold(name).catch(() => {});
          return;
        }
        // A failed renewal is unknown, never lost: the next one is an interval away, well inside
        // the shutdown time, and loss is the watch's to report. Before the CR's write lands it is a
        // 404, and the same shrug.
        port.renew(name).catch(() => {});
        schedule(leaseDelay(interval, "next", Math.random()));
      }, ms);
      timer.unref?.(); // a lease never holds the process open; it matters only while the run runs
    };
    schedule(leaseDelay(interval, "first", Math.random()));
    return () => {
      stopped = true;
      clearTimeout(timer);
      unsubscribe();
      // The hold mark (ADR-0021). A park writes nothing, so the CR stays `held` and the restored
      // run's Lease renews it. Else the stop is a step of the wrapper or its end: read the wrapper
      // once its stop or its transition is over. Still active, it is in a next state with a Lease
      // of its own, or deletes the Sandbox; over (a cancel, a fault, a parent that left it), no
      // run holds the Sandbox now.
      if (runBindingOf(system).hostStopping) return;
      queueMicrotask(() => {
        if (runBindingOf(system).hostStopping) return;
        if (self._parent?.getSnapshot().status === "active") return;
        // A live Workspace of the same name (a re-invoke after a caught defect) holds it now.
        if (runBindingOf(system).heldSandboxes?.().has(name)) return;
        port.releaseHold(name).catch(() => {});
      });
    };
  });

  // The reads of the Settlements of the Sandbox's swept Submissions, then the read before the
  // delete (ADR-0087): each bounded, and neither holds the delete past its bound. A Sandbox with a
  // loss verdict does not wait for its reads.
  const destroy = fromPromise<void, WsKey>(async ({ input, system }) => {
    const binding = runBindingOf(system);
    await sweptReadsDone(binding, input.sandbox);
    await binding.final?.(input.sandbox).catch(() => {});
    await sandboxOf(system).destroy(input.sandbox);
    programsGoneWith(binding, input.sandbox);
  });

  /** The lease beside a state's own work — renewing everywhere, judging in `running` alone. */
  const leaseInvoke = (judging: boolean) => ({
    id: "lease",
    src: "lease" as const,
    input: ({ context }: { context: unknown }) => ({ ...wsKeyOf(context as WsContext), judging }),
  });

  // Every actor this wrapper runs is a NAMED SLOT (ADR-0049), the body first among them: a Machine
  // composes by invoking a declared `src`, and `body` is what `provide()`, `customize()`, Stately,
  // the Console's join key and the `jr2 up` parts walk all reach it by. The mechanism's own seven —
  // place, provision, attach, registrar, lease, destroy, fail — are named for the same price, and the
  // Console shows what each state is doing instead of "inline". `fail` is the unbranded logic: it
  // sends the body's Failure up again, and the walk does not list it as a state that fails the run.
  return setup({
    actors: { body, place, provision, attach, registrar, lease, destroy, fail: failLogic },
  }).createMachine({
    id: "workspace",
    context: ({ input, self }: { input: unknown; self: AnyActorRef }): WsContext => {
      // A fresh Workspace: its placement starts now, in this process (a restore makes no context).
      const placementStartedAt = Date.now();
      placementStarts.set(self, placementStartedAt);
      const wsId = workspaceId(self);
      return {
        runInput: (input ?? {}) as Record<string, unknown>,
        wsId,
        sandbox: workspaceName(runBindingOf(self.system).runId, wsId),
        placementStartedAt,
      };
    },
    initial: "placing",
    states: {
      placing: {
        description: "Waits until the cluster has room for the Sandbox.",
        invoke: [
          {
            id: "place",
            src: "place",
            input: ({ context }) => ({
              ...wsKeyOf(context as unknown as WsContext),
              runInput: (context as unknown as WsContext).runInput,
            }),
            onDone: {
              target: "provisioning",
              actions: assign({
                bindings: ({ event }) =>
                  (event as unknown as { output: { bindings: Record<string, ResolvedBinding> } }).output.bindings,
                runInput: ({ event }) =>
                  (event as unknown as { output: { runInput: Record<string, unknown> } }).output.runInput,
                wait: undefined,
              }),
            },
          },
          leaseInvoke(false),
        ],
        // The wait's reason, into context and nowhere else: scheduling detail is not the body's
        // concern (ADR-0064), and a bound is the parent's `after`.
        on: {
          "workspace.waiting": {
            actions: assign({ wait: ({ event }) => (event as unknown as { wait: WorkspaceWait }).wait }),
          },
        },
      },
      provisioning: {
        description: "Makes the Sandbox, and waits until it is ready.",
        invoke: [
          {
            id: "provision",
            src: "provision",
            input: ({ context }) => wsKeyOf(context as unknown as WsContext),
            onDone: {
              target: "attaching",
              actions: assign({
                endpoint: ({ event }) => (event as unknown as { output: { endpoint: string } }).output.endpoint,
                wait: undefined,
              }),
            },
          },
          leaseInvoke(false),
        ],
        // The operator's words while it makes the Sandbox again, as `placing` holds its wait (ADR-0021).
        on: {
          "workspace.waiting": {
            actions: assign({ wait: ({ event }) => (event as unknown as { wait?: WorkspaceWait }).wait }),
          },
        },
      },
      attaching: {
        description: "Clones the Repos into the Sandbox.",
        invoke: [
          {
            id: "attach",
            src: "attach",
            input: ({ context }) => ({
              ...wsKeyOf(context as unknown as WsContext),
              bindings: (context as unknown as WsContext).bindings!,
            }),
            onDone: {
              target: "running",
              actions: [
                // The Workspace's start ended: its body starts now (ADR-0087). Told on this
                // transition, which a restore does not run again, and before the assign below
                // clears the start.
                ({ context, self, system }) =>
                  tellStarted(self, system as AnyActorSystem, context as unknown as WsContext, "ready"),
                assign({
                  handles: ({ context, event, system }): MechanismHandles => {
                    const ctx = context as WsContext;
                    const out = (
                      event as unknown as {
                        output: { repos: Record<string, string>; bases?: Record<string, string> };
                      }
                    ).output;
                    return {
                      endpoint: ctx.endpoint!,
                      // Derived, not remembered: the same function every port operation names the CR
                      // with, so the Sandbox the registrar publishes — and the Agent actor records on its
                      // registration — is the one the Custodian's token is scoped to, by construction
                      // (ADR-0013).
                      sandbox: ctx.sandbox,
                      repos: out.repos,
                      // Each slot's Binding url: where a push goes, and the Repo cache its import
                      // borrows from (ADR-0051, ADR-0067).
                      ...(ctx.bindings
                        ? { bindings: Object.fromEntries(Object.entries(ctx.bindings).map(([s, b]) => [s, b.url])) }
                        : {}),
                      // Each slot's base: what the attach put `default/` on, sent with every cut.
                      ...(out.bases ? { bases: out.bases } : {}),
                      // Each slot's Binding base, from the run's own Binding: the push's LFS server
                      // is read at it (ADR-0051, ADR-0067), so nothing in the pod can choose it.
                      ...(ctx.bindings && Object.values(ctx.bindings).some((b) => b.ref !== undefined)
                        ? {
                            bindingBases: Object.fromEntries(
                              Object.entries(ctx.bindings).flatMap(([s, b]) =>
                                b.ref !== undefined ? [[s, b.ref]] : [],
                              ),
                            ),
                          }
                        : {}),
                    };
                  },
                  placementStartedAt: undefined,
                }),
              ],
            },
          },
          leaseInvoke(false),
        ],
      },
      running: {
        description: "Runs the body: the Machine that the author gave to workspace().",
        invoke: [
          // Registrar FIRST: the ambient handles must be readable before the body starts.
          {
            id: "registrar",
            src: "registrar",
            input: ({ context }) => ({ handles: (context as unknown as WsContext).handles! }),
          },
          {
            id: "body",
            // Annotated because the body is `AnyStateMachine`: its declared input type is opaque,
            // so `setup()` has nothing to contextually type this callback's parameter from.
            src: "body",
            input: ({ context }: { context: WsContext }) => {
              const ctx = context;
              const { repos } = ctx.handles!;
              // Body-facing subset only (ADR-0016): endpoint/sandbox are mechanism-internal. With
              // no Repo Slot the handles are `{ repos: {} }` (WorkspaceHandles<never>).
              return { ...ctx.runInput, workspace: { repos } };
            },
            onDone: {
              target: "teardown",
              actions: assign({ output: ({ event }) => (event as unknown as { output: unknown }).output }),
            },
            // A Failure deletes the Sandbox before it goes up (ADR-0073). Guarded, so a defect
            // takes no transition and goes up at once: its Sandbox stays as evidence when no Machine
            // catches it, and the host deletes it after the step when a Machine above does (ADR-0012).
            onError: {
              guard: ({ event }: { event: { error?: unknown } }) => isFailure(event.error),
              target: "failing",
              actions: assign({
                failure: ({ event }) => failurePayload((event as unknown as { error: Failure }).error),
              }),
            },
          },
          leaseInvoke(true),
        ],
        // The wrapper emits, the body decides (ADR-0012): forward loss, with its reason, into the
        // body's policy.
        on: { "workspace.lost": { actions: sendTo("body", ({ event }) => event) } },
      },
      teardown: {
        description: "Deletes the Sandbox, with everything in it that was not pushed.",
        invoke: {
          src: "destroy",
          input: ({ context }) => wsKeyOf(context as unknown as WsContext),
          onDone: "done",
          // A failed delete ends at the Sandbox's shutdown time (ADR-0012 backstop), not the run's problem.
          onError: "done",
        },
      },
      done: { type: "final" },
      // The body failed (ADR-0073): the same delete as `teardown`, then the same Failure goes up to
      // the parent unchanged. No lease here: nothing judges a Sandbox that is being deleted.
      failing: {
        description: "The body failed. Deletes the Sandbox, then fails with the same reason.",
        initial: "destroying",
        states: {
          destroying: {
            invoke: {
              src: "destroy",
              input: ({ context }) => wsKeyOf(context as unknown as WsContext),
              onDone: "raising",
              // A failed delete ends at the Sandbox's shutdown time, and is the run host's (ADR-0012 backstop).
              onError: "raising",
            },
          },
          raising: {
            invoke: { src: "fail", input: ({ context }) => (context as unknown as WsContext).failure! },
          },
        },
      },
    },
    // Machine output must be declared at the ROOT in xstate v5 (a final state's own `output`
    // only rides the done event); the workspace's output is the body's, verbatim (ADR-0012).
    output: ({ context }) => (context as unknown as WsContext).output,
  });
}

/**
 * Hear what goes wrong in a Workspace's pods (ADR-0087) and record each as an Incident of the run:
 * each restart of the Custodian's `harness` container, by the Custodian pod's UID and the count, and
 * the last end of the Sandbox's own container when it is a kernel kill (`OOMKilled`, or `Error` with
 * exit 137), by the Sandbox pod's UID and the end's time. The run's record keeps each key once, so
 * each watch event can say all of them again. Returns the unsubscribe; a second call does nothing.
 */
function witnessPods(port: SandboxPort, binding: RunBinding, name: string): () => void {
  const record = binding.incident;
  if (record === undefined || typeof port.harnessRestarts !== "function") return () => {};
  const sent = new Set<string>();
  const once = (key: string, incident: Parameters<typeof record>[1]): void => {
    if (sent.has(key)) return;
    sent.add(key);
    record(key, incident);
  };
  return port.harnessRestarts(name, (seen) => {
    const now = new Date().toISOString();
    for (const { key, incident } of restartIncidents(seen.custodianUid ?? name, seen, now, name)) once(key, incident);
    const end = seen.sandboxLastTerminated;
    const at = end?.finishedAt;
    // The status is the cluster's data: an end whose time is not a time is none.
    if (end === undefined || at === undefined || at.length > 64 || !Number.isFinite(Date.parse(at))) return;
    const uid = seen.sandboxUid ?? name;
    const key = incidentKey.kernelKill(uid, at);
    if (sent.has(key)) return;
    if (end.reason !== "OOMKilled") {
      const found = containerEndIncident(uid, end, name);
      if (found) once(found.key, found.incident);
      return;
    }
    // The limit that the kernel enforced, which the Workspace's Size states (ADR-0061, layer 5).
    sent.add(key);
    void Promise.resolve()
      .then(() => port.memoryFault(name, new Date(at)))
      .catch(() => undefined)
      .then((kill) => {
        const found = containerEndIncident(uid, end, name, kill?.at === at ? kill.limit : undefined);
        if (found) record(found.key, found.incident);
      });
  });
}

/** Record the loss of a Workspace's Sandbox as an Incident (ADR-0087), by the UID that the watch
 * gave. The watch gives none only when it never saw the Sandbox in this start of the Orchestrator
 * (it went away while the Orchestrator was down), so then the key is the Sandbox's name with the id
 * of this start: a later Sandbox of the same name is seen, and has its UID. */
function recordLoss(binding: RunBinding, name: string, uid: string | undefined, loss: SandboxLoss): void {
  // The reads of its swept Submissions' Settlements end now: the pod is gone (ADR-0087).
  sweptReadsLost(binding, name);
  binding.incident?.(incidentKey.sandboxLost(uid ?? `${name}@${binding.boot ?? "unknown"}`), {
    kind: "sandbox-lost",
    at: new Date().toISOString(),
    workspace: name,
    reason: loss.reason,
    message: loss.message,
  });
}

/** A Sandbox the watch says is gone — deleted by agent-sandbox at its shutdown time, deleted by hand, its namespace
 * cleared — as the loss `workspace.lost` carries. */
const GONE: SandboxLoss = {
  reason: "Deleted",
  message: "the Sandbox is gone: deleted, or past the end that its last Lease set (ADR-0001)",
};
