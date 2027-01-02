// The run-lifecycle Actor (ADR-0002/0011/0016): an xstate `fromCallback` actor that drives one
// Agent run. It does two things on start, and undoes both on stop:
//
//   1. REGISTERS the invocation's event surface: `tools` names are resolved against the
//      INVOKING MACHINE's vocabulary (per-Machine scoping — an unlisted name fails at invoke time)
//      and registered in the host's table under the instance's agent address, with a deliver
//      closure over THIS invocation's `sendBack`. The Agent's domain tool calls arrive through its
//      pod's Custodian (`/agents/<iid>/events` — ADR-0013), are validated by the table, and land on the
//      state that invoked the agent — at any nesting depth, no routing, no `instanceId` on
//      domain events (the closure IS the provenance). `/agents/<iid>/surface` serves exactly
//      this registration: the Agent's Menu, fixed for the conversation, and the Allowed picks,
//      state-scoped by lifecycle (ADR-0029 — with no `list_changed` needed, per ADR-0013: the
//      Harness re-reads per Submission).
//
//   2. ADMITS the run over the Harness at `input.endpoint` — the port is constructed
//      per-invocation from serializable input (ADR-0007/0011 doctrine), and a dev stub is just
//      a different URL, never a different code path. The Admission the Harness answers with
//      (`{ streamUrl, offset, submissionId }`) IS the durable re-attach handle (ADR-0016): the
//      actor reports it through the run binding into the HOST LEDGER (persisted beside the
//      snapshot, in the same save), and on restore the host rewrites the child's persisted
//      input (drop `prompt`, set `attach`) so the actor re-follows the admitted submission
//      instead of re-POSTing the prompt. The Harness stream carries lifecycle only
//      (`agent.fault` when the Submission settles failed); domain events never ride it.
//
// The port factory — `(endpoint) => AgentRunPort`, not a wire client — is the dependency, so the
// actor is unit-testable without a live Harness: `agentActorWith(() => mock, def)` is the seam,
// and the canonical `agent(def)` (bound to the real wire client) lives in agent-slot.ts so
// this module never pulls the wire client onto the test load path.
//
// The other closure is the DEFINITION (ADR-0049): one logic object per Agent slot, carrying the
// definition it runs. Placement (ADR-0031) reads `workspace` off it — never off a roster, which
// could not tell two Machines' `coder`s apart — and every admission carries it to the Harness,
// which holds no roster either and runs what this Turn handed it.
//
// Stopping the actor ENDS THE TURN (ADR-0024). It abandons the run locally (admission/settlement
// consumption) AND aborts the submission remotely, because an Agent slot is an invoke: leaving the
// state means "I am no longer interested in this answer", and an Agent whose turn has ended but
// whose submission has not is an unaccounted-for writer in the Workspace.
//
// The ONE exception is the host ending the run for its own reasons — `RunHost.stop()`, whose runs
// must stay alive server-side for ADR-0007's restore to re-attach. That is a FLAG the host sets on
// the run binding (`hostStopping`), never a fact inferred here: process shutdown stops no actors
// at all, and restore is a fresh process, so there is nothing to infer it from.

import { orchestratorLine } from "../lib/log.ts";
import type { HarnessPinned } from "./harness-client.ts";
import { fromCallback, type CallbackActorLogic } from "xstate";
import {
  requireBoundAgent,
  type AgentDeclaration,
  type AgentDefinition,
  type ThinkingLevel,
  type WorkspaceAccess,
} from "./agent.ts";
import { ambientHandlesFor, type AmbientHandles } from "./ambient.ts";
import { INSTANCE_HARNESS_SERVICE } from "../config/names.ts";
import { SENDER_KEY } from "./define-event.ts";
import {
  agentAddress,
  actorPath,
  agentSlot,
  continuedIid,
  allowedPicks,
  resolveAccepts,
  runBindingOf,
  type RunBinding,
} from "./registration.ts";
import { sayOnce, type LedgerBody, type NoticeScope } from "./notices.ts";
import { restOf } from "./rest.ts";
import {
  SUBMISSION_HARNESS_RESTARTED,
  PROVIDER_LIMIT,
  SUBMISSION_RUNAWAY,
  type Notice,
  type PodMemoryKill,
  type SteeringMessage,
  type AbortCause,
  type KillCause,
  type KilledProcess,
  type Settlement,
} from "@jr2/agent-protocol/wire";
import { containerEndIncident, incidentKey, killIncident, restartIncidents, type Incident } from "./incidents.ts";
import type {
  RunTapEvent,
  TurnKeys,
  TurnLabels,
  TurnNames,
  TurnUsage,
  CHART_WORD,
  OTHER_WORD,
  TURN_END_CAUSES,
} from "./tap.ts";
import { checkUsage } from "./usage.ts";
import { CLAUDE_CODE_TOOL_NAMES } from "./guest-harness.ts";

/** The most actor paths that one entry of the admission ledger keeps. */
export const MAX_TURN_PATHS = 20;

/** `paths` with `path` last, each path once, the oldest dropped past {@link MAX_TURN_PATHS}. */
function withPath(paths: readonly string[][] | undefined, path: string[]): string[][] {
  const same = (p: readonly string[]) => p.length === path.length && p.every((segment, i) => segment === path[i]);
  return [...(paths ?? []).filter((p) => !same(p)), path].slice(-MAX_TURN_PATHS);
}

/**
 * How a Turn ended, as the run's record keeps it: its `cause` is the word of `jr2.turn` (ADR-0087).
 * `pick` is the pick that ended it, and `reason` the reason of its `agent.fault`.
 */
export type TurnEnd = { cause: (typeof TURN_END_CAUSES)[number]; at: string; pick?: string; reason?: string };

/**
 * One admitted Submission — the durable re-attach handle (ADR-0016). The wire fields are
 * server-provided opaque strings (the wire's `AdmissionResponse` — ADR-0027) plus the
 * actor-stamped `instanceId`, so the whole record is serializable: it lives in the host ledger
 * and rides the rewritten child input on restore.
 */
export type AgentAdmission = {
  /** Fully resolved stream URL for observing the conversation's durable stream. */
  streamUrl: string;
  /** Opaque stream offset captured at admission — replaying from here yields exactly this
   * submission's events (compared and stored verbatim, never arithmetic'd). */
  offset: string;
  /** Correlates the admitted prompt with its settlement. */
  submissionId: string;
  /**
   * The conversation this admission was admitted under — stamped by the ACTOR at ledger time
   * (the wire response carries no iid). Equal to the invocation's iid until a runaway reroll
   * (ADR-0035) advances it; a restore reads it back so a rerolled run re-registers, nudges and
   * aborts the LIVE conversation, never the dead original the ledger is keyed by.
   */
  instanceId?: string;
  /**
   * The Turn that ledgered this admission — the input's `turnId`, stamped by the ACTOR at ledger
   * time. The ledger is keyed by `instanceId`, which a continued Turn shares with the Turn before
   * it, so a restore compares this with the restored input's own: a mismatch is an admission of an
   * EARLIER Turn, and the restored Turn was not admitted yet (ADR-0016).
   */
  turnId?: string;
  /**
   * The restart count of the `harness` container of the Workspace's Custodian when this admission
   * was answered (ADR-0021) — stamped by
   * the ACTOR, for a Turn in a Sandbox Workspace whose watch had spoken. A count above it means
   * the process holding the conversation died; a restore holds the re-attached Turn to the same
   * mark.
   */
  harnessRestarts?: number;
  /**
   * When this admission's Turn started — stamped by the ACTOR on every admission of a Turn, so a
   * restore reads back the real start, not the restore's: a kernel kill is held against it
   * (ADR-0061), a guard kill too when the Turn's first read of the pod's kills failed, and the
   * Turn's duration is measured from it (ADR-0087).
   */
  turnStarted?: string;
  /**
   * The newest guard kill in the pod's list when the Turn's first read of it was answered
   * (ADR-0062), or {@link NO_KILLS} for an empty list — stamped by the ACTOR on every admission of
   * a Turn in a Workspace. A nudge or a wake carries only kills after it, so it never tells the Agent of a kill
   * from before its Turn. Absent when that first read failed.
   */
  killMark?: string;
  /**
   * The Turn's task, its Frame's prompt — stamped by the ACTOR on every admission of the Turn,
   * because a restore drops `prompt` from the input: a re-admission onto a conversation the
   * Harness lost must send the task again, and has no other copy of it (ADR-0062).
   */
  task?: string;
  /**
   * The actor path of each invoke whose Turn used this conversation ({@link actorPath}), oldest
   * first, at most {@link MAX_TURN_PATHS} — stamped by the ACTOR at ledger time. A continued
   * conversation has one for each state that continued it. A reader of the run finds the state with
   * it, as it finds a Gate's state with the Gate's path (ADR-0032).
   */
  paths?: string[][];
  /**
   * How the newest Turn of this conversation ended — written by the host as the Agent's Actor stops
   * (`turnEnded`). Absent while the Turn is open.
   */
  ended?: TurnEnd;
  /**
   * The Agent and the Harness base URL this admission was answered by — stamped by the ACTOR at
   * ledger time, like `instanceId`. Together with `instanceId` they name the conversation on its
   * Harness, which is what the live set is built from (ADR-0031): the host states the Instance
   * Harness's live conversations from these ledger entries alone.
   */
  agent?: string;
  endpoint?: string;
  /**
   * The pod and the slot of the conversation (ADR-0076) — stamped by the ACTOR at ledger time, like
   * `agent`. The kept conversation's route takes entries for this conversation only from this pod's
   * control token, for this slot (ADR-0023). It reads the ledger and not the live registration,
   * because the ledger outlives the Turn and the run.
   */
  sandbox?: string;
  slot?: string;
  /**
   * The model of the Turn, as the Orchestrator resolved it (the input's `model`, else the
   * definition's): a model specifier, `<provider>/<model id>`. Stamped by the ACTOR at ledger time,
   * like `agent`. The run's record counts the Usage of this admission's Submission under it, and
   * under `other` when it is absent (an entry written before the field) (ADR-0087).
   */
  model?: string;
  /**
   * The `submissionId` of this entry's Submission when the run's record has counted its Usage
   * (ADR-0087): set by the run host in the same save as the count, and only when the entry is the
   * counted Submission's. A Submission whose entry has this mark adds nothing when its Settlement
   * is read again. Absent (also in an entry written before the field): not counted.
   */
  usageCounted?: string;
};

/** A Turn's Frame: a Worktree, or `/work`, stated. `jr2Setup` narrows it to the body's slots. */
export type AnyFramePath = "/work" | `/work/${string}`;

/**
 * What a WORKFLOW writes on an Agent slot's invoke (ADR-0015/0016/0049/0057): this Turn's FRAME,
 * its DIALS, and whether it CONTINUES — nothing else. The AGENT is not written here at all: the
 * slot key is its name (`actors: { coder: agent(def) }`, `src: "coder"`), so a name the Machine
 * does not carry is a compile error on `src` instead of a runtime miss.
 *
 * `jr2Setup.createMachine` wraps the invoke input to finalize it into {@link AgentRunInput}: the
 * slot key lands as `agentName`, the tool menu derives from the invoking state's transitions, the
 * instance id is MINTED (never written here — fresh by default; `continue: true` derives the
 * Agent's one conversation in this Machine instance), and endpoint/sandbox resolve ambiently from
 * the enclosing `workspace()`.
 */
export type AgentTurnInput = {
  /** Half this Turn's FRAME (ADR-0057) — what it is about: the prompt lands as the conversation's
   * next user message. Neither identity nor a Dial. */
  prompt: string;
  /**
   * The other half of the FRAME (ADR-0057) — WHERE this Turn works: the absolute directory the
   * Harness roots the Working tools at. Per Turn by nature, which is why no definition names one:
   * a Worktree path (`/work/<slot>/<name>`) exists only once a Machine has cut it (ADR-0075).
   *
   * Required under Repo Slots: a Turn with no `cwd` there is REFUSED before admission, and a Turn
   * that wants `/work` states it. A `workspace: "none"` Agent frames no directory (it has no Working
   * tools to root — ADR-0028), and a Workspace with no Repo Slot, or a run with no Workspace at all,
   * frames nothing and the Harness keeps `/work`. A relative path is refused at admission, by the
   * Harness.
   */
  cwd?: AnyFramePath;
  /**
   * This turn's DIALS (ADR-0018) — how hard to run, layered over the definition's own
   * values. One definition value may be carried by several Machines, so the same persona
   * legitimately runs at different settings in different workflows: a reviewer on a one-line diff
   * and the same reviewer on an architecture change want identical instructions and different
   * effort.
   *
   * IDENTITY is deliberately absent — no `instructions` or `workspace` here. A call site that
   * rewrote those would make the Agent's name a lie, and `workspace` in particular states
   * ADR-0028's intent for the Agent, which a per-invocation change would void.
   */
  model?: string;
  /** Omitted → the definition's, else `off`. A model with no `off` runs at the level its provider
   * chooses; the printed conversation names it. */
  thinkingLevel?: ThinkingLevel;
  /**
   * Continue this Agent's ONE conversation in this Machine instance (ADR-0016, ADR-0057) — the
   * whole continuation surface. Absent, every invocation is a FRESH conversation (ADR-0016:
   * revision agents read notes + code, never the prior conversation). Present, the
   * prompt lands as the next user turn of that conversation, whichever state of the Machine
   * invokes it: states differ by Menu (a coder in `implement` offers `finish`; the same coder in
   * `fix` offers `finish` and `dispute`) and the conversation is wanted across them.
   *
   * It names nothing, because the id is STRUCTURAL — `<runId>/<machine actor path>/<agent>` — and
   * a caller-chosen key could only restate that, or contradict it. Two Agents therefore never
   * share a conversation (the name is in the id), and two Pool children never collide (each
   * worker is its own Machine instance). A conversation jr2 has faulted is never continued: the
   * next `continue` lands on a virgin one (ADR-0035, ADR-0057) — and re-briefing that Turn is the
   * author's, because jr2 cannot write that prompt. A Harness restart is the exception: it cut the
   * Turn, and the rebuilt Harness holds the conversation (ADR-0031).
   */
  continue?: true;
};

/**
 * MECHANISM, not authoring surface (ADR-0057): where a Turn's Harness is and which Sandbox scopes
 * its deliveries, STATED instead of resolved. It is the seat the stub tier sits in — a
 * mechanics-tier test has no `workspace()` to resolve from, and a dev Harness is just a URL
 * (ADR-0011) — so it is exported for those tests and for nothing else.
 *
 * A real run states neither: a Sandbox Agent resolves both ambiently from the enclosing
 * `workspace()` (ADR-0016), and a `workspace: "none"` Agent lands on the Instance Harness
 * (ADR-0031). Stated, it wins over both, because a URL a test wrote is the one thing no ambient
 * walk can know about. A host with Harness keys (each deployed Instance) refuses a stated Turn
 * Placement: it dials each Harness on the mutual TLS of a placement that it resolved (ADR-0058).
 */
export type AgentTurnPlacement = {
  /** The Harness base URL this Turn is admitted over. */
  endpoint?: string;
  /** The Sandbox whose token (held by that pod's Custodian) may deliver this Turn's picks (ADR-0013). */
  sandbox?: string;
};

/** What the actor is invoked with AFTER jr2Setup finalization: the durable handle, this turn's
 * surface, and — only outside a workspace — an explicit Harness. */
