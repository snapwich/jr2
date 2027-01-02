// The internal registration table (ADR-0011): one structure behind both delivery dialects.
// An Agent slot and `gate` register `address → { accepted event defs, deliver closure, meta,
// sender }` — the sender written on every event it delivers (ADR-0015); the two HTTP surfaces
// (`/agents/:iid/*` for the Agent's Harness, `/runs/:id/gates/*` for humans and webhooks) are
// adapters over it — lookup, schema validation, delivery, discovery, and lifecycle
// are implemented ONCE. The table is implementation structure, not vocabulary: workflows speak
// only `defineEvent` / `agent` / `gate`.
//
// The dialects are also the AUTHORIZATION boundary (ADR-0013), which is why an agent registration
// records its `sandbox`: the control credential of a Sandbox's Harness may deliver to `kind: "agent"`
// registrations whose Sandbox is its own, and to nothing else. Never a Gate — a compromised Agent must not be able to approve
// its own review — and never another Sandbox: `coding.ts`'s iids are derivable, so a run-scoped
// credential would let one feature's coder inject a verdict into another feature's reviewer.
//
// Run identity reaches every registration mechanically through the xstate actor `system`: the
// host binds each run's root system to a RunBinding at createActor time, and callback actors
// (which receive `system`, shared by every actor in the tree at any nesting depth) resolve it
// here. That is what makes gate ids run-scoped — `gate: "F-12"` in two concurrent runs cannot
// collide — with zero workflow plumbing. The WeakMap is rendezvous keyed by per-run object
// identity, not a swappable adapter (the distinction ADR-0011 draws for the demux).
//
// The binding carries run identity and host infrastructure and NO vocabulary: event names are
// scoped to the Machine that declared them, not to the run (ADR-0011, ADR-0049), so
// `resolveAccepts` reads them off the invoking Machine below and a nested Machine's names are
// never the root's problem.

import type { HarnessPinned } from "./harness-client.ts";
import {
  getStateNodes,
  type ActorSystem,
  type AnyActorRef,
  type AnyEventObject,
  type AnyMachineSnapshot,
  type AnyStateMachine,
} from "xstate";
import { SENDER_KEY, type EventDef, type Sender } from "./define-event.ts";
import type { AgentAdmission, SweptReads, TurnEnd } from "./actor.ts";
import type { CallerRecord } from "../config/callers.ts";
import type { PlacementRoute } from "../config/held-secrets.ts";
import type { AnyHandler, GateSlotParts } from "../authoring/gate.ts";
import type { EffectMarker, EffectRow } from "../effects/effect.ts";
import type { EffectorPlacement, EffectorTarget } from "../effects/effector-wire.ts";
import type { LedgerBody, NoticeScope, RaiseOptions, TakenNotices } from "./notices.ts";
import type { AnswerSeat } from "./pick.ts";
import type { Notice, PickAnswer, PodMemoryKill, Settlement, WorkspaceReport } from "@jr2/agent-protocol/wire";
import type { Incident } from "./incidents.ts";
import type { SandboxPort } from "../authoring/workspace.ts";
import { invokingMachine, vocabularyOf } from "./vocabulary.ts";
import { notTaken, senderText, takesNow, type NotTakenWriting } from "./party.ts";
import { restOf } from "./rest.ts";
import type { RunStatus } from "../runs/run-host.ts";
import type { ReadCause, RunTapEvent, TurnLabels } from "./tap.ts";
import type { CommandPods } from "../effects/command-pods.ts";
import type { FunctionDefinition } from "../effects/function-effect.ts";
import type { FunctionService } from "../effects/function-service.ts";
import type { FunctionAddress } from "../effects/function-wire.ts";

/** xstate doesn't export its internal AnyActorSystem; this matches what actors receive. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyActorSystem = ActorSystem<any>;

/** A workflow event as delivered into a Machine: the def's name as `type`, plus its payload. */
export type DeliveredEvent = { type: string } & Record<string, unknown>;

/** One live registration: a state's declared surface, addressable by one external caller. */
export type Registration = {
  /** Table-wide unique address (see {@link gateAddress} / {@link agentAddress}). */
  address: string;
  runId: string;
  /** Which dialect registered it — what `GET /runs/:id` lists as gates vs agent surfaces. */
  kind: "gate" | "agent";
  /** The caller-facing id within its dialect (the gate id, or the agent's instance id). */
  id: string;
  /** Accepted events, name→def — the validation scope AND the discovery listing. For an Agent,
   * the invoking state's derived set: what its Allowed picks are narrowed from (ADR-0029). */
  defs: Map<string, EventDef>;
  /**
   * An Agent's MENU (ADR-0029), in its fixed order: the union of the derived sets of every state
   * that invokes an Agent of this name, and the tools block the Harness presents — byte-stable for
   * the conversation, so it never breaks the provider's prompt cache. A superset of {@link defs};
   * a pick on it that {@link defs} lacks is refused at delivery, naming the Allowed picks. Absent
   * on gates, and on an Agent registered with no Menu, which serves its `defs` as the Menu.
   */
  menu?: Map<string, EventDef>;
  /** Serializable caller/integration context (PR URL, title …) — rides the discovery listing. */
  meta?: Record<string, unknown>;
  /**
   * The actor path below the run root ({@link actorPath}) — WHERE in the Machine this surface
   * lives. Carried beside `id` because an authored gate id ("F-12") erases the path a derived id
   * happens to spell, and a caller locating the invoking state (the Console's gate pin) must
   * never parse ids. Gates always carry it; agent registrations don't need it today.
   */
  path?: string[];
  /**
   * The Sandbox this agent runs in — the scope of the control credential that may deliver here
   * (ADR-0013). Absent on gates, and on a workspace-less Agent turn (the mechanics tier's stub
   * Harness runs on the host, in no Sandbox at all): those are the Instance token's business.
   */
  sandbox?: string;
  /**
   * An Agent's: its SLOT (ADR-0076) — the actor path of its Machine and its agent name, which is its
   * continued conversation's Instance ID without the run id ({@link continuedIid}). The Harness
   * states it on every control request, from its own record of the conversation, and the
   * Orchestrator speaks here only for that slot. Two Agents with one key in two child Machines are
   * two slots. Absent on gates.
   */
  slot?: string;
  /** An Agent's: the step boundary's read of its conversation's pending notices (ADR-0062), each
   * reserved for this Turn until {@link noticesHeard} or the Turn's end releases it. */
  boundaryNotices?: () => Promise<Array<{ id: string; notice: LedgerBody }>>;
  /** An Agent's: the Harness appended these step-boundary notices — they are heard, ledgered in one
   * save. Answers how many were this Turn's reservations. */
  noticesHeard?: (ids: readonly string[]) => number;
  /** Close over the invoking state's `sendBack`; delivery lands where the actor was invoked. */
  deliver: (event: DeliveredEvent) => void;
  /** An Agent's: the Harness read this surface (`GET /agents/:iid/surface`), so it has the Turn in
   * hand and prompts it. Until then the Turn may end with no model ever asked (ADR-0026). */
  served?: () => void;
  /**
   * The Machine that invoked this actor — `self._parent`, captured at registration. The menu was
   * derived from THIS machine's transitions (ADR-0015), so it is the only snapshot whose guards
   * can answer "would this event move anything" (see {@link wouldMove}). Absent on registrations
   * that have no parent to name, which is why every read of it fails open.
   */
  invoker?: AnyActorRef;
  /**
   * Who this registration delivers as (ADR-0015): an Agent by its slot, a Gate by its invoke id.
   * The table writes it on every event it delivers (`event.sender`), never taken from the caller.
   * Absent on a registration no party made (a bare unit-test entry): its events carry none.
   */
  sender?: Sender;
  /** The invoke id of the actor that registered: what finds its state — its seat — in the
   * Machine, for the party questions (`party.ts`). */
  invokeId?: string;
  /**
   * An Agent's: the continued conversation ({@link continuedIid}) this Turn is part of — set only
   * when the Turn continues one (`continue: true`). A pick whose route leaves the Agent's state is
   * answered by a notice to it (ADR-0024); a fresh Turn's conversation is never heard again, so its
   * answer has nowhere to go.
   */
  conversation?: string;
  /**
   * A Gate slot's (ADR-0011): its handlers by Hook kind id and event key, its `reply`, and the names
   * of its `delivers`. What the Hook's door reads to fan a delivery out to this Gate. Absent on a
   * plain Gate and on an Agent.
   */
  hooked?: {
    hooks: Readonly<Record<string, Readonly<Record<string, AnyHandler>>>>;
    reply?: GateSlotParts["reply"];
    delivers: readonly string[];
  };
  /**
   * A Pool's `source` Gate (ADR-0017): the push half of its Source. `hears` says whether a handler
   * of the Source hears a Hook kind and event key; `hear` runs that handler and answers the
   * Source's verdict. What the Hook's door reads to bring a delivery to the Pool. Absent on every
   * other Gate and on an Agent.
   */
  source?: SourceSeat;
  /** The look of a Gate slot that has one (ADR-0011): what the Hook's door makes read again, and what the Gate inbox shows. */
  look?: LookSeat;
};

