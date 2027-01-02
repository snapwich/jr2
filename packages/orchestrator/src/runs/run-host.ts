// The Machine host: runs an xstate Machine as a durable run and wires the three slice-1 modules
// together (ADR-0002/0007/0011). It is the integration seam the modules left open.
//
// Wiring (ADR-0011 registration table — no routing layer):
//   - The host owns ONE RegistrationTable and binds each run's actor system to it at track time;
//     `gate` and the Agent slots register their invocation's event surface there, with deliver
//     closures over their own `sendBack` — so delivery lands on the invoking state at any
//     nesting depth and the host routes nothing.
//   - Two thin surfaces sit on that table, and NEITHER is MCP (ADR-0013 — the Orchestrator does
//     not speak it): `agentSurface` / `sendToAgent` serve the Agent's Harness (`/agents/:iid/*`),
//     `gates` / `sendToGate` serve humans, webhooks and CI (`/runs/:id/gates/*`). Lookup,
//     validation, delivery and lifecycle stay implemented once, in the table.
//   - The run's Agent children report their durable admissions through the run binding into
//     the host LEDGER (`RunBlob.agents` — ADR-0016), persisted in the same save as the snapshot.
//     (the Harness wire = lifecycle; the agent surface = domain events.)
//
// Durability (ADR-0007): a snapshot is persisted after every transition. Live infrastructure (the
// wire-client-backed Agent slot) is injected via `.provide()` at start AND restore, never
// persisted — so the snapshot is JSON-safe and restore re-attaches by rewriting the child's
// persisted input (drop `prompt`, set `attach` from the ledger) rather than re-POSTing the prompt.

import { errorOf, orchestratorLine } from "../lib/log.ts";
import type { HarnessPinned } from "../turns/harness-client.ts";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  createActor,
  type AnyActor,
  type AnyActorLogic,
  type AnyActorRef,
  type AnyEventObject,
  type AnyMachineSnapshot,
  type AnyStateMachine,
} from "xstate";
import {
  SENDER_KEY,
  type EventDef,
  type EventSemantics,
  type Sender,
  type SenderCallerField,
} from "../turns/define-event.ts";
import { allNodes, partiesAt, seatOf, senderText } from "../turns/party.ts";
import { isGateInvoke, literalGateName } from "../turns/gate-brand.ts";
import { GATE_ANSWERS_KEPT, type CallerRecord, type GateAnswer, type RunStarter } from "../config/callers.ts";
import { placeAnswers, type AnswerSeat } from "../turns/pick.ts";
import { inputSchemaOf } from "../turns/vocabulary.ts";
import {
  OTHER_MODEL,
  type EchoEvent,
  type EchoStatusChild,
  type LiveConversation,
  type PickAnswer,
  type Settlement,
  type WorkspaceReport,
} from "@jr2/agent-protocol/wire";
import type { TitleRequest } from "@jr2/agent-protocol/wire";
import { passed } from "../effects/outcome.ts";
import { answerOf, childErrorOf, replyOf, type Hold } from "../turns/holds.ts";
import { PickCauses } from "../turns/cause.ts";
import { restOf, runningBelow } from "../turns/rest.ts";
import {
  acceptsNow,
  agentAddress,
  agentSlot,
  allowedPicks,
  bindRun,
  dispatchKeyOf,
  EventValidationError,
  gateAddress,
  NotTakenError,
  OutstandingError,
  RegistrationTable,
  refuseSenderField,
  slotPath,
  type SenderCaller,
  UnknownAddressError,
  wouldMove,
  targetsOf,
  leftAgain,
  type DispatchedBy,
  type DispatchStart,
  type FinalRead,
  type EffectWait,
  type FunctionPodWait,
  type LookView,
  type Registration,
  type RetryTelemetry,
  type RunBinding,
  type RunMarker,
  type SourceVerdictLine,
  type UsageReadOpen,
} from "../turns/registration.ts";
import { NoticeLedger, type LedgerBody, type NoticeLedgerState, type SteeringRecord } from "../turns/notices.ts";
import {
  addIncident,
  containerEndIncident,
  foldReport,
  incidentCount,
  incidentKey,
  killIncident,
  peakRatio,
  printIncident,
  refusalsAdded,
  runView,
  type Incident,
  type IncidentKind,
  type IncidentRecord,
  type WorkspaceEntry,
  type WorkspaceFigures,
} from "../turns/incidents.ts";
import {
  closeRead,
  countSubmission,
  countUnknown,
  hasCounted,
  openRead,
  readUsage,
  restoreOpen,
  unknownAdded,
  usageComplete,
  usageCost,
  usageView,
  type RunUsage,
  type UsageRecord,
} from "../turns/usage.ts";
import { isAgent } from "../turns/agent.ts";
import { pendingTimers, startAndRearm, watchTimers, type PendingTimer } from "../turns/timers.ts";
import {
  DEFAULT_LEASE_INTERVAL_MS,
  WORKSPACE_WAIT_KEY,
  leaseDelay,
  type SandboxPort,
  type WorkspaceWait,
} from "../authoring/workspace.ts";
import { INSTANCE_HARNESS_SERVICE } from "../config/names.ts";
import { actorRoute, composesSandbox, partsOf } from "../authoring/parts.ts";
import { namedExtraModels } from "../turns/guest-harness.ts";
import type { JR2Config } from "../config/config.ts";
import { failurePayload, isFailure, type FailureInput } from "../turns/fail.ts";
import { unroutedMechanismEvent, type MicrostepView } from "../authoring/mechanism-routes.ts";
import { fingerprintOf } from "./fingerprint.ts";
import {
  openDoc,
  serializeMachine,
  type ChildMachineDoc,
  type MachineBodyDoc,
  type MachineDoc,
  type MachineStateDoc,
} from "./machine-doc.ts";
import type { FunctionCode } from "../assembly/function-code.ts";
import type { EndedRow, SandboxDelete, SnapshotStore, StandingHead } from "./snapshot-store.ts";
import {
  encodeCursor,
  isAfter,
  isFound,
  LIVE_STATUS,
  newestFirst,
  placingOf,
  shownOfRow,
  type EndedStatus,
  type RunListQuery,
  type RunPage,
  type RunSummary,
  type ShownStatus,
} from "./run-list.ts";
import { RunTitles, titleInput } from "./run-titles.ts";
import { titleOf } from "../lib/run-title.ts";
import { grantOpens } from "../config/tokens.ts";
import { HAND_OVER, standingCarryOf, standingPoolOf, standingTaken, standingTook } from "../authoring/pool.ts";
import { sweptReadsDone, type AgentAdmission, type HarnessRestarts, type TurnEnd } from "../turns/actor.ts";
import { isRelook, type AnyHandler } from "../authoring/gate.ts";
import {
  dropSavedTails,
  functionSpent,
  programsGoneWith,
  programsLeftIn,
  type EffectRow,
  type ScriptProgram,
} from "../effects/effect.ts";
import type { EffectorPlacement, EffectorTarget } from "../effects/effector-wire.ts";
import type { FunctionDefinition } from "../effects/function-effect.ts";
import { endProgramsLeft, type ProgramPorts } from "../effects/program-ends.ts";
import type { FunctionService } from "../effects/function-service.ts";
import type { FunctionAddress } from "../effects/function-wire.ts";
import { addressesOf } from "../authoring/function-address.ts";
import type { LevelSample } from "../telemetry/metrics.ts";
import {
  bindRunEvent,
  errorWord,
  type DispatchedFrom,
  type RecordUsage,
  type RunTapEvent,
  type Tap,
  type TurnLabels,
  type CHART_WORD,
  type OTHER_WORD,
  type SAVE_KINDS,
  type RESTORE_OUTCOMES,
} from "../turns/tap.ts";
import { reattachAgentRuns, serializeSnapshot } from "./durability.ts";
import {
  admitChart,
  CHART_MEDIA_TYPE,
  chartBriefingOf,
  ChartRefusal,
  chartTextHash,
  isChartSchema,
} from "../chart/chart.ts";
import type { ChartOrigin, NamedChart } from "../chart/charts.ts";
import { isOpenBody, lentIn, openBodiesOf, openBodyDeclarationOf } from "../authoring/open-body.ts";
import {
  admitBodyChart,
  admitWrapperChart,
  boundChartRoutesOf,
  chartWrapperMachineOf,
  boundMachineOf,
  type BoundChartRoute,
} from "../chart/open-body-actor.ts";
import { compileChart } from "../chart/compile.ts";
import type { CommandPods } from "../effects/command-pods.ts";

/** The actors filled into a run's named slots — `.provide()` is the unit-test seam (ADR-0015);
 * production instances inject nothing. Built fresh at start and at restore. */
export type RunProviders = { actors?: Record<string, AnyActorLogic> };

/** A registered workflow: a template Machine plus how to fill its live slots for one run. */
export type WorkflowDef = {
  name: string;
  /** The template; slots (e.g. an Agent) are referenced by name and filled by `provide`. */
  machine: AnyStateMachine;
  /** Build this run's live providers. A test seam (ADR-0015): discovery injects nothing. */
  provide: (ctx: { instanceId: string }) => RunProviders;
  /**
   * The hash of the Assembly this Machine came from (ADR-0069): set at register for the current
   * Assembly, and by `resolveDef` for a held one at restore. A run holds the Assembly it started
   * under, so every save of the run stamps this hash. Absent only for a def that no Assembly
   * loaded: an in-process test host, which stamps nothing.
   */
  assembly?: string;
  /**
   * The def is a Chart wrapper (ADR-0070): `body` is its (first) Open body's slot key, and
   * `chartFields` are the door's fields that are `chartSchema` — empty for a wrapper whose Charts
   * only its own states supply. `register` reads both off the Machine when the caller leaves this
   * out.
   */
  wrapper?: { body: string; chartFields: string[] };
  /**
   * The def is a named Chart (ADR-0070): the Workflow `<wrapper>/<name>`, whose `machine` is its
   * wrapper's. A start supplies every Chart field of the wrapper's door from `text` and takes the
   * rest from the caller.
   */
  chart?: { wrapper: string; name: string; text: string; hash: string; origin: ChartOrigin };
};

/**
 * One entry of `GET /workflows` (ADR-0070): a Workflow and where it came from. A Chart wrapper's
 * entry carries its Open body, whether its door takes a Chart (`oneShot`), and its named Charts.
 */
export type WorkflowListing = {
  name: string;
  origin: "machine" | ChartOrigin;
  wrapper?: {
    body: string;
    oneShot: boolean;
    charts: Array<{ name: string; origin: ChartOrigin; unrunnable?: string }>;
  };
  unrunnable?: string;
};

/** What makes a Machine a Chart wrapper (ADR-0070), read off it: its first Open body's slot key and
 * the door's fields that are `chartSchema`. The bodies are seen through jr2's transparent wrappers
 * (a Chart wrapper that is a `workspace()`'s body), and the door is the registered Machine's.
 * Undefined for a Machine with no Open body. */
function wrapperOf(machine: AnyStateMachine): WorkflowDef["wrapper"] | undefined {
  const bodies = openBodiesOf(chartWrapperMachineOf(machine).machine);
  if (!bodies.length) return undefined;
  const shape = (inputSchemaOf(machine)?.shape ?? {}) as Record<string, unknown>;
  return { body: bodies[0]!.slot, chartFields: Object.keys(shape).filter((k) => isChartSchema(shape[k])) };
}

/** A pick one of whose parameters is a Chart (by schema identity, ADR-0070) is marked with that
 * grammar's briefing, for the Turn part. */
function briefingOf(input: z.ZodObject): { briefing?: string } {
  const shape = input.shape as Record<string, unknown>;
  for (const key of Object.keys(shape)) {
    const briefing = chartBriefingOf(shape[key]);
    if (briefing !== undefined) return { briefing };
  }
  return {};
}

/** The short wrapper name of a Workflow name: `<wrapper>` of `<wrapper>/<name>`, else the name. */
function wrapperName(workflow: string): string {
  const at = workflow.indexOf("/");
  return at > 0 ? workflow.slice(0, at) : workflow;
}

/**
 * The `workflow` label of a run's metrics (ADR-0087): a name that an author wrote. A Workflow's own
 * name, and the full name `<wrapper>/<name>` of a Chart from a file; the wrapper's name for a Chart
 * made at run time, whose name a Caller wrote. With a `def` that is a named Chart, its origin says
 * which. Else the registry (`registered`) says: the full name only when it holds that name as a
 * plain Workflow or a Chart from a file, else the wrapper's name, also for a Chart that it no longer
 * holds. With no name (a row with no blob), `unknown`.
 */
export function workflowLabel(
  name: string | undefined,
  def: WorkflowDef | undefined,
  registered: (name: string) => WorkflowDef | undefined,
): string {
  if (name === undefined || name === "") return "unknown";
  if (def?.chart) return def.chart.origin === "file" ? name : wrapperName(name);
  const found = registered(name);
  return found && (!found.chart || found.chart.origin === "file") ? name : wrapperName(name);
}

/**
 * The models that the `model` label of the Usage metrics names (ADR-0087): each model that an Agent
 * of `machines` names or that an Open body of them allows, each model that a guest harness's
 * `extraModels` names, and each model of the config's `harness.provider`. A Usage part of any other
 * model counts under `other`.
 */
export function usageModelsOf(
  config: Pick<JR2Config, "harness"> | undefined,
  machines: Iterable<AnyStateMachine>,
): Set<string> {
  const parts = partsOf(machines);
  const models = new Set(parts.models);
  for (const { guestHarness } of parts.guestAgents) {
    if (typeof guestHarness === "string" || guestHarness.extraModels === undefined) continue;
    for (const { model } of namedExtraModels(guestHarness.extraModels)) models.add(model);
  }
  const provider = config?.harness?.provider;
  if (provider) for (const id of Object.keys(provider.models ?? {})) models.add(`${provider.id}/${id}`);
  return models;
}

/**
 * Why a run's bound Charts no longer read under `machine` (ADR-0070, D-B), or undefined when each
 * does: every bound Chart is admitted again against the Open body slot it binds, resolved on the
 * Machine through `implementations.actors` (a lent child Machine's own slots included), with the
 * lent set that Machine has now. A text whose hash does not match is drift too: a hand-edited
 * volume.
 */
function chartDrift(machine: AnyStateMachine, routes: readonly BoundChartRoute[]): string | undefined {
  for (const route of routes) {
    const where = `chart "${route.path.join("/")}" under body "${route.src}"`;
    let at: AnyStateMachine = machine;
    let resolved = true;
    for (const src of route.srcs.slice(0, -1)) {
      const logic = (at.implementations.actors as Record<string, unknown>)[src];
      // The lent parts a bound body's Chart invokes are its wrapper's: the next hop is resolved there.
      if (isOpenBody(logic)) continue;
      const child = (logic as AnyStateMachine | undefined)?.root ? (logic as AnyStateMachine) : undefined;
      if (!child) {
        resolved = false;
        break;
      }
      at = child;
    }
    const logic = resolved ? (at.implementations.actors as Record<string, unknown>)[route.src] : undefined;
    if (!isOpenBody(logic)) return `${where}: the Machine has no Open body "${route.src}" now`;
    let hash: string;
    try {
      hash = chartTextHash(route.chart);
    } catch (err) {
      if (!(err instanceof ChartRefusal)) throw err;
      return `${where}: ${err.report.join("; ")}`;
    }
    if (hash !== route.chartHash) {
      return `${where}: its hash ${route.chartHash} does not match its text (${hash}); the stored run was edited`;
    }
    const decl = openBodyDeclarationOf(logic);
    try {
      admitBodyChart(route.chart, decl, lentIn(at.implementations as never, decl));
    } catch (err) {
      if (!(err instanceof ChartRefusal)) throw err;
      return `${where}: ${err.report.join("; ")}`;
    }
  }
  return undefined;
}

/** The serializable identity of a run — what reconcile sees and what restore rebuilds from.
 * `dispatchedBy` is the run that started it through a `dispatch` Effect, and this run's depth in
 * that chain, as the caller sent it (ADR-0071); absent for a run a human or a client started.
 * `startedBy` is who started it (ADR-0078): a Caller, a run, or jr2. Behind the token, like
 * `context`: {@link observe} never carries it. Absent for a run that a host started with no
 * starter, as a test does. */
export type RunRecord = {
  runId: string;
  workflow: string;
  instanceId: string;
  /** When the run started, ISO-8601 (ADR-0009): the order of `GET /runs`. */
  startedAt: string;
  /** The run's title (ADR-0009): what its start gave, else what the model of `titles` wrote, which
   * comes after the start. Behind the token, like `context`: it is made from the run's input, and
   * {@link observe} never carries it. Absent when the run has none. */
  title?: string;
  /** The model of `titles` wrote the title. Absent when the start gave it. */
  titleGenerated?: true;
  dispatchedBy?: DispatchedBy;
  startedBy?: RunStarter;
  /** The Caller whose `jr2 run` resumed this standing run (ADR-0017, ADR-0078). */
  resumedBy?: CallerRecord;
};

/** A start of a name no Workflow is registered under: the door answers 404 (ADR-0009), and an
 * in-process `dispatch` settles `refused` with status 404 (ADR-0071). */
export class UnknownWorkflowError extends Error {
  override name = "UnknownWorkflowError";
}

/** The run a key names (ADR-0071). The key is scoped to the callee Workflow, so the run is always
 * of the Workflow that was asked. */
export type DispatchedRun = { runId: string; instanceId: string };

/**
 * One live child MACHINE of a run, and its own children below it. A workflow's root machine is
 * usually a coordinator — `coding` spawns a `featureWorkspace` per feature and the real work happens
 * in there — so the root's `value` alone says almost nothing about where a run IS. This is the rest.
 *
 * Context-free BY CONSTRUCTION: there is no context field to forget to redact, which is what lets
 * `observe()` pass the whole tree through to unauthenticated observers untouched. `src` is the join
 * key ({@link ChildMachineDoc}); `id` is the spawn id (`"F-1"`), which is how two live instances of
 * the same child machine are told apart.
 */
export type RunChild = { id: string; src: string; status: string; value: unknown; children: RunChild[] };

/**
 * The child-machine tree under a snapshot, in the TWO shapes it arrives in: a live actor's
 * `children` are actorRefs (`status()`), a persisted snapshot's are `{src, snapshot}` records
 * (`read()`, off the store). Both carry `src`, so one walk serves both.
 *
 * Machine actors only — a promise/callback/observable child has no state `value`, so there is
 * nothing to light up and nothing to nest.
 */
function runChildren(snapshot: unknown): RunChild[] {
  const children = (snapshot as { children?: Record<string, unknown> } | undefined)?.children ?? {};
  const out: RunChild[] = [];
  for (const [id, entry] of Object.entries(children)) {
    const child = entry as { src?: unknown; snapshot?: unknown; getSnapshot?: () => unknown };
    const snap = (typeof child.getSnapshot === "function" ? child.getSnapshot() : child.snapshot) as
      | { status?: string; value?: unknown }
      | undefined;
    if (snap?.value === undefined) continue;
    out.push({
      id,
      src: typeof child.src === "string" ? child.src : "",
      status: snap.status ?? "active",
      value: snap.value,
      children: runChildren(snap),
    });
  }
  return out;
}

/**
 * One Workspace of a run waiting for capacity (ADR-0064): its Sandbox has no node. `child` is the
 * Workspace's actor path below the run root — the {@link RunChild} ids down to it, joined by `/`,
 * and `""` when the run's root IS the Workspace. `on` is what it waits for: a node from the
 * scheduler, or room under the cluster owner's quota; `message` is the scheduler's or the API
 * server's own words; `since` (ISO) is when the wait began, kept across a changed reason and a
 * restart. `on: "replacement"` is the one wait of a Sandbox that has its node: its pod never started, the
 * operator makes it again one time, and `message` is the operator's words (ADR-0021). `on: "function"` is a Script or a Query
 * that waits (ADR-0090): `slot` names it, `child` is the Machine that invokes it, and `message` says for what. Before its
 * function runs, it waits for its pod or for a bound. The bounds of a Query are `functions.maxQueryPods` and
 * `functions.queryPodStartsPerSecond` of the config. For a Script no key of the config changes the bound: at most 4 Scripts
 * with no `pin` of one Workspace run at one time, and at most 8 with a `pin` have a script pod. This wait is not in the
 * timeout. While its function runs, one of its calls or answers can wait: an answer for its place in the pod, a program or
 * a file call for room in the Harness, a call of a Query for room in the Effector, and a Script with a `pin` for its
 * Command pod. This wait is in the timeout. `on: "effect"` is each other Effect that waits before it runs, with the same
 * fields: a `command` for room in the Harness or for its Command pod, and an Effect of an Effector for room there
 * (ADR-0068). jr2 tells a wait of the second and of the third sort when it lasts for one second.
 */
export type RunWaiting =
  | { child: string; on: "node" | "quota" | "replacement"; message: string; since: string }
  | ({ on: "function" | "effect" } & EffectWait);

/**
 * Every Workspace in `placing` with a reason, and in `provisioning` while its Sandbox is made again
 * (ADR-0021), at any depth, read off the snapshot tree in the two
 * shapes {@link runChildren} walks — the wait rides each Workspace's own persisted context, so a
 * restored run reports it before its watch has said a word. A live child is held to being a
 * `workspace()` by its logic; a persisted one has none, and the state key and the context's shape
 * are the test. Only an ACTIVE run and an active Workspace wait: a run that ended — faulted,
 * cancelled, done — has deleted what never ran, so a `placing` left in its snapshot waits for nothing.
 *
 * @internal
 */
export function runWaiting(snapshot: unknown, logic?: unknown, path: string[] = []): RunWaiting[] {
  const out: RunWaiting[] = [];
  const snap = snapshot as { status?: unknown; value?: unknown; context?: Record<string, unknown> } | undefined;
  if (snap?.status !== undefined && snap.status !== "active") return out;
  const wait = snap?.context?.[WORKSPACE_WAIT_KEY] as WorkspaceWait | undefined;
  const isWorkspace = logic == null || composesSandbox(logic as AnyStateMachine);
  const waits =
    (snap?.value === "placing" && (wait?.on === "node" || wait?.on === "quota")) ||
    (snap?.value === "provisioning" && wait?.on === "replacement");
  if (isWorkspace && waits) {
    out.push({ child: path.join("/"), on: wait.on, message: String(wait.message), since: String(wait.since) });
  }
  const children = (snapshot as { children?: Record<string, unknown> } | undefined)?.children ?? {};
  for (const [id, entry] of Object.entries(children)) {
    const child = entry as { snapshot?: unknown; getSnapshot?: () => unknown; logic?: unknown };
    const live = typeof child.getSnapshot === "function";
    const childSnap = live ? child.getSnapshot!() : child.snapshot;
    if ((childSnap as { value?: unknown } | undefined)?.value === undefined) continue;
    out.push(...runWaiting(childSnap, live ? child.logic : undefined, [...path, id]));
  }
  return out;
}

/**
 * The Sandbox of every live Workspace under `actor`, at any depth, by CR name — what a cancel
 * destroys (ADR-0025). Read off the run's own live actor tree: each Workspace holds its Sandbox's
 * name in context, the same one its `teardown` deletes.
 * Correct after a restart by construction: `restore()` rebuilds this tree from the persisted
 * snapshot, so a restored run names its Sandboxes before its watch has listed. The Sandbox watch's
 * set, filtered by the run's label, is not: before the watch has listed it holds nothing, and
 * unknown is never absent (ADR-0063).
 *
 * Left out: a Workspace in `placing`, which deletes its own Sandbox when its wait is aborted — and
 * only once any write in flight has settled, so a delete from here could race the apply and leave
 * the CR behind (ADR-0064); and one that is `done` or ended, whose `teardown` or `failing` already
 * ran. An actor that ended in `error` is not a Workspace here, but its children are read: a failed
 * run's root (ADR-0073) is in `error`, and its active children are still in its snapshot, as
 * `stopTree` reads them.
 *
 * With `placing`, a Workspace in `placing` is also named: the names that a live Workspace holds
 * now, which a delete must leave alone.
 *
 * @internal
 */
export function runSandboxes(actor: AnyActorRef, opts: { placing?: boolean } = {}): string[] {
  const out: string[] = [];
  const snap = actor.getSnapshot() as
    | {
        status?: string;
        value?: unknown;
        context?: { sandbox?: unknown };
        children?: Record<string, AnyActorRef>;
      }
    | undefined;
  if (snap?.status !== "active" && snap?.status !== "error") return out;
  const logic = (actor as AnyActorRef & { logic?: unknown }).logic;
  if (
    snap.status === "active" &&
    logic != null &&
    composesSandbox(logic as AnyStateMachine) &&
    (opts.placing === true || snap.value !== "placing") &&
    typeof snap.context?.sandbox === "string"
  ) {
    out.push(snap.context.sandbox);
  }
  for (const child of Object.values(snap.children ?? {})) out.push(...runSandboxes(child, opts));
  return out;
}

/** One Agent slot of a live run (ADR-0002), as `GET /runs/:runId/agents` lists it: `agent` is the
 * slot (`<machine path>/<agent name>`), `open` says that a Turn of it is open now, and `steerable`
 * that a Caller may send it a Steering message. */
export type RunAgent = { agent: string; open: boolean; steerable: boolean };

/** The `steering` field of a status: the record, when the run got a message. */
function steeringOf(record: readonly SteeringRecord[]): { steering?: SteeringRecord[] } {
  return record.length > 0 ? { steering: record.map((r) => ({ ...r })) } : {};
}

/** Is this actor a Machine (not a promise, a callback, or an Agent)? */
function isMachineActor(ref: AnyActorRef): boolean {
  const logic = (ref as { logic?: unknown }).logic;
  return typeof logic === "object" && logic !== null && "root" in logic;
}

/**
 * Every Agent slot of every live Machine instance under `actor`, at any depth (ADR-0002): the
 * Agents that each Machine carries in its `actors`, by the slot their Turns are registered with
 * (`agentSlot`). A Machine that is not active holds none: it can take no Turn.
 */
function liveSlots(actor: AnyActorRef): Array<{ agent: string; steerable: boolean }> {
  const out: Array<{ agent: string; steerable: boolean }> = [];
  const walk = (ref: AnyActorRef): void => {
    const snap = ref.getSnapshot() as { status?: string; children?: Record<string, AnyActorRef> } | undefined;
    if (snap?.status !== "active") return;
    if (isMachineActor(ref)) {
      const actors = ((ref as { logic?: AnyStateMachine }).logic?.implementations.actors ?? {}) as Record<
        string,
        unknown
      >;
      for (const [name, logic] of Object.entries(actors)) {
        if (isAgent(logic)) out.push({ agent: agentSlot(ref, name), steerable: logic.definition.steerable !== false });
      }
    }
    for (const child of Object.values(snap.children ?? {})) if (child) walk(child);
  };
  walk(actor);
  return out;
}

/** Why `POST /runs/:runId/steering` refuses a message (ADR-0002): `status` is the HTTP status, and
 * `agents` the run's slots when the slot named none of them. */
export class SteeringRefused extends Error {
  readonly status: 403 | 409;
  readonly agents?: RunAgent[];
  constructor(message: string, status: 403 | 409, agents?: RunAgent[]) {
    super(message);
    this.status = status;
    if (agents !== undefined) this.agents = agents;
  }
}

/** Why `POST /runs/:runId/gates/:gate/events` refuses a Caller (ADR-0078): the Gate is open, and
 * the Caller's `answer` scope does not open it. `gate` is the Gate's name, its invoke id. */
export class GateRefused extends Error {
  readonly gate: string;
  constructor(gate: string) {
    super(`the "answer" scope does not open Gate "${gate}"`);
    this.gate = gate;
  }
}

/**
 * Stop every actor under `actor`, at any depth, deepest first. A machine that ended in `error` has
 * stopped processing — its own stop is a no-op — so its children are reached through its snapshot
 * rather than asked to stop through it.
 */
/** The key of one Sandbox delete in `RunHost.deletes`: the run and the name. */
const deleteKey = (runId: string, name: string): string => `${runId}\0${name}`;

function stopTree(actor: AnyActorRef): void {
  const children = (actor.getSnapshot() as { children?: Record<string, AnyActorRef> } | undefined)?.children ?? {};
  for (const child of Object.values(children)) {
    stopTree(child);
    // `_stop` is what xstate's own `stopChild` calls: a child cannot be stopped through `stop()`.
    (child as AnyActorRef & { _stop?: () => void })._stop?.();
  }
}

/** One outstanding pick, as `RunStatus.held` reports it: the Agent slot, its pick, and the ISO time
 * it was delivered. */
export type RunHeld = { agent: string; pick: string; since: string };

/** The pick being delivered now (ADR-0024): its registration, every reply from below its Agent's
 * state inside its own send, and what an `answer` action set there (ADR-0067). */
type Sending = {
  reg: Registration;
  pick: string;
  chain: PickAnswer[];
  shaped?: { value: unknown };
};

/**
 * Whose pick started a child (ADR-0067): the Agent's slot, and the invoke id of the Agent's state the
 * pick was made at, which tells apart two states that invoke one slot, one after the other. `invoke` is absent when the event that
 * started the child named the Agent and not where (a pick taken outside its own send).
 */
type ChildAgent = { agent: string; invoke?: string };

/**
 * The key of the child `childId` of `parent` in the run's record of which Agent started each child
 * (`childAgents`, ADR-0067): the invoke ids from below the root down to `parent`, then `childId`, each
 * encoded and joined by `/`. An invoke id is local to its Machine — two Machines of one tree, and
 * every worker of a pool, may each have a child `job` — and the chain is not. A child of the root
 * keeps its bare id. The ids are the snapshot's, so a restore gives the same key.
 */
function childKey(parent: AnyActorRef, childId: string): string {
  const ids = [childId];
  for (let at: AnyActorRef | undefined = parent; at?._parent !== undefined; at = at._parent) ids.unshift(at.id);
  return ids.map(encodeURIComponent).join("/");
}

/**
 * The Agent whose event `event` is, as `taker` takes it (ADR-0024, ADR-0067): a pick's sender, or
 * the Agent whose pick started the child of `taker` whose done or error event it is (`childAgents`).
 * Undefined when the event names no Agent: a timer, a Gate's answer, an outside send, a child no
 * Agent's pick started. `sending`'s invoke is where a pick in its own send was made.
 */
function agentOfEvent(
  event: AnyEventObject,
  childAgents: Record<string, ChildAgent>,
  taker: AnyActorRef,
  sending?: Sending,
): ChildAgent | undefined {
  const sender = (event as { [SENDER_KEY]?: Sender })[SENDER_KEY];
  if (sender?.party === "agent") {
    const invoke = sending?.reg.sender?.id === sender.id ? sending.reg.invokeId : undefined;
    return invoke !== undefined ? { agent: sender.id, invoke } : { agent: sender.id };
  }
  const child = /^xstate\.(?:done|error)\.actor\.(.+)$/.exec(event.type)?.[1];
  if (child === undefined) return undefined;
  const key = childKey(taker, child);
  return Object.hasOwn(childAgents, key) ? childAgents[key] : undefined;
}

/** How many of `snapshot`'s active states invoke an Agent. With two or more, an event that names no
 * Agent cannot say whose pick an `answer` below no Agent's state shapes (ADR-0024). */
function activeAgentStates(snapshot: AnyMachineSnapshot): number {
  const machine = snapshot.machine as AnyStateMachine;
  const active = (snapshot as { _nodes?: AnyStateMachine["root"][] })._nodes ?? [];
  return active.filter((node) => partiesAt(node, machine).some((party) => party.party === "agent")).length;
}

/** The `childKey` of every child in `actor`'s tree, at any depth. */
function liveChildKeys(actor: AnyActorRef, into = new Set<string>()): Set<string> {
  const children = (actor.getSnapshot() as { children?: Record<string, AnyActorRef> } | undefined)?.children ?? {};
  for (const child of Object.values(children)) {
    if (!child) continue;
    into.add(childKey(actor, child.id));
    liveChildKeys(child, into);
  }
  return into;
}

/** `childAgents` as the save keeps it: only children still in the run's tree (ADR-0067). Read at the
 * save, a microtask after the snapshot, so a done event the Machine took has run its route. */
function liveChildAgents(childAgents: Record<string, ChildAgent>, actor: AnyActorRef): Record<string, ChildAgent> {
  const live = liveChildKeys(actor);
  for (const id of Object.keys(childAgents)) if (!live.has(id)) delete childAgents[id];
  return childAgents;
}

/** An `answer` action's value as the hold keeps it: JSON, because it rides the run blob and the
 * wire (ADR-0067). `undefined`, or a value with no JSON form, sets no answer — the default stands. */
function jsonOf(value: unknown): { value: unknown } | undefined {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? undefined : { value: JSON.parse(text) as unknown };
  } catch {
    return undefined;
  }
}

/** The outstanding picks among a run's holds. */
function heldOf(holds: Iterable<Hold>): RunHeld[] {
  return [...holds]
    .filter((hold) => hold.answer === undefined)
    .map((hold) => ({ agent: hold.agent, pick: hold.pick, since: hold.since }));
}

/** The Caller of a Gate's event as its Sender carries it (ADR-0011): `via` and `name` are always
 * checked, because an authenticator made them; `onBehalfOf` only for a Hook, whose signature covers
 * the payload that it comes from. */
function senderCallerOf(by: CallerRecord): SenderCaller {
  const checked: SenderCallerField[] = ["via", "name"];
  if (by.via === "hook" && by.onBehalfOf !== undefined) checked.push("onBehalfOf");
  return {
    via: by.via,
    name: by.name,
    ...(by.onBehalfOf !== undefined ? { onBehalfOf: by.onBehalfOf } : {}),
    checked,
  };
}

/** What a Hook's fan-in did (ADR-0011): the Gates that took the delivery, the ones that did not and
 * why, and how many open Gates of its kind and key gave nothing. */
export type HookFanIn = {
  delivered: Array<{ run: string; workflow: string; gate: string; event: string }>;
  /** The Gates whose handler gave `relook()`, and whose look reads again. Absent when there is none. */
  relooked?: Array<{ run: string; workflow: string; gate: string }>;
  refused: Array<{ run: string; gate: string; event?: string; reason: string }>;
  ignored: number;
  /** Each Source's verdict (ADR-0017), one line for each Pool whose Source hears the kind and key. */
  sources: SourceLine[];
  /** The standing Workflows whose Source hears the kind and key, and that have no live run and are
   * not paused (ADR-0017): a hand-over waits out its back-off. The door answers 503. */
  waiting?: string[];
  /** For a delivery whose answer a person reads: the `reply` of each target that has one, in the
   * order of the fan-out (ADR-0011). The door joins them; it never puts them in the outcome. */
  replies?: HookReply[];
};

/**
 * What one target's `reply` gave (ADR-0011): its place in the join (a Source or a Gate, its
 * Workflow and its run), and its text, or the error of a `reply` that threw or gave no text. A
 * `skipped` Source's text shows only when no other target gave one.
 */
export type HookReply = {
  target: "source" | "gate";
  workflow: string;
  run: string;
  /** The Gate's id, or the Pool's `source` Gate's id. */
  gate: string;
  text?: string;
  skipped?: true;
  error?: string;
};

/** Run one `reply`: plain text, or nothing, or the error that the hook log keeps. */
function runReply(place: Omit<HookReply, "text" | "error">, run: () => unknown): HookReply {
  let given: unknown;
  try {
    given = run();
  } catch (err) {
    return { ...place, error: `its reply threw: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (given === undefined || given === "") return place;
  if (typeof given !== "string") return { ...place, error: `its reply gave ${typeof given}, not text` };
  return { ...place, text: given };
}

/** One Source's verdict on one delivery (ADR-0017): the Pool's run, its Workflow, the `source`
 * Gate's id, and the verdict. */
export type SourceLine = { pool: string; workflow: string; source: string } & SourceVerdictLine;

/** Where a kept conversation's entries may come from ({@link RunHost.conversationPlace}). No
 * `agent` when the run's ledger does not name the Instance ID. */
export type ConversationPlace = {
  runId: string;
  live: boolean;
  agent?: string;
  sandbox?: string;
  slot?: string;
  /** The actor path of each invoke whose Turn used the conversation, oldest first. */
  paths?: string[][];
  /** How its newest Turn ended. Absent while the Turn is open, and for a conversation that a runaway
   * reroll replaced (ADR-0035): the ledger's entry then speaks of the newer one. */
  ended?: TurnEnd;
};

/** A run's current observable state. `fault` carries the error message when status is "error"
 * (e.g. a gate invoked with a name outside the workflow's manifest — ADR-0011). A run that ends
 * "failed" (ADR-0073) has no `fault`: its `output` is the Failure's `{ reason, detail? }`. */
export type RunStatus = RunRecord & {
  status: ShownStatus;
  value: unknown;
  context: unknown;
  /** When the run ended, ISO-8601: its terminal write (ADR-0009). Absent for a live run. */
  endedAt?: string;
  /** The live child machines beneath the root — where most of a run actually is. */
  children: RunChild[];
  /** Every Workspace waiting for capacity, and why (ADR-0064). Behind the token: the reason is
   * the scheduler's or the quota's own words, which can name nodes and taints, so {@link observe}
   * never carries it — the open band sees only that a Workspace is in `placing`. */
  waiting: RunWaiting[];
  /** Every pick of this run that is outstanding (ADR-0024): the Agent, its pick, and since when —
   * the Console's "outstanding since". There is no default time bound on a held Turn; this is how a
   * human sees one. Behind the token, like `context`: a pick names what the Agent did. */
  held: RunHeld[];
  fault?: string;
  /**
   * Why the HOST set this status, for the statuses the Machine did not choose — today `drifted`
   * (ADR-0030). Distinct from `fault`, which is a running actor's own error; this is the store's
   * account of a run it declined to resume, and until it was surfaced here nothing on any HTTP
   * route could read it.
   */
  reason?: string;
  /** The hash of the Assembly the run started under (ADR-0069). Absent for a run no Assembly
   * started. */
  assembly?: string;
  /** The space guard deleted the run's kept conversations (ADR-0065, ADR-0023): `jr2 logs` and
   * the Console show this in place of them. The run's row stays. */
  swept?: "conversation swept: no space";
  /** The run binds at least one Chart (ADR-0070): its Machine is the bound one, `runMachine`. */
  bound?: true;
  /** The hashes of the Charts the run binds now, distinct and sorted (ADR-0070). A run can bind a
   * second Chart in its life (a planner whose first Chart reaches a ceiling picks again), so these,
   * not the run id, say which bound Machine `runMachine` draws. Absent when it binds none. */
  chartHashes?: string[];
  /**
   * The Machine's output, for a run that is no longer live (ADR-0071): what a `dispatch` with
   * `wait` settles with, and what `GET /runs/<id>` serves its foreign caller. Never for a live run,
   * whose Machine has none yet. For a `failed` run, the Failure's `{ reason, detail? }` (ADR-0073),
   * not a value of the Machine's output type. Behind the token, like `context`: it is the
   * workflow's data.
   */
  output?: unknown;
  /** The runs this run's `dispatch` Effects started, oldest first (ADR-0071): the chain's other
   * direction, read off the caller's own ledger rows. A foreign dispatch's run is a run of the
   * Orchestrator its target names. Absent when it started none. */
  dispatched?: Dispatched[];
  /** The Caller that cancelled the run (ADR-0078). Behind the token: {@link observe} never
   * carries it. */
  cancelledBy?: CallerRecord;
  /** The run that took over from this standing run (ADR-0017): a hand-over ends the run `done`. */
  handedOverTo?: string;
  /** The answers to the run's Gates, oldest first, each with the Caller that gave it (ADR-0011,
   * ADR-0078): the last {@link GATE_ANSWERS_KEPT}. An event that a Gate's `look` gives is not an
   * answer, and is not here. Behind the token. Absent when no Gate was answered. */
  answers?: GateAnswer[];
  /** The run's Steering messages, oldest first (ADR-0002): each one's Agent slot, author, text,
   * time and outcome — the newest 100, and each one still held. Behind the token, like `context`.
   * Absent when the run got none. */
  steering?: SteeringRecord[];
  /** The Worktrees this run's cuts made, oldest first (ADR-0075), read off its ledger's settled
   * `ready` rows, so an Agent's `git switch` does not change them. A re-cut of one path and branch
   * is one entry. Behind the token, like `context`: a branch name is the workflow's data. Absent
   * when the run cut none. */
  worktrees?: RunWorktree[];
  /** The Scripts and the Queries of the run (ADR-0090), oldest first, read off its ledger: each one that runs, and the newest
   * 50 that ended. It has how each one ended, the runs that it used, and the command lines of a Script. Behind the token,
   * like `context`: a command line is the Workflow's data. Absent when the run started none. */
  functions?: RunFunction[];
  /** How many older ones that ended `functions` leaves out. Not in the count: the reads of a look before its newest 20, which
   * jr2 does not keep. */
  functionsDropped?: number;
  /** The other Effects of the run (ADR-0067), oldest first, read off its ledger: each `command`, `http`, `push`, `dispatch`,
   * `mcp` and cut of a Worktree that runs, and the newest 50 that ended. It has how each one ended, and no output: the feed
   * has that. Behind the token, like `context`: a reason can have a word of a Sandbox or of a service. Absent when the run
   * started none. */
  effects?: RunEffect[];
  /** How many older ones that ended `effects` leaves out. */
  effectsDropped?: number;
  /** What went wrong under the run (ADR-0087), in the order that jr2 recorded them: each memory
   * kill, kernel kill, lost Sandbox, Harness restart, Runaway, provider error and Orchestrator
   * restart that jr2 witnessed, once each, whether or not it ended the run. The last 50 recorded
   * are kept. Behind the
   * token, like `context`: a process name, a reason and a message are data of a Sandbox, a provider
   * or the cluster. Absent when the run has none. */
  incidents?: Incident[];
  /** How many Incidents of each kind the bound dropped (ADR-0087). Absent when none
   * was dropped. Behind the token. */
  incidentsDropped?: Partial<Record<IncidentKind, number>>;
  /** The figures of each Sandbox of the run (ADR-0087), one entry for each Sandbox pod: its peak
   * memory against its container's limit, and the refusals of its `proxy`, as its Harness last
   * reported them. `final` when they came from the read before the delete. The newest 50 are
   * kept. Behind the token. Absent when no Harness reported. */
  workspaces?: WorkspaceFigures[];
  /** The Usage of the run (ADR-0087): the tokens and the cost of each of its Submissions whose
   * Settlement jr2 read, as their Harnesses reported them, summed, and split by Agent and model.
   * `complete` is false while a read of a Settlement is open or a Submission's Usage is not known:
   * the sum is then a lower bound. Behind the token, like `context`: an Agent's name is the
   * workflow's data, and a reader escapes it where it shows it. Absent when the run has no counted
   * Submission, no Submission whose Usage is not known and no open read, and for a run saved before
   * the field. */
  usage?: RunUsage;
};

/** One Worktree a `worktree()` Effect of this run cut (ADR-0075): its Repo Slot, its path, and the
 * branch of the cut. `branch` is `null` for a detached Worktree. */
export type RunWorktree = { slot: string; path: string; branch: string | null };

/** One Script or Query of a run (ADR-0090), as its row of the ledger has it. */
export type RunFunction = {
  kind: "script" | "query";
  slot: string;
  /** The Machine that invokes it, by its actor path below the root of the run, joined by `/`, as {@link RunWaiting} has it.
   * `""`: the root. */
  child: string;
  /** The id of the Effect, which the feed has too. */
  effect: string;
  /** How it ended; `running` while its state holds it, also while it waits for a pod (`waiting` says why); `aborted`: its
   * state exited while it ran; or `error`: a defect of the Machine or of the Instance, and its state took `onError`. */
  outcome: "running" | "aborted" | "error" | "returned" | "threw" | "invalid" | "timeout" | "unknown";
  /** How many times jr2 ran the function, or asked a pod for it: more than 1 after a lost pod, and 0 when it had none. */
  runs: number;
  /** Of a Script: the programs that its newest run with one started, in the order of their starts, the newest 20, each with
   * its command line. A program with no `outcome` runs, or, when the Script ended, jr2 ended it with the Script. Of the
   * Scripts that ended, only the newest 20 keep them. */
  programs?: ScriptProgram[];
  /** How many more programs that run started. */
  programsDropped?: number;
  /** When its row was written: its start while it runs, else its end. ISO-8601. */
  at: string;
};

/** One Effect of a run that is no Script and no Query (ADR-0067), as its row of the ledger has it. */
export type RunEffect = {
  /** A cut of a Worktree is a `command`. */
  kind: "command" | "http" | "push" | "dispatch" | "mcp";
  slot: string;
  /** The Machine that invokes it, as {@link RunFunction} has it. `""`: the root, or a run of an older jr2. */
  child: string;
  /** The id of the Effect, which the feed has too. */
  effect: string;
  /** The `outcome` of its output; `running` while its state holds it; or `aborted`: its state exited while it ran. */
  outcome: string;
  /** Whether it did its work, by the rule of `passed`. Absent: it has no output. */
  passed?: boolean;
  /** The HTTP status of an answer, or how the run that a `dispatch` waited for ended. */
  status?: number | string;
  /** The exit code of a `command`, or the signal that ended it. */
  code?: number;
  signal?: string;
  /** Why it did not do its work, at most 300 characters. */
  reason?: string;
  /** When its row was written: its start while it runs, else its end. ISO-8601. */
  at: string;
};

/** One run a `dispatch` Effect of this run started (ADR-0071): its slot, the run, and when the
 * ledger row was written. */
export type Dispatched = { slot: string; run: string; at: string };

/**
 * A run as an UNAUTHENTICATED observer may see it: which run, of what workflow, and where in the
 * Machine it is. That is the whole set — enough to light up a state in the Console, and nothing
 * more.
 *
 * What is absent is the point. `context` is the workflow's working data (branch names, ticket
 * bodies, review verdicts, Harness endpoints) and `instanceId`/`fault` name live infrastructure and
 * leak error text; all of it is STATE, which ADR-0013 guards behind the Instance token. `value` is
 * a tree of state KEYS — it is structure, and structure is already public (`/workflows/:name/machine`
 * serves the whole Machine). So an observer learns nothing here it could not read from the Machine
 * doc, except which states are lit.
 *
 * `children` extends that to the child machines (which is where a run mostly lives), and it does NOT
 * widen the line: a {@link RunChild} is keys and ids by construction, with no context field at any
 * depth. The one thing it adds is the spawn ids, which are the workflow's own labels for its
 * parallel work (`"F-1"`) — the same class of thing as a state key.
 */
export type RunObservation = {
  runId: string;
  workflow: string;
  status: string;
  value: unknown;
  children: RunChild[];
  /** The run binds a Chart (ADR-0070): the Console draws `GET /workflows/:name/runs/:runId/machine`.
   * Structure, like `value`. */
  bound?: true;
  /** The hashes of the Charts it binds now (see {@link RunStatus.chartHashes}). Structure: a hash
   * of a Chart's text, which `runMachine` already serves on the open band. */
  chartHashes?: string[];
  /** The run that dispatched this one, its slot, and the chain's depth (ADR-0071). Routing — two
   * ids, a slot name and a number — the class of thing `runId` and `value` are, so ADR-0014's line
   * is unmoved. The idempotency key is not: it names the caller's ledger, which is the caller's. */
  dispatchedBy?: Omit<DispatchedBy, "effect" | "key" | "hook">;
  /** The runs it dispatched, by slot (ADR-0071): the same routing as `dispatchedBy`, the other
   * direction. */
  dispatched?: Array<{ slot: string; run: string }>;
};

/** Project a full status down to what an observer may see. The one place the line is drawn. */
export function observe(status: RunStatus): RunObservation {
  return {
    runId: status.runId,
    workflow: status.workflow,
    status: status.status,
    value: status.value,
    children: status.children,
    ...(status.bound ? { bound: true as const } : {}),
    ...(status.chartHashes ? { chartHashes: status.chartHashes } : {}),
    ...(status.dispatchedBy ? { dispatchedBy: routingOf(status.dispatchedBy) } : {}),
    ...(status.dispatched ? { dispatched: status.dispatched.map(({ slot, run }) => ({ slot, run })) } : {}),
  };
}

/** The title fields of a run's record, blob or row (ADR-0009). */
function titleOfRun(of: { title?: string; titleGenerated?: true }): { title?: string; titleGenerated?: true } {
  if (of.title === undefined) return {};
  return { title: of.title, ...(of.titleGenerated ? { titleGenerated: true as const } : {}) };
}

/** What one restore did with the runs it found persisted (ADR-0007, ADR-0030). */
export type RestoreOutcome = {
  reattached: string[];
  lost: string[];
  drifted: string[];
  failed: string[];
  /** The runs that held the busy mark when `BUSY_BOOTS_MAX` boots in a row ended: ended `error`,
   * not restored (ADR-0007). */
  faulted: string[];
};

/** True when the read of `submissionId` under `key` is on the record's open list (ADR-0087). */
function isOpen(record: UsageRecord | undefined, key: string, submissionId: string): boolean {
  return readUsage(record)?.open?.some((o) => o.key === key && o.submissionId === submissionId) ?? false;
}

/** The `usage` field of a {@link RunStatus} (ADR-0087): absent when the record shows none. */
function usageField(record: UsageRecord | undefined): { usage?: RunUsage } {
  const usage = usageView(record);
  return usage ? { usage } : {};
}

/** A {@link DispatchedBy} without its idempotency key (ADR-0071): what the open band carries. */
function routingOf(by: DispatchedBy): Omit<DispatchedBy, "effect" | "key" | "hook"> {
  // The key names the caller's ledger, or a Pool's item, and the Hook delivery is the workflow's
  // data: neither is routing (ADR-0014, ADR-0017).
  const { effect: _effect, key: _key, hook: _hook, ...routing } = by;
  return routing;
}

/** An Agent registration's Menu (ADR-0029): the one it registered, or — registered with none, by a
 * plain `setup()` machine — its derived set. */
function menuOf(reg: Registration): Map<string, EventDef> {
  return reg.menu ?? reg.defs;
}

/** The invoking Machine's state value, as one comparable string; undefined when it cannot be read. */
function stateValueOf(invoker: AnyActorRef | undefined): string | undefined {
  try {
    return invoker ? JSON.stringify(invoker.getSnapshot().value) : undefined;
  } catch {
    return undefined;
  }
}

/** The Allowed picks (ADR-0029), as the Agent's nudge and wake read them too. */
function allowedOf(reg: Registration): string[] {
  return allowedPicks(reg);
}

/** One open gate as external callers discover it (`GET /runs/:id` — ADR-0011): the accepted
 * events with their input schemas as JSON Schema (what drives a form or a `jr2 send` prompt),
 * plus the workflow-supplied `meta` (what a UI renders and a webhook translator matches on). */
export type GateView = {
  gate: string;
  /** The invoking state's actor path below the run root — where the gate lives in the Machine
   * (what the Console's "parked here" pin resolves against its scope tree), stable whether the
   * id was authored ("F-12") or derived. Never parse `gate` for this. */
  path: string[];
  accepts: Array<{ name: string; description?: string; input: unknown }>;
  /** The names of `accepts` the run would take from this Gate NOW, payload-blind (ADR-0011,
   * ADR-0029): a send of another name is refused 409. `accepts` stays whole — it drives the forms. */
  acceptsNow: string[];
  meta?: Record<string, unknown>;
};

/** One entry of the Gate inbox (`GET /gates` — ADR-0011): an open Gate as {@link GateView} gives it,
 * with its run, the run's Workflow, and when it opened, ISO-8601. `hook` names the Hook kinds that
 * the Gate hears, when it hears one. Never the run's context (ADR-0014). */
export type GateInboxEntry = { runId: string; workflow: string } & GateView & {
    openedAt: string;
    hook?: string[];
    /** The Gate's look, when it has one (ADR-0011): its last read, and how many reads in a row failed, since the Gate opened
     * or the Orchestrator started. `waits`: its read waits, with the reason and since when (ISO-8601), as `RunStatus.waiting`
     * has it: a Query for a query pod or for a bound (ADR-0090), an `http` for room in the Effector (ADR-0068). A read that
     * waits has not failed. Absent when the look does not wait. */
    look?: LookView & { waits?: { message: string; since: string } };
  };

/** The name of a Gate (ADR-0078): its invoke id, which its events carry as their sender. */
function gateNameOf(reg: Registration): string {
  return reg.sender?.id ?? reg.invokeId ?? reg.id;
}

/**
 * The end of an Effect that a write of its ledger row makes (ADR-0087), or undefined. An Effect
 * ends when its row becomes `settled` or `aborted` from `intent` or from no row (a refusal before
 * the call writes no intent). A second end row (a settle after an abort) and a rewrite of a
 * settled row are no end. The outcome is the word of the output's `outcome`, or `aborted`. The
 * duration is known only from an intent row's time: an Effect that ended with no intent row has no
 * `startedAt`. `effectId` is the Effect's id in the ledger, `slot` is the row's slot, and `parts` is the count of
 * the programs of a Script or of the calls of a Query.
 */
export function effectEnded(
  prior: EffectRow | undefined,
  row: EffectRow,
  now: number,
  effectId: string,
): Extract<RunTapEvent, { type: "effect-ended" }> | undefined {
  if (row.state !== "settled" && row.state !== "aborted") return undefined;
  if (prior !== undefined && prior.state !== "intent") return undefined;
  const written = Date.parse(row.at);
  const started = prior === undefined ? Number.NaN : Date.parse(prior.at);
  const said = row.state === "settled" ? (row.output as { outcome?: unknown } | null | undefined)?.outcome : "aborted";
  return {
    type: "effect-ended",
    at: Number.isFinite(written) ? written : now,
    ...(Number.isFinite(started) ? { startedAt: started } : {}),
    effectId,
    slot: row.slot,
    ...("parts" in row && row.parts !== undefined ? { parts: row.parts } : {}),
    labels: { kind: row.kind, outcome: typeof said === "string" ? said : "other" },
  };
}

/** The Usage view of a run's record as the tap tells it (ADR-0087): the sums of its four token
 * counts and its cost (0 with nothing counted), and `complete`. */
function recordUsageOf(record: UsageRecord | undefined): RecordUsage {
  const view = usageView(record);
  return {
    input: view?.input ?? 0,
    output: view?.output ?? 0,
    cacheRead: view?.cacheRead ?? 0,
    cacheWrite: view?.cacheWrite ?? 0,
    cost: view?.cost ?? 0,
    complete: usageComplete(record),
  };
}

/** The count of the reads of Usage that are open on a run's record. */
const openReadsOf = (record: UsageRecord | undefined): number => readUsage(record)?.open?.length ?? 0;

/** The fields of `run-ended` that the run's record gives (ADR-0087): the kind of its starter, the
 * run that dispatched it, the Usage view of its record (when it has one), its open reads and the
 * count of its Incidents. */
function endedFields(
  record: Pick<RunRecord, "startedBy" | "dispatchedBy">,
  usage: UsageRecord | undefined,
  incidents: IncidentRecord | undefined,
): {
  starter?: "caller" | "run" | "jr2";
  dispatchedBy?: DispatchedFrom;
  usage?: RecordUsage;
  openReads: number;
  incidents: number;
} {
  const by = record.dispatchedBy;
  return {
    ...(record.startedBy ? { starter: record.startedBy.kind } : {}),
    ...(by
      ? { dispatchedBy: { run: by.run, effect: by.effect, ...(by.key !== undefined ? { key: by.key } : {}) } }
      : {}),
    ...(usageView(usage) !== undefined ? { usage: recordUsageOf(usage) } : {}),
    openReads: openReadsOf(usage),
    incidents: incidentCount(incidents),
  };
}

/** The bound of the `state` of a `state-changed` event, in characters (ADR-0087). */
const STATE_CHARS = 256;

/**
 * The state of a run's Machine as `state-changed` compares and tells it (ADR-0087). `key`: a JSON
 * text of the root's value and the values of its child Machines, by their ids; two equal keys are
 * one state. `leaves`: the leaf paths of the state, each a path of state names joined by `.`. A leaf
 * of a child Machine has the `src` of each Machine down to it before it, joined by `/`: the name of
 * the child's logic in its Machine, never its id, which can be text of the run (a Pool's item id).
 */
function machineStateOf(snapshot: unknown): { key: string; leaves: string[] } {
  const value = (snapshot as { value?: unknown } | undefined)?.value;
  const children = runChildren(snapshot);
  const keyed = (list: RunChild[]): unknown[] => list.map((c) => [c.id, c.value, keyed(c.children)]);
  const leaves: string[] = [];
  leafPaths(value, "", "", leaves);
  const walk = (list: RunChild[], above: string): void => {
    for (const c of list) {
      const at = `${above}${c.src || "child"}/`;
      leafPaths(c.value, at, "", leaves);
      walk(c.children, at);
    }
  };
  walk(children, "");
  return { key: JSON.stringify([value, keyed(children)]), leaves: [...new Set(leaves)] };
}

function leafPaths(value: unknown, machine: string, path: string, out: string[]): void {
  if (typeof value === "string") {
    out.push(`${machine}${path ? `${path}.` : ""}${value}`);
    return;
  }
  if (typeof value !== "object" || value === null) return;
  const regions = Object.entries(value as Record<string, unknown>);
  if (regions.length === 0 && path) out.push(`${machine}${path}`);
  for (const [name, inner] of regions) leafPaths(inner, machine, path ? `${path}.${name}` : name, out);
}

/** The `state` of a `state-changed` event: the leaves of `now` that `before` did not have, else
 * (a change that only left states) every leaf of `now`; joined by `, `, at most
 * {@link STATE_CHARS} characters. */
export function stateChange(before: readonly string[], now: readonly string[]): string {
  const had = new Set(before);
  const added = now.filter((leaf) => !had.has(leaf));
  return Array.from((added.length > 0 ? added : now).join(", "))
    .slice(0, STATE_CHARS)
    .join("");
}

/** A Gate that takes an event of its own: an open Gate of the metrics (ADR-0087). A Gate that
 * hears only Hooks (a Pool's Source Gate) is not one. */
function isOpenGate(reg: Registration): boolean {
  return reg.kind === "gate" && reg.defs.size > 0;
}

/** The `gate` label of each Gate invoke of a Machine, by its invoke id (ADR-0087): see
 * {@link gateLabel}. */
const gateLabelsByMachine = new WeakMap<AnyStateMachine, Map<string, string>>();

function gateLabelsOf(machine: AnyStateMachine): Map<string, string> {
  let labels = gateLabelsByMachine.get(machine);
  if (labels) return labels;
  labels = new Map();
  const actors = (machine.implementations.actors ?? {}) as Record<string, unknown>;
  for (const node of allNodes(machine)) {
    for (const inv of node.invoke) {
      if (typeof inv.id !== "string" || !isGateInvoke(inv, actors)) continue;
      const name = literalGateName(inv.input) ?? inv.id;
      // Two invokes of one id that name two Gates: the invoke id is the literal that both share.
      const had = labels.get(inv.id);
      labels.set(inv.id, had === undefined || had === name ? name : inv.id);
    }
  }
  gateLabelsByMachine.set(machine, labels);
  return labels;
}

/**
 * The `gate` label of a Gate's metrics (ADR-0087), a name that an author wrote in the Machine
 * (D20):
 * - `chart` for a Gate that a Chart's state invokes (an Open body is above it): its name is text
 *   of the Chart;
 * - the `gate` name of its invoke's input, when the input gives it as a literal string: the name
 *   that `jr2 gates` prints;
 * - else its invoke id, when that is the id of a Gate invoke of the invoking Machine (the author's
 *   `id`, or the one that the walk gives): ADR-0078's name of the Gate;
 * - else `other`: a Gate that `spawnChild` started can have an id that the run computed.
 */
export function gateLabel(reg: Registration): string {
  for (let at: AnyActorRef | undefined = reg.invoker; at !== undefined; at = at._parent) {
    if (boundMachineOf(at) !== undefined || isOpenBody((at as { logic?: unknown }).logic)) {
      return "chart" satisfies typeof CHART_WORD;
    }
  }
  const machine = (reg.invoker as { logic?: unknown } | undefined)?.logic;
  if (reg.invokeId === undefined || !isMachine(machine)) return "other" satisfies typeof OTHER_WORD;
  try {
    return gateLabelsOf(machine).get(reg.invokeId) ?? ("other" satisfies typeof OTHER_WORD);
  } catch {
    return "other" satisfies typeof OTHER_WORD;
  }
}

const isMachine = (logic: unknown): logic is AnyStateMachine =>
  typeof logic === "object" && logic !== null && "root" in logic && "implementations" in logic;

/** The Workspaces of a live run that wait for capacity, and those that are live (ADR-0087), in one
 * walk. A Workspace is one or the other. One whose Sandbox the operator makes again (ADR-0021) is
 * live: it has its node, and the cluster has room for it. `runWaiting` names it too, for a person,
 * with `on: "replacement"`; the count of `waiting` tells an operator that capacity is short.
 *
 * @internal */
export function workspaceCounts(
  actor: AnyActorRef,
  out: { waiting: number; live: number } = { waiting: 0, live: 0 },
  above = true,
): { waiting: number; live: number } {
  const snap = actor.getSnapshot() as
    | { status?: string; value?: unknown; context?: Record<string, unknown>; children?: Record<string, AnyActorRef> }
    | undefined;
  if (snap?.status !== "active" && snap?.status !== "error") return out;
  // A Workspace waits only while its run and each Machine above it are active (`runWaiting`).
  const active = above && snap.status === "active";
  const logic = (actor as AnyActorRef & { logic?: unknown }).logic;
  if (snap.status === "active" && logic != null && composesSandbox(logic as AnyStateMachine)) {
    if (snap.value === "placing") {
      const wait = snap.context?.[WORKSPACE_WAIT_KEY] as WorkspaceWait | undefined;
      if (active && (wait?.on === "node" || wait?.on === "quota")) out.waiting += 1;
    } else if (typeof snap.context?.sandbox === "string") {
      out.live += 1;
    }
  }
  for (const child of Object.values(snap.children ?? {})) workspaceCounts(child, out, active);
  return out;
}

/** A Gate's registration as callers discover it (ADR-0011). */
function gateViewOf(reg: Registration): GateView {
  return {
    gate: reg.id,
    path: reg.path ?? [],
    accepts: [...reg.defs.values()].map((def) => ({
      name: def.name,
      description: def.description,
      input: z.toJSONSchema(def.input),
    })),
    acceptsNow: acceptsNow(reg),
    meta: reg.meta,
  };
}

/** One event on an Agent's Menu, as the surface serves it: a tool, its `input` schema the tool's
 * parameters. `semantics` rides along so the Harness refuses a reserved one (ADR-0013). */
/** One pick on the surface. `briefing` marks a pick whose parameter is a Chart: jr2's text on how a
 * Chart runs (`CHART_BRIEFING`, ADR-0070), which the Harness says in the Turn part when the pick is
 * Allowed, so only the Turns that may write a Chart carry it. */
export type SurfaceEvent = {
  name: string;
  description?: string;
  input: unknown;
  semantics: EventSemantics;
  briefing?: string;
};

/**
 * One live agent surface, as the Harness reads it through its Custodian (`GET /agents/:iid/surface`
 * — ADR-0013, ADR-0029). Two answers, because they change at different rates:
 *
 *   - `menu` is the Agent's MENU — every pick any state invoking this Agent offers, in a fixed
 *     order. The Harness presents it as the tools block, which is then byte-identical for every
 *     Turn of the conversation and never breaks the provider's prompt cache.
 *   - `allowed` is this Turn's ALLOWED PICKS — the invoking state's derived set, narrowed to what its
 *     guards would accept now, in Menu order. The Harness states it in the Briefing's Turn part,
 *     after the Frame's prompt (ADR-0062). Enforced at delivery, not here.
 *
 * `sandbox` is the Sandbox that may deliver here. It is not a secret from that pod (the pod IS the
 * sandbox), and serving it lets a caller fail loudly on a surface that is not its own.
 */
export type AgentSurfaceView = {
  instanceId: string;
  runId: string;
  sandbox?: string;
  /** The slot this surface belongs to (ADR-0076): its Agent's actor path and agent name — the slot
   * the Harness must state to speak here. Absent on a registration no pod hosts. */
  slot?: string;
  menu: SurfaceEvent[];
  allowed: string[];
};

/**
 * The answer to one Agent delivery (`POST /agents/:iid/events`) — a receipt that DESCRIBES ITSELF
 * (ADR-0024). The Harness renders it as prose, because a bare `deliveryId` told the Agent nothing
 * about whether it was finished, and the model answered that silence by calling again.
 *
 * `turnComplete` is the HINT, never the guarantee (the abort on invocation end is): it is read off
 * the registration table right after delivery, so it says whether the state that asked for this
 * turn has stopped waiting. It fails conservatively — anything that made the read unreliable reads
 * `false`, which is today's behavior, never a false claim.
 *
 * `deliveryId` keeps the outcome ADDRESSABLE after the fact (ADR-0013): a pick the workflow is still
 * running when the POST answers is OUTSTANDING (`outstanding: true`), and its answer is read at
 * `GET /agents/:iid/deliveries/:id` — the same shape, `answered: true`, once the workflow is back at
 * Rest in the Agent's state or has left it (ADR-0024).
 */
export type AgentDeliveryReceipt = {
  /** The workflow is running the pick: the answer comes on the delivery's poll. `allowed` is empty:
   * no other pick is taken until it answers. */
  outstanding?: true;
  /** ISO time the pick was delivered — with `outstanding`. */
  since?: string;
  /** This receipt is a pick's answer, read at Rest (or once the Turn left the Agent's state): an outstanding
   * pick's, a reply inside the pick's own send, or a guard straight back with no reply. */
  answered?: true;
  /** With `answered`: a guard straight back (ADR-0024) — the pick entered a state below the Agent's
   * and came back inside its own send, nothing replying. The one answer that says "moved; nothing
   * ran"; an outstanding pick's answer never carries it. */
  straightBack?: true;
  /** The last reply since the pick (ADR-0024); absent with `answered`: no reply came. */
  answer?: PickAnswer;
  /** With `answered` and `turnComplete`: something other than the pick's route left the Agent's
   * state while the pick's work ran, and that exit stopped the work before it finished. `answer`,
   * if any, is an earlier link's reply, kept (ADR-0024). */
  stopped?: true;
  delivered: true;
  /** The event delivered — the Agent reads its own pick back, by name. */
  event: string;
  /**
   * A transition accepted it. False means the pick was well-formed, arrived, and moved nothing —
   * every transition for it was guarded false in the current state (ADR-0029). Distinct from
   * {@link turnComplete}: a pick can move the Machine WITHIN the invoking state, which is
   * `moved: true, turnComplete: false`. Before this existed the two were indistinguishable, so an
   * Agent whose pick a guard rejected was told the workflow was "still in the state that asked",
   * and its only move was to call again.
   */
  moved: boolean;
  /** The invoking state stopped waiting: this Agent's turn is over. */
  turnComplete: boolean;
  /**
   * The Allowed picks read AFTER the delivery (ADR-0029): what this Turn may pick now — narrowed by
   * a pick that moved the Machine within the invoking state, empty once the Turn is over. The
   * Harness renders it ("Allowed now: `finish`"); it does not pre-check against it.
   */
  allowed: string[];
  deliveryId: string;
};

/**
 * One item on a run's observation feed (the `GET /runs/:id/events` SSE stream — ADR-0009). A
 * `status` snapshot delta (emitted on every transition, and replayed once on attach); an `emit` — a
 * message the workflow author surfaced via xstate `emit({...})` for whoever is watching; a Turn's
 * `admission`/`pick` markers (ADR-0023 — what the run-narrative echo projects for remotely-hosted
 * Turns); absorbed-retry telemetry; and `closed`, the host going away underneath a feed that would
 * never end. This feed is the Instance token's (http.ts); markers never reach ADR-0014's open band.
 */
export type RunFeedEvent =
  | { kind: "status"; status: RunStatus }
  | { kind: "emit"; event: { type: string } & Record<string, unknown> }
  | RunMarker
  // Absorbed-retry telemetry (ADR-0016): `{ child, attempt }` is state-key-class data — no iids
  // ride the feed (ADR-0014). `reason` is mechanism text, guarded like `fault`.
  | RetryTelemetry
  | { kind: "closed" };

/**
 * The feed-so-far cap. The buffer exists so a Workspace attaching mid-run can open its log with
 * the run's preamble (ADR-0023); a run long enough to blow past it loses its OLDEST markers and
 * Emits, which is the same trade kubelet's log rotation already makes on the printed side — the
 * feed remains the record, the buffer serves a courtesy view. Statuses do not count against it:
 * the buffer keeps only the latest (a status is a level — ADR-0023).
 */
const FEED_SO_FAR_CAP = 1000;

/** Project one feed event for the echo at `target` (ADR-0023), or nothing: markers of Turns
 * hosted AT the target are dropped (the transcript prints there — markers, not mirrors), a status
 * sheds everything but where the run stands, and retries/`closed` are mechanism, not narrative. */
function echoEventOf(event: RunFeedEvent, target: string): EchoEvent | undefined {
  if (event.kind === "status") {
    const children = echoChildrenOf(event.status.children);
    return {
      kind: "status",
      status: event.status.status,
      value: event.status.value,
      ...(children.length ? { children } : {}),
    };
  }
  if (event.kind === "emit") return { kind: "emit", event: event.event };
  if (event.kind === "admission" && event.endpoint !== target) {
    return { kind: "admission", agent: event.agent, prompt: event.prompt };
  }
  if (event.kind === "pick" && event.endpoint !== target) {
    const { agent, payload } = event;
    return { kind: "pick", agent, event: event.event, ...(payload ? { payload } : {}) };
  }
  return undefined;
}

/**
 * The echo's outbox (ADR-0023): one push in flight per attachment, and whatever the feed produces
 * meanwhile rides the NEXT push, together — a burst of transitions costs the Harness one push per
 * flush, not one per transition.
 *
 * A status is a level, so a pending status is REPLACED by a newer one, never queued behind it. The
 * ordering rule, exactly: markers and Emits keep feed order among themselves, and the one pending
 * status sits where the NEWEST status arrived — after every marker and Emit fed before it, before
 * every one fed after it. A superseded status drops out; nothing else moves. So a Harness that
 * answers slowly holds at most one status plus the markers since its last push.
 *
 * A status the same as the last one pushed is dropped, with the pending one: the feed sends a
 * status on each inspection event, and an Agent actor's own transitions move nothing that the echo
 * shows, so without this each line of the log would print two times or more.
 *
 * Fire-and-forget: a failed push goes to `report` and the outbox drains on — nothing here can
 * fail a turn, a state, or a run. Exported for its unit test; {@link RunHost} is its one caller.
 */
export function echoOutbox(
  push: (events: EchoEvent[]) => Promise<void>,
  report: (err: unknown) => void,
): (events: EchoEvent[]) => void {
  let pending: EchoEvent[] = [];
  let flushing = false;
  // The last status that left in a push, as its JSON: the level the log shows now.
  let shown: string | undefined;
  const flush = async (): Promise<void> => {
    while (pending.length > 0) {
      const batch = pending;
      pending = [];
      // A batch holds at most one status (see the enqueue below).
      const status = batch.find((p) => p.kind === "status");
      if (status) shown = JSON.stringify(status);
      try {
        await push(batch);
      } catch (err) {
        report(err);
      }
    }
    flushing = false;
  };
  return (events) => {
    for (const event of events) {
      if (event.kind === "status") {
        pending = pending.filter((p) => p.kind !== "status");
        if (JSON.stringify(event) === shown) continue;
      }
      pending.push(event);
    }
    if (flushing || pending.length === 0) return;
    flushing = true;
    // A microtask, so a synchronous burst (the replay; one transition's Emits and status) leaves
    // as one push rather than as its first event alone.
    queueMicrotask(() => void flush());
  };
}

/** The child-machine tree for the echo's status: spawn ids and state values alone — a root's
 * value says almost nothing about where a run is, and a {@link RunChild} is already context-free
 * by construction. `src`/`status` stay behind: they are join keys for the Console, not story. */
function echoChildrenOf(children: RunChild[]): EchoStatusChild[] {
  return children.map((child) => {
    const nested = echoChildrenOf(child.children);
    return { id: child.id, value: child.value, ...(nested.length ? { children: nested } : {}) };
  });
}

/**
 * One item on a WORKFLOW's observation feed (the `GET /workflows/:name/events` SSE — ADR-0022).
 *
 * The same vocabulary as {@link RunFeedEvent} at a coarser granularity, plus `gone`. Every run-
 * scoped item carries `runId` even where the per-run route makes it redundant, so a consumer can
 * parse both feeds with one reader.
 *
 * `gone` is its own fact rather than an inference from a terminal status, because a run can leave
 * the live set WITHOUT one: `stop()` deliberately leaves the stored status "live" so a later
 * `restore()` picks the run back up (see `spawn`). A watcher that inferred departure from
 * `status === "done"` would show a stopped run as live forever.
 *
 * The opening `runs` snapshot is not an arm here: {@link RunHost.observeWorkflow} returns it, so it
 * cannot be missed by a listener that attached a moment too late. The wire re-frames it as `runs`.
 */
export type WorkflowFeedEvent =
  | { kind: "status"; status: RunStatus }
  | { kind: "gone"; runId: string }
  | { kind: "emit"; runId: string; event: { type: string } & Record<string, unknown> }
  | ({ runId: string } & RetryTelemetry)
  | { kind: "closed" };

type WorkflowListener = (e: WorkflowFeedEvent) => void;

export type RunHostOptions = {
  store: SnapshotStore;
  /** Probe the live world before re-attaching on restore (ADR-0007). Default: always present. */
  reconcile?: (run: RunRecord) => boolean | Promise<boolean>;
  /** Injectable id generator (deterministic ids in tests). Default: `crypto.randomUUID`. */
  newId?: () => string;
  /**
   * Resolve a stamped blob's Workflow inside the Assembly it names (ADR-0069): the Machine that
   * Assembly's `workflows/<name>.ts` exports, as a def stamped with that hash, or why it cannot be
   * read (`drifted`: not on the volume, published for another Kit version, does not import). The
   * host never learns the volume layout; `startInstance` supplies this over `assemblies/<hash>`.
   * A def it returns is NOT registered: the registry is the current Assembly's alone. A throw is a
   * fault, not a verdict: the row stays live for the next boot (`failed`).
   *
   * Absent (an in-process host): a stamped blob resolves to the registered def of its name only
   * when that def came from the same Assembly hash, since one hash names one tree and so one
   * Machine; otherwise the run is `drifted`.
   */
  resolveDef?: (blob: { workflow: string; assembly: string }) => Promise<WorkflowDef | { drifted: string }>;
  /** Report a run that threw during restore (ADR-0030). The row is left `live` for the next boot,
   * so this is the only account of why — the entrypoint logs it. Default: silent. */
  onRestoreError?: (runId: string, err: unknown) => void;
  /** The Sandbox backend `workspace()` provisions through (ADR-0012). Absent = no cluster:
   * workspace-less workflows run fine; a `workspace()` invocation faults its run pointedly. */
  sandbox?: SandboxPort;
  /** The Instance Harness base URL (ADR-0031) — where `workspace: "none"` Turns are admitted. */
  instanceHarness?: string;
  /** The name this Orchestrator gives itself at another Orchestrator's door, as a foreign
   * dispatch's `dispatchedBy.instance` (ADR-0071): stable and not secret. Deployed, its namespace. */
  orchestratorName?: string;
  /** How a Harness in a Custodian is dialed, with mutual TLS (ADR-0058) — `startInstance` closes
   * `placementKey` and the Harness keys' seam over the signing key. Handed to every run's binding,
   * and to the echo pusher below. Absent, the plain path. Given, it throws for a name that is no
   * placement: a host with Harness keys never dials the plain path. */
  harnessPinned?: (placement: string) => HarnessPinned;
  /** Where an Effector placement is, and its key (ADR-0068) — `startInstance` derives both, the key
   * from the signing key. Handed to every run's binding; absent, an http Effect faults pointedly. */
  effector?: (placement: EffectorPlacement) => EffectorTarget | undefined;
  /** The ways to the programs that an aborted Effect left (ADR-0067). A test gives its own. */
  programPorts?: ProgramPorts;
  /** The Command pods (ADR-0068), handed to every run's binding: a credentialed command writes a
   * Command object, and deletes it when it has read the outcome. Absent, such a command faults. */
  commandPods?: CommandPods;
  /** The functions of the Instance (ADR-0090), handed to every run's binding: the pods of the Scripts and of the Queries.
   * Absent, a Script and a Query fault. */
  functions?: FunctionService;
  /**
   * Why a listed named Chart cannot run now, or undefined (ADR-0070): the registry of named Charts
   * keeps the unrunnable ones, never the host. An in-process `dispatch` of one is refused 409 with
   * this reason, as its start through the door is (ADR-0071). Absent, such a name answers 404:
   * the host registers only the runnable ones.
   */
  unrunnableChart?: (name: string) => string | undefined;
  /**
   * Build the run-narrative echo pusher for one Workspace's Harness (ADR-0023) — the seam a fake
   * echo server rides in tests; `startInstance` binds the real wire push (harness-client.ts).
   * `pinned` is the mutual TLS of its Harness in a Custodian (ADR-0058), when the host knows one;
   * otherwise the plain path. Absent = no
   * echo: a host without it runs identically, because the echo is a courtesy view of the feed,
   * never a dependency of the run.
   */
  echo?: (endpoint: string, pinned?: HarnessPinned) => (events: EchoEvent[]) => Promise<void>;
  /**
   * Build the live-set statement to the Instance Harness (ADR-0031) — the seam a fake rides in
   * tests; `startInstance` binds the real wire push (harness-client.ts). `pinned` is the Instance
   * Harness's mutual TLS (ADR-0058), when the host knows one; otherwise the plain path. Absent,
   * or with no `instanceHarness`, nothing is stated.
   */
  liveSet?: (endpoint: string, pinned?: HarnessPinned) => (live: LiveConversation[]) => Promise<unknown>;
  /**
   * Build the question for a run's title to the Instance Harness (ADR-0031), as `liveSet` is built.
   * Absent, or with no `instanceHarness`, no title is asked.
   */
  titles?: (endpoint: string, pinned?: HarnessPinned) => (ask: TitleRequest, signal: AbortSignal) => Promise<string>;
  /** How often the live set is stated, before jitter. Default: the Lease's cadence (ADR-0021).
   * Tests shrink it. */
  liveSetIntervalMs?: number;
  /** The wall clock a run's timer table is written and read on (ADR-0007, timers.ts): each pending
   * timer's deadline is a time on it. Default: `Date.now`. Tests pass a clock that does not step. */
  now?: () => number;
  /** The bound of a standing run and the back-off after its `error` (ADR-0017). Tests shrink them. */
  standing?: StandingOptions;
  /** The Instance's tap (ADR-0087): the host tells it what its runs do. Absent: nothing is told. */
  tap?: Tap;
  /** The cache of the stored Charts that the doc of a run compiles again (ADR-0014). Tests give one
   * that counts its compiles. Default: a cache at {@link STORED_COMPILE_BOUNDS}. */
  storedCompiles?: StoredCompiles;
};

/** The bound of a standing run, and the wait before a hand-over from a run in which no item that
 * it took started a run (ADR-0017). */
export type StandingOptions = {
  /** Hand the run over once it has taken this many items, each one a dispatch. When no item that it
   * took itself started a run (a carried key does not count), the hand-over waits out the
   * back-off, as after `error`. Default: 500. */
  dispatches?: number;
  /** Hand the run over once it is this old, in milliseconds. Default: one day. */
  ageMs?: number;
  /** The wait before the hand-over after the `n`-th run in a row that ended `error`, ended
   * `failed` (ADR-0073, as `error`) or took its bound, and in which no item that it took itself
   * started a run (a carried key does not count). n is from 1; a run in which such an item started
   * a run waits as n = 1. Default: 1 s, 4 s, then 16 s. */
  backoffMs?: (n: number) => number;
};

/** The bound of a standing run (ADR-0017): 500 dispatches or one day. Not measured past the size
 * of a save: each dispatch keeps a ledger row of about 217 bytes, so 500 is about 110 KB. */
export const STANDING_BOUND = { dispatches: 500, ageMs: 24 * 60 * 60 * 1000 } as const;
/** How many hand-overs jr2 makes from runs in a row that end `error`, end `failed` or take their
 * bound, in which no item that the run took itself started a run (ADR-0017). When the next such
 * run ends, jr2 pauses the standing Pool. Not measured. */
export const STANDING_ERRORS_PAUSE = 3;
/** How many times one delivery follows a standing Pool's hand-overs to the new run's Source. After
 * more hand-overs in one delivery's fan-in, the door answers 503, as for a Pool with no live run. */
const STANDING_HOPS = 3;
const standingBackoff = (n: number): number => Math.min(60_000, 1000 * 4 ** (n - 1));

/** A standing Workflow as `jr2 up` and `jr2 status` print it (ADR-0017): its Pool, its callee, its
 * state, its run, and how many items it holds. `live`: a run is live. `paused`: a cancel (`why`:
 * `cancel`), or a fourth run in a row in which no item that the run took started a run, after 3
 * hand-overs: the last one ended `error` or `failed` (`errors`), or took its bound (`bound`). The
 * held items are in the blob of `run`.
 * `waiting`: no run is live, and jr2 starts one after the back-off. Structure and counts only: no
 * key and no item, so it is on the open band with the Assembly. */
export type StandingView = {
  workflow: string;
  pool: string;
  callee: string;
  state: "live" | "paused" | "waiting";
  run?: string;
  held: number;
  why?: "cancel" | "errors" | "bound";
};

/** jr2 starts a standing Workflow's run, and a Caller's start only resumes a paused one (ADR-0017):
 * the door answers 409 with the message. */
export class StandingRefused extends Error {
  override name = "StandingRefused";
}

/** What we persist per run: the machine snapshot wrapped with the run metadata restore needs.
 * `agents` is the admission LEDGER (ADR-0016) — iid → durable admission, reported by the Agent's Actor
 * through the run binding and saved in the same blob (same store, same atomicity). */
type RunBlob = {
  workflow: string;
  instanceId: string;
  /** When the run started (ADR-0009). The store copies it into a column of its own, which orders
   * `GET /runs`. Absent in a blob written before the field. */
  startedAt?: string;
  /** The run's title, and whether the model of `titles` wrote it (ADR-0009). */
  title?: string;
  titleGenerated?: true;
  /** The run that dispatched this one (ADR-0071), its key included: the store finds a run by its
   * key here (`findByDispatch`), so a re-sent start answers the run it already made. */
  dispatchedBy?: DispatchedBy;
  /** Who started the run (ADR-0078). */
  startedBy?: RunStarter;
  /** The Caller that cancelled the run (ADR-0078). */
  cancelledBy?: CallerRecord;
  /** The Caller whose `jr2 run` resumed this standing run (ADR-0017). */
  resumedBy?: CallerRecord;
  /** The run that took over from this standing run at a hand-over (ADR-0017). */
  handedOverTo?: string;
  /** The last answers to the run's Gates, with their Callers (ADR-0078). */
  answers?: GateAnswer[];
  /** When each open Gate opened, ISO-8601, by its gate id (ADR-0011): what `GET /gates` orders by.
   * Kept in the blob so that a restored run's Gate keeps the time it first opened, not the time of
   * the restore. A Gate that closed is not in it. */
  gatesOpenedAt?: Record<string, string>;
  /** The shape of the Machine that WROTE this snapshot (ADR-0030). `workflow` says which def to
   * look up; this says whether the def found there is still the one this snapshot can be read by.
   * Absent means written before the stamp existed, which restore treats as drift — the point is to
   * never interpret a snapshot whose Machine cannot be vouched for. */
  machine?: string;
  /** The hash of the Assembly the run started under (ADR-0069), stamped on every save. A blob
   * without one cannot be vouched for, so restore treats it as drift, as it treats a blob with no
   * `machine` stamp. */
  assembly?: string;
  snapshot: unknown;
  agents?: Record<string, AgentAdmission>;
  /**
   * The EPOCH ledger (ADR-0057): a continued conversation's base Instance ID
   * (`<runId>/<machine actor path>/<agent>`) → the epoch the next `continue` on it lands on. An
   * entry appears only once a terminal `agent.fault` has burned that conversation; everything
   * else reads 0, which is the unsuffixed id itself.
   *
   * It rides THIS blob rather than a store of its own for the same reasons `agents` does: it is
   * per-run state with the run's exact lifetime, and saving it in the same write gives it the
   * snapshot's atomicity — a restore that re-attached a Turn but forgot which conversations were
   * burned would hand the next `continue` a dead one. Keyed by the BASE id (never the minted
   * `<id>/<epoch>`), so one conversation has exactly one counter however often it burns.
   */
  epochs?: Record<string, number>;
  /**
   * The pending NOTICES (ADR-0062): what the next Turn in a scope must be told — a memory kill in
   * its Workspace, a conversation that is new. The Orchestrator is their only keeper, so they ride
   * this blob beside the two ledgers, for the same reasons: the run's exact lifetime, and the
   * snapshot's atomicity. A notice is cleared for a conversation in the save that ledgers the
   * admission that carried it there, so a restart before that save delivers it again and a restart
   * after does not. A conversation notice then leaves it; a Workspace notice stays, with the
   * conversations that heard it, for the Workspace's other conversations.
   */
  notices?: NoticeLedgerState;
  /**
   * The pending TIMERS (`after`, named delays, delayed `raise` and `sendTo`), each with its
   * absolute deadline (ADR-0007, timers.ts). xstate 5 keeps them on the actor system, not in the
   * snapshot, so a restore without this table loses every one. Same blob for the snapshot's
   * atomicity: the timers saved are exactly the ones the saved states scheduled.
   */
  timers?: PendingTimer[];
  /**
   * The outstanding picks (ADR-0024, holds.ts): each conversation's latest pick that the workflow ran, its
   * delivery id, the last reply since it, and its answer once read at Rest. Same blob for the
   * snapshot's atomicity: a restored host answers the same poll from the same Machine.
   */
  holds?: Hold[];
  /**
   * The Effect LEDGER (ADR-0067): one row per Effect, by its id — `intent` before the call,
   * `settled` with its output, `aborted` when its state exited while it ran. Same blob for the
   * snapshot's atomicity: an intent row is saved with the snapshot that holds its Effect, so a restore
   * reads which Effects may have acted and runs none of them twice. The row of a state's Effect is
   * never dropped (a look keeps those of its newest reads, `forgetEffect`): the
   * settled and aborted rows keep id, kind and outcome, the record of what the run's Effects did; a
   * settled row's output tail is dropped once a save carries its transition (`dropSavedTails`).
   */
  effects?: Record<string, EffectRow>;
  /**
   * Which Agent started each live child (ADR-0067), by the child's key — the invoke ids from below
   * the root down to the child, encoded and joined by `/` (`childKey`), so a child of one Machine is
   * never another Machine's child of the same local id: the Agent whose pick's
   * own send started it, or whose event the Machine was taking when it started. A done event of that
   * child names that Agent, so an `answer` on a transition below no Agent's state that the done event
   * takes shapes that Agent's pick and no other — whether the pick that started it is still
   * outstanding or not. Same blob, so a restore names the same Agent. A child no longer in the tree
   * is dropped at the save.
   */
  childAgents?: Record<string, ChildAgent>;
  fault?: string;
  /** The Failure that ended the run `failed` (ADR-0073), as plain data: the run's output. xstate
   * keeps the error of an errored snapshot, and serializes it to `{}`, so it is kept here. */
  failure?: FailureInput;
  /** The run's Incidents with their keys, and the keys and counts that the bound dropped (ADR-0087).
   * Saved with the snapshot, so a restore, a replay or a second witness adds nothing. A figure or an
   * Incident that comes after the run's last save is written with `store.amend`. */
  incidents?: IncidentRecord;
  /** The figures of each Sandbox of the run, with the counts of each start of its `proxy`
   * (ADR-0087). */
  workspaces?: WorkspaceEntry[];
  /** The Usage of the run (ADR-0087): its rows, the count of Submissions whose Usage is not known,
   * and the reads that were open at this save. Saved with the admission ledger, whose
   * `usageCounted` marks are set in the same save as the count, so a Settlement read again adds
   * nothing. A restore counts each read still open as not known. */
  usage?: UsageRecord;
};

type LiveRun = {
  record: RunRecord;
  actor: AnyActor;
  def: WorkflowDef;
  /** The run's `workflow` label (`workflowLabel`, ADR-0087), made once at its spawn. */
  label: string;
  /** What this run's callback actors resolve off the actor system — kept so `stop()` can tell
   * them the HOST is the one ending the run (ADR-0024's one exception). */
  binding: RunBinding;
  /** The live admission ledger (ADR-0016): persisted as `RunBlob.agents`, seeded on restore. */
  agents: Record<string, AgentAdmission>;
  /** The live epoch ledger (ADR-0057): persisted as `RunBlob.epochs`, seeded on restore. */
  epochs: Record<string, number>;
  /** The pending notices (ADR-0062): persisted as `RunBlob.notices`, seeded on restore. */
  notices: NoticeLedger;
  /** The outstanding picks by Agent address (ADR-0024): persisted as `RunBlob.holds`, seeded on restore. */
  holds: Map<string, Hold>;
  /** The Effect ledger (ADR-0067): persisted as `RunBlob.effects`, seeded on restore. */
  effects: Record<string, EffectRow>;
  /** Why each Script or Query of the run waits, by the id of its Effect (ADR-0090). Not persisted. */
  functionWaits: Map<string, FunctionPodWait>;
  /** Why each other Effect of the run waits before it runs, by its id. */
  effectWaits: Map<string, EffectWait>;
  /** Which Agent started each live child (ADR-0067): persisted as `RunBlob.childAgents`, seeded on restore. */
  childAgents: Record<string, ChildAgent>;
  /** The error that killed the run, if it errored (xstate serializes Error to `{}`, so the
   * message is captured here at the observer and persisted onto the blob for `read`). */
  fault?: string;
  /** The Failure that ended the run, if it failed (ADR-0073): persisted as `RunBlob.failure`. */
  failure?: FailureInput;
  /** The bound Machine as it was while the run last bound a Chart (ADR-0069, ADR-0070), and the
   * hashes of those Charts: the terminal write keeps this doc, because the terminal snapshot binds
   * no Chart. Not persisted: a restored run takes it again at its next save. */
  lastBound?: { hashes: string[]; doc: MachineDoc };
  /** The Caller that cancelled the run (ADR-0078): persisted as `RunBlob.cancelledBy`. */
  cancelledBy?: CallerRecord;
  /** The end that the host gives the run while it stops its actor ({@link RunHost.end}). Not
   * persisted: the save that follows the stop writes it as the run's status. */
  ending?: EndedStatus;
  /** The run that took over from this standing run (ADR-0017): persisted as `RunBlob.handedOverTo`. */
  handedOverTo?: string;
  /** This standing run took its bound of items and none of them started a run (ADR-0017): jr2 ended
   * it `done`, and its hand-over waits out the back-off. Not persisted: the head's streak keeps it. */
  boundWithNoRun?: boolean;
  /** The last answers to the run's Gates (ADR-0078): persisted as `RunBlob.answers`, seeded on
   * restore. */
  answers: GateAnswer[];
  /** When each open Gate opened, by its gate id (ADR-0011): persisted as `RunBlob.gatesOpenedAt`,
   * seeded on restore before the actor starts, so a Gate that registers again keeps its time. */
  gatesOpenedAt: Map<string, string>;
  /** Per-run observers fed by `persist()` (status) and the actor's `emit` (emit) — SSE/CLI watch. */
  listeners: Set<(e: RunFeedEvent) => void>;
  /** The run's feed-so-far (ADR-0023): what a Workspace attaching mid-run gets replayed as its
   * log's preamble — its markers and Emits, in feed order. In-memory and this-boot only — a
   * restored run's preamble starts at restore, the same live-only contract the printed log already
   * has. Capped ({@link FEED_SO_FAR_CAP}). */
  feedSoFar: RunFeedEvent[];
  /** The preamble's last line: where the run stands now. A status is a level (ADR-0023), so the
   * buffer keeps the latest alone — old statuses are not interleaved between old markers. */
  latestStatus?: RunFeedEvent & { kind: "status" };
  /** The run's Incidents (ADR-0087): persisted as `RunBlob.incidents`, seeded on restore. */
  incidents?: IncidentRecord;
  /** The figures of its Sandboxes (ADR-0087): persisted as `RunBlob.workspaces`, seeded on restore. */
  workspaces?: WorkspaceEntry[];
  /** The run's Usage (ADR-0087): persisted as `RunBlob.usage`, seeded on restore. */
  usage?: UsageRecord;
  /** The state of the run's Machine at its last save (`machineStateOf`), so a save tells the tap
   * of a change of state once (ADR-0087). Not persisted: a restore seeds it with the restored
   * state, so a restore tells no change. */
  machineState?: { key: string; leaves: string[] };
};

/**
 * The Turns of a run that are open now (`RunBinding.openTurns`), which also keeps, for the run's
 * life, the `agent` label that each Turn gave by the key of its invocation (`seen`): the label of
 * an Incident's Agent comes from it (ADR-0087).
 */
class TurnsSeen extends Map<string, TurnLabels> {
  readonly seen = new Map<string, string>();
  override set(key: string, labels: TurnLabels): this {
    // `seen` is not yet made while the Map's own constructor runs.
    this.seen?.set(key, labels.agent);
    return super.set(key, labels);
  }
}

/** What the tap needs of a run that ended in this process (`RunHost.keepEnded`): whether it is a
 * standing run, and the `agent` label of each Agent's name (`agentLabels`). */
type EndedRun = { standing: boolean; labels: ReadonlyMap<string, string> };

/** The `agent` label of each Agent's name in a run (ADR-0087): the label that a Turn of a ledger
 * entry of that Agent gave (`TurnsSeen.seen`), the first one found. A name that no Turn gave a
 * label to has none: a name is never a label by itself. */
function agentLabels(agents: Readonly<Record<string, AgentAdmission>>, turns: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!(turns instanceof TurnsSeen)) return out;
  for (const [key, entry] of Object.entries(agents)) {
    const label = turns.seen.get(key);
    if (entry.agent !== undefined && label !== undefined && !out.has(entry.agent)) out.set(entry.agent, label);
  }
  return out;
}

/** How many ended runs the RunHost keeps for the tap: the newest. */
const ENDED_KEPT = 256;

/** What a restore knows of a run that it ends lost or drifted, for its `run-ended` (ADR-0087): its
 * blob, with the Usage that the restore cut, else the start of its row; and whether it is a
 * standing run. */
type RestoredEnd = { blob?: RunBlob; startedAt?: string; standing: boolean };

/** How long the read before a Sandbox's delete may take (ADR-0087). */
export const FINAL_READ_MS = 2_000;

/**
 * How many boots in a row may end while a run holds the busy mark before a restore ends the run
 * (ADR-0007, B-4). A run whose admission or transition ends the process (a Chart that the door
 * admits and that runs out of memory or of time) is restored at each boot, and each boot ends again:
 * the Instance stays down until a person edits the store. Two: one boot that ends in the run can be
 * a cause outside it (a node that goes, an OOM of another run); a second in a row is the run.
 */
export const BUSY_BOOTS_MAX = 2;

/** The Sandbox port with the read before a delete (ADR-0087). */
type FinalReadPort = SandboxPort & {
  finalRead?(name: string, opts: { signal: AbortSignal }): Promise<FinalRead>;
};

/** The part of a run's record that its Incidents, figures and Usage are. `agents` is the admission
 * ledger, to read: a change writes one of its entries with `entry`, in the same save as the rest. */
/** True while the run's Machine is active: a save of it then is not its end. */
const machineActive = (run: LiveRun): boolean =>
  ((run.actor.getSnapshot() as { status?: string }).status ?? "active") === "active";

/** Sets the mark of the ledger entry under `key` when it is the Submission `submissionId`'s: a
 * Submission counted as not known with no `used` call (ADR-0087). */
function markCounted(agents: Record<string, AgentAdmission>, key: string, submissionId: string): void {
  const entry = countedEntry(agents, key, submissionId);
  if (entry) agents[key] = entry.admission;
}

/** The ledger entry under `key`, with its mark, when it is the Submission `submissionId`'s. */
function countedEntry(
  agents: Readonly<Record<string, AgentAdmission>> | undefined,
  key: string,
  submissionId: string,
): { key: string; admission: AgentAdmission } | undefined {
  const entry = agents?.[key];
  if (entry === undefined || entry.submissionId !== submissionId) return undefined;
  return { key, admission: { ...entry, usageCounted: submissionId } };
}

/** True when the restore of `was` changed nothing: the same open list and the same `unknown`. */
function isOpenSame(was: UsageRecord | undefined, now: UsageRecord | undefined): boolean {
  return (
    (readUsage(was)?.open?.length ?? 0) === (now?.open?.length ?? 0) &&
    (readUsage(was)?.unknown ?? 0) === (now?.unknown ?? 0)
  );
}

type RecordParts = {
  incidents?: IncidentRecord;
  workspaces?: WorkspaceEntry[];
  usage?: UsageRecord;
  agents?: Readonly<Record<string, AgentAdmission>>;
  entry?: { key: string; admission: AgentAdmission };
};

/** What a change of the run's record gives `writeRecord` (ADR-0087): the new parts, the Incidents
 * that it added, whether it changed anything, and the facts that the metrics count once the write
 * holds (`count`). The Incidents that it added and the Submissions that it counted as not known are
 * counted from `added` and from the parts, and are not in `count`. */
type RecordChange = {
  parts: RecordParts;
  added: Incident[];
  changed: boolean;
  count?: RunTapEvent[];
  /** Run once the write holds the change: never inside it, as an amend that rolls back held
   * nothing. */
  held?: () => void;
};

/** The fact of the refusals that a report added, or none when it added none. */
function refusalEvents(added: { egress: number; dns: number; dialGuard: number }): RunTapEvent[] {
  return added.egress > 0 || added.dns > 0 || added.dialGuard > 0 ? [{ type: "refusals", ...added, labels: {} }] : [];
}

/** True when `entry` is the entry of the Sandbox `where`, as `foldReport` finds it. */
const sameSandbox = (entry: WorkspaceEntry, where: { workspace: string; sandboxUid?: string }) =>
  entry.workspace === where.workspace && entry.sandboxUid === where.sandboxUid;

/** The port's `finalRead`, ended at {@link FINAL_READ_MS}: a read that fails or takes longer gives
 * nothing, and its signal aborts. */
async function boundedFinalRead(port: FinalReadPort, name: string): Promise<FinalRead | undefined> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      abort.abort(new Error(`the final read took more than ${FINAL_READ_MS} ms`));
      resolve(undefined);
    }, FINAL_READ_MS);
    timer.unref?.();
  });
  try {
    return await Promise.race([port.finalRead!(name, { signal: abort.signal }).catch(() => undefined), late]);
  } finally {
    clearTimeout(timer);
  }
}

export class RunHost {
  /** The internal registration table both delivery surfaces share (ADR-0011). Callback actors
   * (`gate`, the Agent slots) reach it via the run binding, not this field. */
  // A Gate's `openedAt` (ADR-0011): recorded when it registers, unless its run's blob already
  // holds one (a restore), and dropped when it closes. A run that a host parks keeps the time in
  // its last save, because a stopped run is not saved again.
  private readonly table = new RegistrationTable({
    opened: (reg) => {
      if (reg.kind !== "gate") return;
      const opened = this.runs.get(reg.runId)?.gatesOpenedAt;
      if (opened && !opened.has(reg.id)) opened.set(reg.id, new Date(this.now()).toISOString());
      const at = Date.parse(opened?.get(reg.id) ?? "");
      if (Number.isFinite(at)) this.gateOpenedAt.set(reg, at);
      const run = this.runs.get(reg.runId);
      if (run) this.gateRuns.set(reg, run);
    },
    closed: (reg) => {
      if (reg.kind !== "gate") return;
      this.runs.get(reg.runId)?.gatesOpenedAt.delete(reg.id);
      this.tellGateClosed(reg);
    },
    // A Gate's answer (ADR-0087): each path that answers a Gate delivers here once. A Gate that
    // takes no event of its own (a Pool's Source Gate) is not counted. A Gate whose answer takes a
    // transition with no target stays open and can take more: only its first answer counts, and
    // only its first answer is kept for its span.
    delivered: (reg, type, caller) => {
      if (!isOpenGate(reg) || this.gatesAnswered.has(reg)) return;
      const run = this.runs.get(reg.runId);
      if (!run) return;
      this.gatesAnswered.set(reg, caller?.via !== undefined ? { type, via: caller.via } : undefined);
      const startedAt = this.gateOpenedAt.get(reg);
      this.tell(reg.runId, run.label, {
        type: "gate-answered",
        at: this.now(),
        ...(startedAt !== undefined ? { startedAt } : {}),
        labels: { gate: gateLabel(reg) },
      });
    },
  });
  /** When each Gate opened, in ms, by its registration (ADR-0087): the delivery of an answer can
   * close the Gate before the count reads its time. */
  private readonly gateOpenedAt = new WeakMap<Registration, number>();
  /** The Gates that an answer was counted for (ADR-0087), by their registration, with the type of
   * that first answer and the `via` of its Caller, when a Caller gave it. */
  private readonly gatesAnswered = new WeakMap<
    Registration,
    { type: string; via: NonNullable<SenderCaller["via"]> } | undefined
  >();
  /** The run of each Gate, by its registration, as it was when the Gate opened: a Gate can close
   * after its run's last save. */
  private readonly gateRuns = new WeakMap<Registration, LiveRun>();

  /**
   * Tell the tap that a Gate closed (ADR-0087): from when it opened, with the first answer that a
   * Caller gave it. A Gate that takes no event of its own (a Pool's Source Gate) is not one, as for
   * the metrics. Not told when the host parks the run: the Gate opens again at its restore, with
   * its saved time. An answer that closes the Gate closes it inside its delivery, before the table
   * tells `delivered`: so the event goes in a microtask, with the first answer.
   */
  private tellGateClosed(reg: Registration): void {
    const run = this.gateRuns.get(reg);
    if (!run || run.binding.hostStopping || !isOpenGate(reg)) return;
    const at = this.now();
    const startedAt = this.gateOpenedAt.get(reg);
    const gate = gateLabel(reg);
    const standing = standingPoolOf(run.def.machine) !== undefined;
    queueMicrotask(() => {
      const answer = this.gatesAnswered.get(reg);
      this.tell(
        reg.runId,
        run.label,
        {
          type: "gate-closed",
          at,
          ...(startedAt !== undefined ? { startedAt } : {}),
          gateId: reg.id,
          ...(answer ? { answer } : {}),
          labels: { gate },
        },
        standing,
      );
    });
  }

  private readonly store: SnapshotStore;
  private readonly reconcile: (run: RunRecord) => boolean | Promise<boolean>;
  private readonly newId: () => string;
  private readonly onRestoreError?: (runId: string, err: unknown) => void;
  private readonly resolveDef?: RunHostOptions["resolveDef"];
  private readonly sandbox?: SandboxPort;
  private readonly instanceHarness?: string;
  private readonly orchestratorName?: string;
  private readonly tap?: Tap;
  private readonly programPorts?: ProgramPorts;
  private readonly harnessPinned?: (placement: string) => HarnessPinned;
  private readonly effector?: (placement: EffectorPlacement) => EffectorTarget | undefined;
  private readonly commandPods?: CommandPods;
  private readonly functions?: FunctionService;
  private readonly unrunnableChart?: (name: string) => string | undefined;
  /**
   * Run id → what waits for that run to settle (ADR-0071): a `dispatch` with `wait`. Keyed by the
   * run, not kept on its {@link LiveRun}, because a restored caller may attach before its callee is
   * hosted again (`store.live()` row order) or while the callee is not hosted at all.
   */
  private readonly settleListeners = new Map<string, Set<(status: RunStatus) => void>>();
  /** (Workflow, idempotency key) → the start in flight under it (ADR-0071): a second start of the
   * same Workflow with the same key before the first has spawned its run answers the first's run,
   * never a second. */
  private readonly dispatching = new Map<string, Promise<DispatchedRun>>();
  private readonly echoFactory?: RunHostOptions["echo"];
  private readonly liveSetPush?: (live: LiveConversation[]) => Promise<unknown>;
  /** The titles that a model writes (ADR-0031); undefined on a host with no Instance Harness. */
  private readonly titles?: RunTitles;
  private readonly liveSetIntervalMs: number;
  private readonly now: () => number;
  private liveSetTimer?: ReturnType<typeof setTimeout>;
  /** Whether the last live-set statement failed — a failing streak logs one line (ADR-0031). */
  private liveSetFailing = false;
  private readonly workflowDefs = new Map<string, WorkflowDef>();
  private readonly runs = new Map<string, LiveRun>();
  /** The saves of each run by its Effect ledger: how many, and if the last one is on the disk (`recordEffect`). */
  private readonly saves = new WeakMap<object, { count: number; last: Promise<boolean> }>();
  /** The Sandbox deletes of stopped Workspaces that are not done, by run and name
   * (`deleteStopped`, ADR-0012). Host-wide, not per run: a run that ended still has its deletes. */
  private readonly deletes = new Map<string, Promise<void>>();
  /**
   * The admission ledgers of the runs restore could not host this boot (a `reconcile` that threw).
   * Their rows stay `live` for the next boot to retry, so their conversations on the Instance
   * Harness are still held: the live set names them from here (ADR-0031), or the retry would find
   * nothing to re-attach to.
   */
  private readonly unhosted = new Map<string, Record<string, AgentAdmission>>();
  /**
   * Workflow name → its observers. Deliberately on the HOST and not on `LiveRun`: a workflow's
   * watcher outlives every individual run it watches, and `persist()` clears a settled run's own
   * listener set. Keeping it here is what makes that structurally impossible to get wrong, rather
   * than a comment asking the next reader not to clear the wrong Set.
   */
  private readonly workflowListeners = new Map<string, Set<WorkflowListener>>();
  /** Every timer a run's actor system has armed and not yet fired or cleared: an `after`, a Chart's
   * wall clock (ADR-0070). `close()` unrefs them, so a timer of hours never holds the process. */
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  /** The clock every run's actor system arms its timers on: xstate's own, with each timer kept in
   * {@link timers} and unref'd once the host is closing. The scheduled events stay in the system's
   * snapshot, so a restore arms them again. */
  private readonly clock = {
    setTimeout: (fn: (...args: unknown[]) => void, ms: number) => {
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        fn();
      }, ms);
      this.timers.add(timer);
      if (this.#stopping) (timer as { unref?: () => void }).unref?.();
      return timer;
    },
    clearTimeout: (timer: ReturnType<typeof setTimeout>) => {
      this.timers.delete(timer);
      clearTimeout(timer);
    },
  };
  /** The registration each hold was opened under, this boot: the same address re-registered by
   * another invocation (`continue: true`) is another Turn. A restored hold adopts the first. */
  private readonly holdRegs = new WeakMap<Hold, Registration>();
  /** The newest pick that each registered Turn sent and the Machine was given (`lastPickOf`). */
  private readonly lastPicks = new WeakMap<Registration, string>();
  /** The long polls waiting on each open hold (ADR-0024). */
  private readonly holdWaiters = new Map<Hold, Set<() => void>>();
  /** The pick being delivered now, and the last reply from below its Agent's state inside its own
   * send (ADR-0024). A child that settles in the same macrostep as the pick — a decision Machine
   * that is final as it starts — replies before a hold can exist, so the chain records it here. */
  private sending: Sending | undefined;
  /** `<iid> <deliveryId>` of every outstanding pick of a run this host parked (`stop`). */
  private readonly parked = new Set<string>();
  #stopping = false;
  #restorePending = false;
  /** The first restore of this process closed the reads of Settlements that the last process left
   * open in the runs that are not live (ADR-0087). */
  #openReadsClosed = false;
  /** The reads of a swept Submission's Settlement that an Agent actor of this process holds now,
   * as `<runId> <key> <submissionId>` (ADR-0087). A restore in this process (a publish) keeps them
   * on the open list: they still count. */
  readonly #reading = new Set<string>();
  /** The reads of {@link #reading} that opened on the saved record of a run that ended, found the
   * open list at its bound, and so counted as not known in a write that held: their own count adds
   * nothing. */
  readonly #countedAtOpen = new Set<string>();
  /** The config of the current Assembly, as `useConfig` gave it (ADR-0087). */
  #config: Pick<JR2Config, "harness"> | undefined;
  /** The models that the Usage metrics name (`modelLabel`); undefined until the next count after a
   * change of the registry or the config. */
  #usageModels: Set<string> | undefined;
  /** The stored Charts that {@link runMachine} compiled again, for the open band (ADR-0014). */
  readonly #storedCompiles: StoredCompiles;
  /** This start of the Orchestrator: the key of the `orchestrator-restart` Incident of each run it
   * re-attaches (ADR-0087). */
  private readonly bootId = randomUUID();
  /** The bound and the back-off of standing runs (ADR-0017). */
  private readonly standingOpts: Required<StandingOptions>;
  /** The head of each standing Workflow (ADR-0017), read from the store at first use and written
   * through to it. */
  #heads: Map<string, StandingHead> | undefined;
  /** Each standing Workflow's timer: the back-off before a hand-over after `error`, or the age
   * bound of its live run. One a Workflow. */
  private readonly standingTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(opts: RunHostOptions) {
    this.store = opts.store;
    this.reconcile = opts.reconcile ?? (() => true);
    this.newId = opts.newId ?? (() => randomUUID());
    this.onRestoreError = opts.onRestoreError;
    this.resolveDef = opts.resolveDef;
    this.sandbox = opts.sandbox;
    this.instanceHarness = opts.instanceHarness;
    this.orchestratorName = opts.orchestratorName;
    this.tap = opts.tap;
    this.harnessPinned = opts.harnessPinned;
    this.effector = opts.effector;
    this.commandPods = opts.commandPods;
    this.programPorts = opts.programPorts;
    this.functions = opts.functions;
    this.unrunnableChart = opts.unrunnableChart;
    this.echoFactory = opts.echo;
    this.liveSetPush =
      opts.instanceHarness && opts.liveSet
        ? opts.liveSet(opts.instanceHarness, opts.harnessPinned?.(INSTANCE_HARNESS_SERVICE))
        : undefined;
    this.titles =
      opts.instanceHarness && opts.titles
        ? new RunTitles({
            write: opts.titles(opts.instanceHarness, opts.harnessPinned?.(INSTANCE_HARNESS_SERVICE)),
            give: (runId, title) => void this.giveTitle(runId, title),
          })
        : undefined;
    this.liveSetIntervalMs = opts.liveSetIntervalMs ?? DEFAULT_LEASE_INTERVAL_MS;
    this.now = opts.now ?? Date.now;
    this.#storedCompiles = opts.storedCompiles ?? new StoredCompiles();
    this.standingOpts = {
      dispatches: opts.standing?.dispatches ?? STANDING_BOUND.dispatches,
      ageMs: opts.standing?.ageMs ?? STANDING_BOUND.ageMs,
      backoffMs: opts.standing?.backoffMs ?? standingBackoff,
    };
  }

  /** The levels of the runs that this host holds now (ADR-0087), which the metrics read at each
   * scrape. Synchronous: it reads memory, and the store only for the heads of the standing
   * Workflows the first time that any reader asks for them. */
  levels(): LevelSample[] {
    const out: LevelSample[] = [];
    const now = this.now();
    let oldest: number | undefined;
    for (const run of this.runs.values()) {
      const workflow = run.label;
      out.push({ metric: "jr2_runs_live", labels: { workflow }, value: 1 });
      for (const reg of this.table.byRun(run.record.runId)) {
        if (!isOpenGate(reg)) continue;
        out.push({ metric: "jr2_gates_open", labels: { workflow, gate: gateLabel(reg) }, value: 1 });
        const opened = this.gateOpenedAt.get(reg);
        if (opened !== undefined && (oldest === undefined || opened < oldest)) oldest = opened;
      }
      for (const turn of run.binding.openTurns?.values() ?? []) {
        out.push({ metric: "jr2_turns_open", labels: { workflow, agent: turn.agent }, value: 1 });
      }
      for (const { kind } of run.functionWaits.values()) {
        out.push({ metric: "jr2_functions_waiting", labels: { kind }, value: 1 });
      }
      const workspaces = workspaceCounts(run.actor);
      out.push({ metric: "jr2_workspaces_waiting", labels: { workflow }, value: workspaces.waiting });
      out.push({ metric: "jr2_workspaces_live", labels: { workflow }, value: workspaces.live });
    }
    out.push({
      metric: "jr2_gate_oldest_open_seconds",
      value: oldest === undefined ? 0 : Math.max(0, now - oldest) / 1000,
    });
    out.push(...this.standingLevels());
    return out;
  }

  /** The levels of the standing Workflows (ADR-0017), as `standingView` gives their states: each
   * one by its state, and the items that its live run holds. A paused or waiting one has no live
   * run, and its items are not read, because they are only in the store. */
  private standingLevels(): LevelSample[] {
    const out: LevelSample[] = [];
    let heads: Map<string, StandingHead>;
    try {
      heads = this.heads;
    } catch {
      heads = new Map();
    }
    for (const [workflow, def] of this.workflowDefs) {
      if (!standingPoolOf(def.machine)) continue;
      // As `standingRun` finds it: the head when this process hosts it, else the newest hosted run.
      const hosted = this.hostedOf(workflow);
      const live = hosted.find((r) => r.record.runId === heads.get(workflow)?.run) ?? hosted.at(-1);
      const state: StandingView["state"] = live ? "live" : heads.get(workflow)?.paused ? "paused" : "waiting";
      out.push({ metric: "jr2_standing_workflows", labels: { state }, value: 1 });
      if (!live) continue;
      let held: number;
      try {
        held = standingCarryOf(live.actor.getSnapshot().context).held.length;
      } catch {
        continue;
      }
      out.push({ metric: "jr2_pool_held_items", labels: { workflow: live.label }, value: held });
    }
    return out;
  }

  /** The config of the current Assembly (ADR-0087): the Usage metrics count a model of it under
   * its own name (`usageModelsOf`). The Instance gives it at its boot and at each publish. */
  useConfig(config: Pick<JR2Config, "harness" | "titles"> | undefined): void {
    this.#config = config;
    if (this.titles) this.titles.model = config?.titles?.model;
    this.#usageModels = undefined;
  }

  /** The `workflow` label of the run of the Workflow `name` (`workflowLabel`), by `def` when it is
   * at hand, else by the registry. */
  private labelOf(name: string | undefined, def?: WorkflowDef): string {
    return workflowLabel(name, def, (n) => this.workflowDefs.get(n));
  }

  /** The `model` label of a counted Usage part: its model when it is one of the current Assembly's
   * (`usageModelsOf`), else `other`. The set is made again after a change of the registry or the
   * config. A walk that throws gives no model, so each part counts under `other`. */
  private modelLabel(model: string): string {
    if (this.#usageModels === undefined) {
      const machines = new Set([...this.workflowDefs.values()].map((d) => d.machine));
      try {
        this.#usageModels = usageModelsOf(this.#config, machines);
      } catch {
        // A walk of the Machines that throws: the config's models still count by name.
        this.#usageModels = usageModelsOf(this.#config, []);
      }
    }
    return this.#usageModels.has(model) ? model : OTHER_MODEL;
  }

  /** Tell the tap of one fact of the run `runId`, under its `workflow` label. `standing`: the run
   * is a standing run (ADR-0017), which sends no span; by default, as the run's Machine says
   * ({@link standingOf}). */
  private tell(runId: string, workflow: string, event: RunTapEvent, standing = this.standingOf(runId)): void {
    this.tap?.emit(bindRunEvent(event, runId, workflow, standing));
  }

  /** True when the run `runId` is a standing run: its Machine is a standing Pool (`standingPoolOf`),
   * read off the live run, else off a run that ended in this process, else off the registry by the
   * Workflow's name `workflow`. */
  private standingOf(runId: string, workflow?: string): boolean {
    const run = this.runs.get(runId);
    if (run) return standingPoolOf(run.def.machine) !== undefined;
    const ended = this.#ended.get(runId);
    if (ended) return ended.standing;
    return workflow !== undefined && this.isStanding(workflow);
  }

  /** What the tap needs of a run that ended in this process, while its record can still change
   * (ADR-0087): a read of a stopped Agent, and a final read before a Sandbox's delete, write after
   * the end. At most {@link ENDED_KEPT} runs, the newest. */
  readonly #ended = new Map<string, EndedRun>();

  /** Keep what the tap needs of `run`, which ends now. */
  private keepEnded(run: LiveRun): void {
    this.#ended.delete(run.record.runId);
    this.#ended.set(run.record.runId, {
      standing: standingPoolOf(run.def.machine) !== undefined,
      labels: agentLabels(run.agents, run.binding.openTurns),
    });
    while (this.#ended.size > ENDED_KEPT) this.#ended.delete(this.#ended.keys().next().value!);
  }

  /** The `agent` label (ADR-0087) of the Agent named `name` in the run `runId` ({@link
   * agentLabels}), on the live run or on a run that ended in this process. */
  private agentLabelOf(runId: string, name: string | undefined): string | undefined {
    if (name === undefined) return undefined;
    const run = this.runs.get(runId);
    const labels = run ? agentLabels(run.agents, run.binding.openTurns) : this.#ended.get(runId)?.labels;
    return labels?.get(name);
  }

  /** The `incident` event of `incident` in the run `runId` (ADR-0087): its kind, its time, the label
   * of its Agent and its Workspace. */
  private incidentEvent(runId: string, incident: Incident): RunTapEvent {
    const at = Date.parse(incident.at);
    const agent = this.agentLabelOf(runId, incident.agent);
    return {
      type: "incident",
      ...(Number.isFinite(at) ? { at } : {}),
      ...(agent !== undefined ? { agent } : {}),
      ...(incident.workspace !== undefined ? { workspace: incident.workspace } : {}),
      labels: { kind: incident.kind },
    };
  }

  /** Tell the tap that a save failed: `run`, a run's save, or `record`, a write of its record. */
  private tellSaveFailed(kind: (typeof SAVE_KINDS)[number], runId: string): void {
    this.tap?.emit({ type: "save-failed", runId, labels: { kind } });
  }

  /** Tell the tap what a restore did with the run `runId`. A run that it marks lost or drifted
   * ends here, under its `workflow` label: this process did not run it, so its end has no
   * duration, cost or tokens. */
  private tellRestored(
    runId: string,
    outcome: (typeof RESTORE_OUTCOMES)[number],
    workflow?: string,
    ended?: RestoredEnd,
  ): void {
    this.tap?.emit({ type: "run-restored", runId, labels: { outcome } });
    if (workflow !== undefined && (outcome === "lost" || outcome === "drifted" || outcome === "faulted")) {
      // The fields of its root span (ADR-0087): the start that its blob saved, else its row's.
      const startedAt = Date.parse(ended?.blob?.startedAt ?? ended?.startedAt ?? "");
      const blob = ended?.blob;
      this.tell(
        runId,
        workflow,
        {
          type: "run-ended",
          at: this.now(),
          ...(Number.isFinite(startedAt) ? { startedAt } : {}),
          ...(blob ? endedFields(blob, blob.usage, blob.incidents) : {}),
          labels: { status: outcome === "faulted" ? "error" : outcome },
        },
        ended?.standing ?? false,
      );
    }
  }

  /** What a restore knows of the run of `stored` that it ends lost or drifted ({@link RestoredEnd}):
   * `blob`, and whether its Machine (`def`'s, else the registry's by the blob's Workflow) is a
   * standing Pool. */
  private restoredEnd(stored: { startedAt?: string }, blob: RunBlob, def?: WorkflowDef): RestoredEnd {
    return {
      blob,
      ...(stored.startedAt !== undefined ? { startedAt: stored.startedAt } : {}),
      standing: def ? standingPoolOf(def.machine) !== undefined : this.isStanding(blob.workflow),
    };
  }

  /** Tell the tap of the Submissions that `after` counts as not known and `before` did not. */
  private tellUnknown(
    runId: string,
    workflow: string,
    before: unknown,
    after: unknown,
    standing = this.standingOf(runId),
  ): void {
    const count = unknownAdded(before, after);
    if (count > 0) this.tell(runId, workflow, { type: "usage-unknown", count, labels: {} }, standing);
  }

  /** Register a workflow so `start`/`restore` can run it. Re-registering replaces (dev reload).
   * Nothing about the vocabulary is copied here: event names are scoped to the Machine that
   * declared them and resolved at invoke time off the invoking Machine (ADR-0011, ADR-0049), so
   * a nested Machine's defs are never the root's — or this host's — to hold. */
  register(def: WorkflowDef): void {
    const wrapper = def.wrapper ?? wrapperOf(def.machine);
    this.workflowDefs.set(def.name, wrapper ? { ...def, wrapper } : def);
    this.#usageModels = undefined;
    this.#storedCompiles.clear();
  }

  /** The `workflow` labels of the Workflows registered now (ADR-0087): their counts of runs and
   * Incidents are 0 at a scrape until they count. */
  workflowLabels(): Set<string> {
    const out = new Set<string>();
    for (const [name, def] of this.workflowDefs) out.add(this.labelOf(name, def));
    return out;
  }

  /**
   * Register a named Chart as the Workflow `<wrapper>/<name>` (ADR-0070). The registry of named
   * Charts (charts.ts) calls this for each runnable one; it keeps where the Charts are stored, and
   * the unrunnable ones, itself. Replacing a Chart a live run holds is fine: the run holds its text.
   */
  registerChart(def: WorkflowDef & { chart: NonNullable<WorkflowDef["chart"]> }): void {
    this.register(def);
  }

  /** Drop a named Chart's Workflow. A live run of it keeps its text and runs on. */
  unregisterChart(wrapper: string, name: string): void {
    const key = `${wrapper}/${name}`;
    if (this.workflowDefs.get(key)?.chart) this.workflowDefs.delete(key);
    this.#usageModels = undefined;
  }

  /** The registered named Chart `<wrapper>/<name>`, or undefined. */
  namedChart(wrapper: string, name: string): NamedChart | undefined {
    const chart = this.workflowDefs.get(`${wrapper}/${name}`)?.chart;
    return (
      chart && { wrapper: chart.wrapper, name: chart.name, text: chart.text, hash: chart.hash, origin: chart.origin }
    );
  }

  /**
   * Every registered Workflow with its origin (ADR-0070): a Machine, or a named Chart from a file or
   * at run time. A Chart wrapper's entry carries its Open body, whether its door takes a Chart, and
   * its named Charts: a named Chart lists inside its wrapper's entry, not beside it, and has an
   * entry of its own only when its wrapper is not registered.
   */
  workflowList(): WorkflowListing[] {
    const defs = [...this.workflowDefs.values()];
    const wrappers = new Set(defs.filter((d) => !d.chart && d.wrapper).map((d) => d.name));
    return defs.flatMap((def): WorkflowListing[] => {
      if (def.chart) return wrappers.has(def.chart.wrapper) ? [] : [{ name: def.name, origin: def.chart.origin }];
      if (!def.wrapper) return [{ name: def.name, origin: "machine" }];
      const charts = defs
        .filter((d) => d.chart?.wrapper === def.name)
        .map((d) => ({ name: d.chart!.name, origin: d.chart!.origin }));
      return [
        {
          name: def.name,
          origin: "machine",
          wrapper: { body: def.wrapper.body, oneShot: def.wrapper.chartFields.length > 0, charts },
        },
      ];
    });
  }

  /** Drop a workflow's registration (a workflow the host no longer discovers). In-flight
   * runs keep their already-assembled definition; only future `start`s are affected.
   *
   * Observers stay ATTACHED, deliberately. Their runs are still running, so a feed that ended here
   * would be reporting that the work stopped when it did not — and the file may well come back on
   * the next reload, which the still-open feed then picks up with no reconnect. */
  unregister(name: string): void {
    this.workflowDefs.delete(name);
    this.#usageModels = undefined;
    this.#storedCompiles.clear();
  }

  /** The names of every registered workflow (the `GET /workflows` listing — ADR-0009). */
  workflows(): string[] {
    return [...this.workflowDefs.keys()];
  }

  /** The runs this process hosts, by the hash of the Assembly each started under (ADR-0069). A
   * run from a def with no Assembly holds none. The store's live rows are the hold
   * (`SnapshotStore.liveAssemblies`); this adds a run started a moment ago, before its first save. */
  assemblyHolds(): Map<string, string[]> {
    const holds = new Map<string, string[]>();
    for (const [runId, run] of this.runs) {
      const hash = run.def.assembly;
      if (hash === undefined) continue;
      holds.set(hash, [...(holds.get(hash) ?? []), runId]);
    }
    return holds;
  }

  /** The registered template Machine's serialized structure (`GET /workflows/:name/machine`). */
  machine(name: string): MachineDoc | undefined {
    const def = this.workflowDefs.get(name);
    return def && openDoc(serializeMachine(name, def.machine));
  }

  /** The code of each Script and of each Query of the registered Machine, by its id in the doc (`GET /workflows/:name/code`).
   * Behind `read` (ADR-0014). */
  machineCode(name: string): Record<string, FunctionCode> | undefined {
    const def = this.workflowDefs.get(name);
    return def && (serializeMachine(name, def.machine).code ?? {});
  }

  /**
   * The run's bound Machine (ADR-0070): the Workflow's Machine with each bound Open body's subgraph
   * the compiled Chart's (its `src` stays the slot key, so the live child joins it as before) —
   * from the live actor's bound Machine; for an ended run, the copy its terminal write kept
   * (ADR-0069); for a stored run with no copy, compiled again from the text its blob holds. Undefined
   * for an unknown run, and for a stored run with no copy whose Workflow is not registered.
   */
  async runMachine(runId: string): Promise<MachineDoc | undefined> {
    const doc = await this.wholeRunMachine(runId);
    return doc && openDoc(doc);
  }

  /** The code of each Script and of each Query of the run's Machine, by its id in the doc (`GET /runs/:runId/code`), and the
   * Workflow of the run. Behind `read` (ADR-0014). Empty for a run that ended before jr2 kept the code. */
  async runCode(runId: string): Promise<{ workflow: string; code: Record<string, FunctionCode> } | undefined> {
    const doc = await this.wholeRunMachine(runId);
    return doc && { workflow: doc.workflow, code: doc.code ?? {} };
  }

  private async wholeRunMachine(runId: string): Promise<MachineDoc | undefined> {
    const live = this.runs.get(runId);
    if (live) return this.liveMachineDoc(live);
    // An ended run's Machine as its terminal write kept it (ADR-0069): the Machine it ran on, which
    // can be of an Assembly that is no longer held.
    const kept = this.store.keptMachine(runId);
    if (kept) return { ...(kept.doc as MachineDoc), workflow: kept.workflow };
    const stored = await this.store.load(runId);
    const blob = stored?.snapshot as RunBlob | null | undefined;
    if (!blob) return undefined;
    const def = this.workflowDefs.get(blob.workflow) ?? this.workflowDefs.get(wrapperName(blob.workflow));
    if (!def) return undefined;
    return this.boundDoc(
      blob.workflow,
      def.machine,
      boundChartRoutesOf(blob.snapshot).map((route) => ({
        route,
        compiled: this.#storedCompiles.get(def.machine, route),
      })),
    );
  }

  /** A live run's bound Machine, from its own def (the Assembly it holds) and its live actor. */
  private liveMachineDoc(live: LiveRun): MachineDoc {
    const refs = new Map<string, AnyActorRef>();
    const collect = (ref: AnyActorRef, path: string[]): void => {
      for (const [id, child] of Object.entries(childrenOfRef(ref))) {
        refs.set([...path, id].join("/"), child);
        collect(child, [...path, id]);
      }
    };
    collect(live.actor, []);
    const bodies = boundChartRoutesOf(live.actor.getSnapshot()).map((route) => {
      const ref = refs.get(route.path.join("/"));
      return { route, compiled: (ref && boundMachineOf(ref)) ?? "the live body holds no compiled Chart" };
    });
    return this.boundDoc(live.record.workflow, live.def.machine, bodies);
  }

  /** The Workflow's Machine doc with each bound body's Chart compiled in. */
  private boundDoc(
    workflow: string,
    machine: AnyStateMachine,
    bodies: Array<{ route: BoundChartRoute; compiled: AnyStateMachine | string }>,
  ): MachineDoc {
    const doc = serializeMachine(workflow, machine);
    const notDrawn: NonNullable<MachineDoc["chartsNotDrawn"]> = [];
    for (const { route, compiled } of bodies) {
      if (typeof compiled === "string") {
        // The doc keeps the slot's own subgraph, and says so: a doc that drew the wrapper's body
        // with no word would disagree with the run's `bound` (ADR-0070, D-B).
        notDrawn.push({ path: route.path.join("/"), src: route.src, reason: compiled });
        continue;
      }
      const { workflow: _w, opaqueStates: _o, code, ...body } = serializeMachine(route.src, compiled);
      if (code) doc.code = { ...doc.code, ...code };
      placeBody(doc, route.srcs, body);
    }
    return notDrawn.length ? { ...doc, chartsNotDrawn: notDrawn } : doc;
  }

  /**
   * The workflow's declared run-input contract as JSON Schema (ADR-0033) — what the workflow
   * detail serves and the Console's start form generates from. `null` for a machine that
   * declares none (a run of it starts with anything), undefined for an unknown workflow. A
   * schema is STRUCTURE, the same class of thing as the Machine doc — open band (ADR-0014).
   */
  inputSchema(name: string): Record<string, unknown> | null | undefined {
    const def = this.workflowDefs.get(name);
    if (!def) return undefined;
    let schema = inputSchemaOf(def.machine);
    // A named Chart's door is its wrapper's minus the Chart fields, which the Chart supplies (ADR-0070).
    if (schema && def.chart && def.wrapper?.chartFields.length) {
      schema = schema.omit(Object.fromEntries(def.wrapper.chartFields.map((f) => [f, true])) as never);
    }
    // `io: "input"`: this schema describes what a caller SENDS — a defaulted field is optional
    // at the door (the default is applied by `start`'s parse), not required of the form.
    if (!schema) return null;
    const json = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
    // A Chart field is a string, the Chart's TOML text; its media type says so to a client that
    // makes a form from the door (the Console's start form gives it a multi-line input).
    const properties = json.properties as Record<string, Record<string, unknown>> | undefined;
    for (const field of def.chart ? [] : (def.wrapper?.chartFields ?? [])) {
      const prop = properties?.[field];
      if (prop) prop.contentMediaType = CHART_MEDIA_TYPE;
    }
    return json;
  }

  /**
   * Start a fresh run of a registered workflow; returns its durable ids.
   *
   * With `dispatchedBy` (ADR-0071), the start is a `dispatch` Effect's, and its `effect` is the
   * idempotency key, scoped to `workflow`: a run of `workflow` that already carries the key is
   * answered, `existing`, and none is started. The same key in another Workflow is another run. That is what lets a caller re-send a start whose answer it lost. The key is looked for
   * among the runs this process hosts first — a run's first save is a microtask after its spawn —
   * then in the store. A key on a row the sweep removed (ADR-0065) starts a new run: known,
   * and not guarded. The depth is recorded as sent: the caller states the callee's.
   *
   * `startedBy` is who starts it (ADR-0078), which the run records. Absent with `dispatchedBy`, the
   * start is a local dispatch's, and the run records the caller's run and slot.
   *
   * `title` is the run's title (ADR-0009). With none, the model of `titles` writes one after the
   * start, when the config has it. The title of a run that the key found does not change.
   */
  async start(
    workflow: string,
    input: Record<string, unknown> = {},
    opts: { dispatchedBy?: DispatchedBy; startedBy?: RunStarter; title?: string } = {},
  ): Promise<{ runId: string; instanceId: string; existing?: true }> {
    const by = opts.dispatchedBy;
    const startedBy: RunStarter | undefined =
      opts.startedBy ?? (by ? { kind: "run", run: by.run, slot: by.slot } : undefined);
    if (!by) return this.startFresh(workflow, input, undefined, startedBy, opts.title);
    // The starts in flight are held by the key in its Workflow's scope.
    const scoped = JSON.stringify([workflow, dispatchKeyOf(by)]);
    const inFlight = this.dispatching.get(scoped);
    if (inFlight) return { ...(await inFlight), existing: true };
    let existing = false;
    const started = (async (): Promise<DispatchedRun> => {
      const found = await this.dispatched(workflow, dispatchKeyOf(by));
      if (found) {
        existing = true;
        return found;
      }
      return this.startFresh(workflow, input, by, startedBy, opts.title);
    })();
    this.dispatching.set(scoped, started);
    try {
      const ids = await started;
      return existing ? { ...ids, existing: true } : ids;
    } finally {
      this.dispatching.delete(scoped);
    }
  }

  /**
   * The run of `workflow` that carries the idempotency key `key` (ADR-0071), or undefined: a hosted
   * run first, then a stored one, in any status, while its row lives. The key is scoped to the
   * Workflow: a run of another Workflow under the same key is not this one.
   */
  async dispatched(workflow: string, key: string): Promise<DispatchedRun | undefined> {
    for (const run of this.runs.values()) {
      if (
        run.record.workflow === workflow &&
        run.record.dispatchedBy !== undefined &&
        dispatchKeyOf(run.record.dispatchedBy) === key
      ) {
        return { runId: run.record.runId, instanceId: run.record.instanceId };
      }
    }
    const runId = await this.store.findByDispatch(workflow, key);
    if (runId === undefined) return undefined;
    const blob = (await this.store.load(runId))?.snapshot as RunBlob | null | undefined;
    return blob ? { runId, instanceId: blob.instanceId } : undefined;
  }

  /**
   * The in-process start of a `dispatch` Effect (ADR-0071, the binding's `dispatch.start`): every
   * refusal the door would answer, with its status, as output — the body may have come from a
   * model, and the report must reach it through the Chain. Any other throw is a defect, and is the
   * invoke's error.
   */
  private async dispatchStart(
    workflow: string,
    input: Record<string, unknown>,
    by: DispatchedBy,
    title?: string,
  ): Promise<DispatchStart> {
    // The key first: a re-sent start answers its run whatever the Assembly holds now.
    const found = await this.dispatched(workflow, dispatchKeyOf(by));
    if (found) return { ok: true, runId: found.runId, existing: true };
    // jr2 starts a standing Workflow's run (ADR-0017): a dispatch never starts one.
    if (this.isStanding(workflow)) {
      return {
        ok: false,
        status: 409,
        report: [`"${workflow}" is a standing Workflow: jr2 starts its run, and a dispatch cannot (ADR-0017)`],
      };
    }
    const unrunnable = this.unrunnableChart?.(workflow);
    if (unrunnable !== undefined) {
      return { ok: false, status: 409, report: [`named Chart "${workflow}" cannot run: ${unrunnable}`] };
    }
    try {
      const started = await this.start(workflow, input, {
        dispatchedBy: by,
        ...(title !== undefined ? { title } : {}),
      });
      return { ok: true, runId: started.runId, existing: started.existing === true };
    } catch (err) {
      if (err instanceof ChartRefusal) return { ok: false, status: 422, report: err.report };
      if (err instanceof EventValidationError) {
        return {
          ok: false,
          status: 400,
          report: [err.message, `the door of "${workflow}" takes ${JSON.stringify(this.inputSchema(workflow))}`],
        };
      }
      if (err instanceof UnknownWorkflowError) return { ok: false, status: 404, report: [err.message] };
      throw err;
    }
  }

  /** A fresh run: the door, the Chart admission, the spawn. Synchronous after its call, so the run
   * is hosted — and its key findable in {@link dispatched} — before anything else runs. */
  private async startFresh(
    workflow: string,
    input: Record<string, unknown>,
    dispatchedBy?: DispatchedBy,
    startedBy?: RunStarter,
    title?: string,
  ): Promise<{ runId: string; instanceId: string }> {
    const given = titleOf(title);
    const ids = this.startNow(workflow, input, dispatchedBy, startedBy, undefined, given);
    // The input as the caller sent it: a named Chart's own text is no part of it.
    if (given === undefined) this.askTitle(ids.runId, workflow, input);
    return ids;
  }

  /** {@link startFresh}, synchronous: a standing Pool's hand-over starts the new run and ends the old
   * one in one step (ADR-0017). Throws what the door refuses. */
  private startNow(
    workflow: string,
    input: Record<string, unknown>,
    dispatchedBy?: DispatchedBy,
    startedBy?: RunStarter,
    resumedBy?: CallerRecord,
    title?: string,
  ): { runId: string; instanceId: string } {
    const def = this.workflowDefs.get(workflow);
    if (!def) throw new UnknownWorkflowError(`no workflow registered as "${workflow}"`);

    // A named Chart supplies every Chart field of its wrapper's door, and the caller the rest
    // (ADR-0070): what the caller sent under a Chart field is not the run's.
    if (def.chart && def.wrapper) {
      input = { ...input };
      for (const field of def.wrapper.chartFields) input[field] = def.chart.text;
    }

    // A declared schema is enforced at the door (ADR-0033), and what starts the run is the
    // PARSED shape (defaults applied, unknown keys stripped) — exactly what a gate delivery
    // lands as, and the same error class: `EventValidationError`, which the wire maps to a 400
    // naming what is accepted. No schema → accept anything (the permissive door the wire was).
    const declared = inputSchemaOf(def.machine);
    let runInput = input;
    if (declared) {
      const parsed = declared.safeParse(input);
      if (!parsed.success) {
        throw new EventValidationError(`invalid input for workflow "${workflow}": ${parsed.error.message}`);
      }
      runInput = parsed.data;
    }

    const runId = this.newId();
    const instanceId = this.newId();
    const record: RunRecord = {
      runId,
      workflow,
      instanceId,
      startedAt: new Date(this.now()).toISOString(),
      ...(title !== undefined ? { title } : {}),
      ...(dispatchedBy ? { dispatchedBy } : {}),
      ...(startedBy ? { startedBy } : {}),
      ...(resumedBy ? { resumedBy } : {}),
    };

    const machine = this.assemble(def, instanceId);
    // Every Chart field of a Chart wrapper's door is admitted BEFORE the run exists (ADR-0070): a
    // refusal throws `ChartRefusal`, which the wire answers `422 { error: "refused", report }`. The
    // lent set is the run's own Machine's, with its providers in.
    this.admitDoorCharts(def, machine, runInput);
    // The root machine gets the parsed door PLUS what the host injects beside it —
    // `HostInjectedInput` (vocabulary.ts): the seed Instance ID, added after the parse because no
    // caller sends it and nothing serves it (ADR-0033). Only the root: a machine invoked below is
    // fed by its parent, which is why the type is placement-dependent and `workspace()`'s body
    // guard counts those keys as provided rather than claiming to know where the wrapper sits.
    const actor = this.spawn(machine, { input: { ...runInput, instanceId } }, record, def);
    // Before the start: a Machine that ends as it starts ends after it started (ADR-0087).
    this.tell(runId, this.runs.get(runId)?.label ?? this.labelOf(workflow, def), {
      type: "run-started",
      at: this.now(),
      labels: {},
    });
    actor.start();
    return { runId, instanceId };
  }

  /** Ask the model of `titles` for the title of a run that its start gave none (ADR-0031). Not for a
   * run with no input: there is nothing that tells it from the others. */
  private askTitle(runId: string, workflow: string, input: Record<string, unknown>): void {
    if (this.titles?.model === undefined || Object.keys(input).length === 0) return;
    const description = this.workflowDefs.get(workflow)?.machine.root.description;
    this.titles.ask({ runId, workflow, ...(description ? { description } : {}), input: titleInput(input) });
  }

  /** Write a title that the model gave (ADR-0009): on a live run, whose next save has it, else on the
   * saved blob of a run that ended first. Never over a title that the run has. */
  private async giveTitle(runId: string, title: string): Promise<void> {
    const named = { title, titleGenerated: true as const };
    const run = this.runs.get(runId);
    if (run) {
      if (run.record.title !== undefined) return;
      Object.assign(run.record, named);
      // A Machine that ended has its last save still to come, which takes the record as it is.
      if (machineActive(run)) void this.persist(run);
      return;
    }
    try {
      await this.store.amend(runId, (snapshot) => {
        const blob = snapshot as RunBlob | null;
        return blob && typeof blob === "object" && blob.title === undefined ? { ...blob, ...named } : undefined;
      });
    } catch (err) {
      console.error(orchestratorLine("save-failed", ["run", runId], ["error", errorOf(err)]));
    }
  }

  /**
   * Admit every Chart field present in a Chart wrapper's parsed door (ADR-0070): the whole door,
   * the compile included, against each Open body (the door cannot tell which body a field feeds).
   * `input.*` references are the body's to check at its start: the Chart's `input` is what the
   * wrapper's invoke sends, which is not the door. Throws ChartRefusal.
   */
  private admitDoorCharts(def: WorkflowDef, machine: AnyStateMachine, input: Record<string, unknown>): void {
    for (const field of def.wrapper?.chartFields ?? []) {
      if (input[field] === undefined) continue;
      admitWrapperChart(machine, input[field]);
    }
  }

  /**
   * The def that reads `blob` (ADR-0069), or the verdict when none can. A stamped blob resolves
   * inside the Assembly it names, through `resolveDef`; an unstamped blob resolves by name in the
   * registry, and only on a host that loads no Assembly. A blob that names no Workflow the
   * registry holds is `lost`: there is nothing it could ever be read by.
   */
  private async defFor(blob: RunBlob): Promise<WorkflowDef | { drifted: string } | { lost: string }> {
    const registered = this.workflowDefs.get(blob.workflow);
    if (blob.assembly !== undefined) {
      const ref = { workflow: blob.workflow, assembly: blob.assembly };
      if (this.resolveDef) {
        const found = await this.resolveDef(ref);
        return "drifted" in found ? found : { ...found, assembly: blob.assembly };
      }
      if (registered?.assembly === blob.assembly) return registered;
      return {
        drifted: `workflow "${blob.workflow}" saved under Assembly ${blob.assembly}, which this host does not hold`,
      };
    }
    // A blob that names no Assembly cannot be vouched for on a host that loads Assemblies:
    // greenfield, no migration (ADR-0069).
    if (this.resolveDef || registered?.assembly !== undefined) {
      return { drifted: `workflow "${blob.workflow}": saved under no Assembly` };
    }
    return registered ?? { lost: `no workflow "${blob.workflow}"` };
  }

  /**
   * Restore every persisted live run: hydrate, reconcile against the live world, and either
   * re-attach (re-spawn from the rewritten child input), mark lost, or refuse as drifted. Returns
   * the run ids handled, by outcome — the caller announces it, because a boot that silently skipped
   * work is the failure this whole path exists to avoid.
   *
   * Every run is handled INDEPENDENTLY (ADR-0030). The loop is sequential and one throw used to
   * reject the whole method, which rejects `startInstance`, which crash-loops the pod — and every
   * later run in the store never restored at all. One run that cannot be resumed is one run, not an
   * outage.
   *
   * `drifted` and `failed` are different claims, deliberately. Drift is a DURABLE verdict — this
   * Orchestrator cannot read what it saved (the Assembly is gone, at another Kit version, does not
   * load, or its Machine's shape does not match), and the next boot will not read it either — so it
   * is written to the row.
   * A throw is not: `reconcile` talks to a cluster, and a kubectl blip must not permanently condemn
   * a run. Those rows are left `live` to be retried on the next boot, and reported every time until
   * they stop failing.
   */
  async restore(): Promise<{
    reattached: string[];
    lost: string[];
    drifted: string[];
    failed: string[];
    faulted: string[];
  }> {
    const reattached: string[] = [];
    const lost: string[] = [];
    const drifted: string[] = [];
    const failed: string[] = [];
    const faulted: string[] = [];
    // The run whose busy mark this restore holds (ADR-0007): cleared when its turn is over, whatever
    // the outcome, so that only a restore that does not end counts against its run.
    let holding: string | undefined;
    const release = (): void => {
      if (holding === undefined) return;
      this.#restoringRun = undefined;
      this.clearBusyMark(holding);
      holding = undefined;
    };
    // The Sandbox deletes a crash cut short (ADR-0012), by run: a run restored below starts its own
    // before its tree starts; the rest are redone after the loop.
    const pending = new Map<string, SandboxDelete[]>();
    for (const d of this.store.sandboxDeletes()) {
      if (this.deletes.has(deleteKey(d.runId, d.name))) continue; // this process runs it now
      pending.set(d.runId, [...(pending.get(d.runId) ?? []), d]);
    }

    // The runs that were not live, with an open read, at the start of the first restore: taken
    // before a run of this restore starts, as a run that ends during the restore has a read of
    // this process on its list.
    const ended = this.#openReadsClosed ? [] : await this.endedWithOpenReads();
    const liveRows = await this.store.live();
    // A restore that throws (a deferred restore stays pending) still lets go of its run's mark.
    try {
      for (const stored of liveRows) {
        release();
        // A run this process hosts already is not restored a second time. A deferred restore
        // (ADR-0069) that throws as a whole stays pending, and the next publish tries it again; a run
        // started under the current Assembly between those two publishes has a live row and a live
        // actor, and must not get a second actor.
        if (this.runs.has(stored.runId)) continue;
        const blob = stored.snapshot as RunBlob | null;
        // The busy mark (ADR-0007), BEFORE anything of the run is read again: the admission of its
        // Charts and its first transitions can be what ended the last boots (B-4, I-3). A run that held
        // the mark when BUSY_BOOTS_MAX boots in a row ended is not restored: it ends `error`.
        const boots = this.takeBusyMark(stored.runId);
        holding = stored.runId;
        this.#restoringRun = stored.runId;
        if (blob && boots >= BUSY_BOOTS_MAX) {
          await this.setAside(stored, blob, boots);
          faulted.push(stored.runId);
          continue;
        }
        if (!blob) {
          await this.store.markLost(stored.runId, "empty snapshot");
          this.settledUnhosted(stored.runId, "lost", "empty snapshot");
          lost.push(stored.runId);
          this.tellRestored(stored.runId, "lost", this.labelOf(undefined), {
            ...(stored.startedAt !== undefined ? { startedAt: stored.startedAt } : {}),
            standing: false,
          });
          continue;
        }

        // Which Machine reads this snapshot (ADR-0069). One rule: a stamped blob restores from its
        // Assembly; an unstamped blob restores from the registry; a stamped host never has unstamped
        // blobs it can vouch for. So a publish strands nothing: the def comes from the Assembly the
        // run started under, never from the current one. Drift is only "I can no longer read what I
        // saved", and it keeps the snapshot (`markDrifted`), so `jr2 status` still reads the run.
        let def: WorkflowDef;
        try {
          const found = await this.defFor(blob);
          if ("lost" in found) {
            const cut = this.unattached(stored.runId, blob);
            await this.store.markLost(stored.runId, found.lost, cut);
            this.tellUnattached(stored.runId, blob, cut);
            this.settledUnhosted(stored.runId, "lost", found.lost, blob);
            lost.push(stored.runId);
            this.tellRestored(stored.runId, "lost", this.labelOf(blob.workflow), this.restoredEnd(stored, cut ?? blob));
            continue;
          }
          if ("drifted" in found) {
            const cut = this.unattached(stored.runId, blob);
            await this.store.markDrifted(stored.runId, found.drifted, cut);
            this.tellUnattached(stored.runId, blob, cut);
            this.settledUnhosted(stored.runId, "drifted", found.drifted, blob);
            drifted.push(stored.runId);
            this.tellRestored(
              stored.runId,
              "drifted",
              this.labelOf(blob.workflow),
              this.restoredEnd(stored, cut ?? blob),
            );
            continue;
          }
          def = found;
        } catch (err) {
          // A fault while reading the Assembly, not a verdict on it: left live, as below.
          this.onRestoreError?.(stored.runId, err);
          failed.push(stored.runId);
          this.tellRestored(stored.runId, "failed");
          this.unhosted.set(stored.runId, blob.agents ?? {});
          continue;
        }

        // The def is the Machine this snapshot names; this asks whether it is still the shape this
        // snapshot was written by (ADR-0030). Inside one Assembly the same bytes give the same
        // Machine, so this guards a hash collision or a hand-edited volume. Refused BEFORE
        // `reconcile`, which talks to the cluster: there is no point proving a Sandbox is alive for
        // a run that cannot be read.
        const expected = fingerprintOf(def.machine);
        if (blob.machine !== expected) {
          const reason =
            `workflow "${blob.workflow}"${def.assembly !== undefined ? ` in Assembly ${def.assembly}` : ""} changed shape since this run was saved ` +
            `(saved under ${blob.machine ?? "an unstamped Machine"}, now ${expected})`;
          const cut = this.unattached(stored.runId, blob);
          await this.store.markDrifted(stored.runId, reason, cut);
          this.tellUnattached(stored.runId, blob, cut);
          this.settledUnhosted(stored.runId, "drifted", reason, blob);
          drifted.push(stored.runId);
          this.tellRestored(
            stored.runId,
            "drifted",
            this.labelOf(blob.workflow, def),
            this.restoredEnd(stored, cut ?? blob, def),
          );
          continue;
        }

        // The Charts the run binds (ADR-0070, D-B): the shape stamp is the wrapper's, and each Chart's
        // identity is its text, kept in its body's snapshot. Each is admitted again against the Open
        // body it binds and the lent set the Machine has now; one that no longer admits is drift.
        const charts = chartDrift(def.machine, boundChartRoutesOf(blob.snapshot));
        if (charts !== undefined) {
          const cut = this.unattached(stored.runId, blob);
          await this.store.markDrifted(stored.runId, charts, cut);
          this.tellUnattached(stored.runId, blob, cut);
          this.settledUnhosted(stored.runId, "drifted", charts, blob);
          drifted.push(stored.runId);
          this.tellRestored(
            stored.runId,
            "drifted",
            this.labelOf(blob.workflow, def),
            this.restoredEnd(stored, cut ?? blob, def),
          );
          continue;
        }

        // The run's place in a chain of dispatches comes back with it (ADR-0071): its key keeps
        // answering a re-sent start, and its depth is the one it started at.
        const record: RunRecord = {
          runId: stored.runId,
          workflow: blob.workflow,
          instanceId: blob.instanceId,
          // A blob written before the field has its row's start: its first save.
          startedAt: blob.startedAt ?? stored.startedAt ?? new Date(this.now()).toISOString(),
          ...(blob.dispatchedBy ? { dispatchedBy: blob.dispatchedBy } : {}),
          ...(blob.startedBy ? { startedBy: blob.startedBy } : {}),
          ...titleOfRun(blob),
          ...(blob.resumedBy ? { resumedBy: blob.resumedBy } : {}),
        };

        try {
          if (!(await this.reconcile(record))) {
            // The run's Sandbox is gone (ADR-0087): an Incident, in the same write as the mark.
            const reason = "reconcile: live world absent";
            const gone: Incident = {
              kind: "sandbox-lost",
              at: new Date(this.now()).toISOString(),
              reason: "gone-at-restore",
              message: reason,
            };
            const r = addIncident(blob.incidents, incidentKey.sandboxLost("gone-at-restore"), gone);
            // The Usage that no read will count is not known, in the same write.
            const cut = this.unattached(stored.runId, blob);
            await this.store.markLost(stored.runId, reason, { ...(cut ?? blob), incidents: r.record });
            this.tellUnattached(stored.runId, blob, cut);
            const standing = standingPoolOf(def.machine) !== undefined;
            if (r.added) {
              printIncident(gone, { runId: stored.runId, workflow: blob.workflow });
              this.tell(
                stored.runId,
                this.labelOf(blob.workflow, def),
                this.incidentEvent(stored.runId, gone),
                standing,
              );
            }
            this.settledUnhosted(stored.runId, "lost", reason, blob);
            lost.push(stored.runId);
            this.tellRestored(
              stored.runId,
              "lost",
              this.labelOf(blob.workflow, def),
              this.restoredEnd(stored, { ...(cut ?? blob), incidents: r.record }, def),
            );
            continue;
          }

          // Re-attach every persisted Agent input in the TREE from the admission ledger
          // (ADR-0016): iids are globally unique, so one flat map covers every nesting depth.
          const agents = blob.agents ?? {};
          const hydrated = reattachAgentRuns(blob.snapshot, agents);

          // Read before the run goes on: an Effect that it starts and that ends now ends its own programs.
          const left = programsLeftIn(blob.effects ?? {});
          const actor = this.spawn(
            this.assemble(def, blob.instanceId),
            { snapshot: hydrated as never },
            record,
            // The def of the Assembly the run started under (ADR-0069), so every later save names
            // that hash. The config the run provisions under is the CURRENT Assembly's all the same:
            // the ports read it through the binding a publish replaces, and a held Assembly lends
            // only its Machines (ADR-0069).
            def,
            agents,
            // The burned conversations come back with the admissions (ADR-0057): a restored run's
            // next `continue` must land where this run's last one did, not on a dead conversation.
            blob.epochs ?? {},
            // …and so do the undelivered notices (ADR-0062), reservations forgotten: a notice whose
            // admission never reached the ledger is delivered again.
            blob.notices,
            // …and the outstanding picks (ADR-0024): the restored Machine says when each is answered.
            blob.holds,
            // …and the Effect ledger (ADR-0067): a restored Effect reads its row and never runs twice.
            blob.effects ?? {},
            // …and which Agent started each child (ADR-0067): its done event names the same Agent.
            blob.childAgents ?? {},
          );
          // …and the answers to its Gates, with their Callers (ADR-0078): the record of who acted.
          const restored = this.runs.get(stored.runId);
          if (restored) restored.answers = [...(blob.answers ?? [])];
          // …and when each of its open Gates opened (ADR-0011), before the actor starts and the
          // Gates register again.
          if (restored) restored.gatesOpenedAt = new Map(Object.entries(blob.gatesOpenedAt ?? {}));
          // …and its Incidents and figures (ADR-0087), with one more: this Orchestrator restarted
          // under it. Its key is this start's, so a second restore in this process adds nothing.
          let counted: (() => void) | undefined;
          if (restored) {
            restored.incidents = blob.incidents;
            restored.workspaces = blob.workspaces;
            const restart: Incident = { kind: "orchestrator-restart", at: new Date(this.now()).toISOString() };
            const r = addIncident(restored.incidents, incidentKey.orchestratorRestart(this.bootId), restart);
            restored.incidents = r.record;
            if (r.added) printIncident(restart, { runId: stored.runId, workflow: blob.workflow });
            // …and its Usage (ADR-0087). No reader holds a read that was open at the last save, so
            // each counts as not known: the next save records it.
            restored.usage = this.restoredUsage(stored.runId, blob.usage);
            // Counted once the run is hosted (below): a re-attach that throws leaves the row as it
            // was, and holds neither fact.
            const { label, usage } = restored;
            counted = () => {
              if (r.added) this.tell(stored.runId, label, this.incidentEvent(stored.runId, restart));
              this.tellUnknown(stored.runId, label, blob.usage, usage);
            };
          }
          // …and the deletes of stopped Workspaces' Sandboxes that a crash cut short (ADR-0012),
          // BEFORE the start: a restored Workspace in `placing` that places a name being deleted asks
          // `sandboxDeleting` as it starts, and must find the delete there.
          for (const d of pending.get(stored.runId) ?? []) {
            this.deleteStopped(stored.runId, d.name, { binding: restored?.binding, sent: d.sent });
          }
          pending.delete(stored.runId);
          // `start()`, then the pending timers again (ADR-0007, see `startAndRearm`). The next save
          // records them again.
          startAndRearm(actor, blob.timers ?? [], this.now());
          counted?.();
          // …and the end of the programs of each Effect that was aborted (ADR-0067), when the last process did not do it.
          // The run does not wait for it.
          if (restored) void endProgramsLeft(restored.binding, left, this.programPorts);
          // A run an earlier restore left live to retry is hosted now.
          this.unhosted.delete(stored.runId);
          reattached.push(stored.runId);
          this.tellRestored(stored.runId, "reattached");
        } catch (err) {
          // Left `live` on purpose — see the note above. The row is unchanged, so the next boot tries
          // again; what must not happen is this taking the remaining runs down with it.
          this.onRestoreError?.(stored.runId, err);
          failed.push(stored.runId);
          this.tellRestored(stored.runId, "failed");
          this.unhosted.set(stored.runId, blob.agents ?? {});
        }
      }
    } finally {
      release();
    }

    // Every run this boot will host is live now, so the set is whole: state it, and keep stating it
    // (ADR-0031). Not before — a statement ahead of restore would free the conversations of the
    // runs about to be re-attached.
    this.stateLiveSet();
    this.scheduleLiveSet();

    // The other Sandbox deletes: a hosted run's, and one of a run that ended — `done`, `failed`,
    // `cancelled`, `error`, or `drifted` or `lost` just now — whose Workspace no tree holds again. A
    // run left live, whose restore a later boot or publish tries again, keeps its deletes for that
    // restore, which asks its own tree.
    const stillLive = new Set(
      liveRows.map((r) => r.runId).filter((id) => !lost.includes(id) && !drifted.includes(id) && !faulted.includes(id)),
    );
    for (const [runId, ds] of pending) {
      const run = this.runs.get(runId);
      if (!run && stillLive.has(runId)) continue;
      for (const d of ds)
        this.deleteStopped(runId, d.name, run ? { binding: run.binding, sent: d.sent } : { sent: true });
    }

    // The reads of a Settlement that were open when the last process stopped, in a run that is
    // not live now (ADR-0087): no reader holds them, so each counts as not known. Once a process,
    // at its first restore: a later one (a publish) must not cut the reads of this process.
    if (!this.#openReadsClosed) {
      this.#openReadsClosed = true;
      await this.closeEndedReads(ended);
    }

    this.#restorePending = false;
    return { reattached, lost, drifted, failed, faulted };
  }

  /** The run whose busy mark the restore holds now (ADR-0007): a transition in its restore does
   * not clear it. */
  #restoringRun: string | undefined;

  /** {@link SnapshotStore.takeBusy} for this boot; 0 when the store fails (the restore goes on, and
   * the run is restored as before the mark). */
  private takeBusyMark(runId: string): number {
    try {
      return this.store.takeBusy(runId, this.bootId);
    } catch (err) {
      console.error(orchestratorLine("busy-mark-failed", ["run", runId], ["error", errorOf(err)]));
      return 0;
    }
  }

  /** {@link SnapshotStore.clearBusy} for this boot. A store that fails leaves the mark, which the
   * close of this process clears. */
  private clearBusyMark(runId: string): void {
    try {
      this.store.clearBusy(runId, this.bootId);
    } catch {
      // The save of the run says that the store fails.
    }
  }

  /**
   * End, with no restore, a run that held the busy mark when {@link BUSY_BOOTS_MAX} boots in a row
   * ended (ADR-0007): its admission or its transitions end the process, so a restore would end this
   * boot too, and every other run with it. The run ends `error`, with a fault that says why, and
   * its Sandboxes are deleted, as a cancel's are: nothing will run in them again, and each holds its
   * whole Size (ADR-0025). The record keeps what the run did.
   */
  private async setAside(stored: { runId: string; startedAt?: string }, blob: RunBlob, boots: number): Promise<void> {
    const runId = stored.runId;
    const fault =
      `the Orchestrator process ended at ${boots} boots in a row while it restored this run or took it ` +
      `through a transition, so this boot ended the run and restored the others (ADR-0007)`;
    const cut = this.unattached(runId, blob);
    const ended: RunBlob = { ...(cut ?? blob), fault };
    try {
      await this.store.save(runId, ended, "error");
    } catch (err) {
      console.error(orchestratorLine("save-failed", ["run", runId], ["error", errorOf(err)]));
      this.tellSaveFailed("run", runId);
    }
    this.clearBusyMark(runId);
    this.tellUnattached(runId, blob, cut);
    console.error(orchestratorLine("restore-ended", ["run", runId], ["boots", boots], ["msg", fault]));
    this.settledUnhosted(runId, "error", fault, ended);
    this.tellRestored(runId, "faulted", this.labelOf(blob.workflow), this.restoredEnd(stored, ended));
    // The run's Sandboxes, found by the run's label: the snapshot that names them is the one that
    // this boot does not read again.
    void (async () => {
      const names = (await this.sandbox?.runSandboxes?.(runId)) ?? [];
      await this.destroySandboxes(runId, names, "ended-at-restore");
    })().catch((err: unknown) => {
      console.error(
        orchestratorLine(
          "delete-failed",
          ["run", runId],
          ["after", "ended-at-restore"],
          ["error", errorOf(err)],
          ["msg", "agent-sandbox deletes the Sandbox at its shutdown time"],
        ),
      );
    });
  }

  /** The runs that are not live and whose Usage is not complete (`store.incompleteUsage`): the
   * rows that can hold an open read. A failure is said, and gives none. */
  private async endedWithOpenReads(): Promise<string[]> {
    try {
      return await this.store.incompleteUsage();
    } catch (err) {
      console.error(orchestratorLine("usage-record-failed", ["error", errorOf(err)]));
      return [];
    }
  }

  /** Each of `runIds` that is not hosted here and whose saved Usage has an open read: each read
   * that no Agent actor of this process holds counts as not known (`restoredUsage`), and the row's
   * summary is written again. A failure is said with its run, is not the restore's, and does not
   * stop the runs after it. */
  private async closeEndedReads(runIds: readonly string[]): Promise<void> {
    for (const runId of runIds) {
      if (this.runs.has(runId)) continue;
      try {
        let cut: { blob: RunBlob; usage: UsageRecord | undefined } | undefined;
        const wrote = await this.store.amend(runId, (snapshot) => {
          cut = undefined;
          const blob = snapshot as RunBlob | null;
          if (!blob || typeof blob !== "object" || !blob.usage?.open?.length) return undefined;
          const usage = this.restoredUsage(runId, blob.usage);
          if (isOpenSame(blob.usage, usage)) return undefined;
          cut = { blob, usage };
          return { ...blob, ...(usage ? { usage } : {}) };
        });
        // Counted once the write holds (ADR-0087).
        const done = cut as { blob: RunBlob; usage: UsageRecord | undefined } | undefined;
        if (wrote && done) {
          const { workflow } = done.blob;
          this.tellUnknown(
            runId,
            this.labelOf(workflow),
            done.blob.usage,
            done.usage,
            this.standingOf(runId, workflow),
          );
        }
      } catch (err) {
        console.error(orchestratorLine("usage-record-failed", ["run", runId], ["error", errorOf(err)]));
        this.tellSaveFailed("record", runId);
      }
    }
  }

  /**
   * The conversations the live runs hold on the Instance Harness (ADR-0031): every admission in
   * their ledgers whose endpoint is the Instance Harness, as the `(agent, instanceId)` pair it runs
   * under. From MEMORY, never the store: the store also holds runs this process does not host, and
   * a run this process hosts is exactly one that may still continue its conversation — and so is a
   * run restore left `live` to retry (`unhosted`). A Sandbox's Harness is not in it — its
   * Workspace's teardown frees everything there.
   */
  liveConversations(): LiveConversation[] {
    const live = new Map<string, LiveConversation>();
    const ledgers = [...[...this.runs.values()].map((run) => run.agents), ...this.unhosted.values()];
    for (const agents of ledgers) {
      for (const [iid, admission] of Object.entries(agents)) {
        if (admission.endpoint !== this.instanceHarness || admission.agent === undefined) continue;
        const instanceId = admission.instanceId ?? iid;
        live.set(JSON.stringify([admission.agent, instanceId]), { agent: admission.agent, instanceId });
      }
    }
    return [...live.values()];
  }

  /**
   * State the live set to the Instance Harness (ADR-0031), which frees every other conversation.
   * FIRE-AND-FORGET: level-triggered and idempotent, so a missed statement costs nothing and the
   * next one says it all again. A failing streak logs one line; nothing here can touch a run.
   */
  private stateLiveSet(): void {
    const push = this.liveSetPush;
    if (!push || this.#stopping) return;
    push(this.liveConversations()).then(
      () => {
        this.liveSetFailing = false;
      },
      (err: unknown) => {
        if (this.liveSetFailing) return;
        this.liveSetFailing = true;
        console.error(
          orchestratorLine(
            "live-set-failed",
            ["url", this.instanceHarness],
            ["error", errorOf(err)],
            ["msg", "the Instance Harness keeps what it holds"],
          ),
        );
      },
    );
  }

  /** Every Lease interval, ±20% (ADR-0021's cadence, which ADR-0031 names). The timer holds no
   * process alive, and `close()` clears it. */
  private scheduleLiveSet(): void {
    if (!this.liveSetPush || this.liveSetTimer !== undefined || this.#stopping) return;
    const next = () => {
      this.liveSetTimer = setTimeout(
        () => {
          if (this.#stopping) return;
          this.stateLiveSet();
          next();
        },
        leaseDelay(this.liveSetIntervalMs, "next", Math.random()),
      );
      this.liveSetTimer.unref?.();
    };
    next();
  }

  /**
   * Where a kept conversation's entries may come from (ADR-0023, ADR-0076): the run, the Agent, the
   * pod and the slot that the run's admission ledger names for the Instance ID. The live ledger, the
   * ledger of a run that restore left unhosted, or the ledger in an ended run's row: the ledger
   * outlives the Turn and the run, so a batch that comes after the Turn's sweep or the run's end is
   * still placed. `live` says whether the run is live, so a batch that comes before its admission is
   * ledgered is asked again, not dropped. Undefined for a run that is not known.
   */
  async conversationPlace(instanceId: string): Promise<ConversationPlace | undefined> {
    const runId = instanceId.split("/")[0] ?? "";
    let agents: Record<string, AgentAdmission> | undefined = this.runs.get(runId)?.agents ?? this.unhosted.get(runId);
    let live = agents !== undefined;
    if (!agents) {
      const stored = await this.store.load(runId);
      if (!stored) return undefined;
      live = stored.status === "live";
      agents = (stored.snapshot as RunBlob | null | undefined)?.agents ?? {};
    }
    // A row is keyed by the invocation's Instance ID and names the newest conversation of it. A
    // runaway reroll (ADR-0035) replaces the conversation (`<key>-r<n>`), so a late batch of a
    // conversation that the reroll ended (the key itself, or an earlier `<key>-r<m>`) is placed by
    // the same row: that batch tells how the run went wrong. An exact match wins.
    const rows = Object.entries(agents);
    const row =
      rows.find(([key, a]) => (a.instanceId ?? key) === instanceId) ??
      rows.find(
        ([key]) =>
          instanceId === key || (instanceId.startsWith(`${key}-r`) && /^\d+$/.test(instanceId.slice(key.length + 2))),
      );
    if (row) {
      const [key, admission] = row;
      if (admission.agent === undefined) return { runId, live };
      return {
        runId,
        live,
        agent: admission.agent,
        ...(admission.sandbox !== undefined ? { sandbox: admission.sandbox } : {}),
        ...(admission.slot !== undefined ? { slot: admission.slot } : {}),
        ...(admission.paths !== undefined ? { paths: admission.paths } : {}),
        ...(admission.ended !== undefined && (admission.instanceId ?? key) === instanceId
          ? { ended: admission.ended }
          : {}),
      };
    }
    return { runId, live };
  }

  /** Whether a run is live: hosted, left unhosted by a restore, or a `live` row (ADR-0065). The
   * space guard never sweeps such a run's conversations. */
  async runIsLive(runId: string): Promise<boolean> {
    if (this.runs.has(runId) || this.unhosted.has(runId)) return true;
    return (await this.store.load(runId))?.status === "live";
  }

  /** The run of the Turn that is registered for this Instance ID, or undefined when none is. A
   * cheap read: it asks no guard and builds no Menu. */
  agentRun(instanceId: string): string | undefined {
    return this.table.lookup(agentAddress(instanceId))?.runId;
  }

  /**
   * An agent instance's LIVE surface (`GET /agents/:iid/surface` — ADR-0013): what the state that
   * invoked this Agent accepts, right now. Undefined once nothing is registered (the state exited,
   * the run settled, the iid is unknown) — the one catch point, and the reason the Harness never
   * has to learn which turn is live: it asks, per turn, and the answer IS the turn.
   *
   * "Right now" is the Allowed picks' half (ADR-0029): the registered defs are the state's
   * VOCABULARY, derived statically from its transitions, and the guards on those transitions are
   * asked here, as this Agent's sender (`allowedPicks`, ADR-0015). The pick has not happened yet, so
   * the question is payload-blind: a guard that would have judged the Agent's arguments is left
   * allowed and settled at delivery. The Menu does not move with them — it is the conversation's,
   * fixed at the Machine's build.
   */
  agentSurface(instanceId: string): AgentSurfaceView | undefined {
    const reg = this.table.lookup(agentAddress(instanceId));
    if (!reg) return undefined;
    return {
      instanceId,
      runId: reg.runId,
      sandbox: reg.sandbox,
      ...(reg.slot !== undefined ? { slot: reg.slot } : {}),
      menu: [...menuOf(reg).values()].map((def) => ({
        name: def.name,
        description: def.description,
        input: z.toJSONSchema(def.input),
        semantics: def.semantics,
        ...briefingOf(def.input),
      })),
      allowed: allowedOf(reg),
    };
  }

  /** The Harness read this Turn's surface and was answered (ADR-0026): the notices its admission
   * carried reach a model now, so an end to the Turn no longer raises them again (ADR-0062). */
  agentSurfaceServed(instanceId: string): void {
    this.table.lookup(agentAddress(instanceId))?.served?.();
  }

  /** The notices this Turn's conversation hears at a step boundary (ADR-0062): its pending notices
   * in their audience, reserved for this read until the Harness acknowledges them
   * ({@link noticesHeard}) or the Turn ends. Empty for a registration that hears none. */
  async boundaryNotices(instanceId: string): Promise<Array<{ id: string; notice: LedgerBody }>> {
    return (await this.table.lookup(agentAddress(instanceId))?.boundaryNotices?.()) ?? [];
  }

  /** The Harness appended these step-boundary notices to the Turn (ADR-0062): they are heard in its
   * conversation, ledgered in one save. Answers how many were this conversation's reservations. */
  noticesHeard(instanceId: string, ids: readonly string[]): number {
    return this.table.lookup(agentAddress(instanceId))?.noticesHeard?.(ids) ?? 0;
  }

  /**
   * The Agent slots of a live run (ADR-0002): each slot of each live Machine instance, whether a
   * Turn of it is open, and whether a Caller may steer it. Undefined for a run that is not live.
   */
  agents(runId: string): RunAgent[] | undefined {
    const run = this.runs.get(runId);
    if (!run) return undefined;
    const open = new Set(
      this.table
        .byRun(runId)
        .filter((reg) => reg.kind === "agent" && reg.slot !== undefined)
        .map((reg) => reg.slot!),
    );
    return liveSlots(run.actor).map((s) => ({ agent: s.agent, open: open.has(s.agent), steerable: s.steerable }));
  }

  /**
   * A Caller's Steering message to one Agent slot of a live run (ADR-0002, ADR-0062). It is held
   * in the run's notice ledger, saved at once: the slot's open Turn hears it at its next step
   * boundary, or its next Turn in the same Machine instance at admission. Refused (409) when the
   * run is not live or no live Machine instance holds the slot, and (403) when the Agent is not
   * steerable. Answers the message's id, and whether a Turn of the slot is open now.
   */
  steer(runId: string, agent: string, text: string, by: CallerRecord): { id: string; agent: string; open: boolean } {
    const run = this.runs.get(runId);
    if (!run) throw new SteeringRefused(`run "${runId}" is not live: no Agent of it can hear a message`, 409);
    const agents = this.agents(runId) ?? [];
    const slot = agents.find((a) => a.agent === agent);
    if (!slot) {
      throw new SteeringRefused(
        `no live Machine instance of run "${runId}" holds the Agent slot "${agent}"` +
          (agents.length > 0 ? ` (its slots: ${agents.map((a) => a.agent).join(", ")})` : " (it has none now)"),
        409,
        agents,
      );
    }
    if (!slot.steerable) {
      throw new SteeringRefused(
        `the Agent slot "${agent}" is not steerable: its definition says steerable: false`,
        403,
      );
    }
    const id = run.notices.steer(
      {
        kind: "steering",
        scope: "slot",
        text,
        author: {
          kind: "caller",
          via: by.via,
          name: by.shown ?? by.name,
          ...(by.onBehalfOf !== undefined ? { onBehalfOf: by.onBehalfOf } : {}),
        },
        at: new Date(this.now()).toISOString(),
      },
      agent,
    );
    this.persist(run);
    return { id, agent, open: slot.open };
  }

  /**
   * Deliver one event from an Agent's Harness (`POST /agents/:iid/events` — ADR-0013). Validation
   * and delivery are the table's; this only agent-scopes the address and mints the receipt. (A
   * `poll` event never reaches here: `jr2Setup` refuses to build a Machine that declares one —
   * ADR-0013.)
   */
  sendToAgent(instanceId: string, event: { type?: unknown } & Record<string, unknown>): AgentDeliveryReceipt {
    const { type, ...payload } = event;
    if (typeof type !== "string" || !type) {
      throw new EventValidationError(`event body must carry a string "type" (one of the surface's Allowed picks)`);
    }
    refuseSenderField(payload);
    const address = agentAddress(instanceId);
    const invoking = this.table.lookup(address);
    const run = invoking ? this.runs.get(invoking.runId) : undefined;
    // One pick at a time per Turn (ADR-0024): while a pick is outstanding, or the Agent's state is
    // busy with work it started in, every pick is refused — `finish` included, and before any other
    // judgment. Decided from the Machine (the Rest rule) and the run's holds, both of which a
    // restore brings back, so it holds after a restart. xstate itself would take the pick, and one
    // the Agent's state handles would exit the child state and stop the work running there.
    if (invoking && run) {
      this.settleHolds(run);
      const hold = run.holds.get(instanceId);
      const out = hold?.answer === undefined ? hold?.pick : undefined;
      if (out !== undefined || restOf(invoking) === "busy") {
        throw new OutstandingError(
          out !== undefined
            ? `"${type}" was not delivered: the pick "${out}" is still running in the workflow, and no other pick is taken until it answers`
            : `"${type}" was not delivered: the workflow is still running work in the state that asked for this Turn, and no pick is taken until it is back at rest`,
          out,
        );
      }
    }
    if (invoking && !invoking.defs.has(type)) {
      // A pick on the Menu that another state of this Agent handles (ADR-0029): answered, not
      // refused — `moved: false` is the correction receipt, whatever its arguments, so the payload
      // is not read. It never reaches the Machine: the invoking state does not handle it, so it
      // could move nothing of this Turn's, and only a state the Agent does not own (a nested
      // Agent's, a Gate's) could act on it — a widening the audience rule forbids (ADR-0015).
      if (menuOf(invoking).has(type)) {
        return {
          delivered: true,
          event: type,
          moved: false,
          turnComplete: false,
          allowed: allowedOf(invoking),
          deliveryId: this.newId(),
        };
      }
      // A name off the Menu is refused HERE, in the Agent's own terms: the table's refusal lists the
      // derived set, bare and unnarrowed, where the Harness is about to write the Allowed picks in
      // the model's tool names (ADR-0029, ADR-0062) — two lists that disagree.
      const refused = new EventValidationError(`the workflow's current state does not accept "${type}"`);
      refused.allowed = allowedOf(invoking);
      throw refused;
    }

    // Ask the guard question BEFORE delivering, and ask it with the VALIDATED payload — this is the
    // exact form of the check the surface build can only approximate payload-blind (ADR-0029).
    // Parsed here rather than read back out of `deliver` because `deliver` is void by design (it is
    // the one behavior behind both dialects); a zod default applied there but not here would leave
    // a guard reading that field answering on `undefined`. An unaccepted name or a bad payload
    // makes this unreliable and `deliver` throws on the next line anyway — so it fails open.
    const def = invoking?.defs.get(type);
    const parsed = def?.input.safeParse(payload ?? {});
    const probe = {
      ...(parsed?.success ? { type, ...parsed.data } : { type, ...payload }),
      ...(invoking?.sender ? { [SENDER_KEY]: invoking.sender } : {}),
    };
    const moved = wouldMove(invoking?.invoker, probe);
    // The states the pick names as targets, and the state value it leaves: after the send, the same
    // value with a target no longer active means it entered a state and came straight back
    // (ADR-0024); a new value, an in-Turn mode move.
    const targets = moved ? targetsOf(invoking?.invoker, probe) : [];
    const before = targets.length > 0 ? stateValueOf(invoking?.invoker) : undefined;

    const outer = this.sending;
    const sending: Sending | undefined = invoking && { reg: invoking, pick: type, chain: [] };
    this.sending = sending;
    // Before the delivery: a pick that ends the Turn stops its Actor inside it.
    if (invoking) this.lastPicks.set(invoking, type);
    try {
      this.table.deliver(address, type, payload);
    } catch (err) {
      // The writing xstate would run for this pick is another party's (ADR-0015, ADR-0029): the
      // pick is ANSWERED, never delivered — `moved: false`, and the Harness picks the receipt by
      // whether the name is in `allowed`. Not in it: the correction receipt. In it: a guard that
      // read the payload turned the selection outward, and the receipt says to change the arguments.
      if (err instanceof NotTakenError && invoking) {
        return {
          delivered: true,
          event: type,
          moved: false,
          turnComplete: false,
          allowed: allowedOf(invoking),
          deliveryId: this.newId(),
        };
      }
      // A refused pick names the Allowed picks, read after the refusal (ADR-0029): one refusal
      // naming them is what brings a wrong pick back — the statement in the Briefing carries the
      // everyday case, and this is the net under it.
      if (err instanceof EventValidationError && invoking) err.allowed = allowedOf(invoking);
      throw err;
    } finally {
      this.sending = outer;
    }
    // Read AFTER the delivery, off the SAME table the ADR-0024 guarantee uses — so the receipt
    // reports what happened rather than what was hoped. `deliver` reached the invoking state's
    // `sendBack` synchronously, so a pick that moved the Machine out of that state has already
    // destroyed this registration by now.
    //
    // IDENTITY, not existence: under `continue: true` the next state re-registers the SAME
    // address for its own turn, and that is a new turn — this one still ended.
    const turnComplete = this.table.lookup(address) !== invoking;
    // A reply from below the Agent's state inside the pick's own send (ADR-0024): a child that
    // settled in the same macrostep. It is the answer's default as any later reply would be.
    const replied = moved && sending ? answerOf(sending) : undefined;
    // Where the answer goes if the route leaves the Agent's state: the conversation the picking
    // Turn continues. A fresh Turn has none — its conversation is never heard again, and a later
    // continued Turn of the same slot never made this pick.
    const conversation = invoking?.conversation;
    // The pick moved the workflow to work inside the Agent's state (ADR-0024): it is OUTSTANDING,
    // answered once the workflow is back at Rest there — read after the mailbox drains, by the
    // persist that follows every transition (`settleHolds`). The POST answers now, with the delivery
    // id the Harness polls; no single request waits on the work (ADR-0013).
    if (!turnComplete && invoking && run && moved && restOf(invoking) === "busy") {
      const deliveryId = this.newId();
      const since = new Date(this.now()).toISOString();
      const hold: Hold = {
        instanceId,
        deliveryId,
        pick: type,
        agent: invoking.sender?.id ?? "",
        since,
        ...(invoking.sandbox !== undefined ? { sandbox: invoking.sandbox } : {}),
        ...(invoking.slot !== undefined ? { slot: invoking.slot } : {}),
        ...(invoking.invokeId !== undefined ? { invokeId: invoking.invokeId } : {}),
        ...(conversation !== undefined ? { conversation } : {}),
        ...(sending && sending.chain.length > 0 ? { chain: [...sending.chain] } : {}),
        ...(sending?.shaped !== undefined ? { shaped: sending.shaped } : {}),
      };
      this.closeHold(run.holds.get(instanceId));
      run.holds.set(instanceId, hold);
      this.holdRegs.set(hold, invoking);
      this.persist(run);
      return {
        delivered: true,
        event: type,
        moved: true,
        turnComplete: false,
        allowed: [],
        deliveryId,
        outstanding: true,
        since,
      };
    }
    // The child replied and the route ran inside the send: the pick is answered on its own POST,
    // as its poll would have answered it — back at Rest with the Allowed picks read after the
    // route, or out of the Agent's state with the answer as a notice to the conversation the picking
    // Turn continued (none for a fresh Turn).
    if (replied !== undefined && invoking) {
      if (turnComplete && conversation !== undefined && run) {
        run.notices.raise(
          { kind: "pick-answer", scope: "conversation", pick: type, cut: false, answer: replied },
          conversation,
        );
      }
      return {
        delivered: true,
        event: type,
        moved: true,
        turnComplete,
        allowed: turnComplete ? [] : allowedOf(invoking),
        deliveryId: this.newId(),
        answered: true,
        answer: replied,
      };
    }
    // It entered a state below the Agent's and came straight back inside its own send — a guard
    // back (an `always`), nothing replying: answered, "moved; nothing ran" (ADR-0024). A pick that
    // changed the state value moved to a mode, and one whose target is still active (the state it
    // was taken in) entered nothing it left: both get the plain receipt below.
    if (
      !turnComplete &&
      invoking &&
      before !== undefined &&
      stateValueOf(invoking.invoker) === before &&
      leftAgain(invoking.invoker, targets)
    ) {
      return {
        delivered: true,
        event: type,
        moved: true,
        turnComplete: false,
        allowed: allowedOf(invoking),
        deliveryId: this.newId(),
        answered: true,
        straightBack: true,
      };
    }
    return {
      delivered: true,
      event: type,
      moved,
      turnComplete,
      // Read off the SAME registration, after the delivery: a pick that moved the Machine within
      // the invoking state may have changed its guards. A Turn that is over may pick nothing.
      allowed: turnComplete || !invoking ? [] : allowedOf(invoking),
      deliveryId: this.newId(),
    };
  }

  /**
   * The registrations whose Agents' picks `event` comes from (ADR-0024, `cause.ts`): the one whose
   * pick it is, in its own send; and each one whose pick, in its own send or out, it answers — an
   * event that the Machine invoking that Agent takes from below the Agent's state, the sources of a
   * reply or a child's error (a nested Agent's pick, a Gate's answer, a child's output or error).
   */
  private pickCause(
    runId: string,
    holds: Map<string, Hold>,
    target: AnyActorRef,
    source: AnyActorRef | undefined,
    event: AnyEventObject,
  ): Set<Registration> | undefined {
    const out = new Set<Registration>();
    const sending = this.sending;
    if (sending && sending.reg.runId === runId && sending.reg.invoker === target && event.type === sending.pick) {
      out.add(sending.reg);
    }
    const picking: Registration[] = [];
    if (sending && sending.reg.runId === runId) picking.push(sending.reg);
    for (const hold of holds.values()) {
      if (hold.answer !== undefined) continue;
      const live = this.table.lookup(agentAddress(hold.instanceId));
      const reg = this.holdRegs.get(hold) ?? live;
      if (reg !== undefined && reg === live) picking.push(reg);
    }
    for (const reg of picking) {
      if (reg.invoker !== target || !reg.invokeId) continue;
      const seat = seatOf(target.getSnapshot() as AnyMachineSnapshot, reg.invokeId);
      if (!seat) continue;
      if (
        replyOf(event, source, target, seat) !== undefined ||
        childErrorOf(event, source, target, seat) !== undefined
      ) {
        out.add(reg);
      }
    }
    return out.size > 0 ? out : undefined;
  }

  /**
   * Answer every outstanding pick of `run` that can be answered now (ADR-0024). Called by the persist that
   * follows every transition — a microtask after the snapshot, so the mailbox has drained — and
   * before any read of a hold, so no reader sees a hold the Machine already answered.
   *
   *   - The Agent's state is busy: still outstanding.
   *   - Back at Rest in it: answered with the last reply since the pick and the Allowed picks read
   *     AFTER the route — the guards read the context the route wrote (ADR-0029).
   *   - It left the Agent's state (the registration is gone, or is another invocation's): the Turn
   *     is over, and the answer goes as a notice to the next Turn of the conversation the picking
   *     Turn continued; a fresh picking Turn's answer goes nowhere (ADR-0062).
   */
  private settleHolds(run: LiveRun): void {
    for (const hold of run.holds.values()) {
      if (hold.answer !== undefined) continue;
      const reg = this.table.lookup(agentAddress(hold.instanceId));
      let same = reg !== undefined && reg.runId === run.record.runId && reg.invokeId === hold.invokeId;
      if (same) {
        const opened = this.holdRegs.get(hold);
        if (opened === undefined) this.holdRegs.set(hold, reg!);
        else same = opened === reg;
      }
      const reading = same ? restOf(reg!) : "gone";
      if (reading === "busy") continue;
      // The answer's default is the last reply since the pick, whatever moved the Machine after it
      // (ADR-0024); with none, the answer carries no reply. Never `straightBack`: an outstanding
      // pick's work was running, so "nothing ran" is not this answer's to say.
      const answered = answerOf(hold);
      const answer = answered ? { answer: answered } : {};
      if (reading === "gone") {
        // Left by the route of the last reply — its own events and the events it sent itself at once
        // included — or by something else while work below still ran (a timer the Machine set, an
        // outside event): then the exit stopped that work, and the answer says so. It keeps the last
        // reply an earlier link gave.
        const stopped = hold.cutShort === true ? { stopped: true as const } : {};
        hold.answer = { turnComplete: true, allowed: [], ...answer, ...stopped };
        if (hold.conversation !== undefined) {
          run.notices.raise(
            {
              kind: "pick-answer",
              scope: "conversation",
              pick: hold.pick,
              cut: false,
              ...answer,
              ...stopped,
            },
            hold.conversation,
          );
        }
      } else {
        hold.answer = { turnComplete: false, allowed: allowedOf(reg!), ...answer };
      }
      // The answer is fixed: nothing reads the chain or the shaped value again, so the next save
      // drops them. A loop below the Agent's state grows the blob by its tails only while one pick
      // is outstanding (ADR-0067, ADR-0065).
      delete hold.chain;
      delete hold.shaped;
      this.closeHold(hold);
    }
  }

  /**
   * The pick an `answer` action in `machine` shapes (ADR-0067), from `seat`, the one place it runs
   * from (`placeAnswers`). At an Agent's state: only a pick of the Agent seated there — the one in
   * its own send, else the one outstanding. On a transition below no Agent's state (`null`): the
   * event that took the transition names the Agent — the sender of a pick, or the Agent whose pick
   * started the child whose done or error event it is — and that Agent's pick is the one shaped, and
   * no other; none when that Agent has no pick being answered. When one slot is invoked by two
   * states, the event names an invoke too, and only the pick at that invoke is shaped: the sending
   * pick, or the pick at the invoke whose pick started the child; none when that pick is not being
   * answered (its Turn ended, and its child runs on). An event that names no Agent (a timer,
   * a Gate's answer, an outside send) shapes the pick in its own send. Outside one, it shapes the one
   * outstanding pick only while one Agent's state is active; while two Agents' states are active it
   * shapes none, whatever is outstanding: the event cannot say whose pick it is, and the other
   * Agent's pick keeps its default answer.
   */
  private answeringIn(
    machine: AnyActorRef,
    seat: AnswerSeat,
    runId: string,
    holds: Map<string, Hold>,
    childAgents: Record<string, ChildAgent>,
    event?: AnyEventObject,
  ): Sending | Hold | undefined {
    const seatedFor = (reg: Registration | undefined): boolean => {
      if (reg?.invoker !== machine) return false;
      if (seat === null) return true;
      const snapshot = machine.getSnapshot() as AnyMachineSnapshot;
      return reg.invokeId !== undefined && seatOf(snapshot, reg.invokeId) === seat;
    };
    const regOf = (hold: Hold): Registration | undefined =>
      this.holdRegs.get(hold) ?? this.table.lookup(agentAddress(hold.instanceId));
    const sending = this.sending && this.sending.reg.runId === runId ? this.sending : undefined;
    const open = [...holds.values()].filter((hold) => hold.answer === undefined && seatedFor(regOf(hold)));
    if (seat === null && event !== undefined) {
      const named = agentOfEvent(event, childAgents, machine, sending);
      if (named !== undefined) {
        const { agent } = named;
        const own = sending && sending.reg.sender?.id === agent ? sending : undefined;
        // That Agent's picks being answered: the one in its own send, and the ones outstanding at
        // its other invokes (one slot invoked by two states). The event names the invoke of the
        // pick that sent it or started its child, and only the pick at that invoke is shaped; none
        // when that pick is not being answered, and each other pick keeps its default answer.
        const held = open.filter((hold) => hold.agent === agent && hold.instanceId !== own?.reg.id);
        const picks = [...(own ? [own] : []), ...held];
        const at = (pick: Sending | Hold): string | undefined =>
          pick === own ? own.reg.invokeId : (pick as Hold).invokeId;
        const same = named.invoke === undefined ? picks : picks.filter((pick) => at(pick) === named.invoke);
        if (same.length !== 1) return undefined;
        const pick = same[0]!;
        if (pick === own) return seatedFor(own.reg) ? own : undefined;
        return pick;
      }
    }
    if (sending && seatedFor(sending.reg)) return sending;
    if (seat === null && activeAgentStates(machine.getSnapshot() as AnyMachineSnapshot) > 1) return undefined;
    return open.length === 1 ? open[0] : undefined;
  }

  /**
   * The Agent whose outstanding pick holds the child `childId` that `machine` just started, or
   * undefined: the child is invoked on a state strictly below that Agent's state, so by the Rest rule
   * it is that pick's work (ADR-0024). Below two such states (one Agent's state inside another's),
   * it is the work of the nearer one's pick. `snapshot` is `machine`'s snapshot after the step.
   */
  private outstandingAbove(
    machine: AnyActorRef,
    snapshot: AnyMachineSnapshot,
    childId: string,
    holds: Map<string, Hold>,
  ): ChildAgent | undefined {
    const node = seatOf(snapshot, childId);
    if (node === undefined) return undefined;
    const byState = new Map<unknown, ChildAgent>();
    for (const hold of holds.values()) {
      if (hold.answer !== undefined) continue;
      const reg = this.holdRegs.get(hold) ?? this.table.lookup(agentAddress(hold.instanceId));
      if (reg?.invoker !== machine || reg.invokeId === undefined) continue;
      const agentState = seatOf(snapshot, reg.invokeId);
      if (agentState !== undefined) byState.set(agentState, { agent: hold.agent, invoke: reg.invokeId });
    }
    // The nearest Agent's state above the child: with B's state inside A's, the child is B's work.
    for (let n = node.parent; n; n = n.parent) {
      const starter = byState.get(n);
      if (starter !== undefined) return starter;
    }
    return undefined;
  }

  /** Wake every long poll on a hold: it was answered, replaced, or the host is going away. */
  private closeHold(hold: Hold | undefined): void {
    if (hold === undefined) return;
    const waiters = this.holdWaiters.get(hold);
    this.holdWaiters.delete(hold);
    for (const wake of waiters ?? []) wake();
  }

  /** An outstanding pick's delivery: its run and hold, by Agent address and delivery id. */
  private holdAt(instanceId: string, deliveryId: string): { run: LiveRun; hold: Hold } | undefined {
    for (const run of this.runs.values()) {
      const hold = run.holds.get(instanceId);
      if (hold?.deliveryId === deliveryId) return { run, hold };
    }
    return undefined;
  }

  /** Is this delivery an outstanding pick of a run this host parked? Its poll is asked again. */
  parkedDelivery(instanceId: string, deliveryId: string): boolean {
    return this.parked.has(`${instanceId} ${deliveryId}`);
  }

  /** The pod and slot that may read a delivery's answer (ADR-0013, ADR-0076), or undefined for an
   * unknown one. */
  deliveryScope(instanceId: string, deliveryId: string): { sandbox?: string; slot?: string } | undefined {
    const found = this.holdAt(instanceId, deliveryId);
    return (
      found && {
        ...(found.hold.sandbox !== undefined ? { sandbox: found.hold.sandbox } : {}),
        ...(found.hold.slot !== undefined ? { slot: found.hold.slot } : {}),
      }
    );
  }

  /**
   * One long poll of an outstanding pick's answer (`GET /agents/:iid/deliveries/:id` — ADR-0013, ADR-0024):
   * the answer when the workflow is back at Rest in the Agent's state or has left it, else
   * `outstanding` after at most `waitMs`, and the Harness asks again. Undefined for a delivery this
   * host does not hold — a pick that was never outstanding, or a run that ended.
   *
   * `signal` is the poll's connection. A poll whose caller went away (a killed Harness) ends then,
   * `outstanding`, and never marks the answer read: no model read it, so the re-admission after
   * the restart must still carry it (ADR-0031).
   */
  async awaitDelivery(
    instanceId: string,
    deliveryId: string,
    waitMs = 25_000,
    signal?: AbortSignal,
  ): Promise<AgentDeliveryReceipt | undefined> {
    const found = this.holdAt(instanceId, deliveryId);
    if (!found) return undefined;
    const { run, hold } = found;
    this.settleHolds(run);
    if (hold.answer === undefined && !this.#stopping && !signal?.aborted) {
      await new Promise<void>((resolve) => {
        let waiters = this.holdWaiters.get(hold);
        if (!waiters) this.holdWaiters.set(hold, (waiters = new Set()));
        const timer = setTimeout(wake, waitMs);
        signal?.addEventListener("abort", wake, { once: true });
        function wake(): void {
          clearTimeout(timer);
          signal?.removeEventListener("abort", wake);
          waiters!.delete(wake);
          resolve();
        }
        waiters.add(wake);
      });
    }
    const base = { delivered: true as const, event: hold.pick, moved: true, deliveryId };
    if (hold.answer === undefined || signal?.aborted) {
      return { ...base, turnComplete: false, allowed: [], outstanding: true, since: hold.since };
    }
    hold.fetched = true;
    return {
      ...base,
      turnComplete: hold.answer.turnComplete,
      allowed: hold.answer.allowed,
      answered: true,
      ...(hold.answer.answer !== undefined ? { answer: hold.answer.answer } : {}),
      ...(hold.answer.stopped ? { stopped: true as const } : {}),
    };
  }

  /** A run's open gates as callers discover them (`GET /runs/:id` — ADR-0011). Settled/unknown
   * run → empty: a gate is a LIVE surface, it does not outlive its state. `opens`, when given, keeps
   * only the Gates whose name (their invoke id) it opens: the Gates that a Caller may answer
   * (ADR-0078). */
  gates(runId: string, opens?: (name: string) => boolean): GateView[] {
    return this.table
      .byRun(runId)
      .filter((reg) => reg.kind === "gate" && (opens === undefined || opens(gateNameOf(reg))))
      .map(gateViewOf);
  }

  /** The name of a run's open Gate (ADR-0078): its invoke id, the static name that the `answer`
   * scope names it by. Undefined when the run has no open Gate `gate`. */
  gateName(runId: string, gate: string): string | undefined {
    const reg = this.table.lookup(gateAddress(runId, gate));
    return reg?.kind === "gate" ? gateNameOf(reg) : undefined;
  }

  /**
   * The Gate inbox (`GET /gates`, ADR-0011): every open Gate of every live run that `opens` opens
   * (the Gates that the Caller may answer, by the run's Workflow and the Gate's name, ADR-0078),
   * of one Workflow when `workflow` names it, oldest first. Never the run's context.
   */
  gateInbox(opens: (workflow: string, name: string) => boolean, workflow?: string): GateInboxEntry[] {
    const out: GateInboxEntry[] = [];
    for (const run of this.runs.values()) {
      const runWorkflow = run.record.workflow;
      if (workflow !== undefined && runWorkflow !== workflow) continue;
      for (const reg of this.table.byRun(run.record.runId)) {
        // A Gate that hears only Hooks (a Pool's `source` Gate) takes no event from a Caller: it is no
        // entry of a person's inbox.
        if (reg.kind !== "gate" || reg.defs.size === 0 || !opens(runWorkflow, gateNameOf(reg))) continue;
        let openedAt = run.gatesOpenedAt.get(reg.id);
        if (openedAt === undefined) {
          openedAt = new Date(this.now()).toISOString();
          run.gatesOpenedAt.set(reg.id, openedAt);
        }
        const hooks = Object.entries(reg.hooked?.hooks ?? {})
          .filter(([, keys]) => Object.keys(keys).length > 0)
          .map(([kind]) => kind)
          .sort();
        const reads = reg.look?.effect();
        const waits = reads === undefined ? undefined : (run.functionWaits.get(reads) ?? run.effectWaits.get(reads));
        out.push({
          runId: run.record.runId,
          workflow: runWorkflow,
          ...gateViewOf(reg),
          openedAt,
          ...(hooks.length ? { hook: hooks } : {}),
          ...(reg.look
            ? {
                look: {
                  ...reg.look.view(),
                  ...(waits ? { waits: { message: waits.message, since: waits.since } } : {}),
                },
              }
            : {}),
        });
      }
    }
    // Oldest first; one time is ordered by run and Gate, so two reads give one order.
    return out.sort(
      (a, b) => a.openedAt.localeCompare(b.openedAt) || a.runId.localeCompare(b.runId) || a.gate.localeCompare(b.gate),
    );
  }

  /**
   * Deliver one external event to a run's open gate (`POST /runs/:id/gates/:gate/events`).
   * Validation and delivery are the table's — this run-scopes the address, and returns only when
   * the run TOOK the event (ADR-0013): one that would run another party's writing, or that no
   * writing would take with this payload, throws {@link NotTakenError} naming what the Gate takes
   * now, and nothing is delivered.
   *
   * `by` is the Caller that answers (ADR-0078). The event's Sender carries it, with the fields that
   * jr2 checked (ADR-0011), and the run records it as the answer's `answeredBy`.
   *
   * `opens`, when given, is the Caller's `answer` scope for the run's Workflow, by the Gate's name
   * (its invoke id). An open Gate that it does not open throws {@link GateRefused}, and the 404 lists
   * only the Gates that it opens. The check reads the registration that the delivery goes to, in the
   * same synchronous step, so a Gate that opens while the request is in flight is checked too.
   */
  sendToGate(
    runId: string,
    gate: string,
    event: { type?: unknown } & Record<string, unknown>,
    by?: CallerRecord,
    delivery?: string,
    opens?: (name: string) => boolean,
  ): void {
    const reg = this.table.lookup(gateAddress(runId, gate));
    if (reg?.kind === "gate" && opens !== undefined && !opens(gateNameOf(reg))) throw new GateRefused(gateNameOf(reg));
    const { type, ...payload } = event;
    if (typeof type !== "string" || !type) {
      throw new EventValidationError(`event body must carry a string "type" (one of the gate's accepted names)`);
    }
    const refused = (why: string): NotTakenError =>
      new NotTakenError(
        `gate "${gate}" is open, and the run does not take "${type}" now: ${why} — not delivered ` +
          `(takes now: ${reg ? acceptsNow(reg).join(", ") || "nothing" : "nothing"})`,
      );
    try {
      // Exact, with the validated payload: a send no writing would move on is refused, never
      // answered `{ ok: true }`. A bad payload or an unaccepted name falls through to the table,
      // which refuses it with its own words.
      const def = reg?.defs.get(type);
      const parsed = def && !(payload && SENDER_KEY in payload) ? def.input.safeParse(payload ?? {}) : undefined;
      const caller = by ? senderCallerOf(by) : undefined;
      const sender = reg?.sender && caller ? { ...reg.sender, ...caller } : reg?.sender;
      if (reg && parsed?.success && !wouldMove(reg.invoker, { type, ...parsed.data, [SENDER_KEY]: sender })) {
        throw refused("no writing of it would move the run with this payload");
      }
      this.table.deliver(gateAddress(runId, gate), type, payload, caller);
      // Taken: the run records who answered (ADR-0078), in the save that this transition schedules.
      const run = this.runs.get(runId);
      if (run && by) {
        run.answers.push({
          gate,
          type,
          at: new Date(this.now()).toISOString(),
          answeredBy: by,
          ...(delivery !== undefined ? { delivery } : {}),
        });
        if (run.answers.length > GATE_ANSWERS_KEPT) run.answers.splice(0, run.answers.length - GATE_ANSWERS_KEPT);
      }
    } catch (err) {
      if (err instanceof NotTakenError && err.writings.length) {
        throw refused(
          err.writings
            .map(
              (w) =>
                `it would run the writing on "${w.state}"${w.owners.length ? `, which is ${w.owners.map(senderText).join(" and ")}'s` : ""}`,
            )
            .join("; "),
        );
      }
      if (err instanceof UnknownAddressError) {
        const open = this.gates(runId, opens).map((g) => g.gate);
        throw new UnknownAddressError(
          `no open gate "${gate}" on run "${runId}"${open.length ? ` (open: ${open.join(", ")})` : ""}`,
        );
      }
      throw err;
    }
  }

  /**
   * A Hook's fan-in (ADR-0011): give one delivery to every open Gate, in every live run of a Workflow
   * that `may` names, whose handlers hear `kind` and `key`, and to nothing else. Each handler reads
   * `{ payload, meta, caller }` and gives one event of its Gate's `delivers`, or `undefined` (not a
   * target: `ignored`), or `relook()`: the Gate's look reads again (`relooked`). The event goes in as
   * `jr2 send` sends it, with the Hook as its Caller, and
   * the run records the answer with the delivery's id. A handler that throws, an event that is not
   * in `delivers`, and an event that the run does not take now are each a line in `refused` and a
   * `hook-refused` mark on that run's feed: the run goes on. A Gate that already took this delivery
   * (a pair in the run's answers) is passed over, so a restore never gives it twice.
   *
   * Synchronous, as a handler is: the registrations are read once, and a Gate that a delivery before
   * it in the same fan-in closed is passed over.
   */
  async deliverHook(d: {
    hook: string;
    kind: string;
    key: string;
    delivery: string;
    payload: unknown;
    caller: CallerRecord;
    may: (workflow: string) => boolean;
    /** A person reads the answer (ADR-0011): run the `reply` of each target. */
    person?: boolean;
  }): Promise<HookFanIn> {
    const out: HookFanIn = { delivered: [], refused: [], ignored: 0, sources: [] };
    const replies: HookReply[] = [];
    const targets: Array<{ run: LiveRun; reg: Registration; handler: AnyHandler }> = [];
    const sources: Array<{ run: LiveRun; reg: Registration }> = [];
    for (const run of this.runs.values()) {
      if (!d.may(run.record.workflow)) continue;
      for (const reg of this.table.byRun(run.record.runId)) {
        if (reg.kind !== "gate") continue;
        const handler = reg.hooked?.hooks[d.kind]?.[d.key];
        if (handler) targets.push({ run, reg, handler });
        if (reg.source?.hears(d.kind, d.key)) sources.push({ run, reg });
      }
    }
    for (const { run, reg, handler } of targets) {
      const runId = run.record.runId;
      // Closed by an earlier target of this fan-in, or the run ended.
      if (this.table.lookup(reg.address) !== reg || this.runs.get(runId) !== run) continue;
      if (run.answers.some((a) => a.delivery === d.delivery && a.gate === reg.id)) continue;
      // The Gate's `reply` runs after the run answers, from that Gate's own outcome (ADR-0011).
      const gateReply = d.person ? reg.hooked?.reply : undefined;
      const place = { target: "gate" as const, workflow: run.record.workflow, run: runId, gate: reg.id };
      const meta = reg.meta;
      const refuse = (reason: string, event?: string, given?: unknown): void => {
        out.refused.push({ run: runId, gate: reg.id, ...(event !== undefined ? { event } : {}), reason });
        if (gateReply) {
          const outcome = {
            state: "refused" as const,
            ...(given !== undefined ? { event: given } : {}),
            reason,
            run: runId,
          };
          replies.push(runReply(place, () => gateReply(outcome as never, { meta, caller: d.caller })));
        }
        this.feed(run, {
          kind: "hook-refused",
          hook: d.hook,
          delivery: d.delivery,
          gate: reg.id,
          ...(event !== undefined ? { event } : {}),
          reason,
        });
      };
      let event: unknown;
      try {
        event = handler({ payload: d.payload, meta: reg.meta, caller: d.caller });
      } catch (err) {
        refuse(`its handler threw: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (event === undefined) {
        out.ignored++;
        continue;
      }
      if (isRelook(event)) {
        const why = reg.look
          ? reg.look.relook()
          : "its handler gave relook(), and this Gate has no look that can read again";
        if (why !== undefined) refuse(why);
        else {
          (out.relooked ??= []).push({ run: runId, workflow: run.record.workflow, gate: reg.id });
          if (gateReply) {
            replies.push(
              runReply(place, () => gateReply({ state: "relooked", run: runId }, { meta, caller: d.caller })),
            );
          }
        }
        continue;
      }
      const type = (event as { type?: unknown } | null)?.type;
      if (typeof type !== "string" || !reg.hooked?.delivers.includes(type)) {
        refuse(
          `its handler gave ${typeof type === "string" ? `"${type}"` : "no event type"}, which is not in the Gate's ` +
            `delivers (${reg.hooked?.delivers.join(", ")})`,
          typeof type === "string" ? type : undefined,
        );
        continue;
      }
      try {
        this.sendToGate(runId, reg.id, event as { type: string } & Record<string, unknown>, d.caller, d.delivery);
      } catch (err) {
        refuse(err instanceof Error ? err.message : String(err), type, event);
        continue;
      }
      out.delivered.push({ run: runId, workflow: run.record.workflow, gate: reg.id, event: type });
      if (gateReply) {
        const outcome = { state: "delivered" as const, event, run: runId };
        replies.push(runReply(place, () => gateReply(outcome as never, { meta, caller: d.caller })));
      }
    }
    // The Sources (ADR-0017), after the Gates: each one's handler, its key check and its hold. A
    // held item is durable before the answer leaves, so the run is saved before the next line.
    // A hand-over can end a standing run while a Source awaits (its key lookup, or an earlier
    // Source's save): the bound, a publish or the age timer. The start and the end of a hand-over are
    // one synchronous step, so the delivery goes on to the new run's Source; with no live run, the
    // last step below answers `paused` or `waiting` (503), and the delivery claims nothing.
    const handedOn: string[] = [];
    for (const first of sources) {
      let { run, reg } = first;
      for (let hops = 0; ; hops++) {
        const runId = run.record.runId;
        if (this.table.lookup(reg.address) !== reg || this.runs.get(runId) !== run) {
          const next = this.standingSourceAfter(run, d.kind, d.key);
          if (!next) break;
          if (hops >= STANDING_HOPS) {
            handedOn.push(run.record.workflow); // the door answers 503, and the delivery claims nothing
            break;
          }
          ({ run, reg } = next);
          continue;
        }
        const seat = reg.source!;
        const { item, ...line } = await seat.hear({
          hook: d.hook,
          kind: d.kind,
          key: d.key,
          delivery: d.delivery,
          payload: d.payload,
          caller: d.caller,
        });
        // A skip from a run that ended while it was heard: ask the new run's Source.
        if (line.verdict === "skipped" && this.runs.get(runId) !== run && this.isStanding(run.record.workflow)) {
          continue;
        }
        out.sources.push({ pool: runId, workflow: run.record.workflow, source: reg.id, ...line });
        if (line.verdict === "held" && this.runs.get(runId) === run) await this.persist(run);
        if (d.person && seat.reply) {
          const place = { target: "source" as const, workflow: run.record.workflow, run: runId, gate: reg.id };
          const verdict = { ...line, ...(item !== undefined ? { item } : {}) };
          const said = runReply(place, () => seat.reply!(verdict, d.caller));
          replies.push(line.verdict === "skipped" ? { ...said, skipped: true } : said);
        }
        break;
      }
    }
    // A standing Pool with no live run (ADR-0017): a paused one says `paused` and holds nothing, so a
    // read Source finds the item at the resume; one in its back-off makes the door answer 503, so
    // the service sends the delivery again.
    const without = this.standingWithoutRun(d.kind, d.key, d.may);
    for (const p of without.paused) {
      out.sources.push({ pool: p.run, workflow: p.workflow, source: "source", verdict: "paused" });
    }
    const waiting = [...new Set([...without.waiting, ...handedOn])];
    if (waiting.length) out.waiting = waiting;
    if (d.person) out.replies = replies;
    return out;
  }

  /**
   * Observe a live run's feed (the `GET /runs/:id/events` SSE — ADR-0009): status deltas after every
   * transition, plus the author's `emit`s. Returns an unsubscribe fn. The current status is **replayed
   * immediately** on attach, so a freshly-attached watcher sees where the run is now (e.g. parked on an
   * approval) rather than waiting for the next transition. The final status is emitted on the terminal
   * transition right before the run is dropped from the registry. Attaching to an unknown/settled run
   * is a no-op — read its terminal status via {@link read} instead.
   */
  subscribe(runId: string, listener: (e: RunFeedEvent) => void): () => void {
    const run = this.runs.get(runId);
    if (!run) return () => {};
    run.listeners.add(listener);
    // The status the feed last carried, the SAME object for every attach, so http.ts renders the
    // replay once however many readers attach — a reconnect after a close is the common attach
    // (ADR-0022). A transition not yet persisted follows on the feed within the microtask.
    listener(run.latestStatus ?? { kind: "status", status: this.liveStatus(run) });
    return () => run.listeners.delete(listener);
  }

  /**
   * Hear once that a run is no longer live (ADR-0071): `listener` gets its last status — `done`,
   * `failed`, `error` or `cancelled` with its `output`, or the store's `lost` or `drifted` — and is
   * then dropped. Returns the detach. What an in-process `dispatch` with `wait` waits on.
   *
   * Keyed by the run id, not by the run's hosting, so the order of a restore does not matter: a
   * caller restored before its callee attaches to a run this process does not host yet, and hears
   * it when the restored callee settles, or when restore marks it lost or drifted. A run that has
   * settled already is answered at once, from {@link read}. `subscribe` is the feed, and unchanged:
   * it attaches only to a hosted run.
   */
  onSettled(runId: string, listener: (status: RunStatus) => void): () => void {
    let listeners = this.settleListeners.get(runId);
    if (!listeners) this.settleListeners.set(runId, (listeners = new Set()));
    // Its own entry, so one listener attached twice is heard twice and detached once each.
    const entry = (status: RunStatus): void => listener(status);
    listeners.add(entry);
    const attached = (): boolean => this.settleListeners.get(runId)?.has(entry) === true;
    const detach = (): void => {
      const now = this.settleListeners.get(runId);
      now?.delete(entry);
      if (now?.size === 0) this.settleListeners.delete(runId);
    };
    if (!this.runs.has(runId)) {
      // Not hosted: settled already, or a live row a restore has not reached. Only the first is
      // answered here; a settle heard in the meantime has detached the entry.
      this.read(runId).then(
        (status) => {
          if (!status || !attached() || !settledStatus(status.status)) return;
          detach();
          hear(entry, status);
        },
        () => {},
      );
    }
    return detach;
  }

  /** A hosted run's depth in a chain of dispatches (ADR-0071): 0 for a run nothing dispatched, and
   * undefined for a run this process does not host — not hosted is not a root run. */
  depthOf(runId: string): number | undefined {
    const run = this.runs.get(runId);
    return run && (run.record.dispatchedBy?.depth ?? 0);
  }

  /** Tell everything waiting on `runId` that it settled, once (ADR-0071). */
  private fireSettled(runId: string, status: RunStatus): void {
    const listeners = this.settleListeners.get(runId);
    if (!listeners) return;
    this.settleListeners.delete(runId);
    for (const listener of listeners) hear(listener, status);
  }

  /**
   * A run restore did not host settled: marked `lost` (its status is the row's identity and reason
   * alone: a lost run is not read back, though a row that was saved keeps its blob and its key) or
   * `drifted` (its snapshot is read back).
   * Only when something waits on it (ADR-0071).
   */
  private settledUnhosted(runId: string, status: "lost" | "drifted" | "error", reason: string, blob?: RunBlob): void {
    // No Lease runs for a run that a restore ended without hosting it, so its Sandboxes (kept, as a
    // drift keeps them) are marked here, and `jr2 workspace rm` can remove them (ADR-0021).
    this.sandbox?.releaseRun?.(runId).catch((err: unknown) => {
      console.error(
        orchestratorLine(
          "release-failed",
          ["run", runId],
          ["error", errorOf(err)],
          ["msg", "the run's Sandboxes were not marked as held by no run"],
        ),
      );
    });
    if (!this.settleListeners.has(runId)) return;
    const bare: RunStatus = {
      runId,
      workflow: blob?.workflow ?? "",
      instanceId: blob?.instanceId ?? "",
      startedAt: blob?.startedAt ?? "",
      ...(blob?.dispatchedBy ? { dispatchedBy: blob.dispatchedBy } : {}),
      ...(blob?.startedBy ? { startedBy: blob.startedBy } : {}),
      status,
      value: undefined,
      context: undefined,
      children: [],
      waiting: [],
      held: [],
      reason,
    };
    if (status === "lost") return this.fireSettled(runId, bare);
    this.read(runId).then(
      (read) => this.fireSettled(runId, read ?? bare),
      () => this.fireSettled(runId, bare),
    );
  }

  /** The binding's `dispatch.settled` (ADR-0071): {@link onSettled} as a promise that an abort —
   * the Effect's state exiting, its wait timing out — rejects and detaches. */
  private settledOf(runId: string, signal: AbortSignal): Promise<RunStatus> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      let detach = (): void => {};
      const onAbort = (): void => {
        detach();
        reject(signal.reason);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      detach = this.onSettled(runId, (status) => {
        signal.removeEventListener("abort", onAbort);
        resolve(status);
      });
    });
  }

  /**
   * Observe a whole WORKFLOW (the `GET /workflows/:name/events` SSE — ADR-0022): every run of it
   * appearing, moving, emitting and leaving, for as long as the caller stays attached.
   *
   * The current set is RETURNED rather than replayed through the listener, and the subscription is
   * registered in the same synchronous call. That is the whole point of the signature: split into
   * a list-then-subscribe pair, a run starting between the two calls appears in neither, and the
   * watcher is quietly wrong until something else happens to move it.
   *
   * Subscribing to a NAME, not to a registration — an unknown workflow attaches to an empty set
   * (a later registration may supply it, and the feed should just start working).
   */
  observeWorkflow(workflow: string, listener: WorkflowListener): { runs: RunStatus[]; unsubscribe: () => void } {
    let listeners = this.workflowListeners.get(workflow);
    if (!listeners) this.workflowListeners.set(workflow, (listeners = new Set()));
    listeners.add(listener);
    return {
      runs: this.list().filter((s) => s.workflow === workflow),
      unsubscribe: () => {
        listeners.delete(listener);
        // Drop the empty Set, but ONLY if the map still holds this one. A stale unsubscribe (called
        // twice, or after `close()`) would otherwise evict whatever Set replaced it under the same
        // name — silently orphaning a watcher that has nothing to do with this one.
        if (listeners.size === 0 && this.workflowListeners.get(workflow) === listeners) {
          this.workflowListeners.delete(workflow);
        }
      },
    };
  }

  /** How many observers a workflow's feed currently has. Exists so a test can prove that a client
   * going away actually DETACHES — a leak here is invisible until the process runs out of memory. */
  observerCount(workflow: string): number {
    return this.workflowListeners.get(workflow)?.size ?? 0;
  }

  /** Feed one workflow's observers. The projection to the wire happens in http.ts, not here. */
  private announce(workflow: string, event: WorkflowFeedEvent): void {
    for (const listener of this.workflowListeners.get(workflow) ?? []) listener(event);
  }

  /** A run's LIVE status — undefined once it settles and is dropped from the registry. Sync. */
  status(runId: string): RunStatus | undefined {
    const run = this.runs.get(runId);
    return run && this.liveStatus(run);
  }

  /** Can the function of this Effect still run (ADR-0090)? Its row is there before its first Function object, and it is
   * `intent` with no defect until the function has its outcome or its state exits. Undefined for a run that this host does
   * not hold. Sync. */
  functionRuns(runId: string, effect: string): boolean | undefined {
    const run = this.runs.get(runId);
    const row = run?.effects[effect];
    return run && row?.state === "intent" && !("defect" in row && row.defect !== undefined);
  }

  /**
   * Read a run's status, **reading through to the store** when it is no longer live (ADR-0009). A
   * completed run's final snapshot is persisted before `persist()` drops it from the registry, so a
   * terminal run reports its `done`/`error` status + final context here rather than 404-ing. Returns
   * undefined only for a genuinely unknown run (or one marked `lost` with no row saved before, so no
   * snapshot: `markLost` keeps a saved row's blob, whose key must keep answering, ADR-0071) — and a
   * swept one is unknown: a finished run's row lives for `runs.retain` (ADR-0065).
   */
  async read(runId: string): Promise<RunStatus | undefined> {
    const live = this.status(runId);
    if (live) return live;
    const stored = await this.store.load(runId);
    const blob = stored?.snapshot as RunBlob | null | undefined;
    if (!stored || !blob) return undefined;
    const snap = (blob.snapshot ?? {}) as { status?: string; value?: unknown; context?: unknown; output?: unknown };
    // The STORE row is the authority on the run's lifecycle, the snapshot on the Machine's: a
    // cancelled run's actor reports xstate's "stopped", which is mechanism, not an outcome
    // (ADR-0025). While the row still says "live", the Machine's own status is the answer.
    // A live row's snapshot is `active`: the save that ends a run writes its row's end too.
    const status =
      stored.status === "live" ? shownOfMachine(snap.status ?? "active", undefined) : shownOfRow(stored.status);
    return {
      runId,
      workflow: blob.workflow,
      instanceId: blob.instanceId,
      startedAt: blob.startedAt ?? stored.startedAt ?? "",
      ...titleOfRun(blob),
      ...(stored.status !== "live" && stored.updatedAt !== undefined ? { endedAt: stored.updatedAt } : {}),
      status,
      value: snap.value,
      context: snap.context,
      children: runChildren(snap), // the persisted `children` map — same tree, off the store
      waiting: status === "active" ? runWaiting(snap) : [],
      held: status === "active" ? heldOf(blob.holds ?? []) : [],
      fault: blob.fault,
      reason: stored.reason,
      ...(blob.assembly !== undefined ? { assembly: blob.assembly } : {}),
      ...boundFields(snap),
      ...(blob.dispatchedBy ? { dispatchedBy: blob.dispatchedBy } : {}),
      ...(blob.startedBy ? { startedBy: blob.startedBy } : {}),
      ...(blob.resumedBy ? { resumedBy: blob.resumedBy } : {}),
      ...(blob.cancelledBy ? { cancelledBy: blob.cancelledBy } : {}),
      ...(blob.handedOverTo ? { handedOverTo: blob.handedOverTo } : {}),
      ...(blob.answers?.length ? { answers: blob.answers } : {}),
      ...steeringOf(blob.notices?.steering ?? []),
      // The Machine's output once the row says the run is over (ADR-0071), never while it is live;
      // for a failed run, its Failure (ADR-0073).
      ...(stored.status !== "live" && blob.failure !== undefined ? { output: blob.failure } : {}),
      ...(stored.status !== "live" && blob.failure === undefined && snap.output !== undefined
        ? { output: snap.output }
        : {}),
      ...dispatchedField(blob.effects ?? {}),
      ...worktreesField(blob.effects ?? {}),
      ...functionsField(blob.effects ?? {}),
      ...effectsField(blob.effects ?? {}),
      // A blob written before the fields has none, and shows none.
      ...runView(blob.incidents, blob.workspaces),
      ...usageField(blob.usage),
    };
  }

  /**
   * The first Caller of a run's chain of starts (ADR-0078): its `startedBy` when that is a Caller,
   * else the first Caller of the run that dispatched it, and so on, live or stored. Undefined when
   * jr2 started the chain, or a run of it is no longer known. `jr2 status` walks the same chain.
   */
  async firstCaller(runId: string): Promise<CallerRecord | undefined> {
    const seen = new Set<string>();
    for (let id: string | undefined = runId; id !== undefined && !seen.has(id); ) {
      seen.add(id);
      const by: RunStarter | undefined = (await this.read(id))?.startedBy;
      if (by?.kind === "caller") {
        const { kind: _kind, ...caller } = by;
        return caller;
      }
      id = by?.kind === "run" ? by.run : undefined;
    }
    return undefined;
  }

  list(): RunStatus[] {
    return [...this.runs.keys()].map((id) => this.status(id)).filter((s): s is RunStatus => s !== undefined);
  }

  /**
   * One page of the run listing (`GET /runs`, ADR-0009): the live runs from the registry, the
   * store's `live` rows that the registry does not hold (`active`, waiting for restore), and the
   * ended runs from the store's listing columns, in one order, newest start first. `readable` is
   * the Workflows that the Caller may read (`"all"`, or the names of its grant, which also open
   * their Charts): a run of another Workflow is left out. The store is asked for one row past the
   * page, so `next` is known with no second query.
   */
  async history(query: RunListQuery, readable: "all" | readonly string[]): Promise<RunPage> {
    // The rule of every other read route (`callerMay`); the store's SQL is the same rule.
    const opens = (workflow: string): boolean => grantOpens(readable, workflow);
    const live = query.live
      ? this.list()
          .filter((s) => s.status === LIVE_STATUS && opens(s.workflow))
          .filter((s) => query.workflow === undefined || s.workflow === query.workflow)
          .filter((s) => query.since === undefined || s.startedAt >= query.since)
          .filter((s) => query.after === undefined || isAfter(s, query.after))
          .filter((s) => query.find === undefined || isFound(s, query.find))
          .map((s) => this.summaryOf(s))
          .filter((r) => !query.has?.includes("gates") || r.openGates > 0)
          .filter((r) => !query.has?.includes("incidents") || (r.incidents ?? 0) > 0)
      : [];
    // A Gate is open only in a run that the registry holds, so no row of the store has one.
    const stored = !query.has?.includes("gates");
    const filter = {
      ...(readable !== "all" ? { workflows: readable } : {}),
      ...(query.workflow !== undefined ? { workflow: query.workflow } : {}),
      ...(query.since !== undefined ? { since: query.since } : {}),
      ...(query.find !== undefined ? { find: query.find } : {}),
      ...(query.has?.includes("incidents") ? { incidents: true as const } : {}),
      ...(query.after !== undefined ? { after: query.after } : {}),
    };
    const summary = (row: EndedRow, ended: boolean): RunSummary => ({
      runId: row.runId,
      workflow: row.workflow,
      ...titleOfRun(row),
      status: ended ? shownOfRow(row.status) : LIVE_STATUS,
      ...(row.reason !== undefined ? { reason: row.reason } : ended ? {} : { reason: "waiting for restore" }),
      ...(row.startedBy !== undefined ? { startedBy: row.startedBy as RunStarter } : {}),
      startedAt: row.startedAt,
      ...(ended ? { endedAt: row.endedAt } : {}),
      ...(row.assembly !== undefined ? { assembly: row.assembly } : {}),
      openGates: 0,
      ...(row.dispatchedBy !== undefined ? { dispatchedBy: row.dispatchedBy as DispatchedBy } : {}),
      ...(row.cost !== undefined ? { cost: row.cost } : {}),
      ...(row.costComplete === false ? { costComplete: false as const } : {}),
      ...(row.incidents !== undefined ? { incidents: row.incidents } : {}),
    });
    // A `live` row that the registry does not hold: a restore deferred or failed (ADR-0069,
    // ADR-0030). Each hosted run takes at most one of the rows asked for, so asking for that many
    // more leaves a full page.
    const waiting =
      query.live && stored
        ? (await this.store.liveRows({ ...filter, limit: query.limit + 1 + this.runs.size }))
            .filter((row) => !this.runs.has(row.runId))
            .map((row) => summary(row, false))
        : [];
    const ended =
      query.ended && stored
        ? (await this.store.ended({ statuses: query.ended, ...filter, limit: query.limit + 1 })).map((row) =>
            summary(row, true),
          )
        : [];
    // A run is in one half: `persist()` writes the terminal row and drops the run from the registry
    // in one synchronous step. The live one wins all the same.
    const liveIds = new Set(live.map((r) => r.runId));
    const merged = [...live, ...[...waiting, ...ended].filter((r) => !liveIds.has(r.runId))].sort(newestFirst);
    const runs = merged.slice(0, query.limit);
    const last = runs.at(-1);
    return merged.length > query.limit && last ? { runs, next: encodeCursor(last) } : { runs };
  }

  /** A live run's summary (ADR-0009): its open Gates counted now, its Workspaces in `placing`. */
  private summaryOf(status: RunStatus): RunSummary {
    const incidents = incidentCount(this.runs.get(status.runId)?.incidents);
    const placing = placingOf(status.value, status.children);
    return {
      runId: status.runId,
      workflow: status.workflow,
      ...titleOfRun(status),
      status: status.status,
      ...(status.reason !== undefined
        ? { reason: status.reason }
        : status.fault !== undefined
          ? { reason: status.fault }
          : {}),
      ...(status.startedBy ? { startedBy: status.startedBy } : {}),
      startedAt: status.startedAt,
      ...(status.assembly !== undefined ? { assembly: status.assembly } : {}),
      openGates: this.gates(status.runId).length,
      ...(placing.length ? { placing } : {}),
      ...(status.dispatchedBy ? { dispatchedBy: status.dispatchedBy } : {}),
      ...usageCost(this.runs.get(status.runId)?.usage),
      ...(incidents > 0 ? { incidents } : {}),
    };
  }

  /**
   * Run ids sharing a prefix — the live registry unioned with the store — backing abbreviated run
   * ids in the CLI (ADR-0009). The live half is not belt-and-braces: `persist()` is scheduled on a
   * microtask, so a just-started run is in `runs` before it is anywhere in the store. The store
   * half is what makes a settled run abbreviate-able. A run past its first transition sits in both,
   * hence the `Set`.
   */
  async candidates(prefix: string, limit: number): Promise<string[]> {
    const live = [...this.runs.keys()].filter((id) => id.startsWith(prefix));
    const stored = await this.store.findIdsByPrefix(prefix, limit);
    return [...new Set([...live, ...stored])].sort().slice(0, limit);
  }

  /** The live runs of ONE workflow, projected for observers (the Console's run list). Scoped
   * server-side: an observer asks about a workflow it can already name, and gets back only runs of
   * it — never a listing of everything this orchestrator happens to be running. */
  observations(workflow: string): RunObservation[] {
    return this.list()
      .filter((s) => s.workflow === workflow)
      .map(observe);
  }

  /** The host is going away (`close()` has begun): its Turns are not over, and the Agents' surface
   * must not say they are (ADR-0026). */
  get stopping(): boolean {
    return this.#stopping;
  }

  /** The live rows of a prior process are not restored yet: a boot with no current Assembly
   * deferred their restore to the first publish (ADR-0069). Those Turns are not over, so the
   * Agents' surface must not say they are (ADR-0026). Set by `deferRestore`, cleared when a
   * `restore()` completes; a restore that throws as a whole leaves it set. */
  get restorePending(): boolean {
    return this.#restorePending;
  }

  /** Mark the restore deferred: until a `restore()` completes, `restorePending` is true. */
  deferRestore(): void {
    this.#restorePending = true;
  }

  /**
   * End every open feed because the host is going away — the shutdown counterpart to `subscribe`.
   *
   * A feed has no natural end: a run parked on a gate transitions for hours, and its watchers hold
   * an in-flight HTTP request the whole time. `server.close()` (instance.ts) waits for in-flight
   * requests, so without this a single attached `jr2 run` wedges shutdown indefinitely. `closed` is
   * the frame that lets those handlers exit. Runs themselves are untouched: this ends the
   * OBSERVATION, not the work — the snapshots are already durable, and `restore()` picks them up.
   */
  async close(): Promise<void> {
    // From here on the Orchestrator is going away, not its Turns: `/agents/*` answers 503, which a
    // Harness re-asks on ADR-0042's ladder, and never 404, which says a Turn is over (ADR-0026).
    this.#stopping = true;
    clearTimeout(this.liveSetTimer);
    this.titles?.close();
    // A run's timers stay armed (a run is untouched by a close), but none holds the process alive.
    for (const timer of this.timers) (timer as { unref?: () => void }).unref?.();
    // Every long poll answers `outstanding` now, so the server can close; the Harness asks again,
    // and a restarted Orchestrator answers it from the same hold (ADR-0024).
    for (const hold of [...this.holdWaiters.keys()]) this.closeHold(hold);
    for (const run of this.runs.values()) {
      for (const listener of run.listeners) listener({ kind: "closed" });
      run.listeners.clear();
    }
    for (const listeners of this.workflowListeners.values()) {
      for (const listener of listeners) listener({ kind: "closed" });
    }
    this.workflowListeners.clear();
    for (const hook of [...this.closeHooks]) hook();
    this.closeHooks.clear();
    // A close is on purpose: it is no boot that ended in a run (ADR-0007, the busy mark).
    try {
      this.store.clearBusyOf(this.bootId);
    } catch {
      // A store that is closed already holds no mark of this boot that a restore could count.
    }
  }

  private readonly closeHooks = new Set<() => void>();

  /** Run `fn` when `close()` begins, so a request that has no natural end (a follow of a kept
   * conversation) can end and the server can close. Returns the call that removes `fn`. */
  onClose(fn: () => void): () => void {
    if (this.#stopping) {
      fn();
      return () => {};
    }
    this.closeHooks.add(fn);
    return () => this.closeHooks.delete(fn);
  }

  /**
   * TEARDOWN: stop hosting a run in this process, leaving it RESTORABLE (ADR-0007/0025). The run
   * keeps its stored status "live", so the next `restore()` picks it up where it left off — which
   * is why this is ADR-0024's one exception: the Agents' submissions must stay alive for that
   * re-attach, and the actor cannot infer "the host did this", so the binding is told before the
   * stop.
   *
   * This is NOT the user's CANCEL — that is {@link cancel}, which ends the work. Nothing in a
   * deployed Orchestrator calls this today (process shutdown stops no actors: `instance.ts` ends
   * observation and nothing else); it is the teardown primitive, and the seam an orchestrator
   * restart is simulated through.
   */
  async stop(runId: string): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) return;
    run.binding.hostStopping = true;
    // A parked run's outstanding picks are not over (ADR-0024): their polls are answered `503` —
    // ask again — never `404`, which tells the Harness its Turn ended. The host that restores the
    // run answers them from the saved holds.
    for (const hold of run.holds.values()) {
      if (hold.answer !== undefined) continue;
      this.parked.add(`${hold.instanceId} ${hold.deliveryId}`);
      this.closeHold(hold);
    }
    // Say so BEFORE the actor stops, while there is still a status to read. A stopped run is not a
    // settled one — `persist()` never runs for it (the tracked-run guard drops the scheduled save,
    // keeping the stored status "live" for restore — see `spawn`), so nothing else on this path
    // would ever tell a watcher the run left. Without it the page shows it live forever.
    this.announceGone(run);
    run.actor.stop();
    this.untrack(run.record);
  }

  /**
   * CANCEL: the human's "abandon this run" (`jr2 send <run> --event CANCEL` — ADR-0025). It ends
   * the work rather than parking it: stopping the actor with no `hostStopping` flag ends every
   * live Agent invocation, and each one ends its Agent's turn remotely (ADR-0024). The run
   * is then persisted TERMINAL, so `restore()` leaves it alone and `read()` reports how it ended.
   *
   * Ending the turns and refusing to restore are one decision, not two: a cancelled run that came
   * back would re-attach to submissions that settled `aborted`, and `settle`'s rejection would
   * fault a run whose Agents were stopped on purpose.
   *
   * It then destroys every Sandbox the run owns, unless `keep` (`jr2 send <run> --event CANCEL
   * --keep`): kept, they end at the shutdown time that their last Lease set, and `jr2 workspace shell` reaches them until
   * then. A faulted run never comes through here, and keeps its Workspaces (ADR-0012).
   */
  async cancel(runId: string, opts: { keep?: boolean; by?: CallerRecord } = {}): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) return;
    // The Caller that cancelled it (ADR-0078), saved with the terminal snapshot below.
    if (opts.by) run.cancelledBy = opts.by;
    // Named BEFORE the stop, while the tree still says which Workspaces are live.
    const sandboxes = opts.keep ? [] : runSandboxes(run.actor);
    this.end(run, "cancelled");
    // The run is over, so nothing can use its Workspaces, and each holds its whole Size (ADR-0025).
    // An actor stop skips the wrapper's `teardown` state, so the host runs the same idempotent
    // delete here, after the stop, so no lease renews what was deleted. `keep` leaves them to their
    // shutdown time, for inspection.
    await this.destroySandboxes(runId, sandboxes, "cancel", run.binding);
  }

  /**
   * End a run `error` because a Machine of its tree dropped a mechanism event (ADR-0074): `fault`
   * says which. The actor stops as a cancel stops it, so each live Agent's Turn ends, and the run
   * is persisted terminal. Its Sandboxes stay as evidence, as a fault's do (ADR-0012): the Machine
   * did not choose this end. Once per run: a second dropped event in the same step adds nothing.
   */
  private faultUnrouted(runId: string, binding: RunBinding, fault: string): void {
    const run = this.runs.get(runId);
    if (!run || run.binding !== binding || run.fault !== undefined) return;
    run.fault = fault;
    this.end(run, "error");
  }

  /**
   * End a live run that the HOST ends, not its Machine: stop its actor, then save it with `status`.
   * The save comes AFTER the stop, so the snapshot is final; it feeds the last status, announces
   * `gone` and untracks, as for a run that ended on its own.
   *
   * The run is marked first, because the stop is not quiet. xstate gives the root the status
   * `stopped` before it stops the children, and each Agent invocation that stops ends its Turn in
   * the notice ledger, whose hook saves the run (ADR-0024, ADR-0062). That save would write and
   * feed `stopped`, and untrack the run before this end is said. While the mark is set, `persist`
   * writes nothing: the save below carries what the stop changed.
   */
  private end(run: LiveRun, status: EndedStatus): void {
    run.ending = status;
    run.actor.stop();
    this.persist(run, status);
  }

  /**
   * Delete the Sandboxes of a run that is over and stopped: a cancelled one (ADR-0025) and a failed
   * one (ADR-0073). After the stop, so no lease renews what was deleted. The delete is idempotent:
   * for a failed run, the Workspace a Failure went through deleted its own already, so this is a
   * backstop for the others. A delete that fails is agent-sandbox's at the shutdown time, as in `teardown` (ADR-0012
   * backstop): the run has already ended. `why` names that end in the log line of a delete that
   * fails. Before the read before the delete, each Sandbox waits for the reads of its swept
   * Submissions' Settlements that `binding` holds, as the Workspace's `teardown` does (ADR-0087).
   */
  private async destroySandboxes(
    runId: string,
    sandboxes: readonly string[],
    why: "cancel" | "stop" | "failed-run" | "ended-at-restore",
    binding?: RunBinding,
  ): Promise<void> {
    const port = this.sandbox;
    if (!port) return;
    await Promise.all(
      sandboxes.map(async (name) => {
        // The Usage of the last Turns in the Sandbox, before its Custodian goes (ADR-0087).
        if (binding) await sweptReadsDone(binding, name);
        // The figures and the kills that the pod holds, before it goes (ADR-0087).
        await this.readFinal(runId, name);
        const deleted = port.destroy(name).then(() => programsGoneWith(binding, name));
        await deleted.catch((err: unknown) => {
          console.error(
            orchestratorLine(
              "delete-failed",
              ["run", runId],
              ["workspace", name],
              ["after", why],
              ["error", errorOf(err)],
              ["msg", "agent-sandbox deletes the Sandbox at its shutdown time"],
            ),
          );
        });
      }),
    );
  }

  /**
   * The read before the delete of the Sandbox `name` of the run `runId` (ADR-0087): the last report
   * of its Harness, folded in as `final`, the kills that its pod keeps (the kills after the run's
   * last Settlement among them), and the last end of its container that the watch holds, each as an
   * Incident. Bounded at {@link FINAL_READ_MS}; a read that fails or takes longer gives what came.
   * Into the live run, or into the saved record of a run that ended (`store.amend`). It never
   * rejects. A faulted run keeps its Sandboxes (ADR-0012), so it is not read.
   */
  async readFinal(runId: string, name: string): Promise<void> {
    const port = this.sandbox as FinalReadPort | undefined;
    if (!port) return;
    try {
      // The watch's last end of the Sandbox's container, while the read runs.
      let seen: (HarnessRestarts & { sandboxUid?: string }) | undefined;
      const unwatch =
        typeof port.harnessRestarts === "function"
          ? port.harnessRestarts(name, (s) => {
              seen = s;
            })
          : undefined;
      let answer: FinalRead | undefined;
      try {
        answer = port.finalRead
          ? await boundedFinalRead(port, name)
          : await new Promise<undefined>((r) => setImmediate(() => r(undefined)));
      } finally {
        unwatch?.();
      }
      const uid = answer?.sandboxUid ?? seen?.sandboxUid ?? name;
      const where = { workspace: name, sandboxUid: uid };
      const found: Array<{ key: string; incident: Incident }> = [];
      for (const kill of answer?.kills ?? []) found.push(killIncident(uid, kill, name));
      const end = seen?.sandboxLastTerminated && containerEndIncident(uid, seen.sandboxLastTerminated, name);
      if (end) found.push(end);
      const report = answer?.report;
      if (!report && found.length === 0) return;
      await this.writeRecord(runId, (parts) => {
        let incidents = parts.incidents;
        const added: Incident[] = [];
        let filled = false;
        for (const { key, incident } of found) {
          const r = addIncident(incidents, key, incident);
          incidents = r.record;
          if (r.added) added.push(incident);
          filled ||= r.filled;
        }
        const workspaces = report ? foldReport(parts.workspaces, where, report, { final: true }) : parts.workspaces;
        // The refusals that this read adds, and the Sandbox's peak memory as a part of its limit.
        const count: RunTapEvent[] = report ? refusalEvents(refusalsAdded(parts.workspaces, where, report)) : [];
        // Once for each Sandbox: a final read again (a delete that a restore redoes) observes nothing.
        const wasFinal = parts.workspaces?.find((e) => sameSandbox(e, where))?.final === true;
        const ratio = report && !wasFinal ? peakRatio(workspaces?.find((e) => sameSandbox(e, where))) : undefined;
        if (ratio !== undefined) count.push({ type: "workspace-peak", ratio, labels: {} });
        return {
          parts: { ...parts, incidents, workspaces },
          added,
          changed: report !== undefined || added.length > 0 || filled,
          count,
        };
      });
    } catch (err) {
      console.error(
        orchestratorLine("final-read-failed", ["run", runId], ["workspace", name], ["error", errorOf(err)]),
      );
      this.tellSaveFailed("record", runId);
    }
  }

  /** The binding's `incident` (ADR-0087): kept when its key is new, and its line printed once. */
  private recordIncident(runId: string, key: string, incident: Incident): void {
    void this.writeRecord(runId, (parts) => {
      const r = addIncident(parts.incidents, key, incident);
      return {
        parts: { ...parts, incidents: r.record },
        added: r.added ? [incident] : [],
        changed: r.added || r.filled,
      };
    }).catch((err: unknown) => {
      console.error(
        orchestratorLine(
          "incident-record-failed",
          ["run", runId],
          ["incident", incident.kind],
          ["error", errorOf(err)],
        ),
      );
      this.tellSaveFailed("record", runId);
    });
  }

  /** The binding's `settled` (ADR-0087): a Settlement's report, folded into its Sandbox's figures. */
  private recordReport(
    runId: string,
    where: { workspace: string; sandboxUid?: string },
    report: WorkspaceReport,
  ): void {
    void this.writeRecord(runId, (parts) => ({
      parts: { ...parts, workspaces: foldReport(parts.workspaces, where, report) },
      added: [],
      changed: true,
      count: refusalEvents(refusalsAdded(parts.workspaces, where, report)),
    })).catch((err: unknown) => {
      console.error(
        orchestratorLine(
          "report-record-failed",
          ["run", runId],
          ["workspace", where.workspace],
          ["error", errorOf(err)],
        ),
      );
      this.tellSaveFailed("record", runId);
    });
  }

  /**
   * The binding's `used` (ADR-0087): the Usage of one Submission, counted once. A Submission whose
   * ledger entry has its mark adds nothing. Else a known `usage` adds to the rows, and an absent one
   * (or `"unknown"`) adds 1 to `unknown`. The mark goes on the entry under `key` only when that entry
   * is this Submission's: a later admission that replaced it is a Submission of its own. The read
   * leaves the open list in the same save.
   */
  private recordUsage(
    runId: string,
    key: string,
    admission: AgentAdmission,
    settlement: Settlement | "unknown",
    labels?: TurnLabels,
  ): boolean {
    const { submissionId } = admission;
    const id = `${runId} ${key} ${submissionId}`;
    this.#reading.delete(id);
    // Counted as not known already, as its open on a saved record found the list at its bound.
    if (this.#countedAtOpen.delete(id)) return false;
    void this.writeRecord(runId, (parts) => {
      const ledgered = parts.agents?.[key];
      const same = ledgered !== undefined && ledgered.submissionId === submissionId;
      const closed = closeRead(parts.usage, { key, submissionId });
      if (same && ledgered.usageCounted === submissionId) {
        // Counted already: only the read, if one is open, leaves the list.
        return { parts: { ...parts, usage: closed }, added: [], changed: isOpen(parts.usage, key, submissionId) };
      }
      const agent = admission.agent ?? (same ? ledgered.agent : undefined) ?? "";
      const model = admission.model ?? (same ? ledgered.model : undefined);
      if (settlement === "unknown") {
        return {
          parts: {
            ...parts,
            usage: countUnknown(closed),
            ...(same ? { entry: { key, admission: { ...ledgered, usageCounted: submissionId } } } : {}),
          },
          added: [],
          changed: true,
        };
      }
      const { record: usage, counted } = countSubmission(
        closed,
        { agent, ...(model !== undefined ? { model } : {}) },
        settlement.usage,
      );
      // The metrics count the Settlement and each part of its Usage under the labels of the
      // Agent's Turn (ADR-0087), once the write holds them. With no labels the Agent is `unknown`.
      const turn = { agent: labels?.agent ?? "" };
      const count: RunTapEvent[] = [
        {
          type: "settlement",
          labels: { ...turn, outcome: settlement.outcome, error: errorWord(settlement.error) },
        },
        ...counted.map(
          ({ model: part, ...u }): RunTapEvent => ({
            type: "usage",
            ...u,
            labels: { ...turn, model: this.modelLabel(part) },
          }),
        ),
      ];
      return {
        parts: {
          ...parts,
          usage,
          ...(same ? { entry: { key, admission: { ...ledgered, usageCounted: submissionId } } } : {}),
        },
        added: [],
        changed: true,
        count,
      };
    }).catch((err: unknown) => {
      console.error(orchestratorLine("usage-record-failed", ["run", runId], ["error", errorOf(err)]));
      this.tellSaveFailed("record", runId);
    });
    return true;
  }

  /**
   * The binding's `openUsageRead` (ADR-0087): the read goes on the open list of a live run, saved
   * at once unless its Machine ended, or, for a run that ended before the Agent stopped, on the
   * list of its saved blob (`store.amend`). `unknown` when it counts as not known at once: the list
   * of a live run is at its bound (the ledger entry then gets its mark). `held`, with no count, when
   * a read of this process holds the same Submission open already: that read counts it.
   */
  private openUsageRead(runId: string, key: string, submissionId: string): UsageReadOpen {
    const id = `${runId} ${key} ${submissionId}`;
    if (this.#reading.has(id)) return "held";
    const run = this.runs.get(runId);
    if (run) {
      const before = run.usage;
      const r = openRead(run.usage, { key, submissionId });
      run.usage = r.record;
      this.tellUnknown(runId, run.label, before, r.record);
      if (r.opened) this.#reading.add(id);
      else markCounted(run.agents, key, submissionId);
      // A run whose Machine ended saves at its end, after the stop of each of its Agents: a save
      // here would be that end, and the read of the next Agent's stop would find no run.
      if (machineActive(run)) void this.persist(run);
      return r.opened ? "opened" : "unknown";
    }
    // A run that ended before this Agent stopped (its terminal save came first: a Failure, a
    // defect, an end with two Agents in their Turns): the read opens on its saved record, and its
    // count arrives there (`store.amend`). Past the bound, it counts as not known in that write,
    // and the read's own count is then dropped (`used` is false).
    this.#reading.add(id);
    void this.writeRecord(runId, (parts) => {
      const r = openRead(parts.usage, { key, submissionId });
      const entry = r.opened ? undefined : countedEntry(parts.agents, key, submissionId);
      return {
        parts: { ...parts, usage: r.record, ...(entry ? { entry } : {}) },
        added: [],
        changed: true,
        // The read's own count is dropped only once the write holds its count as not known.
        ...(r.opened ? {} : { held: () => this.#countedAtOpen.add(id) }),
      };
    }).catch((err: unknown) => {
      console.error(orchestratorLine("usage-record-failed", ["run", runId], ["error", errorOf(err)]));
      this.tellSaveFailed("record", runId);
    });
    return "opened";
  }

  /** A run's saved Usage as a restore takes it (ADR-0087): each read on its open list counts as
   * not known, as no reader holds it, except a read that an Agent actor of this process still
   * holds (a restore after a publish), which stays open and counts when it ends. */
  private restoredUsage(runId: string, record: UsageRecord | undefined): UsageRecord | undefined {
    const now = readUsage(record);
    const held = (now?.open ?? []).filter((o) => this.#reading.has(`${runId} ${o.key} ${o.submissionId}`));
    if (now === undefined || held.length === 0) return restoreOpen(now);
    const cut = restoreOpen({ ...now, open: now.open!.filter((o) => !held.includes(o)) })!;
    return { ...cut, open: held };
  }

  /**
   * The blob of a run that a restore ends with no re-attach (lost, drifted), or undefined when its
   * Usage does not change (ADR-0087). No reader holds a read that was open at the last save
   * (`restoredUsage`), and no read comes of a Turn that was in flight at the stop: the last
   * admission of each ledger entry that is not counted and not on the open list. Each counts as
   * not known, and each such entry gets its mark, so no later read counts it again.
   */
  private unattached(runId: string, blob: RunBlob): RunBlob | undefined {
    const open = readUsage(blob.usage)?.open ?? [];
    let usage = this.restoredUsage(runId, blob.usage);
    let changed = !isOpenSame(blob.usage, usage);
    const agents = { ...(blob.agents ?? {}) };
    for (const [key, entry] of Object.entries(agents)) {
      if (entry.usageCounted === entry.submissionId) continue;
      if (open.some((o) => o.key === key && o.submissionId === entry.submissionId)) continue;
      usage = countUnknown(usage);
      agents[key] = { ...entry, usageCounted: entry.submissionId };
      changed = true;
    }
    return changed ? { ...blob, ...(usage ? { usage } : {}), agents } : undefined;
  }

  /** Tell the tap of the Submissions that a restore counted as not known in a run that it marked
   * lost or drifted (`unattached`, `cut`), once the mark holds (ADR-0087). */
  private tellUnattached(runId: string, blob: RunBlob, cut: RunBlob | undefined): void {
    if (cut) {
      this.tellUnknown(
        runId,
        this.labelOf(blob.workflow),
        blob.usage,
        cut.usage,
        this.standingOf(runId, blob.workflow),
      );
    }
  }

  /** The binding's `closeUsageRead` (ADR-0087): the read leaves the open list, with no count. False
   * when the record counted the Submission as not known at the open of the read. */
  private closeUsageRead(runId: string, key: string, submissionId: string): boolean {
    const id = `${runId} ${key} ${submissionId}`;
    this.#reading.delete(id);
    if (this.#countedAtOpen.delete(id)) return false;
    void this.writeRecord(runId, (parts) => {
      const usage = closeRead(parts.usage, { key, submissionId });
      return { parts: { ...parts, usage }, added: [], changed: isOpen(parts.usage, key, submissionId) };
    }).catch((err: unknown) => {
      console.error(orchestratorLine("usage-record-failed", ["run", runId], ["error", errorOf(err)]));
      this.tellSaveFailed("record", runId);
    });
    return true;
  }

  /**
   * Change a run's Incidents, figures, Usage and one entry of its admission ledger (ADR-0087): in
   * its live run, saved at once, or, for a run that this process does not host, in its saved blob
   * (`store.amend`). So each change is one save. The line of each Incident that `change` added
   * prints after the record holds it, and the tap is told what it counted then (`tellRecord`): on
   * a live run after the change, on a saved blob after the amend holds. A run with no saved blob
   * gets nothing.
   */
  private async writeRecord(runId: string, change: (parts: RecordParts) => RecordChange): Promise<void> {
    const run = this.runs.get(runId);
    if (run) {
      const before: RecordParts = {
        incidents: run.incidents,
        workspaces: run.workspaces,
        usage: run.usage,
        agents: run.agents,
      };
      const out = change(before);
      if (!out.changed) return;
      // A part that the change leaves out stays as it is, as in the saved blob below: no change
      // removes a part.
      if (out.parts.incidents) run.incidents = out.parts.incidents;
      if (out.parts.workspaces) run.workspaces = out.parts.workspaces;
      if (out.parts.usage) run.usage = out.parts.usage;
      // The ledger is the binding's own object: the entry is written into it.
      if (out.parts.entry) run.agents[out.parts.entry.key] = out.parts.entry.admission;
      // A run that the host ends or parks writes nothing here, nor does one whose Machine ended:
      // its own save carries this, after the stop of each of its Agents.
      if (machineActive(run)) void this.persist(run);
      for (const incident of out.added) printIncident(incident, { runId, workflow: run.record.workflow });
      this.tellRecord(runId, run.label, before, out);
      out.held?.();
      return;
    }
    let done: { before: RecordParts; out: RecordChange; workflow: string } | undefined;
    const wrote = await this.store.amend(runId, (snapshot) => {
      done = undefined;
      const blob = snapshot as RunBlob | null;
      if (!blob || typeof blob !== "object") return undefined;
      const before: RecordParts = {
        incidents: blob.incidents,
        workspaces: blob.workspaces,
        usage: blob.usage,
        agents: blob.agents ?? {},
      };
      const out = change(before);
      if (!out.changed) return undefined;
      done = { before, out, workflow: blob.workflow };
      const entry = out.parts.entry;
      return {
        ...blob,
        ...(out.parts.incidents ? { incidents: out.parts.incidents } : {}),
        ...(out.parts.workspaces ? { workspaces: out.parts.workspaces } : {}),
        ...(out.parts.usage ? { usage: out.parts.usage } : {}),
        ...(entry ? { agents: { ...blob.agents, [entry.key]: entry.admission } } : {}),
      };
    });
    // Counted only when the write holds (ADR-0087): an amend that rolls back counts nothing.
    if (!wrote || !done) return;
    const { before, out, workflow } = done;
    for (const incident of out.added) printIncident(incident, { runId, workflow });
    const label = this.labelOf(workflow);
    const standing = this.standingOf(runId, workflow);
    this.tellRecord(runId, label, before, out, standing);
    // The Usage of a run that ended changed (a read of a stopped Agent opened, counted or closed):
    // its root span waits for it (ADR-0087).
    const usage = out.parts.usage;
    if (usage !== undefined && JSON.stringify(usage) !== JSON.stringify(before.usage)) {
      this.tell(
        runId,
        label,
        { type: "run-usage", at: this.now(), usage: recordUsageOf(usage), openReads: openReadsOf(usage), labels: {} },
        standing,
      );
    }
    out.held?.();
  }

  /** Tell the tap what a change of the run's record that the write holds counted (ADR-0087): the
   * change's own facts, each Incident that it added, and the Submissions that it counted as not
   * known. */
  private tellRecord(
    runId: string,
    workflow: string,
    before: RecordParts,
    out: RecordChange,
    standing = this.standingOf(runId),
  ): void {
    for (const event of out.count ?? []) this.tell(runId, workflow, event, standing);
    for (const incident of out.added) this.tell(runId, workflow, this.incidentEvent(runId, incident), standing);
    if (out.parts.usage) this.tellUnknown(runId, workflow, before.usage, out.parts.usage, standing);
  }

  /**
   * A Machine of the run stopped this actor (ADR-0012). When it is a Workspace past `placing`, its
   * Sandbox goes: a parent that left the Workspace's state (an `after`, an event), a Machine that a
   * Failure ended (ADR-0073), or the run's Machine that reached its end. xstate's stop skips the
   * wrapper's `teardown`, so the host deletes, as it does for a cancel. A Workspace in `placing`
   * deletes its own (ADR-0064).
   *
   * Not every stop is the Machine's. A stop by the host is not: a park for a restart
   * (`hostStopping`, ADR-0025), whose restored run needs each Sandbox; a cancel, which deletes the
   * Sandboxes itself or, with `keep`, keeps them; a fault, whose Sandboxes stay as evidence; a
   * failed run, which deletes its own. Each of these marks the run before its stop. A process
   * shutdown stops no actor. The root's stop is always the host's.
   */
  private workspaceStopped(runId: string, binding: RunBinding, ref: AnyActorRef): void {
    const run = this.runs.get(runId);
    if (!run || run.binding !== binding || binding.hostStopping) return;
    if (run.ending !== undefined || run.fault !== undefined || run.failure !== undefined) return;
    const logic = (ref as AnyActorRef & { logic?: unknown }).logic;
    if (ref._parent === undefined || logic == null || !composesSandbox(logic as AnyStateMachine)) return;
    const snap = ref.getSnapshot() as { value?: unknown; context?: { sandbox?: unknown } };
    if (snap.value === "placing" || typeof snap.context?.sandbox !== "string") return;
    this.deleteStopped(runId, snap.context.sandbox, { binding });
  }

  /**
   * Delete the Sandbox of a stopped Workspace (ADR-0012), with a record in the store from before
   * the delete leaves to after it is done, so a restore redoes one that a crash cut short, whatever
   * the run's status. The record is written at once, unsent. After the step that stopped the
   * Workspace — and after `after`, the write in flight of a Workspace stopped in `placing` — a name
   * that a live Workspace of the run (`binding`) holds then is not deleted: a parent that enters the
   * state again, or invokes the same Machine again, gives its new Workspace the same path, and so
   * the same name, and that Workspace takes the Sandbox over (ADR-0064, ADR-0073). Otherwise the
   * record is marked sent, and the delete leaves.
   *
   * `sent`: a restore redoes a delete that was sent, with no held check. A Workspace that placed
   * the name after it was sent is in `placing`, waiting for it, so it holds the name and must not
   * stop the delete. Each delete is in `deletes` until it is done, and a Workspace that places the
   * name waits for it (`sandboxDeleting`). One of the same name that is not done goes first. A
   * delete that fails is agent-sandbox's at the shutdown time. The promise never rejects.
   */
  private deleteStopped(
    runId: string,
    name: string,
    opts: { binding?: RunBinding; after?: Promise<unknown>; sent?: boolean } = {},
  ): void {
    const key = deleteKey(runId, name);
    this.recordDelete(runId, name, opts.sent === true);
    const before = this.deletes.get(key) ?? Promise.resolve();
    const done = before
      .then(async () => {
        await opts.after?.catch(() => {});
        await new Promise<void>((r) => queueMicrotask(r));
        if (opts.sent !== true && opts.binding?.heldSandboxes?.().has(name)) return;
        this.recordDelete(runId, name, true);
        await this.destroySandboxes(runId, [name], "stop", opts.binding);
      })
      .catch((err: unknown) => {
        console.error(
          orchestratorLine(
            "delete-failed",
            ["run", runId],
            ["workspace", name],
            ["after", "stop"],
            ["error", errorOf(err)],
          ),
        );
      })
      .finally(() => {
        if (this.deletes.get(key) !== done) return; // a later delete of the name keeps the record
        this.deletes.delete(key);
        try {
          this.store.dropSandboxDelete(runId, name);
        } catch (err) {
          console.error(
            orchestratorLine(
              "delete-record-failed",
              ["run", runId],
              ["workspace", name],
              ["step", "remove"],
              ["error", String(err)],
            ),
          );
        }
      });
    this.deletes.set(key, done);
  }

  /** Write the store's record of a Sandbox delete; a failed write costs the redo, never the run. */
  private recordDelete(runId: string, name: string, sent: boolean): void {
    try {
      this.store.recordSandboxDelete(runId, name, sent);
    } catch (err) {
      console.error(
        orchestratorLine(
          "delete-record-failed",
          ["run", runId],
          ["workspace", name],
          ["step", "write"],
          ["error", String(err)],
        ),
      );
    }
  }

  /** Feed a run's final word to both granularities: where it ended, then that it is gone. */
  private announceGone(run: LiveRun, status: RunStatus = this.liveStatus(run)): void {
    this.announce(run.record.workflow, { kind: "status", status });
    this.announce(run.record.workflow, { kind: "gone", runId: run.record.runId });
  }

  // --- standing Pools (ADR-0017) ---

  /** The heads of the standing Workflows, by Workflow. */
  private get heads(): Map<string, StandingHead> {
    if (!this.#heads) this.#heads = new Map(this.store.standingHeads().map((h) => [h.workflow, h]));
    return this.#heads;
  }

  private writeHead(head: StandingHead): void {
    this.heads.set(head.workflow, head);
    this.store.writeStanding(head);
  }

  /** Is `workflow` a standing Workflow of the registry: its Machine a standing Pool (ADR-0017)? */
  isStanding(workflow: string): boolean {
    return standingPoolOf(this.workflowDefs.get(workflow)?.machine) !== undefined;
  }

  /** The hosted runs of `workflow`, oldest first. */
  private hostedOf(workflow: string): LiveRun[] {
    return [...this.runs.values()].filter((r) => r.record.workflow === workflow);
  }

  /** The live standing run of `workflow`: the head when this process hosts it, else the newest
   * hosted run. */
  private standingRun(workflow: string): LiveRun | undefined {
    const hosted = this.hostedOf(workflow);
    const head = this.heads.get(workflow);
    return hosted.find((r) => r.record.runId === head?.run) ?? hosted.at(-1);
  }

  private clearStandingTimer(workflow: string): void {
    const timer = this.standingTimers.get(workflow);
    if (timer !== undefined) clearTimeout(timer);
    this.standingTimers.delete(workflow);
  }

  private setStandingTimer(workflow: string, ms: number, fn: () => void): void {
    this.clearStandingTimer(workflow);
    const timer = setTimeout(
      () => {
        this.standingTimers.delete(workflow);
        if (!this.#stopping) fn();
      },
      Math.max(0, ms),
    );
    // A day's bound never holds the process: the next boot arms it again from the head's `since`.
    (timer as { unref?: () => void }).unref?.();
    this.standingTimers.set(workflow, timer);
  }

  /** Arm the age bound of a standing Workflow's live run: at `since` + the bound, hand it over. */
  private armAge(workflow: string, run: LiveRun): void {
    const since = Date.parse(this.heads.get(workflow)?.since ?? "") || this.now();
    this.setStandingTimer(workflow, since + this.standingOpts.ageMs - this.now(), () => {
      if (this.runs.get(run.record.runId) === run && this.heads.get(workflow)?.run === run.record.runId) {
        this.handOverLive(run, "hand-over");
      }
    });
  }

  /**
   * Keep one live run of each standing Workflow under the current registry (ADR-0017). At boot,
   * after the restore, and at each publish, after the swap. A live run of an older Assembly (or of
   * another Machine) is handed over. A run that ended `error`, `drifted` or `lost` is handed over
   * from its blob. A paused Workflow gets no run, and nor does one in its back-off. A Workflow with
   * no head gets its first run, which records `why`.
   */
  async keepStanding(why: "boot" | "publish"): Promise<void> {
    for (const [workflow, def] of [...this.workflowDefs]) {
      if (!standingPoolOf(def.machine)) continue;
      try {
        await this.keepOne(workflow, def, why);
      } catch (err) {
        // One standing Workflow that cannot start is one Workflow, not the boot (ADR-0030).
        console.error(orchestratorLine("standing-start-failed", ["workflow", workflow], ["error", errorOf(err)]));
      }
    }
  }

  private async keepOne(workflow: string, def: WorkflowDef, why: "boot" | "publish"): Promise<void> {
    const head = this.heads.get(workflow);
    const live = this.standingRun(workflow);
    if (live) {
      if (head?.run !== live.record.runId) {
        this.writeHead({ workflow, run: live.record.runId, since: new Date(this.now()).toISOString(), streak: 0 });
      }
      // A hand-over at every publish: the Assembly is one hash, and a handler has no stamp of its own.
      if (live.def.assembly !== def.assembly || live.def.machine !== def.machine) {
        this.handOverLive(live, "hand-over");
      } else {
        this.armAge(workflow, live);
      }
      return;
    }
    if (head?.paused) return;
    if (this.standingTimers.has(workflow)) return; // in its back-off
    if (head) {
      if (this.unhosted.has(head.run)) return; // restore left it live to try again
      const stored = await this.store.load(head.run);
      const blob = stored?.snapshot as RunBlob | null | undefined;
      // A live row that this process does not host is not ended: never a second run beside it.
      if (stored?.status === "live") return;
      if (stored && blob) {
        if (stored.status === "cancelled") {
          this.writeHead({ ...head, paused: "cancel" });
          return;
        }
        this.handOverFrom(workflow, blob.snapshot, "hand-over", { streak: head.streak });
        return;
      }
    }
    this.startStanding(workflow, why, {});
  }

  /** Start a standing run with what a hand-over carries, and make it the head. */
  private startStanding(
    workflow: string,
    why: "boot" | "publish" | "hand-over" | "resume",
    opts: { context?: unknown; dropHeld?: boolean; resumedBy?: CallerRecord; streak?: number },
  ): { runId: string; instanceId: string } {
    this.clearStandingTimer(workflow);
    const carry = standingCarryOf(opts.context, { dropHeld: opts.dropHeld === true });
    const ids = this.startNow(workflow, { [HAND_OVER]: carry }, undefined, { kind: "jr2", why }, opts.resumedBy);
    this.writeHead({
      workflow,
      run: ids.runId,
      since: new Date(this.now()).toISOString(),
      streak: opts.streak ?? 0,
    });
    const run = this.runs.get(ids.runId);
    if (run) this.armAge(workflow, run);
    return ids;
  }

  /**
   * Hand a live standing run over (ADR-0017): start the new run with its held items and active keys,
   * and end it `done` with `handedOverTo`, in one synchronous step, so no delivery and no settle
   * falls between the two runs.
   */
  private handOverLive(run: LiveRun, why: "hand-over"): void {
    const workflow = run.record.workflow;
    const ids = this.startStanding(workflow, why, { context: run.actor.getSnapshot().context });
    run.handedOverTo = ids.runId;
    this.end(run, "done");
  }

  /** Hand over from a run that is no longer live, by its saved context: `error`, `drifted`, `lost`,
   * or a paused run that a Caller resumes. */
  private handOverFrom(
    workflow: string,
    snapshot: unknown,
    why: "hand-over" | "resume",
    opts: { dropHeld?: boolean; resumedBy?: CallerRecord; streak?: number },
  ): { runId: string; instanceId: string } {
    const context = (snapshot as { context?: unknown } | null | undefined)?.context;
    return this.startStanding(workflow, why, { ...opts, context });
  }

  /**
   * What the end of a standing run means (ADR-0017), from `persist`: a cancel pauses the Workflow;
   * an `error` or a `failed` (ADR-0073) hands it over after the back-off, and so does a run that
   * took its bound with no run started. One rule for each of these ends: a run in which an item that
   * it took itself (not a carried key) started a run starts the count again, and any other run
   * counts. After 3 hand-overs from counted runs in a row, the next counted run pauses it. A
   * hand-over's own end, and a run that is not the head, mean nothing more.
   */
  private standingEnded(run: LiveRun, status: EndedStatus): void {
    const workflow = run.record.workflow;
    const head = this.heads.get(workflow);
    if (head?.run !== run.record.runId || run.handedOverTo !== undefined) return;
    this.clearStandingTimer(workflow);
    if (status === "cancelled") {
      this.writeHead({ ...head, paused: "cancel" });
      return;
    }
    const atBound = run.boundWithNoRun === true;
    if (!atBound && status !== "error" && status !== "failed") return;
    // One rule for each end that counts: only a run in which an item that it took itself (not a
    // carried key) started a run starts the count again. Any other run is part of a poison loop.
    const streak = atBound || !tookOf(run).started ? head.streak + 1 : 0;
    if (streak > STANDING_ERRORS_PAUSE) {
      this.writeHead({ ...head, streak, paused: atBound ? "bound" : "errors" });
      console.error(
        orchestratorLine(
          "standing-pause",
          ["run", run.record.runId],
          ["workflow", workflow],
          ["reason", atBound ? "bound" : "errors"],
          ["streak", streak],
          ["hand_overs", STANDING_ERRORS_PAUSE],
          atBound ? ["dispatches", this.standingOpts.dispatches] : ["status", status],
          [
            "msg",
            `in ${streak} runs in a row, no item that the run took started a run; the last one ` +
              (atBound ? `took its bound of ${this.standingOpts.dispatches} items` : `ended ${status}`) +
              `; \`jr2 run ${workflow}\` resumes it (ADR-0017)`,
          ],
        ),
      );
      return;
    }
    this.writeHead({ ...head, streak });
    const context = run.actor.getSnapshot().context;
    this.setStandingTimer(workflow, this.standingOpts.backoffMs(Math.max(1, streak)), () => {
      if (this.heads.get(workflow)?.run !== run.record.runId || this.hostedOf(workflow).length > 0) return;
      if (!this.isStanding(workflow)) return;
      try {
        this.startStanding(workflow, "hand-over", { context, streak });
      } catch (err) {
        console.error(
          orchestratorLine(
            "hand-over-failed",
            ["run", run.record.runId],
            ["workflow", workflow],
            ["after", atBound ? "bound" : status],
            ["error", errorOf(err)],
          ),
        );
      }
    });
  }

  /**
   * A live standing run that took its bound of items, each one a dispatch, is handed over after the
   * save that counted the last one (ADR-0017). When none of the items it took itself started a run
   * (a carried key's run does not count: it was started before), the
   * run ends `done` and the hand-over waits out the back-off, as after `error`: an item that ends
   * with no run is known only in its run's life, so a backlog of such items fills the bound again
   * in each new run, and a hand-over at once would loop with no pause and no end. While no item has
   * an answer yet (each one in flight), jr2 waits: the save of the first answer asks again.
   */
  private checkBound(run: LiveRun): void {
    const workflow = run.record.workflow;
    if (this.heads.get(workflow)?.run !== run.record.runId) return;
    // The items it took, not the keys a hand-over carried: each carried key is sent again, so a
    // count of its ledger's rows would hand a run with `cap` at the bound over again at once.
    if (standingTaken(run.actor.getSnapshot().context) < this.standingOpts.dispatches) return;
    const took = tookOf(run);
    if (!took.started && took.answered === 0) return;
    queueMicrotask(() => {
      if (this.runs.get(run.record.runId) !== run || this.heads.get(workflow)?.run !== run.record.runId) return;
      if (!this.isStanding(workflow)) return;
      if (tookOf(run).started) {
        this.handOverLive(run, "hand-over");
        return;
      }
      run.boundWithNoRun = true;
      this.end(run, "done");
    });
  }

  /**
   * Resume a paused standing Workflow (ADR-0017): a hand-over from the run that the pause ended,
   * with its held items (none with `dropHeld`) and its active keys. The new run records the Caller
   * as `resumedBy`. Throws {@link StandingRefused} when the Workflow is live, or not paused.
   */
  async resumeStanding(
    workflow: string,
    by: CallerRecord,
    opts: { dropHeld?: boolean } = {},
  ): Promise<{ runId: string; instanceId: string }> {
    if (!this.isStanding(workflow)) throw new StandingRefused(`"${workflow}" is not a standing Workflow`);
    const live = this.standingRun(workflow);
    if (live) {
      throw new StandingRefused(
        `"${workflow}" is a standing Workflow, and its run ${live.record.runId} is live: jr2 keeps its run, and ` +
          "`jr2 run` only resumes a paused one (ADR-0017)",
      );
    }
    const head = this.heads.get(workflow);
    if (!head?.paused) {
      throw new StandingRefused(
        `"${workflow}" is a standing Workflow, and it is not paused: jr2 starts its next run after the back-off, and ` +
          "`jr2 run` only resumes a paused one (ADR-0017)",
      );
    }
    const blob = (await this.store.load(head.run))?.snapshot as RunBlob | null | undefined;
    // Asked again after the read: another resume may have started the run.
    if (this.standingRun(workflow) || !this.heads.get(workflow)?.paused) {
      throw new StandingRefused(`"${workflow}" was resumed a moment ago`);
    }
    return this.handOverFrom(workflow, blob?.snapshot, "resume", {
      resumedBy: by,
      dropHeld: opts.dropHeld === true,
      streak: 0,
    });
  }

  /** Each standing Workflow of the registry, as `jr2 up` and `jr2 status` print it (ADR-0017). */
  async standingView(): Promise<StandingView[]> {
    const out: StandingView[] = [];
    for (const [workflow, def] of this.workflowDefs) {
      const info = standingPoolOf(def.machine);
      if (!info) continue;
      const head = this.heads.get(workflow);
      const live = this.standingRun(workflow);
      const base = { workflow, pool: info.id, callee: info.callee };
      if (live) {
        const held = standingCarryOf(live.actor.getSnapshot().context).held.length;
        out.push({ ...base, state: "live", run: live.record.runId, held });
        continue;
      }
      let held = 0;
      if (head) {
        const blob = (await this.store.load(head.run).catch(() => null))?.snapshot as RunBlob | null | undefined;
        held = standingCarryOf((blob?.snapshot as { context?: unknown } | undefined)?.context).held.length;
      }
      out.push({
        ...base,
        state: head?.paused ? "paused" : "waiting",
        ...(head ? { run: head.run } : {}),
        held,
        ...(head?.paused ? { why: head.paused } : {}),
      });
    }
    return out;
  }

  /** The live run that took over from a standing run that a hand-over ended (ADR-0017), and its
   * Source's registration, or undefined when the Workflow does not stand or has no live run. */
  private standingSourceAfter(
    ended: LiveRun,
    kind: string,
    key: string,
  ): { run: LiveRun; reg: Registration } | undefined {
    const workflow = ended.record.workflow;
    if (!this.isStanding(workflow)) return undefined;
    const run = this.standingRun(workflow);
    if (!run || run === ended) return undefined;
    for (const reg of this.table.byRun(run.record.runId)) {
      if (reg.kind === "gate" && reg.source?.hears(kind, key)) return { run, reg };
    }
    return undefined;
  }

  /** The standing Workflows that hear a Hook's kind and key and have no live run (ADR-0017): the
   * paused ones, by their head, and the ones waiting out a back-off. */
  private standingWithoutRun(
    kind: string,
    key: string,
    may: (workflow: string) => boolean,
  ): { paused: Array<{ workflow: string; run: string }>; waiting: string[] } {
    const paused: Array<{ workflow: string; run: string }> = [];
    const waiting: string[] = [];
    for (const [workflow, def] of this.workflowDefs) {
      const info = standingPoolOf(def.machine);
      if (!info || !info.hears(kind, key) || !may(workflow) || this.standingRun(workflow)) continue;
      const head = this.heads.get(workflow);
      if (head?.paused) paused.push({ workflow, run: head.run });
      else waiting.push(workflow);
    }
    return { paused, waiting };
  }

  // --- internals ---

  /** Put one event on the run's feed: buffer it for ADR-0023's backfill, then fan it out. The
   * buffer and the fan-out share one seat so an attached echo and a later attach see the SAME
   * feed — a projection cannot drift from a record it is read out of. Every listener is handed the
   * SAME event object, which is what lets http.ts render each frame once (ADR-0022). */
  private feed(run: LiveRun, event: RunFeedEvent): void {
    if (event.kind === "status") {
      run.latestStatus = event;
    } else if (event.kind !== "effect") {
      // Not the lines of an Effect: the echo does not print them, and the settled line has the whole output. So the answers of
      // a run's Effects would stay in the memory of the Orchestrator (ADR-0060) while the run lives.
      run.feedSoFar.push(event);
      if (run.feedSoFar.length > FEED_SO_FAR_CAP) run.feedSoFar.shift();
    }
    for (const listener of run.listeners) listener(event);
  }

  /**
   * Attach the run-narrative echo (ADR-0023): replay the run's feed-so-far to the Workspace's
   * Harness at `endpoint` — the backfilled preamble, why this Workspace exists: its markers and
   * Emits in feed order, then where the run stands now — then tee live until detached, through an
   * {@link echoOutbox}, which coalesces statuses. FIRE-AND-FORGET is this method's contract: a
   * failure is logged once and swallowed — the feed remains the record, the log is a courtesy
   * view, and nothing here can fail a turn, a state, or a run.
   * Scoped to the OWNING run's lineage by construction: it reads one run's buffer and listeners
   * and nothing else — a sibling run's events cannot reach this endpoint through here.
   */
  private attachEcho(runId: string, endpoint: string, placement: string): () => void {
    const run = this.runs.get(runId);
    const factory = this.echoFactory;
    if (!run || !factory) return () => {};
    let reported = false;
    const push = factory(endpoint, this.harnessPinned?.(placement));
    const enqueue = echoOutbox(push, (err) => {
      // Log-and-continue, ONCE per attachment — an unreachable Harness must not turn every
      // transition into an error line, and must not surface anywhere a run could trip on.
      if (reported) return;
      reported = true;
      console.error(
        orchestratorLine(
          "echo-failed",
          ["run", runId],
          ["url", endpoint],
          ["error", errorOf(err)],
          ["msg", "log only: the run is unaffected"],
        ),
      );
    });
    const preamble = run.latestStatus ? [...run.feedSoFar, run.latestStatus] : run.feedSoFar;
    enqueue(preamble.map((ev) => echoEventOf(ev, endpoint)).filter((ev): ev is EchoEvent => ev !== undefined));
    const listener = (ev: RunFeedEvent): void => {
      const projected = echoEventOf(ev, endpoint);
      if (projected) enqueue([projected]);
    };
    run.listeners.add(listener);
    return () => run.listeners.delete(listener);
  }

  /** A live run's status, read off its actor — the one place the shape is built. */
  private liveStatus(run: LiveRun): RunStatus {
    const snap = run.actor.getSnapshot();
    return {
      ...run.record,
      status: shownOfMachine(snap.status, run.ending),
      value: snap.value,
      context: snap.context,
      children: runChildren(snap),
      waiting: [
        ...runWaiting(snap, run.actor.logic),
        ...[...run.functionWaits.values()].map(({ kind: _kind, ...wait }) => ({ on: "function" as const, ...wait })),
        ...[...run.effectWaits.values()].map((wait) => ({ on: "effect" as const, ...wait })),
      ],
      held: heldOf(run.holds.values()),
      fault: run.fault,
      ...(run.cancelledBy ? { cancelledBy: run.cancelledBy } : {}),
      ...(run.handedOverTo ? { handedOverTo: run.handedOverTo } : {}),
      ...(run.answers.length ? { answers: [...run.answers] } : {}),
      ...steeringOf(run.notices.steeringRecord()),
      ...(run.def.assembly !== undefined ? { assembly: run.def.assembly } : {}),
      ...boundFields(snap),
      // A Machine that reached its final state has its output (ADR-0071); an active one has none.
      // A failed run's output is its Failure (ADR-0073).
      ...(run.failure !== undefined ? { output: run.failure } : {}),
      ...(run.failure === undefined && snap.status !== "active" && snap.output !== undefined
        ? { output: snap.output }
        : {}),
      ...dispatchedField(run.effects),
      ...worktreesField(run.effects),
      ...functionsField(run.effects),
      ...effectsField(run.effects),
      ...runView(run.incidents, run.workspaces),
      ...usageField(run.usage),
    };
  }

  /** Fill the machine's named actor slots for one run (`.provide()`, the ADR-0015 test seam). */
  private assemble(def: WorkflowDef, instanceId: string): AnyStateMachine {
    const providers = def.provide({ instanceId });
    return def.machine.provide(providers as Parameters<AnyStateMachine["provide"]>[0]);
  }

  /**
   * Create + track a run's root actor. Persistence is driven by the actor system's INSPECTION
   * stream, not the root subscription: a nested body's transition never notifies root
   * subscribers, but it must hit the store, or a crash would restore a stale tree. Snapshot
   * events within one macrostep are coalesced per microtask, and a persist scheduled around
   * stop/untrack is dropped by the tracked-run guard (so `stop()` keeps the stored status
   * "live" for restore).
   */
  private spawn(
    machine: AnyStateMachine,
    options: { input?: Record<string, unknown>; snapshot?: never },
    record: RunRecord,
    def: WorkflowDef,
    agents: Record<string, AgentAdmission> = {},
    epochs: Record<string, number> = {},
    noticeState?: NoticeLedgerState,
    holdState: Hold[] = [],
    effects: Record<string, EffectRow> = {},
    childAgents: Record<string, ChildAgent> = {},
  ): AnyActor {
    const notices = new NoticeLedger(noticeState, this.newId);
    const holds = new Map(holdState.map((hold) => [hold.instanceId, hold]));
    // What took the Machine out of each Agent's state: that Agent's own pick, or something else
    // (ADR-0024). Read off the inspection stream below.
    const causes = new PickCauses();
    // The run's `workflow` label (ADR-0087): once, so each fact of the run counts under one label.
    const label = this.labelOf(record.workflow, def);
    // A standing run sends no span (ADR-0087): each fact of the run says so, from its Machine, so it
    // holds after a restore.
    const standing = standingPoolOf(def.machine) !== undefined;
    let live: LiveRun | undefined;
    let scheduled = false;
    const schedule = () => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (!live || this.runs.get(record.runId) !== live) return;
        // A throw here has no caller, so it would end the Orchestrator and every run on it. It is a save that
        // fails, as in `persist`: the run keeps its last saved snapshot.
        try {
          this.persist(live);
        } catch (err) {
          console.error(orchestratorLine("save-failed", ["run", record.runId], ["error", errorOf(err)]));
          this.tellSaveFailed("run", record.runId);
        }
      });
    };
    const functionWaits: LiveRun["functionWaits"] = new Map();
    const effectWaits: LiveRun["effectWaits"] = new Map();
    /** The reads of looks that this process started, and the place of the Gate of each one. */
    const looks = new Map<string, string>();
    const binding: RunBinding = {
      runId: record.runId,
      workflow: record.workflow,
      ...(this.orchestratorName !== undefined ? { orchestratorName: this.orchestratorName } : {}),
      depth: record.dispatchedBy?.depth ?? 0,
      firstCaller: () => this.firstCaller(record.runId),
      // A `dispatch` with no target (ADR-0071): the run host itself, with no wire and no token.
      dispatch: {
        start: (workflow, input, by, title) => this.dispatchStart(workflow, input, by, title),
        settled: (runId, signal) => this.settledOf(runId, signal),
        lookup: (workflow, key) => this.dispatched(workflow, key),
      },
      ...(def.assembly !== undefined ? { assembly: def.assembly } : {}),
      table: this.table,
      sandbox: this.sandbox,
      heldSandboxes: () => {
        const run = this.runs.get(record.runId);
        return new Set(run ? runSandboxes(run.actor, { placing: true }) : []);
      },
      sandboxDeleting: (name) => this.deletes.get(deleteKey(record.runId, name)),
      deleteSandbox: (name, after) => this.deleteStopped(record.runId, name, { binding, after }),
      instanceHarness: this.instanceHarness,
      ...(this.harnessPinned ? { harnessPinned: this.harnessPinned } : {}),
      ...(this.effector ? { effector: this.effector } : {}),
      ...(this.commandPods ? { commandPods: this.commandPods } : {}),
      ...(this.functions ? { functions: this.functions } : {}),
      functionAddress: (definition) => functionAddressIn(def.machine, wrapperName(record.workflow), definition),
      functionWaits: (effectId, wait) => {
        if (wait === undefined) functionWaits.delete(effectId);
        else functionWaits.set(effectId, wait);
      },
      effectWaits: (effectId, wait) => {
        if (wait === undefined) effectWaits.delete(effectId);
        else effectWaits.set(effectId, wait);
      },
      placementRoute: actorRoute,
      // The admission ledger's write half (ADR-0016): the Agent's Actor reports the durable handle the
      // moment the Harness admits it, and the ledger hits the store in the same RunBlob save. An
      // admission arriving around stop/untrack still lands in `agents` but skips the save,
      // exactly like the persist scheduler's tracked-run guard.
      recordAdmission: (instanceId, admission, delivered = [], taker, member) => {
        agents[instanceId] = admission;
        // The notices this admission carried are delivered by THIS save, in the conversation it
        // rode (ADR-0062): a Workspace notice stays pending for the rest of its audience. And the
        // conversation is a member of its Workspace's audiences from now on, in the same save.
        notices.delivered(delivered, taker);
        if (member !== undefined && taker !== undefined) {
          notices.admitted(member.workspace, {
            taker,
            slot: member.slot,
            continued: member.continued,
            since: new Date().toISOString(),
          });
        }
        const run = this.runs.get(record.runId);
        if (run && run.agents === agents) this.persist(run);
      },
      admissionOf: (instanceId) => agents[instanceId],
      // The epoch ledger's two halves (ADR-0057). The read is what the input mapper mints from;
      // the write is the terminal `agent.fault` burning the conversation it ended, saved in the
      // same RunBlob as the admission ledger — and, like it, saved AT THE WRITE rather than
      // waiting for the next transition, because a crash between the fault and the next state's
      // invoke would otherwise restore into the burned conversation.
      epochOf: (conversation) => epochs[conversation] ?? 0,
      bumpEpoch: (conversation, reason) => {
        // The burned conversation can take no Turn again: it leaves every audience (ADR-0062).
        const burned = epochs[conversation] ? `${conversation}/${epochs[conversation]}` : conversation;
        notices.forget(burned);
        epochs[conversation] = (epochs[conversation] ?? 0) + 1;
        // The next `continue` lands on a virgin conversation and is told so, with the fault's own
        // words (ADR-0062) — raised in the SAME save as the bump, so no restart can split them.
        notices.raise({ kind: "conversation-new", scope: "conversation", reason }, conversation);
        const run = this.runs.get(record.runId);
        if (run && run.epochs === epochs) this.persist(run);
      },
      // The notices' other halves (ADR-0062). A raise is saved at the write, like the ledgers; a
      // take is a reservation in memory, delivered by `recordAdmission` or released on failure.
      raiseNotice: (notice, to, source, older, raiseOpts) => {
        if (!notices.raise(notice, to, source, older, raiseOpts)) return;
        const run = this.runs.get(record.runId);
        if (run && run.notices === notices) this.persist(run);
      },
      restoreNotice: (notice, to, source, taker) => {
        if (!notices.restore(notice, to, source, taker)) return;
        const run = this.runs.get(record.runId);
        if (run && run.notices === notices) this.persist(run);
      },
      // The Machine's `steer` action (ADR-0002): saved with the transition that runs it.
      steer: (machine, agentName, text, from) => {
        const actors = ((machine as { logic?: AnyStateMachine }).logic?.implementations.actors ?? {}) as Record<
          string,
          unknown
        >;
        if (!isAgent(actors[agentName])) {
          throw new Error(
            `steer("${agentName}", …): this Machine carries no Agent "${agentName}" — a Steering message goes to ` +
              "an Agent slot of the Machine whose transition sends it (ADR-0002)",
          );
        }
        notices.steer(
          {
            kind: "steering",
            scope: "slot",
            text,
            author: { kind: "machine", ...(from !== undefined ? { from: { party: from.party, id: from.id } } : {}) },
            at: new Date(this.now()).toISOString(),
          },
          agentSlot(machine, agentName),
        );
        schedule();
      },
      takeNotices: (scope) => notices.take(scope),
      releaseNotices: (ids, taker) => notices.release(ids, taker),
      peekNotices: (scope) => notices.peek(scope),
      acknowledgeNotices: (ids, taker) => {
        const heard = notices.acknowledge(ids, taker);
        const run = this.runs.get(record.runId);
        if (heard > 0 && run && run.notices === notices) this.persist(run);
        return heard;
      },
      noticesTold: (told) => {
        let changed = false;
        for (const { source, takers } of told) changed = notices.told(source, takers) || changed;
        const run = this.runs.get(record.runId);
        if (changed && run && run.notices === notices) this.persist(run);
      },
      noticeTurnEnded: (workspace, takers) => {
        if (!notices.ended(workspace, takers)) return;
        const run = this.runs.get(record.runId);
        if (run && run.notices === notices) this.persist(run);
      },
      // The run's record of what went wrong, and of its Sandboxes' figures (ADR-0087).
      incident: (key, incident) => this.recordIncident(record.runId, key, incident),
      boot: this.bootId,
      settled: (where, report) => this.recordReport(record.runId, where, report),
      final: (name) => this.readFinal(record.runId, name),
      // The run's Usage (ADR-0087): each Submission counted once, and the reads still open.
      used: (key, admission, settlement, labels) => this.recordUsage(record.runId, key, admission, settlement, labels),
      openUsageRead: (key, submissionId) => this.openUsageRead(record.runId, key, submissionId),
      closeUsageRead: (key, submissionId) => this.closeUsageRead(record.runId, key, submissionId),
      // The Instance's tap (ADR-0087): each fact of the run, with its id and its `workflow` label.
      tap: (event) => this.tell(record.runId, label, event, standing),
      openTurns: new TurnsSeen(),
      // Absorbed-retry attempts go straight to the run's observers (SSE/CLI watch) — they are
      // feed events, not machine events (ADR-0016: the workflow sees only the terminal fault).
      telemetry: (event) => {
        for (const listener of this.runs.get(record.runId)?.listeners ?? []) listener(event);
        this.announce(record.workflow, { ...event, runId: record.runId });
      },
      // Turn markers (ADR-0023) ride the per-run feed alone — the prompt is Instance-token-class
      // data, so they never touch the workflow feed (ADR-0014's open band strips even Emit
      // payloads there).
      // An Effect's line that comes after its run ended — a stop's answer on a cancel or a final
      // state (ADR-0067) — has no feed left to ride, so it goes to the Orchestrator's log.
      marker: (event) => {
        const run = this.runs.get(record.runId);
        if (run && run.binding === binding) this.feed(run, event);
        else if (!run && event.kind === "effect") {
          console.error(
            orchestratorLine(
              "effect",
              ["run", record.runId],
              ["slot", event.slot],
              ["effect", event.effect],
              ["stage", event.stage],
              ["msg", event.text],
            ),
          );
        }
      },
      // The run-narrative echo attach (ADR-0023), called from `workspace()`'s registrar.
      echo: (endpoint, placement) => this.attachEcho(record.runId, endpoint, placement),
      // The outstanding pick of the Turn now at this address, as the Agent's Actor reads it when its
      // Harness restarted (ADR-0024/0031). Settled first, so a hold whose Turn is over reads
      // `turnComplete`: that is an EARLIER Turn's pick (a route left its state, and the answer went as
      // a notice to the next Turn, or nowhere) — never this Turn's, whatever it continues.
      outstandingOf: (instanceId) => {
        const run = this.runs.get(record.runId);
        if (run && run.holds === holds) this.settleHolds(run);
        const hold = holds.get(instanceId);
        if (hold?.answer?.turnComplete) return undefined;
        return (
          hold && {
            pick: hold.pick,
            answered: hold.answer !== undefined,
            turnComplete: hold.answer?.turnComplete ?? false,
            ...(hold.answer?.answer !== undefined ? { answer: hold.answer.answer } : {}),
            fetched: hold.fetched === true,
          }
        );
      },
      // The `answer` action's two halves (ADR-0067): the chain of the one pick being answered of an
      // Agent whose state the action is written below — the one in its own send first, else the one
      // outstanding — and the value that replaces its default answer.
      chainOf: (machine, seat, event) => {
        const pick = this.answeringIn(machine, seat, record.runId, holds, childAgents, event);
        if (pick === undefined) return undefined;
        return "reg" in pick ? [...pick.chain] : [...(pick.chain ?? [])];
      },
      setAnswer: (machine, seat, value, event) => {
        const pick = this.answeringIn(machine, seat, record.runId, holds, childAgents, event);
        if (pick === undefined) return;
        // Not saved here: the action runs inside a transition, and the persist that follows it carries
        // the value — a save now would read the Machine before its route, and answer too early.
        pick.shaped = jsonOf(value);
      },
      // The Effect ledger's two halves (ADR-0067). A write is saved AT THE WRITE, like an admission:
      // an intent row must be on disk, with the snapshot that holds its Effect, before the call
      // leaves. A row written inside a transition (an abort) waits for the save that carries that
      // transition — a cancel's final save included, which untracks the run — and is saved after
      // it only when nothing else did. A row written around a park lands in memory and skips the save.
      effectRow: (effectId) => effects[effectId],
      effectRows: () => effects,
      forgetEffect: (effectId) => {
        delete effects[effectId];
        looks.delete(effectId);
      },
      readsForLook: (effectId, look) => void looks.set(effectId, look),
      recordEffect: (effectId, row, save = "now") => {
        const prior = effects[effectId];
        const look = looks.get(effectId) ?? prior?.look;
        const child = row.child ?? prior?.child;
        effects[effectId] = {
          ...row,
          ...(child !== undefined ? { child } : {}),
          ...(look !== undefined ? { look } : {}),
        };
        // An Effect's end, once (ADR-0087): from its intent row or from no row, never a second end.
        const ended = effectEnded(prior, row, this.now(), effectId);
        if (ended) this.tell(record.runId, label, ended, standing);
        const before = this.saves.get(effects)?.count ?? 0;
        const persist = async (): Promise<boolean> => {
          const run = this.runs.get(record.runId);
          if (run && run.effects === effects) return this.persist(run);
          // The save that ended the run can have this row.
          const saves = this.saves.get(effects);
          return saves !== undefined && saves.count > before ? saves.last : false;
        };
        return save === "now" ? persist() : Promise.resolve().then(persist);
      },
      heldAnswerDelivered: (instanceId) => {
        const hold = holds.get(instanceId);
        if (hold) hold.fetched = true;
      },
      // Read as the invocation stops, while its registration is still there (ADR-0024).
      turnEndedByPick: (instanceId) => {
        const reg = this.table.lookup(agentAddress(instanceId));
        return reg !== undefined && reg.runId === record.runId && causes.endedByPick(reg);
      },
      // No save here: the Agent's Actor stops inside a transition or in the run's end, and the save
      // that follows either one carries the entry.
      turnEnded: (instanceId, end) => {
        const entry = agents[instanceId];
        if (entry !== undefined) agents[instanceId] = { ...entry, ended: end };
      },
      lastPickOf: (instanceId) => {
        const reg = this.table.lookup(agentAddress(instanceId));
        return reg && this.lastPicks.get(reg);
      },
      // A Chart by name (ADR-0070, D-C): among the Charts of the wrapper that is the run's Workflow.
      chartNamed: (name) => this.namedChart(wrapperName(record.workflow), name)?.text,
    };
    let bound = false;
    let firedTimer: ((source: unknown, event: unknown) => boolean) | undefined;
    // The children each Machine of the tree had after its last microstep: what the next one started
    // is the difference (ADR-0067's attribution of a child to the pick whose work started it).
    const childrenAfter = new WeakMap<AnyActorRef, Set<AnyActorRef>>();
    const childRefsOf = (snapshot: unknown): Set<AnyActorRef> =>
      new Set(Object.values((snapshot as { children?: Record<string, AnyActorRef> } | undefined)?.children ?? {}));
    // The busy mark (ADR-0007): set before the first transition that a relay starts, cleared when the
    // synchronous work of the step is over (the next microtask). A process that ends inside a
    // transition leaves the mark, and the next boot counts it (`restore`).
    let busy = false;
    const markBusy = (): void => {
      if (busy) return;
      busy = true;
      try {
        this.store.markBusy(record.runId, this.bootId);
      } catch {
        // A store that fails says so at the save; the run goes on without its mark.
      }
      queueMicrotask(() => {
        busy = false;
        // The restore of this run holds the mark until its turn is over (`restore`).
        if (this.#restoringRun !== record.runId) this.clearBusyMark(record.runId);
      });
    };
    const actor = createActor(machine, {
      // Each timer keeps the cause of the relay that armed it (`cause.ts`, ADR-0024).
      clock: causes.clockOver(this.clock),
      ...options,
      inspect: (ev) => {
        // Before the Machine takes the event: `@xstate.event` is inspected before the transition.
        if (ev.type === "@xstate.event") markBusy();
        // Bind the run's actor SYSTEM on the ROOT's creation event — the first inspection event,
        // fired inside createActor BEFORE any child of the initial state is constructed. That
        // ordering matters: jr2Setup's wrapped invoke inputs (iid minting — ADR-0016) run at child
        // construction and must already see the run identity. The system is shared by every actor
        // in the tree, which is what run-scopes gate ids with zero workflow plumbing (ADR-0011).
        if (!bound && ev.type === "@xstate.actor") {
          bound = true;
          bindRun((ev.actorRef as AnyActorRef).system, binding);
          // …and watch its scheduler before anything is armed: whether an event the Machine took
          // was a timer it set, or an event an actor sent at once, decides `cutShort` below.
          // The same watch keeps the cause of each timer: the relay that armed it (ADR-0024).
          firedTimer = watchTimers((ev.actorRef as AnyActorRef).system, {
            arming: (source) => causes.armingFrom(source),
          });
        }
        // A restored hold is the Turn of the FIRST registration of its address in this tree: bind
        // it as soon as one exists, before an event can end that Turn and start another at the same
        // address (`continue: true` re-registers it). Every inspection event, so it is bound before
        // the restored Machine processes anything: the root's snapshot comes after its children
        // start and before its mailbox drains.
        for (const hold of holds.values()) {
          if (hold.answer !== undefined || this.holdRegs.has(hold)) continue;
          const reg = this.table.lookup(agentAddress(hold.instanceId));
          if (reg && reg.runId === record.runId && reg.invokeId === hold.invokeId) this.holdRegs.set(hold, reg);
        }
        // Forward the workflow author's `emit({...})` onto the feeds, from EVERY actor in the
        // tree as it is created: xstate scopes emitted events to the actor that emits them — no
        // bubbling — and a run's Emits mostly happen in child machines (a `workspace()` body IS
        // one). A root-only subscription silently dropped exactly the Emits ADR-0022/0023 exist
        // to surface. The subscription dies with its actor; restore re-creates both.
        // The children a pick's own send starts are its Agent's (ADR-0067): their done events name
        // the Agent an `answer` below no Agent's state shapes. Each place an `answer` is written runs
        // as its own seat: each Machine of the tree is placed as its actor is created, before its
        // first state is entered (`placeAnswers`).
        if (ev.type === "@xstate.actor") {
          const sending = this.sending;
          const child = ev.actorRef as AnyActorRef;
          const logic = (child as { logic?: unknown }).logic as AnyStateMachine | undefined;
          if (logic && typeof logic === "object" && "root" in logic) placeAnswers(logic);
          if (sending && child._parent !== undefined && child._parent === sending.reg.invoker) {
            const agent = sending.reg.sender?.id;
            const invoke = sending.reg.invokeId;
            const key = childKey(child._parent, child.id);
            if (agent !== undefined) childAgents[key] = invoke !== undefined ? { agent, invoke } : { agent };
            else delete childAgents[key];
          }
        }
        // …and so are the children its later work starts: a child started while the Machine takes an
        // event that is already that Agent's — a done event of a child it started, or its own event —
        // is that Agent's too, so the work its pick began stays its own (ADR-0067). A child started
        // on an event that names no Agent (a timer) below the state of an Agent whose pick is
        // outstanding is that pick's work by the Rest rule, so it is that Agent's (ADR-0024); any
        // other child started on such an event is no Agent's.
        if (ev.type === "@xstate.microstep") {
          const taker = ev.actorRef as AnyActorRef;
          const before = childrenAfter.get(taker) ?? childRefsOf(taker.getSnapshot());
          const snapshot = (ev as { snapshot?: unknown }).snapshot;
          const after = childRefsOf(snapshot);
          childrenAfter.set(taker, after);
          const started = [...after].filter((c) => !before.has(c)).map((c) => c.id);
          // A Machine instance that left the tree ended (ADR-0002): the Steering messages held for
          // its slots, and for the slots of the Machines below it, retire "not delivered".
          for (const gone of before) {
            if (!after.has(gone) && isMachineActor(gone) && notices.retire(slotPath(gone))) schedule();
          }
          if (started.length > 0 && !this.sending) {
            const agent = agentOfEvent(ev.event as AnyEventObject, childAgents, taker);
            for (const id of started) {
              const owner = agent ?? this.outstandingAbove(taker, snapshot as AnyMachineSnapshot, id, holds);
              if (owner !== undefined) childAgents[childKey(taker, id)] = owner;
              else delete childAgents[childKey(taker, id)];
            }
          }
        }
        if (ev.type === "@xstate.actor") {
          const ref = ev.actorRef as AnyActorRef & { on?: (type: string, handler: (e: unknown) => void) => unknown };
          ref.on?.("*", (emitted) => {
            const event = emitted as { type: string } & Record<string, unknown>;
            const run = this.runs.get(record.runId);
            if (!run || run.binding !== binding) return;
            this.feed(run, { kind: "emit", event });
            this.announce(record.workflow, { kind: "emit", runId: record.runId, event });
          });
        }
        // The chain (ADR-0024): every reply from below the Agent's state while one of its picks is
        // outstanding — inspected as it is relayed, before the Machine processes it, so the states
        // it came from are still active — and the last is the answer's default. The Machine's own
        // events, and events from outside the states below the Agent's, are skipped (`replyOf`).
        // A reply inside the pick's own send comes before any hold exists: `sending` records it.
        if (ev.type === "@xstate.event") {
          const replyTo = (reg: Registration | undefined): PickAnswer | undefined => {
            if (!reg?.invoker || !reg.invokeId || reg.invoker !== ev.actorRef) return undefined;
            const seat = seatOf(reg.invoker.getSnapshot() as AnyMachineSnapshot, reg.invokeId);
            return seat && replyOf(ev.event, ev.sourceRef as AnyActorRef | undefined, reg.invoker, seat);
          };
          // A child's error from below the Agent's state is no reply: the pick's answer carries none,
          // and the operator reads it on the run's feed (ADR-0024).
          const errorTo = (reg: Registration | undefined, pick: string): void => {
            if (!reg?.invoker || !reg.invokeId || reg.invoker !== ev.actorRef) return;
            const seat = seatOf(reg.invoker.getSnapshot() as AnyMachineSnapshot, reg.invokeId);
            const failed = seat && childErrorOf(ev.event, ev.sourceRef as AnyActorRef | undefined, reg.invoker, seat);
            const run = this.runs.get(record.runId);
            if (!failed || !run || run.binding !== binding) return;
            this.feed(run, { kind: "child-error", agent: reg.sender?.id ?? "", pick, ...failed });
          };
          // Every relayed event is asked, so the watch forgets each timer as it fires.
          const timer = firedTimer?.(ev.sourceRef, ev.event) === true;
          for (const hold of holds.values()) {
            if (hold.answer !== undefined) continue;
            const live = this.table.lookup(agentAddress(hold.instanceId));
            const reg = this.holdRegs.get(hold) ?? live;
            const reply = replyTo(reg);
            if (reply) hold.chain = [...(hold.chain ?? []), reply];
            errorTo(reg, hold.pick);
            // While the Agent's state is still the hold's, each event the Machine takes says who would
            // move it out (`cutShort`), when the Machine that invokes the Agent or one above it takes
            // it — events between the children below do not move it; once the state is gone, the next
            // state's events are not the hold's:
            //   - a reply: its route;
            //   - an event a Machine sent itself at once (`sendTo(self)`; a `raise` is never relayed):
            //     part of the route of the event whose actions sent it — no change;
            //   - anything else — a timer the Machine set, an event from outside the states below, a
            //     party's event, the Agent's own end: it stops the work below, if any still runs.
            const taker = ev.actorRef as AnyActorRef;
            if (reg === undefined || reg !== live || !reg.invoker || !atOrBelow(reg.invoker, taker)) continue;
            if (reply) delete hold.cutShort;
            else if (!timer && ev.sourceRef === taker) continue;
            else if (stillRunning(reg)) hold.cutShort = true;
            else delete hold.cutShort;
          }
          const sending = this.sending;
          const reply = sending && replyTo(sending.reg);
          if (sending && reply) sending.chain.push(reply);
          if (sending) errorTo(sending.reg, sending.pick);
          // The cause of this relay (`cause.ts`, ADR-0024): read before the Machine takes it.
          const target = ev.actorRef as AnyActorRef;
          const source = ev.sourceRef as AnyActorRef | undefined;
          const event = ev.event as AnyEventObject;
          causes.relayed(
            source,
            target,
            event,
            () => this.pickCause(record.runId, holds, target, source, event),
            () => this.table.byRun(record.runId).filter((reg) => reg.kind === "agent"),
          );
          // A Failure or a defect ended a Machine that a Machine above can catch (ADR-0073). xstate
          // does not stop the children of a Machine that ends `error`, so the host stops them, as
          // `stopTree` does for the run: an Agent in that Machine settles its Turn, a Gate or a timer
          // there does not wait for nobody, and a nested Workspace there does not renew its Lease for
          // ever (ADR-0021). After the parent takes the event, so its exit is recorded first. A stop
          // skips `teardown`, so a Workspace in that Machine does not delete its Sandbox: the stop
          // deletes it, as any stop of a Workspace by a Machine of the run does (`workspaceStopped`).
          // A defect that the parent did not catch ends the parent too, and so on up. If no Machine
          // catches it, the run's fault is set in this same step, before this stop, so the stop
          // deletes no Sandbox: each stays as evidence (ADR-0012).
          //
          // A Workspace that a defect ended, and that its parent catches, did not run `teardown`
          // (a Failure runs it in `failing`), and it never gets the `stopped` status. So the host
          // deletes its Sandbox here, as for a Workspace that a Machine stops: a later invoke of the
          // same Machine gets the same name, and it must not take over the old pod (ADR-0080).
          if (source !== undefined && source._parent === target && event.type === `xstate.error.actor.${source.id}`) {
            const defect = !isFailure((event as { error?: unknown }).error);
            queueMicrotask(() => {
              stopTree(source);
              if (defect) this.workspaceStopped(record.runId, binding, source);
            });
          }
        }
        // A mechanism event that no transition took (ADR-0074): `agent.fault` or `workspace.lost`
        // that a Machine got and dropped, as a guard that was false when it came. The run would wait
        // for ever, so it faults. After the macrostep, so the stop does not cut xstate's own step.
        if (ev.type === "@xstate.microstep") {
          const unrouted = unroutedMechanismEvent(ev as unknown as MicrostepView);
          if (unrouted !== undefined) queueMicrotask(() => this.faultUnrouted(record.runId, binding, unrouted));
        }
        // The exit of each Agent's state (`cause.ts`, ADR-0024).
        if (ev.type === "@xstate.microstep") {
          const machine = ev.actorRef as AnyActorRef;
          const agents = this.table.byRun(record.runId).filter((reg) => reg.kind === "agent");
          causes.microstep(
            machine,
            (ev as unknown as { snapshot: AnyMachineSnapshot }).snapshot,
            ev.event as AnyEventObject,
            agents,
          );
        }
        if (ev.type === "@xstate.snapshot") {
          // A Workspace that its parent stopped (ADR-0012): its Sandbox goes. Before the save below,
          // so the snapshot that no longer holds the Workspace and the delete are one write.
          const stopped = (ev as { snapshot?: { status?: string } }).snapshot;
          if (stopped?.status === "stopped") this.workspaceStopped(record.runId, binding, ev.actorRef as AnyActorRef);
          causes.taken(ev.actorRef as AnyActorRef, ev.event as AnyEventObject);
          // A Machine instance that reached its end — `done`, or `error` — takes no Turn again, even
          // while its parent still holds it (ADR-0002). A stop is not an end here: a host that stops
          // parks the run, and its restore goes on.
          const ended = (ev as { snapshot?: { status?: string } }).snapshot?.status;
          const ref = ev.actorRef as AnyActorRef;
          if ((ended === "done" || ended === "error") && isMachineActor(ref)) {
            notices.retire(ref._parent === undefined ? undefined : slotPath(ref));
          }
          schedule();
        }
      },
    });
    live = this.track(record, actor, def, label, agents, epochs, notices, binding, holds, effects, childAgents);
    live.functionWaits = functionWaits;
    live.effectWaits = effectWaits;
    // A restored run's state is not a change (ADR-0087).
    if (options.snapshot !== undefined) live.machineState = machineStateOf(actor.getSnapshot());
    return actor;
  }

  private track(
    record: RunRecord,
    actor: AnyActor,
    def: WorkflowDef,
    label: string,
    agents: Record<string, AgentAdmission>,
    epochs: Record<string, number>,
    notices: NoticeLedger,
    binding: RunBinding,
    holds: Map<string, Hold>,
    effects: Record<string, EffectRow>,
    childAgents: Record<string, ChildAgent>,
  ): LiveRun {
    const run: LiveRun = {
      record,
      actor,
      def,
      label,
      agents,
      epochs,
      notices,
      holds,
      effects,
      childAgents,
      functionWaits: new Map(),
      effectWaits: new Map(),
      binding,
      answers: [],
      gatesOpenedAt: new Map(),
      listeners: new Set(),
      feedSoFar: [],
    };
    this.runs.set(record.runId, run);
    // Ordinary persistence rides the inspection stream (see `spawn`); the subscription exists
    // for the ERROR channel: an errored actor (an invoke threw — e.g. ADR-0011's invoke-time
    // manifest check) reports here. Capture the message (xstate serializes the Error itself to
    // `{}`), then persist: the snapshot's "error" status stores the run and untracks it.
    actor.subscribe({
      error: (err) => {
        // A Failure that no state caught (ADR-0073): the end the Machine chose, so the run ends
        // `failed`, with no fault and the Failure as its output, and its Sandboxes go as a cancel's
        // do (ADR-0025). Named BEFORE the stop, while the tree still says which Workspaces are live.
        if (isFailure(err)) {
          run.failure = failurePayload(err);
          const sandboxes = runSandboxes(actor);
          this.persist(run, "failed");
          stopTree(actor);
          void this.destroySandboxes(record.runId, sandboxes, "failed-run", run.binding);
          return;
        }
        run.fault = err instanceof Error ? err.message : String(err);
        this.persist(run);
        // A faulted run stops its actors — each workspace's lease among them (ADR-0021), and a
        // Workspace still `placing` deletes the Sandbox that never ran (ADR-0064). Said here, not
        // assumed: xstate ends a machine on an unhandled child error WITHOUT stopping its other
        // children, so a lease beside the actor that failed would renew for nobody, forever. The
        // pod that was placed stays up for inspection (ADR-0012's destroy-less terminal) and ends
        // at its shutdown time on its own.
        stopTree(actor);
      },
    });
    // (The author's `emit({...})` forwarding lives in `spawn`'s inspect handler — per actor,
    // because emitted events do not bubble — not here on the root alone.)
    // The run has appeared. This is the convergence point of `start()` and `restore()` — both reach
    // the live set through here, so one fan-out covers a fresh run and a resumed one alike.
    //
    // It runs BEFORE `actor.start()` (see the call in `spawn`), so this first frame is the pre-start
    // snapshot, corrected on the next microtask by the first `persist()`. That is fine because the
    // feed is level-triggered — every frame is a whole status, so a momentarily-early one is simply
    // overwritten rather than accumulated. Do NOT "fix" this by moving the fan-out into `start()`:
    // `restore()` does not go through it, and resumed runs would silently stop appearing.
    this.announce(record.workflow, { kind: "status", status: this.liveStatus(run) });
    return run;
  }

  /** Tell the tap when the state of the run's Machine in `snapshot` is not the state at its last
   * save (ADR-0087): its new leaves ({@link stateChange}). Never throws to the save. */
  private tellStateChange(run: LiveRun, snapshot: unknown): void {
    try {
      const now = machineStateOf(snapshot);
      const before = run.machineState;
      if (before?.key === now.key) return;
      run.machineState = now;
      this.tell(run.record.runId, run.label, {
        type: "state-changed",
        at: this.now(),
        state: stateChange(before?.leaves ?? [], now.leaves),
        labels: {},
      });
    } catch {
      // A state that does not read changes nothing that the save does.
    }
  }

  /** Tell the tap that this process ended the run `run` with `status` (ADR-0087): with its time
   * from its start, and its cost and tokens when it has counted Usage. */
  private tellEnded(run: LiveRun, status: EndedStatus): void {
    const startedAt = Date.parse(run.record.startedAt);
    const view = hasCounted(run.usage) ? usageView(run.usage) : undefined;
    this.tell(run.record.runId, run.label, {
      type: "run-ended",
      at: this.now(),
      ...(Number.isFinite(startedAt) ? { startedAt } : {}),
      ...(view ? { cost: view.cost, tokens: view.input + view.output + view.cacheRead + view.cacheWrite } : {}),
      ...endedFields(run.record, run.usage, run.incidents),
      labels: { status },
    });
  }

  private untrack(record: RunRecord): void {
    this.runs.delete(record.runId);
  }

  /**
   * Persist the run's snapshot after a transition; drop it from the registry once final.
   *
   * `terminal` is the run-lifecycle verdict the MACHINE cannot supply. {@link end} passes the end
   * of a run whose actor the host stops, because xstate then knows only that it was stopped:
   * "cancelled" for a cancel (ADR-0025), "error" for a mechanism event that no transition took
   * (ADR-0074), and "done" for a standing run's hand-over (ADR-0017). The error observer passes
   * "failed" for a Failure that no state caught, because xstate gives a Failure and a defect the
   * same `error` status (ADR-0073). It is the stored status and the one the feeds report.
   *
   * It gives true when the save is on the disk, and false when it failed or when there was none.
   */
  private persist(run: LiveRun, terminal?: EndedStatus): Promise<boolean> {
    // A save that names no end, of an actor that the host stops, writes nothing. When the host ends
    // the run, its own save names the end ({@link end}). When it parks the run, the last save stays,
    // `live`, for restore (ADR-0025). xstate's `stopped` is never a run status.
    const machineStatus = (run.actor.getSnapshot() as { status?: string }).status ?? "active";
    if (terminal === undefined && (run.ending !== undefined || machineStatus === "stopped")) {
      return Promise.resolve(false);
    }
    // The holds first: an answer read at Rest, and a notice a route out raised, ride this same save.
    this.settleHolds(run);
    const snapshot = run.actor.getPersistedSnapshot();
    // A Machine that ends on its own ends `done` or `error`.
    const status: "live" | EndedStatus =
      terminal ?? (machineStatus === "active" ? "live" : machineStatus === "done" ? "done" : "error");
    // A run that ended holds no Steering message: each one still held retires, "not delivered"
    // (ADR-0002). Before the blob is built, so this save records it.
    if (status !== "live") run.notices.retire();
    this.tellStateChange(run, run.actor.getSnapshot());
    // While a Chart is bound, take the bound Machine: the terminal snapshot binds none, because
    // xstate stops the Open body first, so the terminal write keeps this one (ADR-0069). Taken
    // again only when the Charts change, or when the last doc could not draw one of them.
    const hashes = status === "live" ? boundFields(snapshot).chartHashes : undefined;
    if (
      hashes &&
      (hashes.join(":") !== run.lastBound?.hashes.join(":") || run.lastBound.doc.chartsNotDrawn !== undefined)
    ) {
      run.lastBound = { hashes, doc: this.liveMachineDoc(run) };
    }
    const serialized = serializeSnapshot(snapshot, {
      stripContext: (ctx) => ctx, // see ADR-0007: live infra lives in `.provide` closures, not context
      stripChildInput: (input) => input,
    });
    const blob: RunBlob = {
      workflow: run.record.workflow,
      instanceId: run.record.instanceId,
      startedAt: run.record.startedAt,
      ...titleOfRun(run.record),
      ...(run.record.dispatchedBy ? { dispatchedBy: run.record.dispatchedBy } : {}),
      ...(run.record.startedBy ? { startedBy: run.record.startedBy } : {}),
      ...(run.record.resumedBy ? { resumedBy: run.record.resumedBy } : {}),
      ...(run.cancelledBy ? { cancelledBy: run.cancelledBy } : {}),
      ...(run.handedOverTo ? { handedOverTo: run.handedOverTo } : {}),
      ...(run.answers.length ? { answers: run.answers } : {}),
      ...(run.gatesOpenedAt.size ? { gatesOpenedAt: Object.fromEntries(run.gatesOpenedAt) } : {}),
      // Stamped on every save, off the registered TEMPLATE (never the per-run `.provide()` result —
      // providers do not change shape, and `fingerprintOf` memoizes per machine object). ADR-0030.
      machine: fingerprintOf(run.def.machine),
      // The Assembly the run started under (ADR-0069): the def it was spawned with, never the
      // current one, so a publish mid-run does not restamp it, and a restore spawns it with the
      // hash its blob named.
      ...(run.def.assembly !== undefined ? { assembly: run.def.assembly } : {}),
      snapshot: serialized,
      agents: run.agents,
      epochs: run.epochs,
      notices: run.notices.state(),
      timers: pendingTimers(run.actor, this.now()),
      holds: [...run.holds.values()],
      effects: run.effects,
      childAgents: liveChildAgents(run.childAgents, run.actor),
      fault: run.fault,
      ...(run.failure !== undefined ? { failure: run.failure } : {}),
      ...(run.incidents ? { incidents: run.incidents } : {}),
      ...(run.workspaces ? { workspaces: run.workspaces } : {}),
      ...(run.usage ? { usage: run.usage } : {}),
    };
    // A save that fails is this run's fault, never the process's: an unhandled rejection would end
    // the Orchestrator and every run on it. The run keeps its last saved snapshot.
    const saved = this.store.save(run.record.runId, blob, status).then(
      () => true,
      (err: unknown) => {
        console.error(orchestratorLine("save-failed", ["run", run.record.runId], ["error", errorOf(err)]));
        this.tellSaveFailed("run", run.record.runId);
        return false;
      },
    );
    this.saves.set(run.effects, { count: (this.saves.get(run.effects)?.count ?? 0) + 1, last: saved });
    // The save is on disk (the store writes synchronously, ADR-0065): a settled row whose transition
    // it carries keeps no tail in the next one (ADR-0067).
    dropSavedTails(run.effects, snapshot);
    // An ended run holds no Assembly, so its row keeps the Machine it ran on (ADR-0069): the Console
    // draws an ended run on its own Machine after a publish collects that Assembly. A failure here
    // costs the drawing, never the run's end.
    if (status !== "live") {
      try {
        const doc = run.lastBound?.doc ?? this.liveMachineDoc(run);
        this.store.keepMachine(run.record.runId, keptMachineKey(doc), doc);
      } catch (err) {
        console.error(orchestratorLine("keep-machine-failed", ["run", run.record.runId], ["error", errorOf(err)]));
      }
    }

    // Feed per-run observers (SSE/CLI watch). On the terminal transition emit the final status
    // BEFORE untrack drops the run from the registry, then drop the now-useless listener set.
    //
    // Persistence rides the INSPECTION stream (see `spawn`), which fires on a child's transitions
    // too — so this frame lands on child movement, and its `children` tree carries the new state.
    // That is the entire live half of the Console's child diagrams: no extra subscription.
    const runStatus = terminal ? { ...this.liveStatus(run), status: terminal } : this.liveStatus(run);
    this.feed(run, { kind: "status", status: runStatus });

    if (status !== "live") {
      // The workflow's watchers get the same final status, then `gone` — the run's last word on
      // both feeds, still before untrack, while there is a status to read.
      this.announceGone(run, runStatus);
      // The run's end, once: only the save that untracks it counts (ADR-0087).
      if (this.runs.get(run.record.runId) === run) {
        this.tellEnded(run, status);
        this.keepEnded(run);
      }
      this.untrack(run.record);
      run.listeners.clear();
      // After the save and the untrack: a listener that reads the run back reads it settled.
      this.fireSettled(run.record.runId, runStatus);
      // A standing run's end (ADR-0017): a pause, or a hand-over after the back-off.
      this.standingEnded(run, status);
    } else {
      this.announce(run.record.workflow, { kind: "status", status: runStatus });
      this.checkBound(run);
    }
    return saved;
  }
}

/**
 * The shown status of a hosted run, off its Machine's status (ADR-0025). A Machine that ends on its
 * own is `done` or `error`. xstate's `stopped` is mechanism: the run shows the end that the host
 * gives it, and with none, it is a park, which leaves the run live.
 */
function shownOfMachine(machine: string, ending: EndedStatus | undefined): ShownStatus {
  if (machine === "active") return LIVE_STATUS;
  if (machine === "done") return "done";
  if (machine === "stopped") return ending ?? LIVE_STATUS;
  return "error";
}

/** A status that is no longer live (ADR-0071): the store's terminal words. A live row reads its
 * Machine's `active`; the store's own `live` is never a status a reader is handed, but is not
 * settled either. */
function settledStatus(status: string): boolean {
  return status !== "active" && status !== "live";
}

/** Call a settle listener; one that throws is its own fault, never the run's or the host's. */
function hear(listener: (status: RunStatus) => void, status: RunStatus): void {
  try {
    listener(status);
  } catch (err) {
    console.error(orchestratorLine("settle-listener-threw", ["run", status.runId], ["error", errorOf(err)]));
  }
}

/** Does work still run below the Agent's state of `reg` — a live child of an active state under it?
 * A timer that holds Rest is no work: when the state exits, nothing it started is stopped. */
function stillRunning(reg: Registration): boolean {
  if (!reg.invoker || !reg.invokeId) return false;
  const seat = seatOf(reg.invoker.getSnapshot() as AnyMachineSnapshot, reg.invokeId);
  return seat !== undefined && runningBelow(reg.invoker, seat).length > 0;
}

/** `actor` is `ref`, or `ref` is its parent, its parent's parent, and so on up to the root. */
function atOrBelow(actor: AnyActorRef, ref: AnyActorRef): boolean {
  for (let at: AnyActorRef | undefined = actor; at !== undefined; at = at._parent) if (at === ref) return true;
  return false;
}

/** What the items that a standing run took itself did (ADR-0017): whether one started a run, and
 * how many ended. A live worker's run is on its ledger row (ADR-0071). */
function tookOf(run: LiveRun): { started: boolean; answered: number } {
  return standingTook(run.actor.getSnapshot(), (effectId) => {
    const row = run.effects[effectId];
    if (row?.kind !== "dispatch") return undefined;
    const r =
      row.state === "settled"
        ? (row.output as { run?: unknown } | null | undefined)?.run
        : (row as { run?: unknown }).run;
    return typeof r === "string" && r !== "" ? r : undefined;
  });
}

/** The addresses of the functions of each Machine that a run was spawned from. */
const functionAddresses = new WeakMap<AnyStateMachine, Map<FunctionDefinition, FunctionAddress>>();

/** The address of a function in the Machine that `workflows/<workflow>.ts` exports (ADR-0090). */
function functionAddressIn(
  machine: AnyStateMachine,
  workflow: string,
  definition: FunctionDefinition,
): FunctionAddress | undefined {
  let known = functionAddresses.get(machine);
  if (known === undefined) {
    known = new Map();
    // The shortest path comes first, and each path leads to the same function.
    for (const at of addressesOf(machine, `workflows/${workflow}.ts`)) {
      if (!known.has(at.definition)) known.set(at.definition, at.address);
    }
    functionAddresses.set(machine, known);
  }
  return known.get(definition);
}

/** The runs a run's `dispatch` Effects started (ADR-0071), from its ledger: an intent row the
 * start's answer re-wrote with its run, a settled row whose output names one (`started`,
 * `settled`), and an aborted row that kept it. A row that never learned its run names none. */
function dispatchedField(effects: Record<string, EffectRow>): { dispatched?: Dispatched[] } {
  const out: Dispatched[] = [];
  for (const row of Object.values(effects)) {
    if (row.kind !== "dispatch") continue;
    const run =
      row.state === "settled"
        ? (row.output as { run?: unknown } | null | undefined)?.run
        : (row as { run?: unknown }).run;
    if (typeof run === "string" && run !== "") out.push({ slot: row.slot, run, at: row.at });
  }
  out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return out.length ? { dispatched: out } : {};
}

/** How many ended ones `RunStatus.functions` and `RunStatus.effects` each have: a look or a loop makes one with each pass.
 * Two lists, so the reads of a look do not push out a push. */
const EFFECTS_SHOWN = 50;

/** The Scripts and the Queries of a run (ADR-0090), from its ledger: each one that runs, and the newest ones that ended. */
function functionsField(effects: Record<string, EffectRow>): { functions?: RunFunction[]; functionsDropped?: number } {
  const out = Object.entries(effects).flatMap(([effect, row]): RunFunction[] => {
    if (row.kind !== "script" && row.kind !== "query") return [];
    const { child = "", runs = 0, programs = { started: 0, list: [] } } = functionSpent(row);
    const dropped = programs.started - programs.list.length;
    const { kind, slot, at } = row;
    const outcome =
      row.state === "intent"
        ? "defect" in row
          ? "error"
          : "running"
        : row.state === "aborted"
          ? "aborted"
          : (row.output as { outcome: RunFunction["outcome"] }).outcome;
    return [
      {
        kind,
        slot,
        child,
        effect,
        outcome,
        runs,
        ...(kind === "script" ? { programs: programs.list } : {}),
        ...(dropped > 0 ? { programsDropped: dropped } : {}),
        at,
      },
    ];
  });
  const { shown, dropped } = newestOf(out);
  return { ...(shown.length ? { functions: shown } : {}), ...(dropped ? { functionsDropped: dropped } : {}) };
}

/** Each one that runs and the newest ones that ended, oldest first, and how many that leaves out. */
function newestOf<T extends { outcome: string; at: string }>(all: T[]): { shown: T[]; dropped: number } {
  all.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const dropped = new Set(all.filter((e) => e.outcome !== "running").slice(0, -EFFECTS_SHOWN));
  return { shown: all.filter((e) => !dropped.has(e)), dropped: dropped.size };
}

/** The most characters of the `reason` of a {@link RunEffect}. */
const REASON_SHOWN = 300;

/** The other Effects of a run, from its ledger (ADR-0067). A read of a look is none of them: a Gate or a Pool makes one
 * again and again, and it would push out the work of the run. */
function effectsField(effects: Record<string, EffectRow>): { effects?: RunEffect[]; effectsDropped?: number } {
  const out = Object.entries(effects).flatMap(([effect, row]): RunEffect[] => {
    if (row.kind === "script" || row.kind === "query" || row.look !== undefined) return [];
    const { kind, slot, child = "", at } = row;
    const base = { kind, slot, child, effect };
    if (row.state !== "settled") return [{ ...base, outcome: row.state === "intent" ? "running" : "aborted", at }];
    const output = row.output as { outcome: string } & Record<string, unknown>;
    const { outcome, status, code, signal, reason } = output;
    return [
      {
        ...base,
        outcome,
        passed: passed(output),
        ...(typeof status === "number" || typeof status === "string" ? { status } : {}),
        ...(typeof code === "number" ? { code } : {}),
        ...(typeof signal === "string" ? { signal } : {}),
        ...(typeof reason === "string" ? { reason: [...reason].slice(0, REASON_SHOWN).join("") } : {}),
        at,
      },
    ];
  });
  const { shown, dropped } = newestOf(out);
  return { ...(shown.length ? { effects: shown } : {}), ...(dropped ? { effectsDropped: dropped } : {}) };
}

/** The Worktrees a run's cuts made (ADR-0075), from the settled `ready` rows of its ledger, in the
 * order of each Worktree's first cut. A cut also reads a Worktree, so one path and branch has many
 * rows and one entry. */
function worktreesField(effects: Record<string, EffectRow>): { worktrees?: RunWorktree[] } {
  const rows = Object.values(effects).flatMap((row) =>
    row.state === "settled" && row.cut !== undefined && row.repo !== undefined
      ? [{ at: row.at, slot: row.repo, ...row.cut }]
      : [],
  );
  rows.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const out = new Map<string, RunWorktree>();
  for (const { slot, path, branch } of rows) {
    const key = JSON.stringify([path, branch]);
    if (!out.has(key)) out.set(key, { slot, path, branch });
  }
  return out.size ? { worktrees: [...out.values()] } : {};
}

/**
 * The key an ended run's kept Machine is stored under (ADR-0069): a digest of the doc itself, with
 * the Workflow name blanked, so a Chart wrapper and its named Chart share one copy, and two Machines
 * that differ in any part the doc draws (a guard, a description, an Effect's argv) keep two.
 */
function keptMachineKey(doc: MachineDoc): string {
  return createHash("sha256")
    .update(JSON.stringify({ ...doc, workflow: "" }))
    .digest("hex");
}

/** A status's bound fields (ADR-0070): `bound`, and the hashes of the Charts bound, distinct and
 * sorted. Both absent when the snapshot binds no Chart. */
function boundFields(snap: unknown): { bound?: true; chartHashes?: string[] } {
  const hashes = [...new Set(boundChartRoutesOf(snap).map((route) => route.chartHash))].sort();
  return hashes.length ? { bound: true, chartHashes: hashes } : {};
}

/** A live actor's children, by id. */
function childrenOfRef(ref: AnyActorRef): Record<string, AnyActorRef> {
  return (ref.getSnapshot() as { children?: Record<string, AnyActorRef> } | undefined)?.children ?? {};
}

/** The bounds of {@link StoredCompiles}: the entries, and the UTF-8 bytes of their Charts' texts
 * and refusals together. A Chart is at most 1 MiB (`MAX_CHART_SIZE`), so each one fits. */
export const STORED_COMPILE_BOUNDS = { entries: 64, bytes: 8 * 1024 * 1024 } as const;

/**
 * The stored Charts that the doc of a run compiled again, each with its result: the compiled Machine,
 * or why the door refuses it. The doc of a stored run is on the open band (ADR-0014), and the door
 * can take a second to admit a large Chart, so each request after the first for one Chart under one
 * Machine takes the kept result. The result is decided by the Workflow's Machine object (an Assembly
 * that a publish loads has its own objects), the slots to the Open body and the Chart's text, so
 * these are the key. Bounded by entries and by bytes: past a bound, the oldest use goes. A
 * registration of a Workflow clears it.
 */
export class StoredCompiles {
  readonly #entries = new Map<string, { result: AnyStateMachine | string; bytes: number }>();
  readonly #machines = new WeakMap<AnyStateMachine, number>();
  #nextMachine = 0;
  #bytes = 0;
  readonly #bounds: { entries: number; bytes: number };
  readonly #compile: (machine: AnyStateMachine, route: BoundChartRoute) => AnyStateMachine | string;

  constructor(
    bounds: { entries: number; bytes: number } = STORED_COMPILE_BOUNDS,
    compile: (machine: AnyStateMachine, route: BoundChartRoute) => AnyStateMachine | string = compileStored,
  ) {
    this.#bounds = bounds;
    this.#compile = compile;
  }

  /** The entries that it holds now. */
  get size(): number {
    return this.#entries.size;
  }

  /** The compiled Chart of `route` under `machine`, or why it is not: kept, or compiled now. */
  get(machine: AnyStateMachine, route: BoundChartRoute): AnyStateMachine | string {
    let id = this.#machines.get(machine);
    if (id === undefined) this.#machines.set(machine, (id = this.#nextMachine++));
    const text = createHash("sha256").update(route.chart).digest("hex");
    const key = JSON.stringify([id, route.srcs, route.src, text]);
    const kept = this.#entries.get(key);
    if (kept) {
      this.#entries.delete(key);
      this.#entries.set(key, kept);
      return kept.result;
    }
    const result = this.#compile(machine, route);
    const bytes = Buffer.byteLength(route.chart, "utf8") + (typeof result === "string" ? Buffer.byteLength(result) : 0);
    if (bytes > this.#bounds.bytes || this.#bounds.entries < 1) return result;
    this.#entries.set(key, { result, bytes });
    this.#bytes += bytes;
    for (const [oldest, entry] of this.#entries) {
      if (this.#entries.size <= this.#bounds.entries && this.#bytes <= this.#bounds.bytes) break;
      this.#entries.delete(oldest);
      this.#bytes -= entry.bytes;
    }
    return result;
  }

  /** Forget each entry. */
  clear(): void {
    this.#entries.clear();
    this.#bytes = 0;
  }
}

/** A stored run's bound Chart, compiled again from its text under the Open body it binds, for the
 * run's doc — or why it is not: the doc then keeps the slot's subgraph and names the reason. */
export function compileStored(machine: AnyStateMachine, route: BoundChartRoute): AnyStateMachine | string {
  let at: AnyStateMachine = machine;
  for (const src of route.srcs.slice(0, -1)) {
    const logic = (at.implementations.actors as Record<string, unknown>)[src];
    if (isOpenBody(logic)) continue;
    if (!(logic as AnyStateMachine | undefined)?.root) return `no Machine at slot "${src}"`;
    at = logic as AnyStateMachine;
  }
  const logic = (at.implementations.actors as Record<string, unknown>)[route.src];
  if (!isOpenBody(logic)) return `slot "${route.src}" is no Open body`;
  const decl = openBodyDeclarationOf(logic);
  const lent = lentIn(at.implementations as never, decl);
  try {
    return compileChart(admitChart(route.chart, decl, lent), lent, decl, { id: route.src });
  } catch (err) {
    return err instanceof ChartRefusal
      ? `the door refuses the Chart: ${err.report.join("; ")}`
      : err instanceof Error
        ? err.message
        : String(err);
  }
}

/** Put a compiled Chart's body under the states of `doc` that invoke the Open body at the end of
 * `srcs`, descending through the child Machine docs the earlier slots name. */
function placeBody(doc: MachineBodyDoc, srcs: readonly string[], body: MachineBodyDoc): void {
  const [src, ...rest] = srcs;
  if (src === undefined) return;
  const visit = (state: MachineStateDoc): void => {
    if (rest.length === 0) {
      for (const inv of state.invoke) {
        if (inv.src !== src) continue;
        const child: ChildMachineDoc = { src, label: inv.id, via: "invoke", machine: body };
        const at = state.children.findIndex((c) => c.src === src);
        if (at >= 0) state.children[at] = child;
        else state.children.push(child);
      }
    } else {
      for (const child of state.children) if (child.src === src && child.machine) placeBody(child.machine, rest, body);
    }
    for (const nested of state.states) visit(nested);
  };
  visit(doc.root);
}