export type AgentRunInput = {
  /** The Agent's name — its SLOT KEY, injected by the menu walk (ADR-0049), never authored. It
   * is what the Harness route, the minted iid, the markers and the telemetry all name. */
  agentName: string;
  instanceId: string;
  /**
   * This Turn's Turn ID — minted by the input mapper, one per invocation, and persisted with the
   * input (ADR-0016). Two Turns that continue one conversation share `instanceId`, the ledger's
   * key, and not this: the actor stamps it on every admission it ledgers, and a restore
   * re-attaches only an admission that this Turn ledgered. Absent (a plain `setup()` machine that
   * passes finalized input), the key alone decides, as before.
   */
  turnId?: string;
  /**
   * The Harness base URL, EXPLICIT (ADR-0016): only for a workspace-less run (the mechanics
   * tier's stub Harness, a dev endpoint — just a URL, ADR-0011). Inside a `workspace()` leave it
   * unset: the actor resolves endpoint AND sandbox ambiently from the enclosing wrapper via the
   * actor parent chain, and the registration records that wrapper's Sandbox — the ADR-0013 token
   * scope — with no way for the workflow to forget it. Explicit `endpoint` wins when both exist.
   * A host with Harness keys refuses an explicit `endpoint` or `sandbox` (ADR-0058).
   * A `workspace: "none"` definition needs neither: its Turn resolves to the Instance Harness,
   * whatever encloses the invocation (definition-wins — ADR-0031).
   */
  endpoint?: string;
  /**
   * The Sandbox to scope delivery to (ADR-0013), EXPLICIT — normally ambient (above). An
   * explicit workspace-less run has none: no Harness's control credential can claim its surface.
   */
  sandbox?: string;
  prompt?: string;
  /** The other half of this Turn's Frame (ADR-0057): where the Working tools are rooted. Rides the
   * admit body beside the prompt; absent, the Harness keeps `/work`. */
  cwd?: string;
  /** This turn's dials, passed through from {@link AgentTurnInput}. Plain strings, so they ride
   * the persisted child input; on restore the Submission already exists server-side with its
   * model fixed, so a re-attach never re-resolves them. */
  model?: string;
  thinkingLevel?: ThinkingLevel;
  /**
   * Re-attach to this already-admitted submission instead of admitting a fresh prompt. Set by
   * the host on restore (which also drops `prompt`) from the run's admission ledger.
   */
  attach?: AgentAdmission;
  /**
   * This invocation CONTINUES an existing conversation — set by the input mapper from
   * `continue: true` alone (ADR-0057), and nothing else. Two things hang off it:
   *
   *   - it is closed to the ADR-0035 reroll: the runaway's one recovery is a fresh conversation,
   *     which is exactly what a continuation opted out of, and a continued Turn's prompt
   *     ("Continue.") is meaningless replayed fresh. A gated runaway goes straight to the fault;
   *   - a terminal `agent.fault` BURNS the conversation (ADR-0057): the epoch bumps in the host
   *     ledger, so the next `continue` on this Agent mints a virgin id. Nothing is burned for a
   *     fresh invocation, which already mints its own conversation.
   */
  continuation?: boolean;
  /** Event names (from the invoking Machine's vocabulary) this invocation accepts: the invoking
   * state's derived set, which delivery validates against and the Allowed picks narrow. */
  tools: readonly string[];
  /**
   * The Agent's MENU (ADR-0029): the union of `tools` over every state of this Machine that invokes
   * an Agent of this name, in a fixed order — what the surface serves as the tools block, the same
   * for every Turn of the conversation. `jr2Setup` always sets it; absent (a plain `setup()`
   * machine passing finalized input), `tools` is the Menu.
   */
  menu?: readonly string[];
};

// Sent when the run is out of options: the Submission settled failed/aborted (infra fault after
// the turn's own provider retries — ADR-0027), the no-signal nudge budget ran dry, or the runaway
// reroll budget did (ADR-0035). The ONE terminal event (ADR-0016) — where it routes is workflow
// policy.
/** jr2 sends `agent.fault` to the Machine when an Agent's Turn cannot go on: the Harness failed
 * the Turn, or the Agent ended its Turns with no pick after every nudge. The Machine decides what
 * to do next. Route it in the state that invokes the Agent, or in a state above it, with
 * `on: { "agent.fault": … }`; one route on the root is a route for each state. `jr2 check` and
 * `jr2 up` refuse a state that invokes an Agent, or an Open body that can run one, with no route for
 * it. When the event comes and no transition takes it (the route's guard is false), the run ends
 * `error`, with the event, the state and the reason in its fault. In a Chart the route is optional:
 * when no transition of the Chart takes the event, the Open body sends it, unchanged, to the Machine
 * that invoked the body, whose route takes it. */
export type FaultTelemetry = {
  type: "agent.fault";
  /** The Instance ID of the Agent's conversation that failed: the same id on each Turn that
   * continues it. */
  instanceId: string;
  /** Why the Turn failed, as text for a person or a log: the Harness's error, or that the Agent
   * ended its Turns without a pick after every nudge. Route on the event, not on this text. */
  reason: string;
};

/** What the actor itself originates upward — telemetry. Domain events also flow through its
 * `sendBack`, but they are the registration table's deliveries, typed by the workflow's defs. */
export type AgentRunUpEvent = FaultTelemetry;

/** The only event the parent sends down: an interrupt that abandons the run. */
export type AgentRunReceiveEvent = { type: "CANCEL" };

/**
 * The port the Actor drives. Narrow by design — admit a prompt (returning the durable
 * admission), follow an admission to settlement, and end one — so a test can supply a synthetic
 * client and settle, fault or abort it by hand. The real, wire-backed implementation lives
 * in harness-client.ts. `admit`/`settle` honor `signal`: aborting abandons the LOCAL consumption only
 * (see module header), and the rejection it causes is swallowed by the stopped actor.
 */
export interface AgentRunPort {
  /** Admit one prompt; resolves with the admission the moment the Harness accepts it. The
   * DEFINITION rides the admission (ADR-0049) — it is the Agent slot's, read off the logic this
   * invocation named, never off the persisted input: the Harness holds no roster, and a restore
   * must run the definition the Machine carries NOW, not a copy a snapshot froze. */
  admit(input: AgentRunInput, opts: AgentAdmitOptions): Promise<AgentAdmission>;
  /**
   * Follow an admitted submission until it settles. Resolving means the submission completed;
   * rejecting means it settled failed/ended/aborted (or the conversation is gone). It resolves with
   * the Settlement when the port has it, and a rejection carries it as `settlement`: the actor gives
   * its `report` and its error's facts to the run's record (ADR-0087).
   */
  settle(admission: AgentAdmission, opts?: AgentSettleOptions): Promise<Settlement | void>;
  /**
   * Does the Harness still hold this conversation (ADR-0062)? Asked before a continued Turn whose
   * conversation was admitted before: a Harness that restarted between the Turns lost it with no
   * fault to say so, and the Turn is told its conversation is new. Answers `true` whenever it
   * cannot tell — unknown is never loss. A wrong `true` is caught at the admission that follows:
   * it says `kept`, and a Harness that keeps no such conversation refuses it.
   */
  holds(agentName: string, instanceId: string, opts?: { signal?: AbortSignal }): Promise<boolean>;
  /**
   * The pod's guard kills (ADR-0061, ADR-0062), every one with `told`: the conversations whose
   * running `bash` call answered its verdict. A stream is read only while a Submission's wait
   * runs, and a kill while none runs, or after the wait stopped, reaches no reader there. Asked before a Turn's admission into a
   * Workspace. A read changes nothing on the Harness; the notice ledger keeps each kill's id.
   * Answers `undefined` whenever it cannot tell — not `[]`, which says the list is empty — and the
   * kill stays on the Harness for the next read.
   */
  memoryKills(opts?: { signal?: AbortSignal }): Promise<ListedKill[] | undefined>;
  /**
   * End the instance's in-flight (and queued) work — the turn is over (ADR-0024). Resolving means
   * the intent is RECORDED, not that the submission has settled; the actor does not act on that
   * outcome, because it is already stopped by the time this is called. `abandon` reads it
   * afterward for the run's record only (ADR-0087). The actor passes no `signal`
   * for exactly that reason — its own controller is already aborted — but the option is here for
   * parity with the other two. `cause: "pick"` says the Turn's own pick ended it, so the Harness
   * settles the Submission `ended`; with no cause it settles `aborted`.
   */
  abort(
    agentName: string,
    instanceId: string,
    opts?: { signal?: AbortSignal; cause?: AbortCause; submissionId?: string },
  ): Promise<void>;
}

/** What every admission carries beside the input: the Agent definition this Turn runs (ADR-0049),
 * plus the local abandon signal. Not part of {@link AgentRunInput} on purpose — that shape is
 * PERSISTED as the child's input, and a definition frozen into a snapshot would outlive the
 * Machine edit that changed it. */
export type AgentAdmitOptions = {
  definition: AgentDefinition;
  /** This Agent's slot (ADR-0076): the actor path of its Machine and its agent name — the
   * registration's. The Harness keeps it with the conversation and states it on each control
   * request; it never derives it from an Instance ID, whose actor ids may hold a `/`. */
  slot: string;
  signal?: AbortSignal;
  /** The pending notices in this admission's scope (ADR-0062), for the Briefing's Turn part. Not
   * on the persisted input either: they are the Orchestrator's, and delivered once. */
  notices?: Notice[];
  /** The Steering messages held for this Agent slot (ADR-0002), delivered by the rules of a notice. */
  steering?: SteeringMessage[];
  /** The admission is for a conversation that `holds` said the Harness keeps (ADR-0062): the
   * re-admission after a cut, and a continued Turn. That "kept" can be a timeout's, so a Harness
   * that keeps none refuses it and seats none; `admit` then rejects with an error whose `notKept`
   * is true (the wire client's `ConversationNotKept`). */
  kept?: boolean;
};

/** A memory kill by the Harness's own guard (ADR-0061, layer 4), or a kernel kill that the guard
 * counted (`processes`), as the Orchestrator reads it on
 * an updates stream — the twin of {@link ListedKill}, which it reads in the pod's list:
 * the guard's `peak` and `limit` — absent when what the stream said was not a size — and the
 * kill's `id`, the same on every stream that carries it and in the pod's list
 * (`AgentRunPort.memoryKills`), so every witness of one kill is one notice. `legacy`: an older
 * Harness's event, which has no id; `id` is then the source the Orchestrator raised such an event
 * with before, its place on the stream, so a replayed read is still the same kill. */
export type StreamedKill = {
  id: string;
  legacy?: true;
  /** When the kill happened, as the Harness sent it; absent from an older Harness's event. */
  at?: string;
  peak?: string;
  limit?: string;
  processes?: number;
  cause?: KillCause;
  /** Only on a kill of the guard: the processes that held the most memory, largest first
   * (ADR-0087). The run's record keeps them for a person; no notice names them. */
  top?: KilledProcess[];
};

/** A kill read from the pod's list, as the port answers it: the wire's, but `peak` and `limit` are
 * absent when the list's were not sizes, `processes` when it was not a count, and `cause` when it
 * was not a cause — the kill is kept, and worded with less (ADR-0062). */
export type ListedKill = Omit<PodMemoryKill, "peak" | "limit" | "processes" | "cause"> & {
  peak?: string;
  limit?: string;
  processes?: number;
  cause?: KillCause;
};

/** The restarts of the `harness` container of the Workspace's Custodian pod, and how it last ended
 * (ADR-0021, ADR-0063). The signal that ends the Turns a restart took. */
export type HarnessRestarts = {
  restartCount: number;
  lastTerminated?: ContainerEnd;
  /** The last end of the Sandbox's own container (`sandbox`), when it has one: a kernel kill of
   * the Sandbox ends it `OOMKilled`, and the Harness, in the Custodian, lives (ADR-0061, layer 5). */
  sandboxLastTerminated?: ContainerEnd;
  /** The UID of the Custodian pod: a new pod counts its restarts from 0, so the key of a restart's
   * Incident has it (ADR-0087). */
  custodianUid?: string;
  /** The UID of the Sandbox pod: the key of each Incident of the Sandbox (ADR-0087). */
  sandboxUid?: string;
};

/** How a container last ended, as the Workspace object's status copies it (ADR-0063). */
export type ContainerEnd = { reason?: string; exitCode?: number; finishedAt?: string };

/** A kernel memory kill of a Sandbox's container (ADR-0061, layer 5). */
export type MemoryKill = {
  /** The fault reason, starting with the fixed prefix `memory limit`. */
  reason: string;
  /** The limit the kernel enforced, as the Sandbox states it (`1920Mi`). */
  limit?: string;
  /** When the container ended — which kill this was, so every Turn it ended names the same one. */
  at?: string;
};

/** The source a guard kill's notice is raised with: the Workspace and the kill's id. Both paths use
 * it — the stream and the pod's list — so the ledger's `seen` makes them one notice. */
const guardSource = (sandbox: string, id: string): string => `${sandbox}@guard:${id}`;

/** The source a kernel kill's notice is raised with (ADR-0061, layer 5): the Workspace and when the
 * `sandbox` container ended, which names that one end. Both paths use it — the fault of a Turn the
 * kill ended, and the read before an admission — so the ledger's `seen` makes them one notice. */
const kernelSource = (sandbox: string, at: string): string => `${sandbox}@${at}`;

/** How long the read of the pod's restarts after a Settlement that says its Harness restarted may
 * take (ADR-0087): the watch's count can trail the Settlement. */
const RESTART_READ_MS = 2_000;

/** How long the read of a swept Submission's Settlement may take (ADR-0087). A guest harness's
 * Settlement waits at most 20 s for its Usage; jr2's engine settles a sweep in at most 2 s. */
export const SWEPT_READ_MS = 25_000;

/**
 * The names of the Working tools that a Turn of `definition` can call, as its engine prints them
 * in a kept entry (ADR-0087, the names of a tool call's span). jr2's engine gives the tools of the
 * definition's `workspace` word (the Harness's `workingToolsFor`). A guest harness gives the fixed
 * list of its own tools ({@link CLAUDE_CODE_TOOL_NAMES}).
 */
export function workingToolNames(definition: Pick<AgentDefinition, "workspace" | "guestHarness">): string[] {
  if (definition.guestHarness !== undefined) return [...CLAUDE_CODE_TOOL_NAMES];
  const workspace = definition.workspace ?? "write";
  if (workspace === "none") return [];
  if (workspace === "read") return ["read", "bash", "grep", "find"];
  return ["read", "write", "edit", "bash", "grep", "find"];
}

/** The Usage of one Submission as a Turn's span reads it (ADR-0087): its Settlement's four token
 * counts and cost, or `unknown` when it has no Usage in its shape. */
function turnUsageOf(settlement: Settlement | "unknown"): TurnUsage {
  if (settlement === "unknown") return "unknown";
  const check = checkUsage(settlement.usage);
  if (!check.ok || check.usage === undefined) return "unknown";
  const { input, output, cacheRead, cacheWrite, cost } = check.usage;
  return { input, output, cacheRead, cacheWrite, cost };
}

/**
 * The reads of swept Submissions' Settlements that go on after their Agent actor stopped
 * (ADR-0087). `open`: by Sandbox name, each read that is open, with the function that ends it at
 * once. `lost`: the Sandboxes with a loss verdict; a read of one ends at once, and its Submission
 * counts as not known. A Workspace's delete waits for the reads of its Sandbox first
 * ({@link sweptReadsDone}).
 */
export type SweptReads = {
  open: Map<string, Map<Promise<void>, () => void>>;
  lost: Set<string>;
};