/** Why a look read (ADR-0087): the Gate opened or the Orchestrator started (`start`), its `every` passed (`timer`), or a
 * Hook's handler gave `relook()`. */
export type LookCause = Exclude<ReadCause, "settled">;

/** What a look read since its Gate opened, or since the Orchestrator started. */
export type LookView = {
  /** The last read that ended: when (ISO-8601), why the look read, and how it ended. `reason` says why it failed, on one
   * line of at most 1001 characters. Absent before the end of the first read. */
  last?: { at: string; cause: LookCause; outcome: "passed" | "failed"; reason?: string };
  /** How many reads in a row failed, up to the last one. */
  failed: number;
};

/** The look of an open Gate. */
export type LookSeat = {
  view(): LookView;
  /** The id of the Effect that reads now. Undefined between two reads, and for a promise. */
  effect(): string | undefined;
  /** Read again now, or one time more after the read that runs. It gives the reason when the look reads no more. */
  relook(): string | undefined;
};

/** One Hook delivery as a Source's handler hears it (ADR-0017): the Hook, its kind and event key,
 * the delivery id, the parsed payload and the Hook as a Caller. */
export type SourceDelivery = {
  hook: string;
  kind: string;
  key: string;
  delivery: string;
  payload: unknown;
  caller: CallerRecord;
};

/** The verdicts of a Source on one delivery (ADR-0017). */
export const SOURCE_VERDICTS = ["held", "existing", "hold-full", "reread", "skipped", "paused"] as const;
export type SourceVerdictName = (typeof SOURCE_VERDICTS)[number];

/** A Source's verdict on one delivery (ADR-0017): `key` for a carried item, `run` when a run holds
 * that key, `reason` for a skip. */
export type SourceVerdictLine = { verdict: SourceVerdictName; key?: string; run?: string; reason?: string };

/** A Source's verdict as its seat gives it: the line, and the carried item, which only the
 * Source's `reply` reads (ADR-0011). The item never goes in the outcome. */
export type SourceHeard = SourceVerdictLine & { item?: unknown };

/** The push half of a Pool's Source, on its `source` Gate's registration (ADR-0017). */
export type SourceSeat = {
  hears(kind: string, key: string): boolean;
  /** Run the handler, check the key and hold the item. The answer is the verdict; a `held` item is
   * in the Pool's context when it resolves, and the caller saves the run before it answers. */
  hear(d: SourceDelivery): Promise<SourceHeard>;
  /** The Source's `reply`, when it has one: the text that the person who acted reads, from the
   * verdict (ADR-0011). Pure; a throw is the caller's to log. */
  reply?(verdict: SourceHeard, caller: CallerRecord): unknown;
};

/**
 * Would this exact event move the invoking Machine? The guard question the derived menu cannot ask
 * for itself: `deriveMenus` reads transition KEYS, so an event whose every transition is guarded
 * false is on the menu regardless (ADR-0029).
 *
 * This is the AUTHORITATIVE form — delivery has the validated payload, so payload-reading guards
 * answer on real data. {@link mayMove} is the menu's weaker form.
 *
 * **Fails open**: no invoker, or a guard that throws, reads as `true`. The failure modes are not
 * symmetric. A wrong `true` offers a tool that does nothing — today's behavior, and recoverable,
 * because the receipt now says so. A wrong `false` tells an Agent its work was rejected when the
 * workflow would have accepted it, and nothing recovers from that.
 *
 * A transition that neither targets nor acts (`on: { X: {} }`) reads as false, matching xstate's
 * own `can()`. Correct: a handler that does nothing is not a handler.
 */
export function wouldMove(invoker: AnyActorRef | undefined, event: AnyEventObject): boolean {
  if (!invoker) return true;
  try {
    return invoker.getSnapshot().can(event);
  } catch {
    return true;
  }
}

/**
 * The states this exact event's transitions name as targets, by id — empty for a pick with no
 * target. Read before the send and checked after it with `leftAgain`: what tells a pick that entered
 * a state and left it again inside its own send (an `always` back to where it was) from one that
 * stayed where it went or went nowhere (ADR-0024). Fails CLOSED: a read that cannot be made reads
 * as no target, the plain receipt.
 */
export function targetsOf(invoker: AnyActorRef | undefined, event: AnyEventObject): string[] {
  if (!invoker) return [];
  try {
    const snapshot = invoker.getSnapshot() as AnyMachineSnapshot;
    return (snapshot.machine as AnyStateMachine)
      .getTransitionData(snapshot, event)
      .flatMap((t) => (t.target ?? []).map((node) => node.id));
  } catch {
    return [];
  }
}

/**
 * Is some state of `targets` no longer active — entered by the send and left again inside it? A
 * target to the state the pick was taken in (`drafting: { on: { note: "drafting" } }`) is still
 * active, so it is not. Fails CLOSED: false, the plain receipt.
 */
export function leftAgain(invoker: AnyActorRef | undefined, targets: readonly string[]): boolean {
  if (!invoker || targets.length === 0) return false;
  try {
    const snapshot = invoker.getSnapshot() as AnyMachineSnapshot;
    const active = new Set(getStateNodes(snapshot.machine.root, snapshot.value).map((node) => node.id));
    return targets.some((id) => !active.has(id));
  } catch {
    return false;
  }
}

/**
 * COULD this event move the invoking Machine, judged before the Agent has picked its arguments?
 * What the surface build can ask (ADR-0029) — there is no payload yet, so a guard reading one
 * would answer on `undefined` and report a false "no".
 *
 * So the probe watches. The event goes in behind a Proxy that records any read outside `type`; a
 * `false` is trusted only when the guard never looked at the payload, and a guard that did look is
 * offered anyway and settled exactly at delivery by {@link wouldMove}. That keeps the two failure
 * modes where they belong: a context-only guard (`rounds > 0`) filters precisely, and a
 * payload-only guard (`event.verdict === "approved"`) is never silently hidden from the Agent.
 *
 * Verified against the pinned xstate: guards receive the object handed to `can()`, unspread and
 * unwrapped, so the trap sees exactly the guard's own reads. If an xstate bump ever broke that, the
 * trap would simply see nothing and this would degrade to filtering slightly more — hence the test
 * that pins a payload-reading guard STAYING on the menu.
 */
export function mayMove(invoker: AnyActorRef | undefined, type: string): boolean {
  if (!invoker) return true;
  let readPayload = false;
  const watch = (prop: string | symbol): void => {
    if (typeof prop === "string" && prop !== "type") readPayload = true;
  };
  const probe = new Proxy({ type } as Record<string, unknown>, {
    get(target, prop, receiver) {
      watch(prop);
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      watch(prop);
      return Reflect.has(target, prop);
    },
  });
  try {
    if (invoker.getSnapshot().can(probe as AnyEventObject)) return true;
  } catch {
    return true;
  }
  return readPayload;
}

/** Would the run take `type` from this registration now, payload-blind? Asked AS its sender
 * ({@link takesNow}); a registration with no seat to ask from (a plain `setup()` actor tree, a bare
 * test entry) falls back to {@link mayMove}. */
function takenNow(reg: Pick<Registration, "invoker" | "sender" | "invokeId">, type: string): boolean {
  return takesNow(reg, type) ?? mayMove(reg.invoker, type);
}

/**
 * An Agent's Allowed picks now (ADR-0029): the invoking state's derived set, narrowed to what the
 * invoking Machine would take from this Agent ({@link takenNow}), in Menu order — so the list reads
 * in the order the tools block does. The ONE reading of the list: the surface, every receipt, the
 * nudge and the wake all ask here, so no two of them can disagree about what the Turn may pick
 * (ADR-0016).
 *
 * EMPTY while the Agent's state is not at Rest (rest.ts, ADR-0024): something below it runs, or a
 * timer holds, and every pick is refused until it is back at Rest — so the Rest rule and the
 * payload-blind selection give one list, and a Turn that starts busy is not asked into a refusal.
 */
export function allowedPicks(reg: Pick<Registration, "defs" | "menu" | "invoker" | "sender" | "invokeId">): string[] {
  if (restOf(reg) === "busy") return [];
  const ordered = new Set([...(reg.menu ?? reg.defs).keys()].filter((name) => reg.defs.has(name)));
  for (const name of reg.defs.keys()) ordered.add(name);
  return [...ordered].filter((name) => takenNow(reg, name));
}

/** A Gate's `acceptsNow` (ADR-0011): its accepted set, narrowed the same way as an Agent's Allowed
 * picks — the names the run would take from this Gate now. */
export function acceptsNow(reg: Pick<Registration, "defs" | "invoker" | "sender" | "invokeId">): string[] {
  return [...reg.defs.keys()].filter((name) => takenNow(reg, name));
}

/** Delivery target absent (unknown address, settled run, exited state) — the one catch point. */
export class UnknownAddressError extends Error {}
/** Delivery body rejected (unaccepted name, or payload failing the named schema). An Agent's
 * refusal carries its Allowed picks, read after the refusal (ADR-0029), so the Harness can say
 * what the Turn may pick instead. */
export class EventValidationError extends Error {
  allowed?: string[];
}

/**
 * A pick that arrived while the Agent's state is not at Rest (ADR-0024): refused, `finish` included,
 * and nothing is delivered — xstate would take it, and a pick its state handles would exit the child
 * state and stop the work running there. `outstanding` names this Turn's pick still out, when there
 * is one; without it, the state is busy with work the Turn did not pick (it started busy).
 */
export class OutstandingError extends Error {
  readonly outstanding?: string;
  constructor(message: string, outstanding?: string) {
    super(message);
    this.outstanding = outstanding;
  }
}

/** The Caller that a Gate's event carries on its {@link Sender} (ADR-0011, ADR-0078). */
export type SenderCaller = Pick<Sender, "via" | "name" | "onBehalfOf" | "checked">;

/** Refuse a caller's body that carries the sender (ADR-0013, ADR-0015): only the Orchestrator writes
 * it, from the registration, so neither the Agent's wire nor the gates route takes it. */
export function refuseSenderField(payload: unknown): void {
  if (payload && typeof payload === "object" && SENDER_KEY in payload) {
    throw new EventValidationError(
      `\`${SENDER_KEY}\` is written by the Orchestrator on every delivered event; a caller cannot send it`,
    );
  }
}

/**
 * The run would not take this event from this sender (ADR-0015, ADR-0029): xstate's selection holds
 * a writing that is another party's, or — at a Gate — nothing would move. Refused BEFORE the Machine
 * sees it. `writings` names the other party's writings, empty when nothing would move.
 */
export class NotTakenError extends Error {
  readonly writings: readonly NotTakenWriting[];
  constructor(message: string, writings: readonly NotTakenWriting[] = []) {
    super(message);
    this.writings = writings;
  }
}

/**
 * The actor path below the run's root: every id from the root's children down to `ref` itself,
 * root-most first. The root is excluded because its id is generated per process — everything
 * below it is author-named and stable across restore (ADR-0016). One walk for both address
 * kinds: `mintIid` builds iids from it, `gate` derives default gate ids from it, so the two
 * cannot drift.
 */
export function actorPath(ref: AnyActorRef): string[] {
  const segments: string[] = [];
  for (let r: AnyActorRef | undefined = ref; r?._parent; r = r._parent) segments.unshift(r.id);
  return segments;
}

/**
 * The Instance ID of an Agent's ONE continued conversation in one Machine instance (ADR-0057):
 * `<runId>/<machine actor path>/<agent>`, which is also its epoch-0 spelling. `machine` is the
 * actor of the INVOKING Machine — the invoke's own leaf id is deliberately absent, because every
 * state of one Machine that says `continue` means the same conversation, and two Machine
 * instances (two Pool children, whose ids are the items') can never meet.
 *
 * One derivation, two readers, so they cannot drift: `mintIid` builds every iid on it (a fresh
 * Turn adds a random suffix, a burned conversation's successor its epoch), and the Agent's Actor
 * names the conversation it burns with it.
 */
/** An Agent's slot (ADR-0076): its continued conversation's Instance ID without the run id —
 * `<machine actor path>/<agent>`. What the Harness states and the registration records. Each
 * segment of the path is encoded ({@link slotSegment}) before the segments are joined with `.`,
 * so two paths never have one spelling (ADR-0057). The root Machine's path is `root`, a spelling
 * that no encoded path has: a segment `root` and the empty segment are escaped. */
export function agentSlot(machine: AnyActorRef | undefined, agentName: string): string {
  return `${slotPath(machine)}/${agentName}`;
}

/** The Machine part of a slot ({@link agentSlot}): the encoded actor path of the Machine instance,
 * `root` for the run's root. A Steering message held for a slot ends with this Machine (ADR-0002). */
export function slotPath(machine: AnyActorRef | undefined): string {
  return (machine ? actorPath(machine).map(slotSegment).join(".") : "") || "root";
}

/**
 * One actor id as a segment of a slot's path (ADR-0057). A letter, a digit, `-` and `_` stay as
 * they are; each other character becomes `~` and two upper-case hex digits for each of its UTF-8
 * bytes. So a segment has no `.` (the joint), no `/` (the iid's joint) and nothing that a URL or
 * a header must escape, and the encoding is one to one: `~` occurs only as an escape. A Pool's
 * worker has its item's id as its actor id, and an item id can be any text. Two segments are
 * escaped although each character in them may stay: `root` is `~72oot` and the empty id is `~`
 * (a `~` that no hex follows), so no encoded path spells `root`, the root Machine's path, or is
 * empty, which the root's path also was.
 */