/** The run's {@link SweptReads}, made on demand, as `pendingAborts` is. */
export function sweptReadsOf(binding: RunBinding): SweptReads {
  return (binding.sweptReads ??= { open: new Map(), lost: new Set() });
}

/**
 * Wait for the open reads of the Sandbox `name` (ADR-0087), at most `ms` in all, before the read
 * before its delete. A Sandbox with a loss verdict does not wait: its reads end at once, and each
 * Submission counts as not known. The loss verdict of the name is then forgotten: a later
 * Workspace of the same name is a new Sandbox. It never rejects.
 */
export async function sweptReadsDone(binding: RunBinding, name: string, ms = SWEPT_READ_MS): Promise<void> {
  const reads = binding.sweptReads;
  if (reads === undefined) return;
  const open = [...(reads.open.get(name)?.entries() ?? [])];
  if (reads.lost.has(name)) {
    reads.lost.delete(name);
    for (const [, end] of open) end();
  }
  if (open.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(open.map(([done]) => done)),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);
}

/** A loss verdict on the Sandbox `name` (ADR-0087): each of its open reads ends at once, and each
 * read that starts later ends at once, so each such Submission counts as not known. */
export function sweptReadsLost(binding: RunBinding, name: string): void {
  const reads = sweptReadsOf(binding);
  reads.lost.add(name);
  for (const end of reads.open.get(name)?.values() ?? []) end();
}

/** How long the read of the pod's kills may take before it counts as none. */
const MEMORY_KILLS_READ_MS = 5_000;

/** How long "does the Harness still hold this conversation?" is asked again before the answer is
 * taken as "held" — unknown is never loss, but a container that is starting is not unknown yet. */
const HOLDS_READ_MS = 30_000;

/** How long a Turn's fault that can be the loss of its Workspace's pods waits for the operator's
 * verdict (ADR-0021). The Harness settles the Turn as its pod ends, so the fault comes before the
 * verdict: 0.28 s and 0.38 s before it when the kubelet evicted a Custodian pod on the `@kind`
 * tier (2026-12-08). The bound must be longer than the operator's longest wait for a verdict: for a
 * pod that ended with no reason of its own, it waits for the kubelet's Evicted Event until 10 s
 * after the pod's last container ended (`EvictedEventWait` in the operator), and reads again each
 * 2 s. 20 s is that wait, plus its read, plus a margin for the watch. A model error settles as a
 * cut stream does, so it waits this long in vain. */
const LOSS_VERDICT_MS = 20_000;

/** How long, after a Lost verdict, the actor waits for the wrapper's `workspace.lost` to stop it
 * before it faults: the lease delivers the loss on the same watch event, so the stop is at once. */
const LOSS_STOP_MS = 1_000;

/** A `killMark` for a list that was empty: every kill read after it is the Turn's. Kill ids start
 * `k-`, so it is never one. */
export const NO_KILLS = "none";

/** How far the pod's clock may run behind this one when a kill's `at` is held against a Turn's
 * start — only when the Turn has no `killMark`: a kill stamped up to this much before the start
 * still counts as in the Turn, so a slow pod clock does not hide a kill of this Turn. The two
 * clocks are a node's and the Orchestrator's, both kept by the cluster's time service; one second
 * is far more than they drift, and far less than a Turn. */
const KILL_CLOCK_SKEW_MS = 1_000;

/** What following a settlement may be told beside the settlement itself. */
export type AgentSettleOptions = {
  signal?: AbortSignal;
  /** The Harness's guard killed the Agent's processes during this Submission (ADR-0061). */
  onMemoryLimit?: (kill: StreamedKill) => void;
};

/** Build a port for one invocation from its serializable input (ADR-0011 static-import doctrine),
 * plus the mutual TLS of the placement that input resolved to (ADR-0058) — absent where no
 * placement is named (the stub path) or the host knows no key for it. */
export type AgentRunPortFactory = (endpoint: string, pinned?: HarnessPinned) => AgentRunPort;

/** Absorbed-turn-mechanics knobs (ADR-0016): defaulted, never Machine context. */
export type AgentRunOptions = {
  /**
   * How many times a turn that settles COMPLETED without having called any menu tool is
   * re-prompted ("you must call one of: …") before the terminal `agent.fault`. jr's dominant
   * failure mode: the Harness settles a silent turn `completed` like any other (ADR-0006), so
   * this loop is jr2-owned. Default 2.
   */
  nudgeBudget?: number;
  /**
   * How many times a RUNAWAY — a turn the Harness itself ended because it would not conclude,
   * settled failed with the typed `"runaway"` error (ADR-0035) — is rerolled: a FRESH
   * conversation under an iid derived from the original, admitting the IDENTICAL prompt. The
   * degenerate context is poisoned, so the recovery is a new roll of the dice, never a nudge into
   * the same conversation — and a continuation gets none at all (it opted out of fresh
   * conversations). Default 1: two independent runaways are evidence the task itself is
   * pathological, which belongs with the workflow's fault routing.
   */
  runawayBudget?: number;
  /**
   * How long the read of the pod's guard kills (ADR-0062) may take before it counts as none and
   * the Turn is admitted without it. Default 5000 ms; a seam for tests, never an author dial.
   */
  memoryKillsReadMs?: number;
  /**
   * How long the actor asks whether a restarted Harness still holds a conversation before it
   * takes "held" for an answer: the new container may not listen yet (ADR-0062). Default 30 s; a
   * seam for tests, never an author dial.
   */
  holdsReadMs?: number;
  /**
   * How long a Turn's fault that can be the loss of its Workspace's pods waits for the operator's
   * verdict before it goes to the Machine (ADR-0021). Default 20 s; a seam for tests, never an
   * author dial.
   */
  lossVerdictMs?: number;
  /**
   * How long the read of a swept Submission's Settlement may take before its Usage counts as not
   * known (ADR-0087). Default {@link SWEPT_READ_MS}; a seam for tests, never an author dial.
   */
  sweptReadMs?: number;
};

/**
 * The runaway settlement class (ADR-0035), read STRUCTURALLY off a settle rejection: the wire
 * client's `SettlementFault` carries the Settlement, but this module never loads the wire client
 * (see header), so the shape is duck-typed. The literal is the wire's own `SUBMISSION_RUNAWAY`:
 * `@jr2/agent-protocol/wire` is shapes and constants, nothing a test load path pays for. A lost
 * conversation (404) carries no settlement, so it stays terminal like every other class.
 */
function runawayReason(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const error = (err as { settlement?: { error?: { type?: string; message?: string } } }).settlement?.error;
  return error?.type === SUBMISSION_RUNAWAY ? (error.message ?? SUBMISSION_RUNAWAY) : undefined;
}

/**
 * A provider limit (ADR-0064), read STRUCTURALLY like {@link runawayReason}: the Settlement's
 * `error.provider.limit`, which the Harness sets from what it counted of the provider's answers
 * (`proxy`'s count for a guest harness, ADR-0086), never from the message. A guest harness's
 * message is text from the Sandbox, so a message that starts with the prefix is not a provider
 * limit by itself. The fault reason is the Settlement's own message, unwrapped, and it STARTS with
 * the fixed prefix — as a memory kill's does (ADR-0061) — so the Machine and `jr2 status` can key
 * on it.
 */
function providerLimitReason(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const error = (err as { settlement?: { error?: { message?: unknown; provider?: { limit?: unknown } } } }).settlement
    ?.error;
  if (error?.provider?.limit !== true) return undefined;
  const message = typeof error.message === "string" ? error.message : "";
  return message.startsWith(PROVIDER_LIMIT) ? message : `${PROVIDER_LIMIT}: ${message}`;
}

/** The kubelet's reason for a container the kernel killed at its memory limit (ADR-0061). */
const OOM_KILLED = "OOMKilled";

/** Why a Turn failed when its Harness restarted under it (ADR-0021), in the kubelet's words. */
function harnessRestartReason(seen: HarnessRestarts): string {
  const last = seen.lastTerminated;
  return `Turn lost (Harness restarted: ${last?.reason ?? "unknown"}, exit ${last?.exitCode ?? "?"})`;
}

/**
 * A Submission the Harness settled `failed` because it restarted under it (ADR-0031): the rebuilt
 * stream says so, so the Orchestrator reads a Settlement, not a 404. Read STRUCTURALLY off the
 * Settlement's typed error, like {@link runawayReason} — the wire's `SUBMISSION_HARNESS_RESTARTED` —
 * and the message is only what the fault quotes.
 * It can reach the actor BEFORE the watch's restart count does, and it is the only restart signal
 * an Instance Harness gives — the watch does not see that pod.
 */
function settledByRestart(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const settlement = (err as { settlement?: { outcome?: unknown; error?: { type?: unknown; message?: unknown } } })
    .settlement;
  if (settlement?.outcome !== "failed" || settlement.error?.type !== SUBMISSION_HARNESS_RESTARTED) return undefined;
  const message = settlement.error.message;
  return typeof message === "string" ? message : "Harness restarted";
}

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * A lost conversation (ADR-0027), read STRUCTURALLY like {@link runawayReason}: the wire client's
 * `SettlementFault` marks a 404 `lost`, and this module is wire-free. The one fault class a
 * memory kill can hide behind (ADR-0061).
 */
function isLostConversation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { lost?: unknown }).lost === true;
}

/**
 * Whether a Turn's fault is one that the end of its Workspace's pods gives (ADR-0021), so that it
 * waits for the operator's verdict. Read STRUCTURALLY, as {@link isLostConversation} is. Three
 * faults are: the Harness no longer holds the conversation (404); the connection failed, so no
 * answer came (an error with a transport `code` under it); a Submission settled `failed` with no
 * cause of the Harness's own, as the cut of its model stream gives when the pod ends
 * (`terminated`). A model error settles the same way, so it waits too. Each other fault does not
 * wait: an answer with a status from the Harness, a refused key or stream read (its pod is live), a
 * Runaway, a provider limit, a restart, an aborted Submission, and an error of this process.
 */
function canBeLossOfPods(err: unknown): boolean {
  if (isLostConversation(err)) return true;
  if (typeof err !== "object" || err === null) return false;
  const settlement = (err as { settlement?: { outcome?: unknown; error?: { type?: unknown } } }).settlement;
  if (settlement !== undefined) {
    const type = settlement.error?.type;
    return (
      settlement.outcome === "failed" &&
      type !== SUBMISSION_RUNAWAY &&
      type !== SUBMISSION_HARNESS_RESTARTED &&
      providerLimitReason(err) === undefined
    );
  }
  return hasTransportCode(err);
}

/** Whether an error, or one under it (`cause`, an `AggregateError`'s `errors`), has a transport
 * `code` (`ECONNRESET`, `UND_ERR_SOCKET`): `fetch` puts the socket's error there. */
function hasTransportCode(err: unknown, depth = 0): boolean {
  if (depth > 4 || typeof err !== "object" || err === null) return false;
  const { code, cause, errors } = err as { code?: unknown; cause?: unknown; errors?: unknown };
  if (typeof code === "string") return true;
  if (Array.isArray(errors) && errors.some((nested) => hasTransportCode(nested, depth + 1))) return true;
  return hasTransportCode(cause, depth + 1);
}

/** An admission for a kept conversation that the Harness refused: it keeps none (ADR-0062). Read
 * structurally, as {@link isLostConversation} is: the wire client's `ConversationNotKept`. */
function isNotKept(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { notKept?: unknown }).notKept === true;
}

/**
 * The nudge (ADR-0006, absorbed here by ADR-0016). It names no picks: the Harness writes the Turn
 * part after it, stating the Allowed picks in the model's own tool names and narrowed by the guards
 * (ADR-0029, ADR-0062) — a list here would be a second one, in other names, that a closed guard
 * makes wrong. Its first sentence stays true after a pick that left the Turn open, and for the
 * wake: the ask-again rule asks whenever picks are allowed after a settle, picked or not, at once
 * or when they open.
 */
const NUDGE_PROMPT =
  `Your previous turn ended, and the workflow is still waiting for your pick. ` +
  `You MUST end your turn by calling exactly one of the workflow tools allowed below. ` +
  `Pick the one that matches the true state of your work and call it now.`;

/**
 * The re-admission after a Harness restart cut the Turn while the workflow was busy (ADR-0031). The
 * Harness writes a cut call's history result itself ("its result comes in the next message") and the
 * answer rides this admission as a `pick-answer` notice in the Briefing's Turn part, with the Allowed
 * picks after it; this prompt says only what happened to the Turn.
 */
const READMIT_PROMPT =
  `Your previous turn was cut: the process that ran you restarted while the workflow was busy. ` +
  `The workflow did not stop. Continue your task from here.`;

/**
 * Where this Turn works — the Frame's other half (ADR-0057), resolved before admission.
 *
 * The state's own `cwd` IS the Frame and wins outright, for every Agent: what is resolved here is
 * an ABSENT one, and a directory a state named is never second-guessed — a Menu-only Agent handed
 * one simply has no Working tools to root there (ADR-0028/0031).
 *
 * Absent, a Menu-only Agent frames no directory, and a Workspace with no Repo Slot, or a run outside
 * any Workspace, frames nothing, so the Harness keeps `/work`, the folder a slotless Workspace's
 * steps share. Under Repo Slots the Workspace only clones, so no Worktree exists for a default to
 * name, and the kit gives no slot a meaning: an absent `cwd` is REFUSED, because a wrong guess is
 * the silent failure ADR-0057 was written for (ADR-0075).
 *
 * `workspace: "read"` withholds `write`/`edit` and keeps `bash`: the tool layer states the intent
 * (ADR-0028). A detached Worktree that the state cuts and names as its `cwd` keeps the honest path
 * off the branch. Neither is a permission boundary: the Sandbox is.
 *
 * The refusal throws at invoke, like the Open-model fence: loudly, at the first Turn, before a
 * surface is registered or a pod is spent.
 */
function frameCwd(
  instanceId: string,
  input: AgentRunInput,
  workspace: WorkspaceAccess,
  ambient: AmbientHandles | undefined,
): string | undefined {
  if (input.cwd !== undefined) return input.cwd;
  if (workspace === "none") return undefined;
  const slots = Object.keys(ambient?.repos ?? {});
  if (slots.length === 0) return undefined;
  // A default here is ADR-0057's incident: an Agent's search hits `default/`, and a relative write
  // lands outside each Worktree. An author who wants `/work` states it.
  throw new Error(
    `turn ${instanceId}: agent "${input.agentName}" works under a Workspace with Repo Slots (${slots.join(", ")}) ` +
      'and its Turn framed no `cwd`: say where it works, a Worktree, or `cwd: "/work"` above them (ADR-0057)',
  );
}

/** The logic of each Agent that a Chart minted (ADR-0070). Its name is text of the Chart, not a
 * name that an author wrote in code, so its metrics count it under the label `chart` (ADR-0087). */
const chartMinted = new WeakSet<object>();

/**
 * Mark an Agent's logic as one that a Chart minted (ADR-0070): the metrics of its Turns count under
 * the `agent` label `chart`, not under its name (ADR-0087). Returns the same logic.
 *
 * @internal
 */
export function markChartAgent<L extends object>(logic: L): L {
  chartMinted.add(logic);
  return logic;
}

/**
 * Whether a Chart minted this Agent's logic ({@link markChartAgent}).
 *
 * @internal
 */
export function isChartAgent(logic: unknown): boolean {
  return typeof logic === "object" && logic !== null && chartMinted.has(logic);
}