export function slotSegment(id: string): string {
  if (id === "") return "~";
  if (id === "root") return "~72oot";
  let out = "";
  for (const ch of id) {
    if (/^[A-Za-z0-9_-]$/.test(ch)) {
      out += ch;
      continue;
    }
    for (const byte of new TextEncoder().encode(ch)) out += `~${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

export function continuedIid(machine: AnyActorRef | undefined, runId: string, agentName: string): string {
  return `${runId}/${agentSlot(machine, agentName)}`;
}

/** The address of a run's gate: gate ids are run-scoped by construction (ADR-0011). */
export function gateAddress(runId: string, gate: string): string {
  return `gate/${runId}/${gate}`;
}

/** The address of an agent instance's surface (`/agents/:iid/*`): iids are globally unique. */
export function agentAddress(instanceId: string): string {
  return `agent/${instanceId}`;
}

/** What the run host hears of the table: a surface that opens, one that closes, and each delivery.
 * A Gate's `openedAt` is recorded here (ADR-0011). */
export type RegistrationWatch = {
  opened?: (reg: Registration) => void;
  closed?: (reg: Registration) => void;
  /** The table delivered one event to `reg`: called once for each delivery, after the
   * registration took it. A delivery that the table refuses is not one. `type`: the delivered
   * event's name. `caller`: the Caller that gave it to a Gate, when one did. */
  delivered?: (reg: Registration, type: string, caller?: SenderCaller) => void;
};

export class RegistrationTable {
  private readonly byAddress = new Map<string, Registration>();
  /** The same registrations by run, so a run's are read without a scan of every run's: the run host
   * reads them on every microstep of the run (`cause.ts`). */
  private readonly ofRun = new Map<string, Set<Registration>>();
  private readonly watch: RegistrationWatch;

  constructor(watch: RegistrationWatch = {}) {
    this.watch = watch;
  }

  /** Register a live surface; returns its disposer (actors call it from their stop cleanup). */
  register(reg: Registration): () => void {
    if (this.byAddress.has(reg.address)) {
      throw new Error(
        `registration address "${reg.address}" is already live (two concurrent registrations share an id)`,
      );
    }
    this.byAddress.set(reg.address, reg);
    const ofRun = this.ofRun.get(reg.runId) ?? new Set<Registration>();
    ofRun.add(reg);
    this.ofRun.set(reg.runId, ofRun);
    this.watch.opened?.(reg);
    let disposed = false;
    return () => {
      // Dispose only our own entry — a re-registration under the same address must not be
      // clobbered by a stale disposer running late (dev reload, restore races).
      if (this.byAddress.get(reg.address) === reg) this.byAddress.delete(reg.address);
      const runRegs = this.ofRun.get(reg.runId);
      runRegs?.delete(reg);
      if (runRegs?.size === 0) this.ofRun.delete(reg.runId);
      if (!disposed) this.watch.closed?.(reg);
      disposed = true;
    };
  }

  lookup(address: string): Registration | undefined {
    return this.byAddress.get(address);
  }

  /** All live registrations for one run, in the order they registered — the `GET /runs/:id`
   * discovery listing. */
  byRun(runId: string): Registration[] {
    return [...(this.ofRun.get(runId) ?? [])];
  }

  /**
   * Validate and deliver one event to an address: the shared behavior both dialect adapters
   * call. Unknown address / unaccepted name / bad payload throw typed errors the adapters map
   * to their wire (404 / 400, MCP tool errors). The payload is parsed by the named def's
   * schema, so what lands in the Machine is exactly the validated shape — plus the registration's
   * sender, written here and nowhere else (ADR-0015). A delivery that would run another party's
   * writing throws {@link NotTakenError}. `caller` is the Caller that answers a Gate (ADR-0011,
   * ADR-0078): a Gate's Sender carries it, and an Agent's never does.
   */
  deliver(address: string, type: string, payload: unknown, caller?: SenderCaller): void {
    const reg = this.byAddress.get(address);
    if (!reg) throw new UnknownAddressError(`no live registration at "${address}"`);
    refuseSenderField(payload);
    const def = reg.defs.get(type);
    if (!def) {
      throw new EventValidationError(
        `"${reg.id}" does not accept "${type}" (accepts: ${[...reg.defs.keys()].join(", ") || "nothing"})`,
      );
    }
    const parsed = def.input.safeParse(payload ?? {});
    if (!parsed.success) {
      throw new EventValidationError(`invalid "${type}" payload: ${parsed.error.message}`);
    }
    // `type` after the payload: a payload never names the event the Machine receives (ADR-0011).
    const sender = reg.sender && caller && reg.sender.party === "gate" ? { ...reg.sender, ...caller } : reg.sender;
    const event: DeliveredEvent = {
      ...parsed.data,
      type: def.name,
      ...(sender ? { [SENDER_KEY]: sender } : {}),
    };
    // Exact, with the real payload (ADR-0015): a delivery whose selection holds a writing that is
    // not this sender's never reaches the Machine.
    const others = reg.sender ? notTaken(reg, event) : [];
    if (others.length) {
      const owned = (w: NotTakenWriting): string =>
        w.owners.length ? `, which is ${w.owners.map(senderText).join(" and ")}'s` : "";
      throw new NotTakenError(
        `"${type}" from ${senderText(reg.sender!)} would run the writing on ` +
          `${others.map((w) => `"${w.state}"${owned(w)}`).join(" and ")}`,
        others,
      );
    }
    reg.deliver(event);
    this.watch.delivered?.(reg, def.name, caller);
  }
}

/**
 * Which run dispatched a run (ADR-0071): the caller's run id, the slot of its `dispatch` Effect, and
 * that Effect's ledger row id, which is the idempotency key — a start that carries a key some run
 * already carries answers that run. `depth` is the dispatched run's depth in the chain, one below
 * its caller, stated by the caller and recorded as sent: one meaning on the wire, on the binding
 * and on the row. `instance` is set for a foreign caller, whose Orchestrator this one cannot
 * verify: opaque text, never resolved.
 */
export type DispatchedBy = {
  run: string;
  slot: string;
  effect: string;
  depth: number;
  instance?: string;
  /** The idempotency key when a Pool of runs started the run (ADR-0017): the item's id. The store
   * scopes it to the callee Workflow, as it scopes `effect`. Absent: the key is `effect`. */
  key?: string;
  /** The Hook delivery that carried the item to the Pool (ADR-0017): the Hook's name, the delivery
   * id, and the party that the signed payload names. Absent for an item that a read or `next` gave. */
  hook?: { name: string; delivery: string; onBehalfOf?: string };
};

/** The idempotency key that a start carries (ADR-0017, ADR-0071): a Pool's `key`, else the caller's
 * ledger row id. */
export const dispatchKeyOf = (by: Pick<DispatchedBy, "effect" | "key">): string => by.key ?? by.effect;

/** The header a foreign `dispatch` carries its {@link DispatchedBy} in, as JSON (ADR-0071): out of
 * band, so the callee's door reserves no body field for it. */
export const DISPATCHED_BY_HEADER = "jr2-dispatched-by";

/** The header that makes a foreign start a key-only ask (ADR-0071), with the value `true`: the door
 * answers the run under the key of {@link DISPATCHED_BY_HEADER}, or `200 { existing: false }`, and
 * starts nothing. The Instance Effector sends it, with no body, when the slot's schema refuses the
 * body. */
export const KEY_ONLY_HEADER = "jr2-key-only";

/** The header that gives a start its run's title (ADR-0009), percent-encoded: the body is the run's
 * input, whole, so no field of it is the title. */
export const TITLE_HEADER = "jr2-title";

/**
 * A dispatch's start as the run host answers it in-process (ADR-0071): the run, and whether the key
 * found one that already existed; or the door's refusal, with the status `POST /workflows/:name/runs`
 * would answer — 400 input the door refuses, 404 a name the current Assembly lacks, 409 a named
 * Chart that cannot run now, 422 a Chart the door refuses — and its report. A refusal is the
 * Effect's output, never thrown.
 */
export type DispatchStart =
  | { ok: true; runId: string; existing: boolean }
  | { ok: false; status: 400 | 404 | 409 | 422; report: string[] };

/**
 * What the read before a Sandbox's delete answers (ADR-0087), as `SandboxPort.finalRead` gives it:
 * the Harness's last report (`GET /report`), the kills that the pod keeps (`GET /memory-kills`), and
 * the UID of the Sandbox's pod, which keys them. Each field is absent when its read failed or the
 * pod has none.
 */
export type FinalRead = { report?: WorkspaceReport; kills?: PodMemoryKill[]; sandboxUid?: string };

/** What a callback actor needs from its host: run identity, the table, and the host's ports. */
/** How the open of a read of Usage ended (`RunBinding.openUsageRead`). */
export type UsageReadOpen = "opened" | "unknown" | "held";

export type RunBinding = {
  runId: string;
  workflow: string;
  /** The name this run's Orchestrator gives itself at another Orchestrator's door (ADR-0071): the
   * `instance` of a foreign dispatch's `dispatchedBy` — stable across its runs and restarts, and not
   * secret, since the callee serves it on its open band. Deployed, its namespace. Never an Instance
   * ID, which names an Agent's conversation and stays behind the token. Absent on a bare unit-test
   * binding and an undeployed Orchestrator. */
  orchestratorName?: string;
  /** The run's depth in a chain of dispatches (ADR-0071): 0 for a run nothing dispatched. Absent
   * on a bare unit-test binding, which reads 0. */
  depth?: number;
  /** The first Caller of the run's chain of starts (ADR-0078): the Caller that started this run,
   * or the run that dispatched it, and so on. A foreign `dispatch` sends it to the other door as
   * `onBehalfOf` (ADR-0071). Undefined when jr2 started the chain. Absent on a bare binding. */
  firstCaller?: () => Promise<{ via: string; name: string; shown?: string; onBehalfOf?: string } | undefined>;
  /**
   * The in-process half of a `dispatch` Effect (ADR-0071): the run host, reached directly, with no
   * wire and no token — the Orchestrator is the single writer of runs. `start` answers a refusal as
   * {@link DispatchStart}, never by throwing; `settled` resolves with the run's status once it is no
   * longer live — at once for a run already settled, and across a restore in either order — and
   * rejects when `signal` aborts. `lookup` is the key check alone: the run of `workflow` that
   * carries the key `key`, in any status, while its row lives; the Effect asks it before it reads
   * its input, so a run that exists is answered whatever the slot's schema says now. Absent
   * outside a RunHost: a dispatch with no target faults.
   */
  dispatch?: {
    start(workflow: string, input: Record<string, unknown>, by: DispatchedBy, title?: string): Promise<DispatchStart>;
    settled(runId: string, signal: AbortSignal): Promise<RunStatus>;
    lookup?(workflow: string, key: string): Promise<{ runId: string } | undefined>;
  };
  /** The hash of the Assembly the run holds (ADR-0069): the one it started under, through
   * restarts. Absent for a run no Assembly started. */
  assembly?: string;
  table: RegistrationTable;
  /** The host's Sandbox backend, when it has a cluster (`workspace()` resolves it here —
   * one cluster per orchestrator instance, so it is host infrastructure like the table). */
  sandbox?: SandboxPort;
  /**
   * The Instance Harness base URL (ADR-0031) — the address a `workspace: "none"` Turn is admitted
   * at. A deployed Instance derives it from its VLAN range: slot 0's address on the Fence, which the
   * process's route dials through the Custodian (ADR-0084); absent, a `"none"` Agent without an
   * explicit `endpoint` fails loudly.
   */
  instanceHarness?: string;
  /**
   * How the Orchestrator dials the Harness of a placement in a Custodian (ADR-0058): the
   * placement's derived key and the Harness's public key. Given, every Harness wire goes over
   * mutual TLS: it throws for a name that is no placement, and a Turn that names its own `endpoint`
   * or `sandbox` is refused, so nothing falls back to the plain path. Absent, the plain path, with
   * no credential (bare unit-test bindings, the stub Harness).
   * `placement` is the name the registration records (`jr2-instance-harness` for the Instance).
   */
  harnessPinned?: (placement: string) => HarnessPinned;
  /**
   * Where an Effector placement is, and its mutual TLS (ADR-0068, ADR-0058): the Instance Effector's
   * replicas and the Effector of each Sandbox's Custodian, closed over by the host. An http
   * Effect asks it; absent (bare unit-test bindings, an instance with no Effector), it faults.
   */
  effector?: (placement: EffectorPlacement) => EffectorTarget | undefined;
  /** The Command pods (ADR-0068): a credentialed command writes a Command object for each start,
   * and deletes it when it has read the outcome. Absent, a credentialed command faults. */
  commandPods?: CommandPods;
  /** The functions of the Instance (ADR-0090): the pods, the bounds and the trees that a Script and a Query run with.
   * Absent, a Script and a Query fault. */
  functions?: FunctionService;
  /** The address of a Script or of a Query in the Machine of the run, by its definition, or undefined: a function that was
   * made at run time has none, and no pod could find it (ADR-0090). */
  functionAddress?: (definition: FunctionDefinition) => FunctionAddress | undefined;
  /** Say why a Script or a Query waits ({@link FunctionPodWait}), or with undefined that it waits no more (ADR-0090): `RunStatus.waiting`
   * shows it. Not persisted: after a restart the function says it again. */
  functionWaits?: (effectId: string, wait: FunctionPodWait | undefined) => void;
  /** The same for each other Effect that waits before it runs: for room in the Harness or in the Effector, or for its
   * Command pod (ADR-0068). */
  effectWaits?: (effectId: string, wait: EffectWait | undefined) => void;
  /** The placement route from the run's root to a Machine of the run (`actorRoute`): with an Effect's slot there, it
   * names the facts of a Command pod (ADR-0068). It throws for a Machine that no walk can see. */
  placementRoute?: (machine: AnyActorRef | undefined) => PlacementRoute;
  /**
   * Record an Agent invocation's durable admission in the host ledger (ADR-0016): persisted
   * beside the snapshot in the same RunBlob save, keyed by iid (globally unique, so the map is
   * flat). Optional so a bare unit-test binding can omit it — then admissions simply are not
   * durable. `delivered` are the notices the admission carried, delivered by this save in `taker`'s
   * conversation — the Instance ID the admission rides (ADR-0062). `member`: the Workspace the
   * conversation was admitted in, its slot and whether it continues — so it is in the audience of
   * every kill there from now on, in the same save.
   */
  recordAdmission?: (
    instanceId: string,
    admission: AgentAdmission,
    delivered?: readonly string[],
    taker?: string,
    member?: { workspace: string; slot: string; continued: boolean },
  ) => void;
  /**
   * The admission ledger's READ half (ADR-0016): the last admission ledgered under this iid. A
   * continued Turn asks it whether its conversation was ever admitted — only then can the Harness
   * have lost it (ADR-0062).
   */
  admissionOf?: (instanceId: string) => AgentAdmission | undefined;
  /**
   * The epoch ledger's READ half (ADR-0057): the current epoch of a continued conversation,
   * keyed by its base Instance ID ({@link continuedIid}). The input mapper reads it AT MINT TIME,
   * so the minted id persists with the input — a restore re-attaches the same conversation, and
   * only a fresh transition (which re-runs the mapper) sees a bump. Optional: a bare unit-test
   * binding has no burned conversations, so every conversation reads epoch 0.
   */
  epochOf?: (conversation: string) => number;
  /**
   * The epoch ledger's WRITE half (ADR-0057): the terminal `agent.fault` burns the conversation
   * it ended, and the next `continue` on that Agent mints `<conversation>/<epoch>` — a virgin
   * conversation. No fault leaves a conversation worth continuing (ADR-0035): a runaway either
   * had its reroll or holds a poisoned context, and infra and no-signal mean the Harness that
   * held it is unreachable. Persisted beside the snapshot with the admission ledger. `reason` is
   * the fault's: the host raises it as the next `continue`'s `conversation-new` notice (ADR-0062).
   */
  bumpEpoch?: (conversation: string, reason: string) => void;
  /**
   * The notices' write half (ADR-0062): keep a notice for the next admission in scope — `to` is a
   * continued conversation's base id or a Sandbox name, as the notice's `scope` says. Persisted at
   * the write, like the ledgers. `source` names the event, so one event raised twice is one notice;
   * `older` names earlier events this one tells the same as, marked raised with it (`NoticeLedger`).
   * A burned conversation's notice is raised by `bumpEpoch` itself, in the same save.
   */
  raiseNotice?: (notice: Notice, to: string, source?: string, older?: readonly string[], opts?: RaiseOptions) => void;
  /** Put back a notice an admission carried that no model heard, WITH its source (`NoticeLedger.restore`):
   * a raise would drop it, its source being seen. A Workspace notice is pending again for `taker`,
   * the conversation that did not hear it. Persisted at the write. */
  restoreNotice?: (notice: LedgerBody, to: string, source?: string, taker?: string) => void;
  /** Reserve the pending notices in one admission's scope, for its conversation (`scope.taker`).
   * They are delivered by the `recordAdmission` that ledgers it (its `delivered` ids and `taker`),
   * or released for that conversation if the admission fails. */
  takeNotices?: (scope: NoticeScope) => TakenNotices;
  releaseNotices?: (ids: readonly string[], taker?: string) => void;
  /** What `takeNotices` would reserve in this scope, reserving nothing (`NoticeLedger.peek`). */
  peekNotices?: (scope: NoticeScope) => Array<{ id: string; notice: LedgerBody; source?: string }>;
  /** The Machine's `steer` action (ADR-0002): hold a Steering message for the Agent `agentName` of
   * `machine`, with the Sender whose words it relays. Throws when `machine` carries no Agent of
   * that name. Absent outside a RunHost: the action then does nothing. */
  steer?: (machine: AnyActorRef, agentName: string, text: string, from?: Sender) => void;
  /** The Harness acknowledged a step boundary's notices (ADR-0062): each that `taker` reserved is
   * heard there, persisted at the write. Answers how many were. */
  acknowledgeNotices?: (ids: readonly string[], taker: string) => number;
  /** The conversations each kill's `bash` answer told (ADR-0062, D4 rule 3), off the pod's list:
   * they leave that kill's audience. Persisted at the write when anything changed. */
  noticesTold?: (told: ReadonlyArray<{ source: string; takers: readonly string[] }>) => void;
  /** A Turn of these conversations in `workspace` ended: a fresh one leaves every audience there,
   * a continued one stays for its next Turn (ADR-0062). Persisted at the write. */
  noticeTurnEnded?: (workspace: string, takers: readonly string[]) => void;
  /**
   * The pick the Turn now at this address has outstanding, or answered and not yet read (ADR-0024):
   * what the Agent's Actor asks when its Harness restarted under a Turn — a Turn whose pick is still
   * out, or whose answer never reached the model, is cut, not faulted (ADR-0031). Read after the host
   * settles its holds, so `answered` is the Rest rule's verdict now. An earlier Turn's pick on the
   * same continued address is not this Turn's: its answer went as a notice. Absent outside a RunHost.
   */
  outstandingOf?: (instanceId: string) => OutstandingPick | undefined;
  /** The held answer reached the model by another road — a re-admission's notice — so the poll's
   * copy is spent (ADR-0031). */
  heldAnswerDelivered?: (instanceId: string) => void;
  /**
   * Did this Turn's own pick end it (ADR-0024)? Asked by the Agent's Actor as its invocation stops,
   * before its registration goes, so its sweep can say so (`cause: "pick"`) and the Harness settles
   * the Submission `ended`. True exactly when the transition that stopped the invocation came from
   * the Turn's own pick, by the four rules of ADR-0024 (`cause.ts`): the pick in its own send; the
   * work below the Agent's state while the pick is out; a send of an actor that takes a relay from
   * the pick (rule 3); and a timer armed while its Machine took such a relay (rule 4) — so a timer
   * that the pick's route armed gives true. False for every other end — a timer armed before the
   * pick, an outside event, another party's event, the run's CANCEL, a fault. Absent outside a RunHost: the
   * sweep then says no cause.
   */
  turnEndedByPick?: (instanceId: string) => boolean;
  /** The newest pick that the registered Turn of `instanceId` sent and the Machine was given: the name
   * that `turnEnded` keeps when a pick ended the Turn. */
  lastPickOf?: (instanceId: string) => string | undefined;
  /**
   * The Turn whose conversation is ledgered under `instanceId` ended: keep how in the admission
   * ledger. Told by the Agent's Actor as its invocation stops, in the transition that stops it, so the
   * save that follows the transition carries it. Absent outside a RunHost.
   */
  turnEnded?: (instanceId: string, end: TurnEnd) => void;
  /**
   * Record an Incident of this run (ADR-0087) under `key` (`incidentKey`): a key that the run has
   * already, kept or dropped, adds nothing, so each witness of one Incident records it. A new one is
   * saved at the write, and its `jr2.incident` line prints once. A run that ended gets it in its
   * saved record. Absent outside a RunHost: nothing is recorded.
   */
  incident?: (key: string, incident: Incident) => void;
  /**
   * The id of this start of the Orchestrator (`bootId`). A loss whose Sandbox no watch of this
   * start saw has no UID, so its key is the Sandbox's name with this id (ADR-0087). Absent outside
   * a RunHost.
   */
  boot?: string;
  /**
   * Fold the `report` of a Settlement of a Workspace's Harness into the figures of its Sandbox
   * (ADR-0087): `workspace` is the Sandbox's name, `sandboxUid` its pod's UID. Saved at the write.
   * Absent outside a RunHost.
   */
  settled?: (where: { workspace: string; sandboxUid?: string }, report: WorkspaceReport) => void;
  /**
   * The read before the delete of the Sandbox `name` (ADR-0087, `RunHost.readFinal`): its last
   * report, marked final, and the kills that it holds. Bounded at 2 s; it never rejects. The caller
   * deletes the Sandbox after it settles. Absent outside a RunHost.
   */
  final?: (name: string) => Promise<void>;
  /**
   * Count the Usage of one Submission of this run on its record (ADR-0087), in one save with the
   * ledger's mark and the open list. `key`: the key of the Submission's entry in the admission
   * ledger (the invocation's Instance ID). `admission`: the Submission's admission; its `agent` and
   * `model` name the row, and when it has neither, they are read off the ledger entry under `key`
   * when that entry is the same Submission. `settlement`: the Settlement that was read, or
   * `"unknown"` when none came (its read ended at its bound, the conversation or its Harness is
   * gone, a restart cut it). A Settlement with a `usage` adds it; one with no `usage` and
   * `"unknown"` add 1 to the count of Submissions whose Usage is not known. A Submission whose entry
   * has the mark `usageCounted` of its `submissionId` adds nothing. The mark is set only when the
   * entry under `key` is this Submission's. The read of the Submission, when it is on the open list,
   * leaves the list in the same save. `labels`: the labels of the Agent's Turn (ADR-0087), which
   * the metrics count the Submission under. Absent outside a RunHost: nothing is counted. False
   * when the record counted the Submission as not known already, at the open of its read on the
   * saved record of an ended run (`openUsageRead`): then the Settlement adds nothing.
   */
  used?: (
    key: string,
    admission: AgentAdmission,
    settlement: Settlement | "unknown",
    labels?: TurnLabels,
  ) => boolean | void;
  /**
   * Put a read of a Settlement that goes on after its Agent actor stopped on the record's open
   * list (ADR-0087), saved at once: a restore counts each read still on it as not known. `opened`:
   * the read is on the list. `unknown`: the list of a live run is at its bound, and the record
   * counts the Submission as not known at once. `held`: a read of this process holds the same
   * Submission open already, and that read counts it. With `unknown` or `held`, its caller makes
   * no read and must not count it with `used`. Absent outside a RunHost.
   */
  openUsageRead?: (key: string, submissionId: string) => UsageReadOpen;
  /**
   * Take a read off the record's open list with no count (ADR-0087). `used` takes it off itself;
   * this is for a read that ends with nothing to count. Absent outside a RunHost. False when the
   * record counted the Submission as not known already, at the open of its read (as `used`).
   */
  closeUsageRead?: (key: string, submissionId: string) => boolean | void;
  /**
   * Surface absorbed-retry telemetry on the run feed (ADR-0016): attempts are observable, but
   * as `{ child, attempt }` — state-key-class data, never iids (ADR-0014's line holds on the
   * open feed).
   */
  telemetry?: (event: RetryTelemetry) => void;
  /**
   * Tell the Instance's tap of a fact of this run (ADR-0087): the RunHost adds the run's id and its
   * `workflow` label. Never throws, never awaits. Absent outside a RunHost: nothing is counted.
   */
  tap?: (event: RunTapEvent) => void;
  /**
   * The Turns of this run that are open now (ADR-0087), by the Instance ID of each Turn's
   * invocation, with the labels of its Agent. The Agent's Actor adds a Turn at its open and removes
   * it at its end and at a park; the metrics read it at each scrape. Absent outside a RunHost.
   */
  openTurns?: Map<string, TurnLabels>;
  /**
   * Put a Turn marker on the run's feed (ADR-0023): an Agent turn reports its admission and its
   * settlement pick, so the run's narrative can name what a Turn hosted elsewhere decided.
   * Host-supplied; absent (bare unit-test bindings), turns leave no markers.
   */
  marker?: (event: RunMarker) => void;
  /**
   * Attach the run-narrative echo to a Workspace's Harness (ADR-0023): the host replays the
   * run's feed-so-far to `endpoint` — the Harness in `placement`'s pod, pushed with that
   * placement's mutual TLS (ADR-0058) — then tees live; returns the detach. Called by `workspace()`'s
   * registrar — the same restore-safe seat the ambient handles ride — and scoped to the OWNING
   * run by construction: the binding is per-run, so a sibling run's feed is unreachable.
   * Host-supplied; absent = no echo.
   */
  echo?: (endpoint: string, placement: string) => () => void;
  /**
   * The HOST is ending this run for its own reasons (ADR-0024). An Agent invocation ending
   * normally ends the Agent's turn — the state stopped waiting — but `RunHost.stop()` is the one
   * ending that must leave the durable submission alive, because ADR-0007's restore re-attaches
   * to it. The host cannot be INFERRED (process shutdown stops no actors, and restore is a fresh
   * process), so it says so here, before it stops the actor.
   */
  hostStopping?: boolean;
  /**
   * The Sandbox names that a live Workspace of this run holds now, a Workspace in `placing` too
   * (ADR-0064, ADR-0073). A delete that runs after a stop leaves these alone: a parent that invokes
   * the same Machine again from the same state gives its new Workspace the same actor path, and so
   * the same name. Absent outside a RunHost: no name is held.
   */
  heldSandboxes?: () => ReadonlySet<string>;
  /**
   * The host's delete of this Sandbox name that is not done, if any (ADR-0012): the delete of a
   * Workspace that a Machine of the run stopped, or one that a restore redoes. A Workspace that
   * places the same name waits for it first, so the delete does not remove the Sandbox that the
   * Workspace writes. It never rejects. Absent outside a RunHost: no delete is in flight.
   */
  sandboxDeleting?: (name: string) => Promise<void> | undefined;
  /**
   * Delete the Sandbox of a Workspace that was stopped in `placing` (ADR-0064), after `after` (the
   * write in flight) settles, as the host deletes every stopped Workspace's Sandbox: recorded, so a
   * restore redoes it, and `sandboxDeleting` names it, so a Workspace that places the name waits.
   * Absent outside a RunHost: the Workspace deletes it itself.
   */
  deleteSandbox?: (name: string, after: Promise<unknown>) => void;
  /**
   * Every reply since the pick that `machine`'s Agent has outstanding, or is delivering now, oldest
   * first (ADR-0024) — what an `answer` action reads as its `chain` (ADR-0067). `seat` is the place
   * the action runs from: an Agent's state, and then only that Agent's pick counts; or `null`, a
   * transition below no Agent's state, and then `event` — the event whose transition runs the action
   * — names the Agent: the sender of a pick, or the Agent whose pick started the child whose done
   * or error event it is. Undefined when no such pick is being answered, when the event names an
   * Agent with none, or when the event names no Agent outside a pick's own send while two Agents'
   * states are active or more than one pick is outstanding: then the action cannot tell whose
   * answer it shapes, and sets none.
   */
  chainOf?: (machine: AnyActorRef, seat: AnswerSeat, event?: AnyEventObject) => PickAnswer[] | undefined;
  /** Set what that pick's answer is (ADR-0067): it replaces the default, and the last call wins.
   * Kept with the hold, so a restore answers the same. */
  setAnswer?: (machine: AnyActorRef, seat: AnswerSeat, value: unknown, event?: AnyEventObject) => void;
  /**
   * The Effect ledger's READ half (ADR-0067): one Effect's row, by its id — what a restored Effect
   * reads to deliver its output, re-attach, or settle `unknown`, and never to run twice.
   */
  effectRow?: (effectId: string) => EffectRow | undefined;
  /** Every row of the run's Effect ledger, by Effect id — what a push reads its pairs from (each
   * push of its Workspace and Repo Slot that published, ADR-0067). */
  effectRows?: () => Readonly<Record<string, EffectRow>>;
  /** Drop the row of an ended read of a look (ADR-0067): a look reads for the life of its Gate, and no restore reads its
   * rows. The next save carries it. */
  forgetEffect?: (effectId: string) => void;
  /** This Effect is a read of the look of the Gate at the place `look`: each row of it says so (`EffectRow.look`). The look
   * calls it before the read starts, because the Effect itself does not know who reads with it. */
  readsForLook?: (effectId: string, look: string) => void;
  /**
   * The Effect ledger's WRITE half (ADR-0067), in the same RunBlob as the snapshot. `"now"` (the
   * default) saves AT THE WRITE — so an intent row is on disk, with the snapshot that holds its
   * Effect, before the call leaves. `"with-transition"` is for a row written INSIDE a transition (an
   * abort, D1): it is kept in memory for the save that carries that transition — a save now would
   * read the Machine before its route — and saved after the transition if nothing else saves it.
   * Optional: a bare binding keeps no ledger, and nothing it runs is durable.
   *
   * It gives true when a save with the row is on the disk. Then, and never before, the Effector can drop the outcome
   * (ADR-0068). False, or no promise: nobody knows that.
   */
  recordEffect?: (effectId: string, row: EffectRow, save?: "now" | "with-transition") => Promise<boolean> | void;
  /**
   * iid → the abort still in flight for it (ADR-0024). The Agent's Actor fills this on the way out and
   * waits on it before admitting, so an abort can never overtake the next turn on the same
   * instance — flue QUEUES per instance, and an abort that lost that race would settle the new
   * submission before it ran. Created on demand: the ordering must hold for ANY binding, not only
   * one the host remembered to equip.
   */
  pendingAborts?: Map<string, Promise<void>>;
  /**
   * The reads of swept Submissions' Settlements that go on after their Agent actor stopped, by
   * Sandbox, and the Sandboxes with a loss verdict (ADR-0087). A Workspace's delete waits for the
   * reads of its Sandbox first. Made on demand by the Agent's Actor, as `pendingAborts` is.
   */
  sweptReads?: SweptReads;
  /**
   * A named Chart of the run's own Workflow, by its short name (ADR-0070, D-C): what an Open body
   * whose input is `{ chart: { name } }` binds. The host resolves it among the Charts of the
   * wrapper that is the run's Workflow (`<wrapper>` of `<wrapper>/<name>`, or the Workflow itself),
   * and only for a body that wrapper invokes itself. Absent outside a RunHost: no name resolves.
   */
  chartNamed?: (name: string) => string | undefined;
};

/** A conversation's latest outstanding pick, as the Agent's Actor reads it (ADR-0024). `answered`: the Machine
 * came back to Rest, or left the Agent's state (`turnComplete`); `fetched`: the answer reached the
 * model. */
export type OutstandingPick = {
  pick: string;
  answered: boolean;
  turnComplete: boolean;
  answer?: PickAnswer;
  fetched: boolean;
};

/** One absorbed-retry attempt (a no-signal nudge), as the run feed carries it. */
export type RetryTelemetry = { kind: "retry"; child: string; attempt: number; reason: string };

/**
 * ADR-0023's Turn markers, as the run feed carries them: a Turn admitted on a Harness (the Agent
 * and its framing), and the settlement pick that ended it. `endpoint` names the HOSTING Harness —
 * what lets the echo tee keep "markers, not mirrors": a marker whose Turn ran AT the echo's own
 * target is dropped there, because that pod's log already carries the whole transcript. Feed
 * data of the Instance-token class (the prompt is working data): markers ride the per-run feed
 * and the echo, never ADR-0014's open band.
 */
export type TurnMarker =
  | { kind: "admission"; agent: string; endpoint: string; prompt: string }
  | { kind: "pick"; agent: string; endpoint: string; event: string; payload?: Record<string, unknown> };

/**
 * Why a Sandbox with no node waits (ADR-0064): the scheduler found no node for it, or a
 * ResourceQuota refused its pod. `message` is the scheduler's or the API server's own words, which
 * can name nodes and taints — so it rides the authenticated status and the per-run feed only.
 */
export type PlacingWait = { on: "node" | "quota"; message: string };

/**
 * Why a Sandbox that has its node still waits (ADR-0021): its first pod never started, and the operator
 * makes the Sandbox again one time. `message` is the operator's words, which name the pod and its node,
 * so it rides where a {@link PlacingWait}'s does.
 */
export type ReplacementWait = { on: "replacement"; message: string };

/** An Effect that waits, and why (ADR-0064, ADR-0090). `child`: the actor path of the Machine that invokes it. `message`: the
 * words of the scheduler, the API server, the operator, the Effector or the bound. `since`: when it began. */
export type EffectWait = { child: string; slot: string; message: string; since: string };

/** A Script or a Query that waits. `kind` is the label of `jr2_functions_waiting` (ADR-0087). */
export type FunctionPodWait = EffectWait & { kind: "script" | "query" };

/**
 * ADR-0064's two feed lines per wait for capacity: a Workspace's Sandbox has no node — `placing`,
 * with the reason (`on`) and the scheduler's or the quota's own words — and then it has one —
 * `placed`, `after` milliseconds since `since`. A changed reason adds no line: `RunStatus.waiting`
 * carries the latest. `child` is the Workspace's actor path below the run root, its ids joined by
 * `/` (`""` for a run whose root IS the Workspace). Instance-token class like the Turn markers: the
 * message can name nodes and taints, so these ride the per-run feed alone. `replacing` is the one line
 * of a {@link ReplacementWait}.
 */
export type PlacingMarker =
  | { kind: "placing"; child: string; on: "node" | "quota"; message: string; since: string }
  | { kind: "placed"; child: string; since: string; after: number }
  | { kind: "replacing"; child: string; message: string; since: string };

/**
 * A child below an Agent's state failed while a pick of that Agent was outstanding (ADR-0024): the
 * pick's answer carries no reply for it — the Agent is not told — so the operator reads it here: the
 * Agent, its pick, the child (its slot, or its invoke id) and the error's message. Instance-token
 * class like the Turn markers: an error message is mechanism text, as `fault` is.
 */
export type ChildErrorMarker = { kind: "child-error"; agent: string; pick: string; child: string; error: string };

/** Every marker a run's mechanism puts on its per-run feed — an Effect's lines among them
 * (ADR-0067): its start, its stream, its output, its abort. */
export type RunMarker =
  | TurnMarker
  | PlacingMarker
  | ChildErrorMarker
  | EffectMarker
  | GateMarker
  | HookRefusedMarker
  | PoolMarker;

/**
 * What a Pool of runs did with one item (ADR-0017): `started` (its run, and `existing` when the key
 * found a run that was there before), `settled` (the run ended, with its status, or the start
 * ended with no run: `start-refused` with the door's report, `dispatch-error` with the error), and
 * `carry-refused` (a held item that the Source's `item` schema does not parse), and `skipped` (an
 * item of a read whose `itemId` threw or gave no id: it has no `key`, and `reason` says which item
 * and why; one mark per item in a run's life). `pool` is the Pool's Machine id. Instance-token class
 * like the Turn markers: a key is the workflow's data.
 */
export type PoolMarker = {
  kind: "pool";
  pool: string;
  mark: "started" | "settled" | "carry-refused" | "skipped";
  /** The item's id: absent on `skipped`, whose item has none. */
  key?: string;
  run?: string;
  existing?: boolean;
  status?: string;
  reason?: string;
};

/**
 * A Gate's look gave its event, and the run took it (ADR-0011): the Gate's id and the event's name.
 * The event's Sender is the Gate, and no Caller answered it. Instance-token class like the Turn
 * markers: a Gate id can be one that the workflow computed from its data.
 */
export type GateMarker = { kind: "looked"; gate: string; event: string };

/**
 * A Hook's delivery reached an open Gate of the run, and the Gate did not take it (ADR-0011): its
 * handler threw, gave an event that is not in its `delivers`, or gave one that the run does not take
 * now. The run goes on. The Hook's name, the delivery id, the Gate, the event when there was one,
 * and why. Instance-token class like the Turn markers: the reason can be a handler's own words.
 */
export type HookRefusedMarker = {
  kind: "hook-refused";
  hook: string;
  delivery: string;
  gate: string;
  event?: string;
  reason: string;
};

const bindings = new WeakMap<AnyActorSystem, RunBinding>();

/** Host-side: bind a run's actor system to its identity, before the actor starts. */
export function bindRun(system: AnyActorSystem, binding: RunBinding): void {
  bindings.set(system, binding);
}

/** The bound run's id, or undefined outside a jr2 host — the SOFT read `jr2Setup`'s iid minting
 * uses, so a machine stays constructible and provide()-testable with no host at all. */
export function boundRunId(system: AnyActorSystem): string | undefined {
  return bindings.get(system)?.runId;
}

/** The epoch of a continued conversation, or 0 outside a jr2 host (and for one nothing has
 * burned) — the SOFT read `jr2Setup`'s iid minting uses, beside {@link boundRunId}. */
export function boundEpoch(system: AnyActorSystem, conversation: string): number {
  return bindings.get(system)?.epochOf?.(conversation) ?? 0;
}

/** The bound run, or undefined outside a jr2 host — the SOFT read an Effect uses: with no host it
 * keeps no ledger and writes no feed, and still runs. */
export function boundRun(system: AnyActorSystem): RunBinding | undefined {
  return bindings.get(system);
}

/** Actor-side: resolve the run this actor tree belongs to. Throws outside a jr2 host. */
export function runBindingOf(system: AnyActorSystem): RunBinding {
  const binding = bindings.get(system);
  if (!binding) {
    throw new Error(
      "no run binding for this actor system — gate and Agent slots only run under a jr2 RunHost " +
        "(unit tests: bindRun(actor.system, …) before start)",
    );
  }
  return binding;
}

/**
 * Resolve `accepts` names against the vocabulary of the Machine that INVOKED this actor
 * (ADR-0011, ADR-0049). Names are local to their Machine — `coding`'s `approve` and `release`'s
 * `approve` may carry different payloads, and one run may hold both — so the scope is
 * `self._parent.logic`, never a run-wide set. An unlisted name fails at invoke time, naming the
 * Machine and its declared set.
 */
export function resolveAccepts(self: AnyActorRef, accepts: readonly string[]): Map<string, EventDef> {
  const machine = invokingMachine(self);
  const vocabulary = (machine && vocabularyOf(machine)) ?? new Map<string, EventDef>();
  const defs = new Map<string, EventDef>();
  for (const name of accepts) {
    const def = vocabulary.get(name);
    if (!def) {
      throw new Error(
        `machine "${machine?.id ?? "(no invoking machine)"}" does not declare event "${name}" ` +
          `(declared: ${[...vocabulary.keys()].join(", ") || "none — pass its def to jr2Setup({ events })"})`,
      );
    }
    defs.set(name, def);
  }
  return defs;
}