/** One Agent slot's logic: the run-lifecycle actor closed over ONE definition and BRANDED with it
 * (ADR-0049). The brand is the whole resolution mechanism — the actor reads its definition off its
 * own closure, `jr2Setup` recognizes the slot by `isAgent`, and a `.provide()` that swaps the slot
 * swaps the definition with it, because the two are one object.
 *
 * The brand is a RUNTIME property, read back through `isAgent`, and deliberately NOT part of this
 * type: the unit-test seam is `provide({ actors: { coder: fake } })` (ADR-0049), and a required
 * `definition` here would make every fake carry a definition it never uses.
 *
 * @internal
 */
export type AgentLogic = CallbackActorLogic<
  AgentRunReceiveEvent,
  AgentTurnInput | (AgentTurnInput & AgentTurnPlacement) | AgentRunInput
>;

/**
 * Build one Agent slot's actor logic over an injected port factory — the seam `agent()` (bound to
 * the real wire client, agent-slot.ts) and every unit test share.
 *
 * On start it registers the invocation's event surface, then either admits `prompt` (recording
 * the admission in the host ledger — the durable handle) or, when the host set `attach` on
 * restore, re-follows the persisted admission. A `CANCEL` from the parent (or the actor being
 * stopped) abandons local consumption and destroys the registration; a failed settlement
 * surfaces as `agent.fault` so the Machine can react rather than hang on a dead run.
 *
 * The `declaration` is a CLOSURE, not a lookup: the Turn's placement (ADR-0031) reads it off the
 * logic the invoke actually named, so two Machines carrying different `coder`s each resolve their
 * own, and no roster is consulted anywhere (ADR-0049). It is the AUTHOR's declaration, model
 * possibly Open — narrowed to the wire's definition on start (ADR-0054), before anything is
 * admitted and before placement is resolved, so that everything below this line reads a model.
 */
export function agentActorWith(
  portFactory: AgentRunPortFactory,
  declaration: AgentDeclaration,
  options: AgentRunOptions = {},
): AgentLogic {
  const nudgeBudget = options.nudgeBudget ?? 2;
  const runawayBudget = options.runawayBudget ?? 1;
  const memoryKillsReadMs = options.memoryKillsReadMs ?? MEMORY_KILLS_READ_MS;
  const holdsReadMs = options.holdsReadMs ?? HOLDS_READ_MS;
  const sweptReadMs = options.sweptReadMs ?? SWEPT_READ_MS;
  const lossVerdictMs = options.lossVerdictMs ?? LOSS_VERDICT_MS;
  // Typed as the union so BOTH shapes typecheck on an invoke: jr2Setup machines write
  // AgentTurnInput (and the config wrapper finalizes it before the actor ever runs); plain
  // setup() machines must pass the finalized shape themselves — checked loudly below.
  const logic = fromCallback<
    AgentRunReceiveEvent,
    AgentTurnInput | (AgentTurnInput & AgentTurnPlacement) | AgentRunInput
  >((args) => {
    const { system, self, sendBack, receive } = args;
    const input = args.input as AgentRunInput;
    const { instanceId } = input;
    if (!instanceId || !input.agentName) {
      throw new Error(
        `an Agent slot was invoked with unfinalized input — declare it on a jr2Setup(...) machine ` +
          `(\`actors: { <name>: agent(def) }\`, which names the Agent, mints the instance id and ` +
          `derives the menu), or pass \`agentName\`/\`instanceId\`/\`tools\` explicitly`,
      );
    }

    // The second fence (ADR-0054): a Turn is never admitted under an Open model. `jr2 up`'s walk is
    // the first and catches every registered Machine; this one catches what it never walked, and
    // refuses HERE rather than sending a Symbol the wire would drop silently.
    const definition = requireBoundAgent(input.agentName, declaration);

    // Resolve the Harness coordinates (ADR-0016/0031). Explicit input wins (the workspace-less
    // stub path); then the DEFINITION decides: `workspace: "none"` pins the Turn to the Instance
    // Harness always — even inside an enclosing workspace(), because a conversation is an
    // Instance ID on ONE Harness and a continued advisor must land on the server that holds it
    // (definition-wins, ADR-0031); everyone else resolves the nearest enclosing workspace()'s
    // handles — walked structurally via the actor parent chain, so a sibling workspace's handles
    // are unreachable (ADR-0013).
    const binding = runBindingOf(system);
    const workspace = definition.workspace ?? "write";
    // The enclosing workspace()'s handles, walked structurally up the actor parent chain — the
    // Harness coordinates below and the Frame's `cwd` both read them (ADR-0013/0016/0057).
    const ambient = ambientHandlesFor(self);
    let endpoint: string;
    let sandbox: string | undefined;
    // A host with Harness keys dials each Harness on the mutual TLS of the placement that hosts the
    // Turn (ADR-0058). A stated Turn Placement is not one the host resolved: refused, so that no
    // Turn goes to a Harness on the plain path or under another pod's key.
    if (binding.harnessPinned && (input.endpoint !== undefined || input.sandbox !== undefined)) {
      throw new Error(
        `turn ${instanceId}: agent "${input.agentName}" states its Turn Placement ` +
          `(${input.endpoint !== undefined ? `endpoint ${JSON.stringify(input.endpoint)}` : `sandbox ${JSON.stringify(input.sandbox)}`}): ` +
          "this Instance dials each Harness on the mutual TLS of the placement that it resolves (ADR-0058), " +
          "so a Turn takes its Harness from its definition or its enclosing workspace()",
      );
    }
    if (input.endpoint) {
      endpoint = input.endpoint;
      sandbox = input.sandbox;
    } else if (workspace === "none") {
      if (!binding.instanceHarness) {
        throw new Error(
          `turn ${instanceId}: agent "${input.agentName}" has workspace: "none" — its Turn runs on ` +
            `the Instance Harness (ADR-0031), and this host knows no Instance Harness address (a deployed ` +
            `Instance reads it from \`JR2_INSTANCE_HARNESS\`, which \`jr2 up\` sets` +
            (binding.harnessPinned ? ")" : "; tests pass an explicit `endpoint`)"),
        );
      }
      endpoint = binding.instanceHarness;
      // The registration records the PLACEMENT's name as its delivery scope — ADR-0013's
      // doctrine, extended to the second placement: the Instance Harness's Custodian holds a token
      // signed for this name (deploy.ts), so it may speak for the Turns hosted there and for no
      // Workspace's. The Instance token still may (it is the operator, tokens.ts).
      sandbox = INSTANCE_HARNESS_SERVICE;
    } else {
      if (!ambient?.endpoint) {
        throw new Error(
          `turn ${instanceId}: agent "${input.agentName}" has workspace: "${workspace}" — ` +
            "invoke it inside a workspace() (ambient resolution)" +
            (binding.harnessPinned ? "" : ", or pass an explicit `endpoint` (workspace-less stub path)"),
        );
      }
      endpoint = ambient.endpoint;
      sandbox = input.sandbox ?? ambient.sandbox;
    }

    // A Harness in a Custodian is dialed with mutual TLS (ADR-0058), keyed by the SAME name that the
    // registration records as its delivery scope: the pod that hosts this Turn. Resolved before a
    // surface is registered, because the seam throws for a name that is no placement, and a throw
    // after the registration would leave the surface live with no disposer to close it.
    // With the seam, `sandbox` is always set here: a stated Turn Placement is refused above.
    const pinned = sandbox === undefined ? undefined : binding.harnessPinned?.(sandbox);

    // The Frame's other half (ADR-0057): WHERE this Turn works. Resolved HERE, before any surface
    // is registered and before a pod is spent, because the answer is a fact about the run — a
    // Worktree exists only once a run has cut it, so no definition could have named it.
    const cwd = frameCwd(instanceId, input, workspace, ambient);
    const framed: AgentRunInput = cwd === undefined ? input : { ...input, cwd };

    // Register this invocation's event surface (throws on a name outside the INVOKING MACHINE's
    // vocabulary — ADR-0011's invoke-time check, scoped to `self._parent.logic` because names are
    // per-Machine — which errors the run loudly at the invoking state).
    // `signaled`: a Menu pick was delivered in this invocation. It closes the runaway REROLL gate
    // (below): replaying the identical prompt would deliver it again. It does not decide the nudge
    // — the ask-again rule does, from the Allowed picks after the settle, because a delivered pick
    // may leave the Turn open (a mode change, a pick with no target). ONE invocation can hold
    // more than one surface: a runaway reroll (ADR-0035) is a fresh conversation whose menu
    // dials `/mcp/<derived iid>`, so its address must be live too — same defs, same deliver,
    // because whichever conversation answers, it answers THIS invocation.
    let signaled = false;
    // The conversation this turn currently rides — advanced by a runaway reroll (ADR-0035) and,
    // on restore, read back off the ledgered admission's stamp: a reroll is ledgered under the
    // ORIGINAL iid (the persisted input's key) but stamped with its OWN, so a restored run
    // registers, nudges and aborts the LIVE conversation, never the dead original the Harness
    // already ended.
    let currentIid = input.attach?.instanceId ?? instanceId;
    const defs = resolveAccepts(self, input.tools);
    // The Menu (ADR-0029): resolved against the same vocabulary, and served as the tools block.
    const menu = resolveAccepts(self, input.menu ?? input.tools);
    const disposers: Array<() => void> = [];
    // Who this Turn's picks are from (ADR-0015): the slot, written on every event it delivers; and
    // the invoke id that finds its state in the Machine. Both static, so a restore recomputes them.
    const seat = { sender: { party: "agent", id: input.agentName } as const, invokeId: self.id };
    // This Agent's continued conversation in this Machine (ADR-0057) — the base id the epoch ledger
    // burns. This Turn is PART of it only when it continues it: a fresh Turn is new by definition.
    const conversation = continuedIid(self._parent, binding.runId, input.agentName);
    // This Agent's slot (ADR-0076): the same identity without the run id. The Harness states it on
    // every control request, and the Orchestrator speaks here only for it.
    const slot = agentSlot(self._parent, input.agentName);
    // The iids whose surface the Harness has read (see `carried` below).
    const served = new Set<string>();
    // Per iid, the notices a step boundary's surface read reserved and the Harness has not yet
    // acknowledged (ADR-0062): by the id the read named, every id it stands for — equal notices
    // are said once — and what each was raised as, for `reraiseUnheard`.
    const boundary = new Map<
      string,
      Map<string, Array<{ id: string; raised: { notice: LedgerBody; source?: string } }>>
    >();
    const registerSurface = (iid: string) =>
      disposers.push(
        binding.table.register({
          address: agentAddress(iid),
          runId: binding.runId,
          kind: "agent",
          id: iid,
          defs,
          menu,
          sandbox,
          slot,
          boundaryNotices: () => readBoundary(iid),
          noticesHeard: (ids) => boundaryHeard(iid, ids),
          deliver: (event) => {
            signaled = true;
            // The settlement-pick marker (ADR-0023), BEFORE the delivery moves the Machine: the pick
            // must land on the feed ahead of the status delta it causes, or the narrative reads
            // effect-then-cause. The sender is the Orchestrator's field, not the pick's payload: the
            // printed conversation shows what the Agent picked, nothing more.
            const { type, [SENDER_KEY]: _sender, ...payload } = event;
            binding.marker?.({
              kind: "pick",
              agent: input.agentName,
              endpoint,
              event: type,
              ...(Object.keys(payload).length ? { payload } : {}),
            });
            sendBack(event);
          },
          // The Harness read this Turn's surface: it has the Turn in hand, and prompts it.
          served: () => served.add(iid),
          // The state that invoked us — the machine the menu derived from, so the only one whose
          // guards can say whether a pick would move anything (ADR-0029). Same `_parent` the ambient
          // walk above uses; structural, so a sibling's snapshot is unreachable.
          invoker: self._parent,
          ...seat,
          // Where a pick's answer goes when its route leaves the Agent's state (ADR-0024): the
          // conversation this Turn continues, and none for a fresh Turn — no later Turn heard it.
          ...(input.continuation ? { conversation } : {}),
        }),
      );
    registerSurface(currentIid);

    const client = portFactory(endpoint, pinned);
    // When this Turn started: a memory kill that ended the Harness before it is not this Turn's
    // (ADR-0061). Undefined from a backend that cannot see the container — and never throws:
    // naming the fault is a courtesy, the fault itself lands either way.
    // Read back on a restore: the start is the Turn's, not this process's.
    const turnStarted = input.attach?.turnStarted ? new Date(input.attach.turnStarted) : new Date();
    // The labels of this Turn's metrics (ADR-0087): the Agent's name in its Machine, or `chart`
    // for an Agent that a Chart minted. The name counts only when it is the slot key that the
    // invoking Machine started the Agent by, a literal of that Machine (jr2Setup writes the key):
    // a plain `setup()` Machine can pass an `agentName` that the run computed, which counts as
    // `other`.
    const turnLabels: TurnLabels = {
      agent: isChartAgent(logic)
        ? ("chart" satisfies typeof CHART_WORD)
        : self.src === input.agentName
          ? input.agentName
          : ("other" satisfies typeof OTHER_WORD),
    };
    // The keys of this Turn on each of its tap events (ADR-0087): the Turn ID, when the invocation
    // has one, and the invocation's Instance ID, the key of its ledger entry.
    const turnKeys: TurnKeys = { ...(input.turnId === undefined ? {} : { turnId: input.turnId }), key: instanceId };
    // What this Turn can call, by the names that its engine prints (ADR-0087): its Working tools,
    // its Menu's events and its MCP servers.
    const turnNames: TurnNames = {
      working: workingToolNames(definition),
      menu: [...menu.keys()],
      mcp: (definition.mcp ?? []).map((m) => m.server),
    };
    // Tell the run's tap of a fact of this Turn. A count never throws to the Turn.
    const tell = (event: RunTapEvent): void => {
      try {
        binding.tap?.(event);
      } catch {
        // A count changes nothing that the Turn does.
      }
    };
    // Set by `fault()`: the Turn ended with its `agent.fault`.
    let faulted = false;
    /** The reason of that `agent.fault`, which the run's record keeps (`turnEnded`). */
    let faultReason: string | undefined;
    const memoryFault = (name: string): Promise<MemoryKill | undefined> =>
      binding.sandbox?.memoryFault(name, turnStarted).catch(() => undefined) ?? Promise.resolve(undefined);
    // Replaced after a Harness restart that cut the Turn while its state was busy: the cut aborted it.
    let controller = new AbortController();

    // Shared per run, created on demand so the ordering guarantee holds for any binding.
    const pendingAborts = (binding.pendingAborts ??= new Map<string, Promise<void>>());
    let stopped = false;

    // A Harness restart ends its Turns (ADR-0021): the Submission it held is cut (ADR-0031 keeps
    // the conversation, not the Turn), and a Harness that crash-loops only ever refuses
    // connections, so `wait` would reconnect forever. The watch sees the restart count pass its value at this Turn's
    // admission, and the Turn fails at once — not its Workspace: the pod and `/work` survive.
    // Sandbox Workspaces only: the Instance Harness is a StatefulSet the watch does not see, and
    // its rebuilt stream settles the Turn `failed` instead (ADR-0031, `settledByRestart`).
    let heardRestarts: HarnessRestarts | undefined;
    let restartMark = input.attach?.harnessRestarts;
    let restarted: HarnessRestarts | undefined;
    // Whether a Harness has answered an admission of this Turn — before that there is nothing to
    // lose, and nothing to hold a restart count against.
    let admitted = input.attach !== undefined;
    if (workspace !== "none" && sandbox !== undefined && binding.sandbox !== undefined) {
      disposers.push(
        binding.sandbox.harnessRestarts(sandbox, (seen) => {
          heardRestarts = seen;
          if (stopped || restarted !== undefined || !admitted) return;
          if (restartMark === undefined) {
            restartMark = seen.restartCount;
            return;
          }
          if (seen.restartCount > restartMark) {
            restarted = seen;
            controller.abort(new Error("the Harness restarted"));
          }
        }),
      );
    }
    // Ledgered under the ORIGINAL iid — the persisted input's key, like a nudge's — with the
    // LIVE conversation stamped on the record, so a restore settle-follows the live submission
    // AND re-addresses it (see `currentIid` above). The notices the admission carried are
    // delivered by this same write (ADR-0062).
    // The conversation is a member of its Workspace's audiences from this save on (ADR-0062).
    const ledger = (admission: AgentAdmission, delivered: readonly string[], taker: string) =>
      binding.recordAdmission?.(
        instanceId,
        {
          ...admission,
          instanceId: currentIid,
          agent: input.agentName,
          model: input.model ?? definition.model,
          endpoint,
          ...(sandbox === undefined ? {} : { sandbox }),
          slot,
          ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
          paths: withPath(binding.admissionOf?.(instanceId)?.paths, actorPath(self)),
        },
        delivered,
        taker,
        noticeWorkspace === undefined
          ? undefined
          : { workspace: noticeWorkspace, slot, continued: Boolean(input.continuation) && taker === conversationIid() },
      );

    // Where this Turn hears notices (ADR-0062). Its continued conversation's — the base id the
    // epoch ledger burns — only when it CONTINUES one: a fresh Turn is new by definition, and the
    // notice waits for the `continue` whose context is gone. Its Workspace's only when it works in
    // one: a Menu-only Agent hears conversation notices alone.
    const noticeWorkspace = workspace !== "none" ? sandbox : undefined;
    const noticeScope: NoticeScope = {
      ...(input.continuation ? { conversation } : {}),
      ...(noticeWorkspace !== undefined ? { workspace: noticeWorkspace } : {}),
      slot,
    };
    // The Instance ID of the continued conversation this Turn rides — its epoch's spelling, which
    // the minted `instanceId` is. A fresh Turn has none.
    const conversationIid = (): string | undefined => (input.continuation ? instanceId : undefined);
    // The run's record of what went wrong (ADR-0087). Each witness gives the key that the
    // Incident's own facts make, so a second witness, or a replayed stream, adds nothing. The keys of
    // a Sandbox's Incidents have its pod's UID, from the watch, or its name when the watch gave none.
    // Nothing here changes what an Agent is told.
    const podUid = (): string | undefined => heardRestarts?.sandboxUid;
    const recordFound = (found: { key: string; incident: Incident } | undefined): void => {
      if (found !== undefined) binding.incident?.(found.key, found.incident);
    };
    const recordKills = (kills: readonly ListedKill[]): void => {
      if (noticeWorkspace === undefined) return;
      for (const kill of kills) recordFound(killIncident(podUid() ?? noticeWorkspace, kill, noticeWorkspace));
    };
    const where = (): { workspace?: string; agent: string; instanceId: string } => ({
      ...(noticeWorkspace === undefined ? {} : { workspace: noticeWorkspace }),
      agent: input.agentName,
      instanceId: currentIid,
    });
    // A Settlement that says its Harness restarted can come before the watch's count does
    // (ADR-0021): the pod is read once, for a count above the Turn's mark, at most
    // `RESTART_READ_MS`, and its restarts are recorded. The Workspace's own watch records the same keys.
    const readRestarts = (): void => {
      const port = binding.sandbox;
      const name = noticeWorkspace;
      const record = binding.incident;
      if (port === undefined || name === undefined || record === undefined) return;
      if (typeof port.harnessRestarts !== "function") return;
      const mark = restartMark;
      let done = false;
      let unsubscribe = (): void => {};
      const finish = (seen?: HarnessRestarts): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        unsubscribe();
        if (seen === undefined) return;
        const now = new Date().toISOString();
        for (const r of restartIncidents(seen.custodianUid ?? name, seen, now, name)) record(r.key, r.incident);
      };
      const timer = setTimeout(() => finish(), RESTART_READ_MS);
      timer.unref?.();
      unsubscribe = port.harnessRestarts(name, (seen) => {
        if (mark === undefined || seen.restartCount > mark) finish(seen);
      });
      if (done) unsubscribe();
    };
    // The Submissions whose Usage this actor gave to the run's record (ADR-0087): each one once,
    // whichever read comes first. The ledger's mark (`usageCounted`) does the same across a restore.
    const counted = new Set<string>();
    if (input.attach !== undefined && input.attach.usageCounted === input.attach.submissionId) {
      counted.add(input.attach.submissionId);
    }
    // The Submissions that this actor admitted or re-attached: the only ones that its stop reads on.
    // A continued Turn that stops before its first admission finds its predecessor's entry under
    // the same key, and that predecessor read it already.
    const own = new Set<string>(input.attach !== undefined ? [input.attach.submissionId] : []);
    // Tell the tap that the Turn took a Notice of this kind (ADR-0087).
    const tellNotice = (notice: Notice["kind"]): void =>
      tell({ type: "turn-notice", at: Date.now(), notice, ...turnKeys, labels: turnLabels });
    // Tell the tap that the read of one Submission's Usage ended (ADR-0087): counted, not known, or
    // with nothing to count.
    const tellUsage = (submissionId: string, usage: TurnUsage): void =>
      tell({ type: "turn-usage", at: Date.now(), submissionId, usage, ...turnKeys, labels: turnLabels });
    // Count the Usage of one Submission on the run's record: its Settlement's, or not known. The
    // row is the Agent's slot name and the Turn's model. True when this call counted it.
    const count = (admission: AgentAdmission, settlement: Settlement | "unknown"): boolean => {
      if (binding.used === undefined || counted.has(admission.submissionId)) return false;
      counted.add(admission.submissionId);
      // False: the record counted it as not known at the open of its read, and this count adds nothing.
      const took = binding.used(
        instanceId,
        {
          ...admission,
          agent: admission.agent ?? input.agentName,
          model: admission.model ?? input.model ?? definition.model,
        },
        settlement,
        turnLabels,
      );
      tellUsage(admission.submissionId, took === false ? "unknown" : turnUsageOf(settlement));
      return true;
    };
    // What a Settlement tells the record: the Usage of its Submission; its `report`, folded into its
    // Sandbox's figures; an error of its model provider; a restart of its Harness. A Sandbox's
    // report only: the Instance Harness has none.
    const witnessSettlement = (settlement: Settlement | void | undefined, admission: AgentAdmission): void => {
      if (typeof settlement !== "object" || settlement === null) return;
      const { submissionId } = admission;
      count(admission, settlement);
      const id = typeof settlement.submissionId === "string" ? settlement.submissionId : submissionId;
      if (settlement.report !== undefined && noticeWorkspace !== undefined) {
        const uid = podUid();
        binding.settled?.(
          { workspace: noticeWorkspace, ...(uid === undefined ? {} : { sandboxUid: uid }) },
          settlement.report,
        );
      }
      const error = settlement.error;
      const message = typeof error?.message === "string" ? { message: error.message } : {};
      if (typeof error?.provider === "object" && error.provider !== null) {
        binding.incident?.(incidentKey.providerError(id), {
          kind: "provider-error",
          at: new Date().toISOString(),
          ...where(),
          limit: error.provider.limit === true,
          ...message,
        });
      }
      if (settlement.outcome !== "failed" || error?.type !== SUBMISSION_HARNESS_RESTARTED) return;
      if (sandbox === INSTANCE_HARNESS_SERVICE) {
        // The Instance Harness is on no watch: its rebuilt stream is the witness, keyed by the new
        // Harness's `boot`, or by the Submission it cut when the Settlement has none.
        const boot = typeof error.boot === "string" ? error.boot : undefined;
        binding.incident?.(incidentKey.instanceRestart(boot ?? id), {
          kind: "harness-restart",
          at: new Date().toISOString(),
          agent: input.agentName,
          instanceId: currentIid,
          harness: "instance",
        });
      } else readRestarts();
    };
    const settlementOf = (err: unknown): Settlement | undefined =>
      typeof err === "object" && err !== null ? (err as { settlement?: Settlement }).settlement : undefined;
    // No `agent`: the notice names no Turn — what the pod's list says (below).
    // No `limit`: the sizes read were not sizes, and the notice says none.
    // `processes`: a kernel kill that the guard counted, which ended those processes alone, and
    // `cause`, why the kernel killed, where the guard could tell.
    const memoryLimit = ({
      limit,
      peak,
      agent,
      processes,
      cause,
    }: {
      limit?: string;
      peak?: string;
      agent?: string;
      processes?: number;
      cause?: KillCause;
    }): Notice => ({
      kind: "memory-limit",
      scope: "workspace",
      ...(agent === undefined ? {} : { agent }),
      ...(limit === undefined ? {} : { limit, ...(peak === undefined ? {} : { peak }) }),
      ...(processes === undefined ? {} : { processes, ...(cause === undefined ? {} : { cause }) }),
    });
    // The Harness's guard killed this Workspace's processes while this Turn's Submission ran
    // (ADR-0061, layer 4), read on its stream while the wait is live — so the notice can name this
    // Turn's Agent. A stopped actor's last poll names nothing: the state that asked for the Turn has
    // exited, and the pod's list carries the kill. Keyed by the kill's id, so a second running
    // conversation's stream, or the pod's list, adds nothing.
    // The kill cut this Turn (D4 rule 2): its Agent's next Turn retries the broken work, and hears it.
    const onMemoryLimit = (kill: StreamedKill): void => {
      // The record keeps a kill of the guard with the processes that held the most memory, for a
      // person (ADR-0087), at the time the Harness gives for the kill: a stream can be read long
      // after it (a restore reads it again). An event with no time, and a kernel kill that the guard
      // counted, go to the pod's list, which the next admission and the read before the delete
      // read. No `agent`: the guard killed the processes of every Agent in the Sandbox, and this
      // Turn's Agent is only the first that heard it. The list names the Agent that it told.
      if (noticeWorkspace !== undefined && kill.processes === undefined && kill.at !== undefined) {
        binding.incident?.(incidentKey.memoryKill(podUid() ?? noticeWorkspace, kill.id), {
          kind: "memory-kill",
          at: kill.at,
          workspace: noticeWorkspace,
          ...(kill.peak === undefined ? {} : { peak: kill.peak }),
          ...(kill.limit === undefined ? {} : { limit: kill.limit }),
          ...(kill.top?.length ? { top: kill.top } : {}),
        });
      }
      if (stopped || noticeWorkspace === undefined) return;
      binding.raiseNotice?.(
        memoryLimit({
          limit: kill.limit,
          peak: kill.peak,
          processes: kill.processes,
          cause: kill.cause,
          agent: input.agentName,
        }),
        noticeWorkspace,
        kill.legacy ? kill.id : guardSource(noticeWorkspace, kill.id),
        [],
        { retry: { slot, cut: currentIid }, at: new Date().toISOString() },
      );
    };
    // …but a stream is not every kill's path. A kill while no Submission ran — a process an earlier
    // Turn left running, killed while the workflow waited at a Gate — is on no stream, and a kill
    // after a wait stopped (the Agent's state exited, its abort not yet landed) is on a stream that
    // no one reads. The Harness keeps every kill, so the pod's list is read before notices are
    // taken, and this admission carries what it finds. Keyed as on the stream: the ledger's `seen`,
    // persisted with the run, makes a kill read on both paths, or read again after a restart of
    // either side, one notice. The notice names no Turn: the list cannot say whose Turn a kill
    // ended. One read raises the newest kill's notice, and the older kills in it are only marked
    // seen, so they never give a notice — except, when the newest is a kernel kill that the guard
    // counted (ADR-0061), the newest kill that ended every process. A read that fails or times out
    // is none: the list keeps the kill, and the next admission reads again.
    //
    // The Turn's first read sets its `killMark`, the newest kill it saw, ledgered with every
    // admission of the Turn. Answers the sources a nudge or a wake of THIS conversation may carry:
    // the kills after that mark — none from before the Turn, which would tell the Agent that
    // processes it started in this Turn died — and after the newest kill its own `bash` call
    // answered, whose answer said all its processes died. Those stay pending for the next Turn.
    // Only when the first read failed is the Turn's start time the mark, held against `at`.
    // A restart of the Sandbox's container (ADR-0061, layer 5): a kernel kill of the container, or
    // a kill of the guest agent, which on Kata the kubelet reports as `Error`, exit 137. The guest
    // agent ends with the container, and the kubelet starts it again. The Harness is in the
    // Custodian and lives, so no list of its guard keeps the end and no Turn faults on it. But the
    // Workspace object's status keeps the `sandbox` container's last end, and the watch keeps it
    // until the next end. So before each admission into the Workspace, and at each step boundary of
    // the open Turn (`readBoundary`), a new last end raises the notice: each process ended, and only
    // `/work` and the volumes stayed. The memory cause and the limit are said only for an end
    // `OOMKilled`; another end says no cause. Keyed by the end's `finishedAt`, as the fault keys a
    // memory kill: one notice for one end, whichever path saw it first, and none again after a
    // restart of either side. It names no Turn: the end cannot say whose Turn it was. A watch that
    // has not listed yet says nothing; the next read asks again. Not after a restart of the Harness
    // that this Turn's watch saw: the Turn faults on it, or is re-admitted, and the fault's notice
    // names this Turn's Agent — a raise here would take its source first. The status is hostile
    // data, so an end whose `finishedAt` is not a time is none.
    let toldEnd: string | undefined;
    const hearKernelKill = async (): Promise<void> => {
      if (restarted !== undefined || noticeWorkspace === undefined) return;
      const last = heardRestarts?.sandboxLastTerminated;
      const at = last?.finishedAt;
      if (at === undefined || at === toldEnd || at.length > 64 || !Number.isFinite(Date.parse(at))) return;
      toldEnd = at;
      let limit: string | undefined;
      if (last?.reason === OOM_KILLED) {
        const kill = await binding.sandbox?.memoryFault(noticeWorkspace, new Date(at)).catch(() => undefined);
        if (kill?.at === at) limit = kill.limit;
      }
      recordFound(containerEndIncident(podUid() ?? noticeWorkspace, last!, noticeWorkspace, limit));
      binding.raiseNotice?.(
        {
          kind: "sandbox-restart",
          scope: "workspace",
          ...(last?.reason === OOM_KILLED ? { cause: "memory", ...(limit === undefined ? {} : { limit }) } : {}),
        },
        noticeWorkspace,
        kernelSource(noticeWorkspace, at),
        [],
        { at },
      );
    };
    let killMark = input.attach?.killMark;
    let firstRead = input.attach === undefined;
    // `known: false`: the read could not tell, so which kills this conversation was told is not
    // known either — an admission of the same Turn then takes no guard kill at all.
    const hearPodKills = async (): Promise<{ known: boolean; unsaid: string[]; said: string[] }> => {
      const none = { known: true, unsaid: [], said: [] };
      if (noticeWorkspace === undefined) return none;
      const first = firstRead;
      firstRead = false;
      let kills: ListedKill[] | undefined;
      try {
        kills = await client.memoryKills({
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(memoryKillsReadMs)]),
        });
      } catch (err) {
        // Stopped while it read: nothing more is admitted, and nothing is taken.
        if (controller.signal.aborted) throw err;
        return { ...none, known: false };
      }
      // Could not tell: no mark — an empty list is not what was seen — so the clock is the mark.
      if (kills === undefined) return { ...none, known: false };
      recordKills(kills);
      if (first) killMark = kills.at(-1)?.id ?? NO_KILLS;
      const newest = kills.at(-1);
      if (newest === undefined) return none;
      // The newest kill of every process tells what each older kill told, and the older ones are
      // only marked seen. A kernel kill that the guard counted (`processes`) ended those processes
      // alone, so each one after the newest kill of every process is raised too, in order, under
      // its own source: one that a stream raised already adds nothing, and the ledger says the
      // others with the sum of their counts (`take`), so that the Agent does not hear less than
      // happened. With no kill of every process in the list, each kernel kill in it is raised.
      let lastAll = -1;
      kills.forEach((kill, i) => {
        if (kill.processes === undefined) lastAll = i;
      });
      const raised = newest.processes === undefined ? [newest] : kills.slice(Math.max(lastAll, 0));
      for (const kill of raised) {
        binding.raiseNotice?.(
          memoryLimit({ limit: kill.limit, peak: kill.peak, processes: kill.processes, cause: kill.cause }),
          noticeWorkspace,
          guardSource(noticeWorkspace, kill.id),
          kills.filter((k) => !raised.includes(k)).map((k) => guardSource(noticeWorkspace, k.id)),
          { at: kill.at, told: kill.told.map((t) => t.instanceId) },
        );
      }
      applyTold(kills);
      const toldHere = (kill: ListedKill): boolean =>
        kill.told.some((t) => t.agent === input.agentName && t.instanceId === currentIid);
      // The first kill after the Turn's mark. A mark no longer in the bounded list is older than
      // every kill in it.
      let from = 0;
      kills.forEach((kill, i) => {
        if (kill.id === killMark || toldHere(kill)) from = i + 1;
      });
      const inThisTurn = (kill: ListedKill): boolean =>
        killMark !== undefined || Date.parse(kill.at) >= turnStarted.getTime() - KILL_CLOCK_SKEW_MS;
      const unsaid = kills.slice(from).filter(inThisTurn);
      return {
        known: true,
        unsaid: unsaid.map((kill) => guardSource(noticeWorkspace, kill.id)),
        said: kills.filter((kill) => !unsaid.includes(kill)).map((kill) => guardSource(noticeWorkspace, kill.id)),
      };
    };

    // The conversations each listed kill's `bash` answer told leave its audience (D4 rule 3) — a
    // kill raised off a stream before its answer returned is found here too.
    const applyTold = (kills: readonly ListedKill[]): void => {
      if (noticeWorkspace === undefined) return;
      const told = kills
        .filter((kill) => kill.told.length > 0)
        .map((kill) => ({ source: guardSource(noticeWorkspace, kill.id), takers: kill.told.map((t) => t.instanceId) }));
      if (told.length > 0) binding.noticesTold?.(told);
    };
    // The step boundary's read (ADR-0062): this conversation's pending notices in their audience,
    // reserved for this Turn until the Harness acknowledges the append. A guard kill's audience
    // leaves out the conversations its `bash` answer told, which only the pod's list says — so when
    // one is among them, the list is read first, and a read that could not tell takes no guard kill.
    const readBoundary = async (iid: string): Promise<Array<{ id: string; notice: LedgerBody }>> => {
      if (stopped || iid !== currentIid || binding.takeNotices === undefined) return [];
      // A restart of the Sandbox's container since the last read is told at this step boundary too
      // (ADR-0061, layer 5), not only at the next admission.
      await hearKernelKill();
      if (stopped || iid !== currentIid) return [];
      const scope: NoticeScope = { ...noticeScope, taker: iid };
      if (noticeWorkspace !== undefined) {
        const guard = guardSource(noticeWorkspace, "");
        if ((binding.peekNotices?.(scope) ?? []).some((p) => p.source?.startsWith(guard))) {
          let kills: ListedKill[] | undefined;
          try {
            kills = await client.memoryKills({
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(memoryKillsReadMs)]),
            });
          } catch {
            kills = undefined;
          }
          if (kills === undefined) scope.exceptPrefix = guard;
          else {
            recordKills(kills);
            applyTold(kills);
          }
        }
      }
      if (stopped || iid !== currentIid) return [];
      const taken = binding.takeNotices(scope);
      const held = boundary.get(iid) ?? new Map();
      // Each notice is said once, as an admission says it (`sayOnce`, with the sum of the counts of
      // kernel kills), under the id of the first notice it says; the others are held with it.
      const raisedAll = taken.ids.map((_, i) => taken.raised?.[i] ?? { notice: taken.notices[i]! });
      const { said, into } = sayOnce(raisedAll.map((r) => r.notice));
      const out: Array<{ id: string; notice: LedgerBody }> = [];
      taken.ids.forEach((id, i) => {
        const raised = raisedAll[i]!;
        const place = into[i]!;
        if (out[place] === undefined) {
          held.set(id, [{ id, raised }]);
          out[place] = { id, notice: said[place]! };
        } else held.get(out[place]!.id)!.push({ id, raised });
      });
      if (held.size > 0) boundary.set(iid, held);
      return out;
    };
    // A step boundary whose notices the Harness did not append — a stopped model with no Allowed
    // picks, or a Turn ending as it read (`between-steps.ts`) — holds them until the next admission
    // of the conversation, which takes them again: a wake or a nudge carries them (ADR-0062).
    const releaseBoundary = (iid: string): void => {
      const held = boundary.get(iid);
      if (held === undefined) return;
      boundary.delete(iid);
      binding.releaseNotices?.(
        [...held.values()].flatMap((hs) => hs.map((h) => h.id)),
        iid,
      );
    };
    // The Harness appended them: heard in this conversation, in one save. An id this read did not
    // name changes nothing.
    const boundaryHeard = (iid: string, ids: readonly string[]): number => {
      const held = boundary.get(iid);
      if (held === undefined) return 0;
      // What each id that the read named said: the first notice that it stands for.
      const said = ids.flatMap((id) => held.get(id)?.[0]?.raised.notice ?? []);
      const heard = ids.flatMap((id) => held.get(id) ?? []);
      for (const id of ids) held.delete(id);
      if (held.size === 0) boundary.delete(iid);
      if (heard.length === 0) return 0;
      binding.acknowledgeNotices?.(
        heard.map((h) => h.id),
        iid,
      );
      // The Turn took these Notices at its step boundary (ADR-0087): their kinds alone.
      for (const notice of said) if (notice.kind !== "steering") tellNotice(notice.kind);
      const bucket = carriedBy.get(iid) ?? { heard: [], unheard: [], task: false, fresh: [] };
      bucket.heard.push(...heard.map((h) => h.raised));
      carriedBy.set(iid, bucket);
      return ids.filter((id) => heard.some((h) => h.id === id)).length;
    };

    // The Turn's admission and a reroll's carry the pending notices in scope — a reroll's
    // conversation is fresh, and has heard nothing. A nudge's and a wake's carry only the guard
    // kills of this Turn that came after its own `bash` call's last kill verdict (`hearPodKills`):
    // they re-prompt the Turn within itself (ADR-0016), so a kill that verdict covers is already in
    // its context, and is for the next Turn in the Workspace (ADR-0062). A later kill — while its
    // model wrote text, while it waited for its wake, or answered in another conversation — this
    // Agent was never told. Reserved
    // first, so no concurrent admission carries them too; delivered by the ledger write; released
    // when the admission fails, for the next one to carry.
    //
    // What the last carrying admission took, and under which iid: delivered is not HEARD. If this
    // actor ends the Turn before the Harness reads that iid's surface, the Harness finds the Turn
    // over and settles it with no model asked (ADR-0026) — so `abandon` raises them again.
    // Per conversation the Turn admitted on: the notices its admissions carried — `unheard` since
    // the Harness last read its surface, `heard` before that — and whether an unheard one carried
    // the Turn's task. Collected across the Turn, so a re-admission onto a lost conversation tells
    // the Agent all of them again.
    type Raised = { notice: LedgerBody; source?: string };
    // `fresh`: a fresh Turn's "this conversation is new", which rides an admission as `extra` and so
    // is kept in no ledger — an unread one is carried again by the next re-admission.
    const carriedBy = new Map<string, { heard: Raised[]; unheard: Raised[]; task: boolean; fresh: Notice[] }>();
    // `notices`: "turn" takes every notice in scope; "same-turn" too, but the guard kills the Turn's own
    // conversation was told (a re-admission after a cut continues the same Turn); "nudge" takes the
    // guard kills this conversation was not told alone.
    // `include`: sources restored for this admission, taken whatever the scope leaves out. `task`:
    // this admission's prompt holds the Turn's task. `kept`: the admission is for a conversation
    // that `holds` said the Harness keeps; a Harness that keeps none refuses it (`isNotKept`), and
    // the refusal is thrown as any failed admission is.
    const admitTurn = async (
      turn: AgentRunInput,
      opts: {
        notices: "turn" | "same-turn" | "nudge";
        extra?: Notice[];
        include?: readonly string[];
        task?: boolean;
        kept?: boolean;
      } = { notices: "turn", task: true },
    ) => {
      await hearKernelKill();
      const { known, unsaid, said } = await hearPodKills();
      releaseBoundary(turn.instanceId);
      // The conversation that takes a Workspace notice (ADR-0062): the one this admission rides, its
      // Instance ID. A continued Turn's is the continued conversation's; a fresh Turn's, a reroll's
      // and a burned conversation's successor's are each a new conversation, which has heard none.
      // A Workspace notice is delivered once in each, so every conversation in the Workspace hears
      // it — each child of a Pool has its own — and no conversation hears it twice.
      const taker = turn.instanceId;
      // A read that could not tell leaves the same Turn no way to know which kills its own `bash`
      // reported: it takes none, as a nudge takes none then, and they stay for the next Turn.
      const sameTurn: NoticeScope = known
        ? { ...noticeScope, taker, except: said }
        : {
            ...noticeScope,
            taker,
            ...(noticeWorkspace === undefined ? {} : { exceptPrefix: guardSource(noticeWorkspace, "") }),
          };
      const scope: NoticeScope | undefined =
        opts.notices === "turn"
          ? { ...noticeScope, taker, turn: true }
          : opts.notices === "same-turn"
            ? sameTurn
            : unsaid.length > 0
              ? { workspace: noticeWorkspace, taker, only: unsaid }
              : undefined;
      const none = { ids: [] as string[], notices: [] as LedgerBody[], raised: [] as Raised[] };
      const restored =
        opts.include && opts.include.length > 0
          ? (binding.takeNotices?.({ ...noticeScope, taker, only: opts.include }) ?? none)
          : none;
      const main = (scope ? binding.takeNotices?.(scope) : undefined) ?? none;
      const taken = {
        ids: [...restored.ids, ...main.ids],
        notices: [...restored.notices, ...main.notices],
        raised: [
          ...(restored.raised ?? restored.notices.map((notice) => ({ notice }))),
          ...(main.raised ?? main.notices.map((notice) => ({ notice }))),
        ],
      };
      // `extra`: a notice this admission carries straight from the actor, never kept — the answer a
      // cut pick never got (ADR-0031), whose one path to the model is this admission. One "this
      // conversation is new" is enough, whichever path brought it.
      let fresh = false;
      const bodies = [...taken.notices, ...(opts.extra ?? [])].filter((n) => {
        if (n.kind !== "conversation-new") return true;
        if (fresh) return false;
        fresh = true;
        return true;
      });
      // The two kinds of body ride the admission apart (ADR-0062): a notice is a fact, and a
      // Steering message an author's text, which the Harness frames by its author.
      const notices = bodies.filter((n): n is Notice => n.kind !== "steering");
      const steering = bodies.filter((n): n is SteeringMessage => n.kind === "steering");
      // `served` is per Instance ID, and a nudge or a wake reuses the Turn's: it must be read again
      // before this admission counts as heard (`reraiseUnheard`). An admission that fails puts the
      // mark back — what an earlier one carried was heard.
      const heard = served.has(turn.instanceId);
      served.delete(turn.instanceId);
      let admission: AgentAdmission;
      try {
        admission = await client.admit(turn, {
          definition,
          slot,
          signal: controller.signal,
          ...(notices.length ? { notices } : {}),
          ...(steering.length ? { steering } : {}),
          ...(opts.kept ? { kept: true } : {}),
        });
      } catch (err) {
        binding.releaseNotices?.(taken.ids, taker);
        if (heard) served.add(turn.instanceId);
        throw err;
      }
      // The mark is taken once the Harness has ANSWERED: a restart before the answer took the
      // admission with it, and the conversation's 404 says so; a restart after it is this Turn's.
      // Unheard yet (the watch has not listed), the first count heard is the mark.
      admitted = true;
      own.add(admission.submissionId);
      restartMark = heardRestarts?.restartCount;
      if (restartMark !== undefined) admission = { ...admission, harnessRestarts: restartMark };
      // The Turn's task rides every ledgered admission: a restore drops `prompt`.
      const task = input.prompt ?? input.attach?.task;
      if (task !== undefined) admission = { ...admission, task };
      // Every Turn keeps its start across a restore; a Turn in a Workspace keeps its kill mark too.
      admission = { ...admission, turnStarted: turnStarted.toISOString() };
      if (noticeWorkspace !== undefined && killMark !== undefined) admission = { ...admission, killMark };
      ledger(admission, taken.ids, taker);
      // The Turn took these Notices (ADR-0087): their kinds alone, never a Steering message.
      for (const notice of notices) tellNotice(notice.kind);
      const bucket = carriedBy.get(turn.instanceId) ?? { heard: [], unheard: [], task: false, fresh: [] };
      if (heard) {
        bucket.heard.push(...bucket.unheard);
        bucket.unheard = [];
        bucket.task = false;
        bucket.fresh = [];
      }
      bucket.unheard.push(...taken.raised);
      if (opts.task) bucket.task = true;
      if (!input.continuation) bucket.fresh.push(...(opts.extra ?? []).filter((n) => n.kind === "conversation-new"));
      carriedBy.set(turn.instanceId, bucket);
      return admission;
    };
    // The notices unheard admissions carried, pending again for the next Turn in their scope —
    // each WITH the source it was raised with, so a take by source finds it and no equal notice of
    // another source swallows it. `lost`: the current conversation, which heard the rest, is gone,
    // so they are unheard too. Answers the sources restored, which a re-admission of the same Turn
    // takes whatever else it leaves out.
    const reraiseUnheard = (lost = false): string[] => {
      const restored: string[] = [];
      for (const [iid, bucket] of carriedBy) {
        const gone = lost && iid === currentIid;
        const read = served.has(iid) && !gone;
        const again = [...(gone ? bucket.heard : []), ...(read ? [] : bucket.unheard)];
        if (gone) bucket.heard = [];
        if (!read) bucket.unheard = [];
        for (const { notice, source } of again) {
          const to = notice.scope === "conversation" ? conversation : notice.scope === "slot" ? slot : noticeWorkspace;
          if (to === undefined) continue;
          // A Workspace notice is pending again for the conversation that carried it, which did not
          // hear it; the others it reached keep theirs.
          if (binding.restoreNotice) binding.restoreNotice(notice, to, source, iid);
          else if (notice.kind !== "steering") binding.raiseNotice?.(notice, to);
          if (source !== undefined) restored.push(source);
        }
      }
      return restored;
    };

    const abandon = () => {
      if (stopped) return;
      stopped = true;
      // What ended the Turn, read while its registration is still there (ADR-0024).
      const byPick = binding.turnEndedByPick?.(currentIid) === true;
      const pick = byPick ? binding.lastPickOf?.(currentIid) : undefined;
      for (const dispose of disposers.splice(0)) dispose();
      // Stop consuming the stream. The remote end of the turn is the next paragraph.
      controller.abort();
      // The Turn is not open now: it ended, or the host parked it (ADR-0087).
      if (binding.openTurns?.get(instanceId) === turnLabels) binding.openTurns.delete(instanceId);
      // A turn ends with the state that asked for it (ADR-0024) — whatever ended the invocation:
      // the Agent's own pick settling the state, an `after:` timeout, an ancestor transition, a
      // Pool cancelling a child. The one exception is the host stopping the run for its own
      // reasons, which ADR-0007's restore re-attaches to.
      if (binding.hostStopping) return;
      // The Turn ended (ADR-0087): by its pick, by its fault, or aborted by anything else.
      const endCause: (typeof TURN_END_CAUSES)[number] = byPick ? "pick" : faulted ? "fault" : "aborted";
      const endedAt = Date.now();
      binding.turnEnded?.(instanceId, {
        cause: endCause,
        at: new Date(endedAt).toISOString(),
        ...(pick !== undefined ? { pick } : {}),
        ...(endCause === "fault" && faultReason !== undefined ? { reason: faultReason } : {}),
      });
      // A step boundary's notices the Harness never acknowledged are pending again (ADR-0062).
      for (const iid of [...boundary.keys()]) releaseBoundary(iid);
      reraiseUnheard();
      // The Turn ended: a fresh conversation leaves every audience in its Workspace, a continued one
      // waits for its next Turn (ADR-0062).
      if (noticeWorkspace !== undefined) {
        binding.noticeTurnEnded?.(noticeWorkspace, [...new Set([...carriedBy.keys(), currentIid])]);
      }
      // Fire-and-forget, and unreportable BY CONSTRUCTION: this actor is stopped, so there is no
      // `agent.fault` left to raise. An orphan that survives a failed abort 404s on every tool
      // call and settles on its own.
      const iid = currentIid;
      // The cause names the Submission it is about: the last one ledgered for this Turn. The ledger
      // is keyed by the invocation's iid, and stamps the live conversation (a reroll's).
      const ledgered = binding.admissionOf?.(instanceId);
      const submissionId = ledgered?.instanceId === iid ? ledgered.submissionId : undefined;
      const cause = byPick ? { cause: "pick" as const, ...(submissionId ? { submissionId } : {}) } : {};
      // The Settlement of the swept Submission is read on, after this stop (ADR-0087): first, so
      // that the read is open before the sweep settles it.
      const reading =
        ledgered !== undefined && submissionId !== undefined && own.has(submissionId) && readSwept(ledgered);
      // Told after the read opens, so the end names the Submission whose Usage is still read.
      tell({
        type: "turn-ended",
        at: endedAt,
        startedAt: turnStarted.getTime(),
        ...(reading ? { pending: submissionId } : {}),
        ...turnKeys,
        labels: { ...turnLabels, cause: endCause },
      });
      const aborting = client.abort(input.agentName, iid, cause).catch(() => {});
      pendingAborts.set(iid, aborting);
      void aborting.then(() => {
        if (pendingAborts.get(iid) === aborting) pendingAborts.delete(iid);
      });
    };

    // The read of a swept Submission's Settlement (ADR-0087): from its admission's offset, with
    // this actor's client, at most `sweptReadMs`. It never holds the Machine: the actor is
    // stopped, and the read is kept by Sandbox in the binding, so the Workspace's delete can wait
    // for it. Its Settlement goes to `witnessSettlement`, as the actor's own read does; a read that
    // ends with none (its bound, a 404, a loss verdict) counts the Usage as not known. The record's
    // open list holds it until it counts, so a restore that cuts it counts it as not known. A
    // Submission counted already, here or by the ledger's mark, is not read, and nor is one that a
    // read of this process holds open already (`openUsageRead` is not `opened`).
    const readSwept = (ledgered: AgentAdmission): boolean => {
      const id = ledgered.submissionId;
      if (binding.used === undefined || counted.has(id) || ledgered.usageCounted === id) return false;
      const reads = sweptReadsOf(binding);
      const name = sandbox ?? "";
      if (reads.lost.has(name)) {
        count(ledgered, "unknown");
        return false;
      }
      // Past the open list's bound the read counts as not known at once, and is not made; nor is a
      // read of a Submission that a read of this process holds already, which tells its own count.
      const opened = binding.openUsageRead?.(instanceId, id) ?? "opened";
      if (opened !== "opened") {
        counted.add(id);
        tellUsage(id, opened === "unknown" ? "unknown" : "none");
        return false;
      }
      const ended = new AbortController();
      const done = (async () => {
        let settlement: Settlement | void | undefined;
        let failed = false;
        try {
          settlement = await client.settle(ledgered, {
            signal: AbortSignal.any([ended.signal, AbortSignal.timeout(sweptReadMs)]),
          });
        } catch (err) {
          settlement = settlementOf(err);
          failed = settlement === undefined;
        }
        // Counted by the actor's own read meanwhile: that count took the read off the list.
        if (counted.has(id)) return;
        if (typeof settlement === "object" && settlement !== null) witnessSettlement(settlement, ledgered);
        else if (failed) count(ledgered, "unknown");
        // A port that resolves with no Settlement gives nothing to count.
        else {
          const closed = binding.closeUsageRead?.(instanceId, id);
          tellUsage(id, closed === false ? "unknown" : "none");
        }
      })().catch(() => {});
      let byName = reads.open.get(name);
      if (byName === undefined) reads.open.set(name, (byName = new Map()));
      byName.set(done, () => ended.abort(new Error("the Sandbox is lost")));
      void done.then(() => {
        const open = reads.open.get(name);
        open?.delete(done);
        if (open?.size === 0) reads.open.delete(name);
      });
      return true;
    };

    // The Allowed picks NOW (ADR-0029), read as the surface reads them: one list for the surface,
    // the receipts, the nudge and the wake.
    const allowedNow = (): string[] => allowedPicks({ defs, menu, invoker: self._parent, ...seat });
    // Resolves with the Allowed picks the first time they are not empty — read a microtask after
    // every snapshot of the invoking Machine, so a Gate's answer, an outside event, a settled child
    // or a timer each count — or with `[]` once this actor stops. Never inside the subscriber: a
    // snapshot between macrosteps (a state that sends to itself) is not Rest until the mailbox
    // drains (rest.ts), and a wake with an empty list spends the nudge's budget for nothing. Its own
    // disposer, so `abandon` ends the wait.
    const picksOpen = (): Promise<string[]> =>
      new Promise((resolve) => {
        let done = false;
        let sub: { unsubscribe(): void } | undefined;
        const finish = (allowed: string[]): void => {
          if (done) return;
          done = true;
          const at = disposers.indexOf(dispose);
          if (at >= 0) disposers.splice(at, 1);
          sub?.unsubscribe();
          resolve(allowed);
        };
        const dispose = (): void => finish([]);
        const check = (): void => {
          if (stopped) return finish([]);
          const allowed = allowedNow();
          if (allowed.length > 0) finish(allowed);
        };
        disposers.push(dispose);
        check();
        if (done) return;
        sub = self._parent?.subscribe({ next: () => queueMicrotask(check), error: dispose, complete: dispose });
        if (sub === undefined) finish([]);
      });

    // Resolves once the Agent's state is back at Rest — its outstanding pick answered, or nothing
    // running below it — or has been left, or with nothing once this actor stops. Read a microtask
    // after each snapshot of the invoking Machine: the mailbox has drained (rest.ts).
    const agentState = { invoker: self._parent, invokeId: self.id };
    const untilRest = (): Promise<void> =>
      new Promise((resolve) => {
        let done = false;
        let sub: { unsubscribe(): void } | undefined;
        const finish = (): void => {
          if (done) return;
          done = true;
          const at = disposers.indexOf(finish);
          if (at >= 0) disposers.splice(at, 1);
          sub?.unsubscribe();
          resolve();
        };
        const check = (): void => {
          if (stopped) return finish();
          const held = binding.outstandingOf?.(currentIid);
          if (held !== undefined && !held.fetched && !held.answered) return;
          if (restOf(agentState) !== "busy") finish();
        };
        disposers.push(finish);
        check();
        if (done) return;
        sub = self._parent?.subscribe({ next: () => queueMicrotask(check), error: finish, complete: finish });
        if (sub === undefined) finish();
      });

    // Resolves once this actor stops, or after `ms`. Its own disposer, so `abandon` ends the wait.
    const untilStopped = (ms: number): Promise<void> =>
      new Promise((resolve) => {
        if (stopped) return resolve();
        const finish = (): void => {
          clearTimeout(timer);
          const at = disposers.indexOf(finish);
          if (at >= 0) disposers.splice(at, 1);
          resolve();
        };
        const timer = setTimeout(finish, ms);
        timer.unref?.();
        disposers.push(finish);
      });

    // The Harness keeps no such conversation (ADR-0062): it lost it while the Turn waited, and a
    // `kept` admission found none. Nothing of the Turn is left there, so the Turn is admitted as a
    // Turn on a new conversation: every notice in scope, `include` whatever the scope leaves out,
    // and `prompt`, which holds the Turn's task. A continued Turn is told its conversation is new as the
    // continue path tells it — the notice is kept for its conversation, which this admission takes.
    // A fresh Turn's conversation is its own: the notice rides this admission alone, so no later
    // continued Turn of another conversation is told its context is gone. `before` and `after`
    // ride beside it, in that order.
    const admitOntoLost = async (
      prompt: string,
      before: Notice[],
      after: Notice[],
      include: readonly string[],
    ): Promise<AgentAdmission> => {
      const extra = [...before];
      const fresh: Notice = {
        kind: "conversation-new",
        scope: "conversation",
        reason: "the Harness no longer holds it",
      };
      if (input.continuation) binding.raiseNotice?.(fresh, conversation);
      else extra.push(fresh);
      return await admitTurn(
        { ...framed, attach: undefined, instanceId: currentIid, prompt },
        { notices: "turn", extra: [...extra, ...after], include, task: true },
      );
    };

    // A Harness restart cut this Turn (ADR-0031). It is NOT an `agent.fault` when the Agent's state is
    // busy — something it started runs below it — or its pick's answer has not reached the model:
    // faulting would route the Machine out of the state and stop the work the Turn did not want
    // stopped. jr2 waits for Rest, then re-admits the Agent on the same conversation, which the
    // rebuilt Harness holds, with the answer as a notice. Undefined: not this case, the caller faults.
    let cuts = 0;
    const readmitAfterCut = async (err: unknown): Promise<AgentAdmission | "stopped" | undefined> => {
      if (stopped) return "stopped";
      if (restarted === undefined && settledByRestart(err) === undefined) return undefined;
      const unread = (): boolean => {
        const held = binding.outstandingOf?.(currentIid);
        return held !== undefined && !held.fetched;
      };
      if (restOf(agentState) !== "busy" && !unread()) return undefined;
      await untilRest();
      if (stopped) return "stopped";
      const held = binding.outstandingOf?.(currentIid);
      const notice: Notice[] =
        held !== undefined && !held.fetched && held.answered && !held.turnComplete
          ? [
              {
                kind: "pick-answer",
                scope: "conversation",
                pick: held.pick,
                cut: true,
                ...(held.answer !== undefined ? { answer: held.answer } : {}),
              },
            ]
          : [];
      // Kept until the re-admission is sure: a Turn that faults below still names the restart.
      const cutBy = restarted;
      // The restart that cut the Turn is the new mark at once: the watch may tell it again before
      // the re-admission is answered, and it must not cut the re-admission too.
      if (restarted !== undefined) restartMark = restarted.restartCount;
      restarted = undefined;
      controller = new AbortController();
      // The rebuilt Harness may not read the conversation back: then this Turn lands on a new one,
      // and is told (ADR-0062). Asked again while the new container may not listen yet, and taken
      // as "held" only when the time is over. That "held" can be wrong — a Harness in
      // CrashLoopBackOff answers nothing for longer — so the admission says it is for a kept
      // conversation, and a Harness that keeps none refuses it: then the Turn takes the path of a
      // lost conversation below.
      const kept = await client.holds(input.agentName, currentIid, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(holdsReadMs)]),
      });
      if (stopped) return "stopped";
      // The task: a restore dropped `prompt`, and the ledgered admission kept it. A new
      // conversation with no task to send cannot be asked to "continue your task": the Turn faults.
      const task = input.prompt ?? input.attach?.task;
      // Whether the cut admission, never read, carried the task: then the model never read it.
      const taskUnheard = !served.has(currentIid) && carriedBy.get(currentIid)?.task === true;
      // A fresh Turn's "this conversation is new" that an unread re-admission carried rides this
      // one again: it is kept nowhere else. Read before the first admission below, which can fail.
      const unreadFresh: Notice[] = served.has(currentIid) ? [] : [...(carriedBy.get(currentIid)?.fresh ?? [])];
      // On a new conversation nothing of the Turn is left: the cut pick's answer rides after the task,
      // and after the unread "this conversation is new" that the cut admission carried.
      const readmitLost = (withTask: string, include: readonly string[]): Promise<AgentAdmission> =>
        admitOntoLost(`${READMIT_PROMPT}\n\n${withTask}`, unreadFresh, notice, include);
      // On a conversation the Harness still holds, it continues the same Turn. The task follows the
      // re-admit text when a cut admission carried it and was never read.
      const readmitKept = (include: readonly string[]): Promise<AgentAdmission> => {
        const withTask = taskUnheard && task !== undefined;
        return admitTurn(
          {
            ...framed,
            attach: undefined,
            instanceId: currentIid,
            prompt: withTask ? `${READMIT_PROMPT}\n\n${task}` : READMIT_PROMPT,
          },
          { notices: "same-turn", extra: [...unreadFresh, ...notice], include, task: withTask, kept: true },
        );
      };
      // What the cut admissions carried is pending again before this one takes, if the Harness never
      // read their surface — or all of it, if the conversation that heard it is gone. Those sources
      // ride this re-admission whatever its scope leaves out.
      let admission: AgentAdmission;
      if (!kept) {
        // The fault names the restart that cut the Turn, and asks whether it was a memory kill.
        if (task === undefined) {
          restarted = cutBy;
          return undefined;
        }
        admission = await readmitLost(task, reraiseUnheard(true));
      } else {
        const restored = reraiseUnheard(false);
        try {
          admission = await readmitKept(restored);
        } catch (err) {
          if (!isNotKept(err)) throw err;
          // "Held" was the timeout's: the Harness keeps no such conversation, and it seated none. The
          // failed admission put back what it took. Now the path of a lost conversation: what the
          // conversation heard is unheard, and the Turn is admitted with its task — or faults when
          // there is no task to send.
          if (stopped) return "stopped";
          if (task === undefined) {
            restarted = cutBy;
            return undefined;
          }
          admission = await readmitLost(task, [...restored, ...reraiseUnheard(true)]);
        }
      }
      // Said once an admission worked: a refused one that then faults re-admitted nothing.
      cuts++;
      binding.telemetry?.({
        kind: "retry",
        child: self._parent?.id ?? self.id,
        attempt: cuts,
        reason: "re-admitted after a Harness restart",
      });
      binding.heldAnswerDelivered?.(currentIid);
      return admission;
    };

    // Down-channel: interrupts only (ADR-0002 split-channel model).
    receive((event) => {
      if (event.type === "CANCEL") abandon();
    });

    // Admit (or re-attach) kicked off async; the synchronous callback returns the cleanup fn
    // immediately. The admission is recorded in the host ledger BEFORE settlement is awaited,
    // so a crash right after admission still restores into re-attach, never a re-prompt.
    //
    // Three absorbed fault classes (ADR-0016), deliberately distinct:
    //   - INFRA faults: provider retries run inside the turn, Harness-side, and the wire
    //     client reconnects transparently — so a `settle` rejection means the Submission settled
    //     failed/aborted, or the conversation is lost (ADR-0027). Terminal, no jr2 re-run.
    //   - NO-SIGNAL: the Submission settles COMPLETED with the Turn still open and Allowed picks
    //     left (the ask-again rule, below). The Harness calls that a normal Submission, so jr2 owns
    //     a budgeted re-prompt on the SAME iid (the conversation
    //     continues; each nudge is a fresh admission, ledgered like any other).
    //   - RUNAWAY: the Harness ended a turn that would not conclude and settled it failed with
    //     the typed "runaway" error (ADR-0035). The degenerate context is poisoned, so the
    //     budgeted reroll is the OPPOSITE of a nudge: a fresh conversation under a derived iid,
    //     admitting the identical prompt — closed to continuations, which opted out of exactly that.
    // Any budget exhausting emits the ONE terminal `agent.fault { reason }`.
    void (async () => {
      const fault = (reason: string, opts: { conversationKept?: boolean } = {}) => {
        if (stopped) return;
        faulted = true;
        faultReason = reason;
        // Burn the conversation before the fault lands (ADR-0057): the state the fault routes to
        // may invoke this Agent again in the same macrostep, and its mapper must already read the
        // bumped epoch. Continuations only — a fresh invocation mints its own conversation, so
        // there is nothing to burn. Not when a Harness restart cut the Turn: the rebuilt Harness
        // holds the conversation (ADR-0031), so only the Turn was lost and the next `continue`
        // lands on it; that Turn's `holds` check tells it if the rebuild could not read it (ADR-0062).
        // The fault's reason is the next Turn's news: it is why that conversation starts empty.
        if (input.continuation && !opts.conversationKept) binding.bumpEpoch?.(conversation, reason);
        sendBack({ type: "agent.fault", instanceId, reason } satisfies FaultTelemetry);
      };
      try {
        // Queue behind any abort still in flight for this iid (ADR-0024). Non-trivial only under
        // `continue: true`, which is the only way two invocations share an instance id — and
        // there it is mandatory: the Harness queues per conversation and an abort settles what
        // is queued behind it, so losing this race would kill the new turn before it ran, silently.
        await pendingAborts.get(instanceId);
        let admission = input.attach;
        if (!admission) {
          // A continued conversation admitted before may be gone with no fault to say so: its
          // Harness restarted between the Turns. Then this Turn lands on a new one, and is told
          // (ADR-0062). A conversation never admitted has nothing to lose, so nothing is asked.
          // "Held" can be a timeout's, so the admission says it is for a kept conversation, and a
          // Harness that keeps none refuses it: then the Turn is told, and admitted again.
          const told = () =>
            binding.raiseNotice?.(
              { kind: "conversation-new", scope: "conversation", reason: "the Harness no longer holds it" },
              conversation,
            );
          const asked = input.continuation && binding.admissionOf?.(instanceId) !== undefined;
          const kept =
            asked &&
            (await client.holds(input.agentName, instanceId, {
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(holdsReadMs)]),
            }));
          if (asked && !kept) told();
          if (kept) {
            try {
              admission = await admitTurn(framed, { notices: "turn", task: true, kept: true });
            } catch (err) {
              if (!isNotKept(err)) throw err;
              if (stopped) return;
              told();
              admission = await admitTurn(framed);
            }
          } else admission = await admitTurn(framed);
          // The admission marker (ADR-0023): the Turn and its framing, once — a re-attach
          // continues a Turn already announced, and a nudge (below) is mechanism, not narrative
          // (its telemetry already rides the feed).
          binding.marker?.({ kind: "admission", agent: input.agentName, endpoint, prompt: input.prompt ?? "" });
        }
        let nudges = 0;
        let rerolls = 0;
        for (;;) {
          let settlement: Settlement | void;
          try {
            settlement = await client.settle(admission, { signal: controller.signal, onMemoryLimit });
          } catch (err) {
            const cutSettlement = settlementOf(err);
            witnessSettlement(cutSettlement, admission);
            // A read that ended with no Settlement and not by this actor's stop: a lost
            // conversation, a refused key, or a Harness restart that the watch saw (the cut
            // Submission, before `readmitAfterCut` admits a new one). Its Usage is not known
            // (ADR-0087). A stop leaves the Submission to the read after the sweep.
            if (cutSettlement === undefined && !stopped) count(admission, "unknown");
            // The reroll gate closes on `signaled` like the nudge gate below: a delivered pick
            // means the workflow already holds this turn's signal, so replaying the identical
            // prompt would re-deliver it (a targetless pick keeps the actor alive through the
            // settlement). It also closes when restore dropped `prompt` (`attach` rides instead):
            // there is nothing identical to replay, and the thrown settlement still carries the
            // legible runaway reason.
            // A Harness restart that cut the Turn while its state was busy (ADR-0031): no fault. The
            // workflow did not stop, so neither does the Turn — it waits for Rest, then re-admits.
            const readmitted = await readmitAfterCut(err);
            if (readmitted === "stopped") return;
            if (readmitted !== undefined) {
              admission = readmitted;
              continue;
            }
            const runaway = runawayReason(err);
            const reason = stopped || signaled ? undefined : runaway;
            const reroll = !(
              reason === undefined ||
              input.continuation ||
              input.prompt === undefined ||
              rerolls >= runawayBudget
            );
            if (runaway !== undefined) {
              const settled = settlementOf(err);
              binding.incident?.(incidentKey.runaway(settled?.submissionId ?? admission.submissionId), {
                kind: "runaway",
                at: new Date().toISOString(),
                ...where(),
                reroll,
                ...(typeof settled?.error?.message === "string" ? { message: settled.error.message } : {}),
              });
            }
            if (!reroll) throw err;
            rerolls++;
            binding.telemetry?.({
              kind: "retry",
              child: self._parent?.id ?? self.id,
              attempt: rerolls,
              reason: "runaway reroll",
            });
            // Deterministically derived, so a reroll never mints identity (ADR-0016: minting
            // lives in the input mapper). Surface FIRST: the fresh conversation's menu dials
            // `/mcp/<currentIid>`, so its address must be live before the Harness can run it.
            currentIid = `${instanceId}-r${rerolls}`;
            tell({ type: "turn-rerolled", at: Date.now(), conversation: currentIid, ...turnKeys, labels: turnLabels });
            registerSurface(currentIid);
            admission = await admitTurn({ ...framed, attach: undefined, instanceId: currentIid });
            continue;
          }
          witnessSettlement(settlement, admission);
          // A port that resolves with no Settlement read the Submission to its end too: nothing is
          // left to read after a sweep.
          if (!counted.has(admission.submissionId) && binding.used !== undefined) {
            tellUsage(admission.submissionId, "none");
          }
          counted.add(admission.submissionId);
          // THE ASK-AGAIN RULE (ADR-0016): while the Turn is open, a model that stopped is asked again
          // once its Allowed picks are not empty — and never with an empty list. One rule, three
          // moments:
          //   - inside the Submission, the Harness's step boundary (`between-steps.ts`) restates the
          //     Turn part when the list changed since the model last read it; that message keeps the
          //     engine's loop going, and costs no Submission;
          //   - after it settles with picks LEFT, the NUDGE, here;
          //   - after it settles with NONE left (the Turn waits on a Gate, a child's invoke, a timer),
          //     the WAKE: this actor watches the invoking Machine and asks the first time a pick
          //     opens. A Turn that was never meant to pick waits until its state exits.
          // The nudge and the wake are one Submission kind — the same text, the same conversation,
          // the same budget — so a Machine that opens and closes picks under a stopped model cannot
          // ask it without bound. A Turn whose pick left the Agent's state is over: the invoke was
          // stopped, and nothing is asked.
          if (stopped) return;
          let allowed = allowedNow();
          const woken = allowed.length === 0;
          if (woken) allowed = await picksOpen();
          if (stopped || allowed.length === 0) return;
          if (nudges >= nudgeBudget) {
            fault(`agent completed its turn without a pick that ends it; still allowed: ${allowed.join(", ")}`);
            return;
          }
          nudges++;
          binding.telemetry?.({
            kind: "retry",
            child: self._parent?.id ?? self.id,
            attempt: nudges,
            reason: woken ? "picks allowed again" : "no-signal nudge",
          });
          tell({ type: woken ? "turn-woken" : "turn-nudged", at: Date.now(), ...turnKeys, labels: turnLabels });
          // The nudge and the wake ask the same conversation, so they say `kept`: the Harness can
          // lose it while the Turn waits (the Instance Harness's restart is on no watch), and a
          // Harness that keeps none then refuses, never seating an empty conversation whose model
          // reads the nudge with no task. On the refusal the Turn takes the lost-conversation path,
          // as the re-admission after a cut does: admitted as a Turn with its task, or a fault when
          // there is no task to send. Its prompt is the task alone, as a continued Turn's is after
          // the same refusal: nothing was cut, so the re-admit text would not be true. The ask was
          // spent and said; the re-admission is said too.
          try {
            admission = await admitTurn(
              {
                ...framed,
                attach: undefined,
                instanceId: currentIid,
                prompt: NUDGE_PROMPT,
              },
              { notices: "nudge", task: false, kept: true },
            );
          } catch (err) {
            const task = input.prompt ?? input.attach?.task;
            if (!isNotKept(err) || task === undefined) throw err;
            if (stopped) return;
            admission = await admitOntoLost(task, [], [], reraiseUnheard(true));
            binding.telemetry?.({
              kind: "retry",
              child: self._parent?.id ?? self.id,
              attempt: nudges,
              reason: "re-admitted on a new conversation",
            });
          }
        }
      } catch (err) {
        if (stopped) return;
        // The Harness restarted under this Turn (ADR-0021): whatever the stream said as it was cut,
        // the restart is why.
        // A Settlement that names the restart is the same fault in the Harness's words (ADR-0021
        // wording, ADR-0031's rebuilt stream), so it carries the same `Turn lost` prefix.
        const restartSettled = restarted === undefined ? settledByRestart(err) : undefined;
        const message =
          restarted !== undefined
            ? harnessRestartReason(restarted)
            : restartSettled !== undefined
              ? `Turn lost (${restartSettled})`
              : (providerLimitReason(err) ?? errorMessage(err));
        // A lost conversation may be a memory kill (ADR-0061): the kernel's group kill took the
        // Harness with the Agent's processes. The Orchestrator's Pod watch reads the container's
        // last end, so the fault is NAMED — the fixed prefix `memory limit` — instead of
        // "Turn lost", and the Machine's policy can tell the two apart.
        //
        // The fault reaches the Machine (ADR-0016); the next Agent in this Workspace is told
        // through the Briefing, never through the Frame (ADR-0057, ADR-0062) — a notice raised
        // BEFORE the fault, because the state it routes to may admit in the same macrostep. Keyed
        // by the kill itself, so every Turn the one kill ended raises one notice between them.
        // A restart the Settlement reported before the watch did may still be a memory kill: the
        // Sandbox is asked, as for a 404.
        const lostHarness =
          restarted !== undefined
            ? restarted.lastTerminated?.reason === OOM_KILLED
            : isLostConversation(err) || restartSettled !== undefined;
        const kill = lostHarness && sandbox !== undefined ? await memoryFault(sandbox) : undefined;
        if (stopped) return;
        // The loss of the Workspace's pods (ADR-0021): the kubelet evicts the Custodian pod, or the
        // Sandbox pod, its node goes. The Harness settles the Turn as its pod ends, so this fault
        // comes before the operator's verdict, and a fault that went on now would end the body
        // before the verdict could reach it as `workspace.lost`. So a fault that can be that loss
        // waits a bounded time for the verdict. A Lost verdict is the wrapper's to tell: its lease
        // sends `workspace.lost` on the same watch event, and the body's route stops this Turn. A
        // fault that cannot be the loss does not wait: the Turn is on the Instance Harness, the
        // Harness restarted in a live pod, the kernel killed the Sandbox's container in a live pod,
        // or the fault is not one that a pod's end gives (`canBeLossOfPods`).
        const workspaceName = sandbox !== INSTANCE_HARNESS_SERVICE ? sandbox : undefined;
        const canBeLoss =
          restarted === undefined && restartSettled === undefined && kill === undefined && canBeLossOfPods(err);
        let lossWords = "";
        if (canBeLoss && workspaceName !== undefined && binding.sandbox?.lossVerdict) {
          const asked = Date.now();
          const loss = await binding.sandbox.lossVerdict(workspaceName, lossVerdictMs).catch(() => undefined);
          console.error(
            orchestratorLine(
              "loss-wait",
              ["run", binding.runId],
              ["workspace", workspaceName],
              ["waited_ms", Date.now() - asked],
              ["verdict", loss === undefined ? "none" : "lost"],
              ["reason", loss?.reason],
              ["msg", loss?.message],
            ),
          );
          if (stopped) return;
          if (loss !== undefined) {
            await untilStopped(LOSS_STOP_MS);
            if (stopped) return;
            lossWords = `\n  the Workspace is lost: ${loss.reason}: ${loss.message}`;
          }
        }
        if (kill !== undefined && noticeWorkspace !== undefined && kill.at !== undefined) {
          recordFound(
            containerEndIncident(
              podUid() ?? noticeWorkspace,
              { reason: OOM_KILLED, finishedAt: kill.at },
              noticeWorkspace,
              kill.limit,
            ),
          );
        }
        if (kill !== undefined && noticeWorkspace !== undefined) {
          // The kill cut this Turn (D4 rule 2): its Agent's next Turn retries the work, and hears it.
          binding.raiseNotice?.(
            memoryLimit({ limit: kill.limit, agent: input.agentName }),
            noticeWorkspace,
            kill.at === undefined ? undefined : kernelSource(noticeWorkspace, kill.at),
            [],
            { retry: { slot, cut: currentIid }, ...(kill.at === undefined ? {} : { at: kill.at }) },
          );
        }
        // A restart the Harness came back from keeps the conversation (ADR-0031); a 404 does not.
        fault(kill !== undefined ? `${kill.reason}\n  ${message}` : `${message}${lossWords}`, {
          conversationKept: restarted !== undefined || restartSettled !== undefined,
        });
      }
    })();

    // The Turn is open (ADR-0087), until `abandon` ends or parks it. A nudge, a wake, a reroll and
    // a re-admit are Submissions of this same Turn.
    tell({
      type: "turn-started",
      startedAt: turnStarted.getTime(),
      restored: input.attach !== undefined,
      conversation: currentIid,
      model: input.model ?? definition.model,
      names: turnNames,
      // The Workspace whose Sandbox hosts the Turn: the Instance Harness is no Workspace.
      ...(sandbox !== undefined && sandbox !== INSTANCE_HARNESS_SERVICE ? { workspace: sandbox } : {}),
      ...turnKeys,
      labels: turnLabels,
    });
    binding.openTurns?.set(instanceId, turnLabels);
    // Stop (parent stopped the child) == abandon. Idempotent with an explicit CANCEL.
    return abandon;
  });
  // The brand (ADR-0049): a readable property, so `isAgent` is a plain shape test and a reader —
  // `jr2 up`'s model preflight, a Machine doc — can name what this slot runs without invoking it.
  // The DECLARATION, not the narrowed definition: an Open model is exactly what those readers
  // must be able to see and refuse (ADR-0054).
  return Object.assign(logic, { definition: declaration });
}
