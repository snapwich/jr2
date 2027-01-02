// The span builder (ADR-0087): the second listener of the tap. It makes the spans of each run from
// the tap's events (trace.ts `SPANS` says which events feed each span) and gives each span to `send`
// when it ends. It holds, in memory and bounded, only what a span that is not made yet needs: the
// events of a live run and of an open Turn, the open tool calls, and the spans that wait for Usage.
// It never throws to the tap, never awaits, and nothing of a run waits for it.
//
// Each span but a tool call or a pick comes from its END event alone, which carries its start and
// its keys. A tool call or a pick comes from the kept entries of its Turn's conversation. A standing
// run's events make nothing.

import { errorOf, orchestratorLine } from "../lib/log.ts";
import type { RecordUsage, TapEvent, TurnKeys, TurnNames } from "../turns/tap.ts";
import {
  answerOf,
  callOf,
  COMPACTED_KIND,
  EFFECT_ERROR_OUTCOMES,
  MAX_PART_SPANS,
  MAX_SPAN_EVENTS,
  modelParts,
  RUN_ERROR_STATUSES,
  SPAN_BY_KIND,
  spanAttributes,
  spanIdOf,
  spanKey,
  spanName,
  TURN_ERROR_CAUSE,
  turnKeyOf,
  type Span,
  type SpanAttributes,
  type SpanEvent,
  type SpanKind,
  type SpanLink,
} from "./trace.ts";
import { traceIdOf } from "../turns/trace-id.ts";

/** Start a timer of `ms` milliseconds that calls `fn`; returns its cancel. The default is an `unref`
 * `setTimeout`. A test gives its own, to move the time itself. */
export type TraceTimer = (fn: () => void, ms: number) => () => void;

/** What the builder needs. */
export type TraceBuilderOptions = {
  /** Take one span that is made. Never awaited; a throw is caught. */
  send: (span: Span) => void;
  /** The time now, in milliseconds since the epoch. Default: `Date.now`. */
  now?: () => number;
  /** The timers of the waits (Usage, the 5 s after a Turn's end, the 60 s that an ended Turn is
   * kept). Default: an `unref` `setTimeout`. */
  timer?: TraceTimer;
  /** Print one line (made by `orchestratorLine`). Default: stderr. */
  log?: (line: string) => void;
};

/** What the builder holds now, for a test: the live runs, the open and the ended Turns that it
 * keeps, the open tool calls and picks, and the spans that wait for Usage. */
export type TraceBuilderHeld = { runs: number; turns: number; calls: number; waiting: number };

/** A span builder. */
export type TraceBuilder = {
  /** Hear one event of the tap. A bound function: give it to `Tap.listen` as it is. */
  readonly listen: (event: TapEvent) => void;
  /** Send each span that waits, with what is known (`jr2.usage.complete` false), stop each timer,
   * and hold nothing more. Events after the close do nothing. */
  readonly close: () => void;
  /** What the builder holds now. */
  readonly held: () => TraceBuilderHeld;
};

// --- Bounds and waits -----------------------------------------------------------------------------------

/** The time after a Turn's end before its span goes, so that the last kept entries of its
 * conversation (the Harness sends them after the end) can still make its tool spans. */
export const TURN_SETTLE_MS = 5_000;
/** The most time that a Turn's span waits after the Turn's end, and a run's root span after the run's
 * end, for a read of Usage that is open. After it the span goes with `jr2.usage.complete` false. */
export const USAGE_WAIT_MS = 30_000;
/** The time after a Turn's end for which the builder keeps the Turn's key, times and conversation,
 * so that a late kept entry still makes its tool span. A later entry makes no span. */
export const ENDED_TURN_KEEP_MS = 60_000;
/** The most runs whose root events or root span the builder holds. Past it, the oldest run is let
 * go: its root span goes at once if it waits, and its events are lost. */
export const MAX_HELD_RUNS = 4_096;
/** The most Turns (open, waiting or kept after their end) that the builder holds. Past it, the
 * oldest Turn is let go: its span goes at once if it waits, and an open Turn makes no span. */
export const MAX_HELD_TURNS = 4_096;
/** The most open tool calls and picks of one Turn. Past it, the oldest open call makes no span. */
export const MAX_OPEN_CALLS = 256;
/** The most time by which a kept entry (the Harness's clock) can come before the start of the first
 * held Turn of its conversation (the Orchestrator's clock) and still go to that Turn. */
export const ENTRY_SKEW_MS = 5_000;
/** The most time between two kept entries of one conversation that the Harness printed as parts of
 * one answer of the model. The Harness stamps each entry when it prints it, so the calls of one
 * answer are about 1 ms apart, and the model's next answer comes much later than this. */
export const SAME_ANSWER_MS = 50;
/** The most Submissions of one Turn whose ended read of Usage the builder remembers. */
export const MAX_TURN_READS = 256;

// --- Held state -----------------------------------------------------------------------------------------

type Sums = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };

/** The events of a span that is not made yet, at most MAX_SPAN_EVENTS. */
type HeldEvents = { list: SpanEvent[]; dropped: number };

type Call = {
  /** The kept entry's id: the key of the span's id. */
  readonly id: string;
  /** The entry's kind as it was printed: a pick's answer names it. */
  readonly kind: string;
  readonly span: "tool" | "pick";
  readonly name: string;
  readonly at: number;
  readonly conversation: string;
  /** A pick: the time of the first later entry of its conversation. */
  laterAt?: number;
  /** A tool call: the time of the newest entry of its own answer (SAME_ANSWER_MS). */
  answerAt: number;
};

type TurnEnd = { at: number; cause: string; pending?: string; settled: boolean };

type Turn = {
  readonly runId: string;
  readonly spanId: string;
  /** The key of the Turn in `turns`. */
  readonly index: string;
  readonly turnId?: string;
  readonly key: string;
  readonly agent: string;
  /** The name of the Workspace whose Sandbox hosts the Turn, when `turn-started` gave one. */
  readonly workspace?: string;
  readonly model?: string;
  /** Absent for a Turn whose `turn-started` the builder did not hear: such a Turn has no tool spans. */
  readonly names?: TurnNames;
  readonly startedAt: number;
  /** The live Instance ID. */
  conversation: string;
  /** Each Instance ID that the Turn's conversation had. */
  readonly conversations: Set<string>;
  /** False when a Submission's Usage is not known, or the builder did not hear the Turn's start, or
   * a restart attached it. */
  complete: boolean;
  usage?: Sums;
  /** The Submissions whose read of Usage ended. */
  readonly reads: Set<string>;
  readonly events: HeldEvents;
  calls: Call[];
  end?: TurnEnd;
  sent: boolean;
  readonly cancels: Array<() => void>;
};

type RunEnded = Extract<TapEvent, { type: "run-ended" }>;

type RootWait = {
  readonly ended: RunEnded & { startedAt: number };
  usage?: RecordUsage;
  openReads: number;
  /** The Incidents of the run's record at its end, and those that it added while the root waits. */
  incidents?: number;
  ticked: boolean;
  readonly cancels: Array<() => void>;
};

type Run = { readonly runId: string; readonly events: HeldEvents; root?: RootWait };

const unrefTimer: TraceTimer = (fn, ms) => {
  const handle = setTimeout(fn, ms);
  handle.unref();
  return () => clearTimeout(handle);
};

const clamp = (value: number, lo: number, hi: number): number => Math.min(Math.max(value, lo), hi);
const finite = (n: number): number => (Number.isFinite(n) ? n : 0);
const isOneOf = <T extends string>(list: readonly T[], value: string): boolean =>
  (list as readonly string[]).includes(value);

/** The base of a rerolled conversation's Instance ID (`<key>-r<n>`), else undefined. */
const rerollBase = (instanceId: string): string | undefined => /^(.+)-r\d+$/.exec(instanceId)?.[1];

/**
 * Make a span builder. The Instance makes one when the config sets `traces.endpoint` and adds its
 * `listen` to the tap; when a publish removes the endpoint, it removes the listener and calls
 * `close`. A span of a standing run (`standing` on its events) is never made.
 *
 * @example
 * const builder = createTraceBuilder({ send: (span) => exporter.add(span) });
 * const unlisten = tap.listen(builder.listen);
 */
export function createTraceBuilder(opts: TraceBuilderOptions): TraceBuilder {
  const now = opts.now ?? Date.now;
  const timer = opts.timer ?? unrefTimer;
  const log = opts.log ?? ((line: string) => console.error(line));

  const runs = new Map<string, Run>();
  const turns = new Map<string, Turn>();
  const turnsOfRun = new Map<string, Set<Turn>>();
  let closed = false;
  const failed = new Set<string>();

  /** Print one line for the first failure of each `action`. */
  const fail = (action: string, err: unknown): void => {
    if (failed.has(action)) return;
    failed.add(action);
    try {
      log(orchestratorLine(action, ["error", errorOf(err)]));
    } catch {
      // A log that throws changes nothing that jr2 does.
    }
  };

  const schedule = (fn: () => void, ms: number): (() => void) => {
    if (closed) return () => {};
    try {
      return timer(() => {
        if (closed) return;
        try {
          fn();
        } catch (err) {
          fail("trace-builder-failed", err);
        }
      }, ms);
    } catch (err) {
      fail("trace-builder-failed", err);
      return () => {};
    }
  };

  const emit = (span: Span): void => {
    try {
      opts.send(span);
    } catch (err) {
      fail("trace-send-failed", err);
    }
  };

  const make = (
    runId: string,
    kind: SpanKind,
    fields: {
      key?: string;
      parentSpanId?: string;
      name: string;
      start: number;
      end: number;
      values: Record<string, string | number | boolean | undefined>;
      events?: HeldEvents;
      links?: SpanLink[];
    },
  ): Span => ({
    kind,
    traceId: traceIdOf(runId),
    spanId: spanIdOf(runId, kind, fields.key),
    ...(fields.parentSpanId !== undefined ? { parentSpanId: fields.parentSpanId } : {}),
    name: fields.name,
    start: fields.start,
    end: Math.max(fields.end, fields.start),
    attributes: spanAttributes(SPAN_BY_KIND[kind].attributes, fields.values),
    events: fields.events?.list ?? [],
    droppedEvents: fields.events?.dropped ?? 0,
    links: fields.links ?? [],
  });

  const rootIdOf = (runId: string): string => spanIdOf(runId, "run");

  const addEvent = (
    held: HeldEvents,
    kind: SpanKind,
    name: string,
    at: number,
    values: Record<string, string | number | boolean | undefined> = {},
  ): void => {
    if (!Number.isFinite(at)) return;
    if (held.list.length >= MAX_SPAN_EVENTS) {
      held.dropped += 1;
      return;
    }
    const def = SPAN_BY_KIND[kind].events.find((e) => e.name === name);
    const attributes: SpanAttributes = def ? spanAttributes(def.attributes, values) : {};
    held.list.push({ name, at, attributes });
  };

  // --- Runs ---------------------------------------------------------------------------------------------

  const runOf = (runId: string): Run => {
    const held = runs.get(runId);
    if (held) return held;
    if (runs.size >= MAX_HELD_RUNS) {
      const oldest = runs.values().next().value;
      if (oldest) letRunGo(oldest);
    }
    const run: Run = { runId, events: { list: [], dropped: 0 } };
    runs.set(runId, run);
    return run;
  };

  /** Send a waiting root span now, else drop the run's held state. */
  const letRunGo = (run: Run): void => {
    if (run.root) sendRoot(run);
    else dropRun(run.runId);
  };

  /** Drop what the builder holds of a run: its events, its root's wait, and its Turns that have not
   * ended. A Turn that ended keeps its own wait. */
  const dropRun = (runId: string): void => {
    const run = runs.get(runId);
    if (run?.root) for (const cancel of run.root.cancels) cancel();
    runs.delete(runId);
    for (const turn of [...(turnsOfRun.get(runId) ?? [])]) {
      if (turn.end === undefined) dropTurn(turn);
    }
  };

  const onRunEnded = (event: RunEnded): void => {
    if (event.startedAt === undefined) {
      dropRun(event.runId);
      return;
    }
    const run = runOf(event.runId);
    if (run.root) return;
    const root: RootWait = {
      ended: { ...event, startedAt: event.startedAt },
      usage: event.usage,
      openReads: event.openReads ?? 0,
      incidents: event.incidents,
      ticked: false,
      cancels: [],
    };
    run.root = root;
    // One tick, so that the reads that the run's stop opens in the same tick are counted.
    root.cancels.push(
      schedule(() => {
        root.ticked = true;
        if (root.openReads <= 0) sendRoot(run);
      }, 0),
    );
    root.cancels.push(schedule(() => sendRoot(run), USAGE_WAIT_MS));
  };

  const sendRoot = (run: Run): void => {
    const root = run.root;
    if (root === undefined) return;
    const e = root.ended;
    const usage = root.usage;
    const status = e.labels.status;
    // A run that a restore ended lost or drifted with no Usage view: this process never saw its
    // Usage, so the root does not say that it is complete. A live run with no Agent has no view
    // either, and its Usage (none) is complete.
    const unseen = usage === undefined && (status === "lost" || status === "drifted");
    const complete = (usage?.complete ?? true) && root.openReads <= 0 && !unseen;
    const links: SpanLink[] = e.dispatchedBy
      ? [
          {
            traceId: traceIdOf(e.dispatchedBy.run),
            spanId: spanIdOf(e.dispatchedBy.run, "effect", e.dispatchedBy.effect),
          },
        ]
      : [];
    const span = make(run.runId, "run", {
      name: spanName("run", e.labels.workflow),
      start: e.startedAt,
      end: e.at,
      values: {
        "jr2.run.id": run.runId,
        "jr2.workflow": e.labels.workflow,
        "jr2.run.status": status,
        "jr2.run.starter": e.starter,
        "jr2.starter.run": e.dispatchedBy?.run,
        "jr2.dispatch.key": e.dispatchedBy?.key,
        ...(usage ? usageValues(usage) : {}),
        "jr2.usage.complete": complete,
        "jr2.run.incidents": root.incidents,
        "error.type": isOneOf(RUN_ERROR_STATUSES, status) ? status : undefined,
      },
      events: run.events,
      links,
    });
    dropRun(run.runId);
    emit(span);
  };

  const onRunUsage = (event: Extract<TapEvent, { type: "run-usage" }>): void => {
    const run = runs.get(event.runId);
    const root = run?.root;
    if (run === undefined || root === undefined) return;
    root.usage = event.usage;
    root.openReads = event.openReads;
    if (root.ticked && root.openReads <= 0) sendRoot(run);
  };

  // --- Turns --------------------------------------------------------------------------------------------

  const indexOf = (runId: string, turnKey: string): string => `${runId} ${turnKey}`;

  const addTurn = (turn: Turn): void => {
    if (turns.size >= MAX_HELD_TURNS) {
      const oldest = turns.values().next().value;
      if (oldest) {
        if (oldest.end !== undefined && !oldest.sent) sendTurn(oldest);
        dropTurn(oldest);
      }
    }
    turns.set(turn.index, turn);
    let set = turnsOfRun.get(turn.runId);
    if (set === undefined) turnsOfRun.set(turn.runId, (set = new Set()));
    set.add(turn);
  };

  const dropTurn = (turn: Turn): void => {
    for (const cancel of turn.cancels) cancel();
    turn.cancels.length = 0;
    turns.delete(turn.index);
    const set = turnsOfRun.get(turn.runId);
    set?.delete(turn);
    if (set?.size === 0) turnsOfRun.delete(turn.runId);
  };

  const newTurn = (fields: {
    runId: string;
    keys: TurnKeys;
    startedAt: number;
    agent: string;
    conversation: string;
    complete: boolean;
    workspace?: string;
    model?: string;
    names?: TurnNames;
  }): Turn => {
    const turnKey = turnKeyOf({ ...fields.keys, startedAt: fields.startedAt });
    return {
      runId: fields.runId,
      spanId: spanIdOf(fields.runId, "turn", turnKey),
      index: indexOf(fields.runId, turnKey),
      ...(fields.keys.turnId !== undefined ? { turnId: fields.keys.turnId } : {}),
      key: fields.keys.key,
      agent: fields.agent,
      ...(fields.workspace !== undefined ? { workspace: fields.workspace } : {}),
      ...(fields.model !== undefined ? { model: fields.model } : {}),
      ...(fields.names !== undefined ? { names: fields.names } : {}),
      startedAt: fields.startedAt,
      conversation: fields.conversation,
      conversations: new Set([fields.conversation]),
      complete: fields.complete,
      reads: new Set(),
      events: { list: [], dropped: 0 },
      calls: [],
      sent: false,
      cancels: [],
    };
  };

  /** The held Turn of these keys: by its Turn ID, else the Turn of the invocation `key` that started
   * at `startedAt`, else the newest Turn of that invocation. */
  const findTurn = (runId: string, keys: Partial<TurnKeys>, startedAt?: number): Turn | undefined => {
    if (keys.turnId !== undefined) return turns.get(indexOf(runId, keys.turnId));
    if (keys.key === undefined) return undefined;
    if (startedAt !== undefined) {
      const exact = turns.get(indexOf(runId, turnKeyOf({ key: keys.key, startedAt })));
      if (exact) return exact;
    }
    let newest: Turn | undefined;
    for (const turn of turnsOfRun.get(runId) ?? []) {
      if (turn.key !== keys.key) continue;
      if (startedAt !== undefined && turn.startedAt !== startedAt) continue;
      if (newest === undefined || turn.startedAt >= newest.startedAt) newest = turn;
    }
    return newest;
  };

  const onTurnStarted = (event: Extract<TapEvent, { type: "turn-started" }>): void => {
    const index = indexOf(event.runId, turnKeyOf(event));
    if (turns.has(index)) return;
    addTurn(
      newTurn({
        runId: event.runId,
        keys: { ...(event.turnId !== undefined ? { turnId: event.turnId } : {}), key: event.key },
        startedAt: event.startedAt,
        agent: event.labels.agent,
        conversation: event.conversation,
        complete: !event.restored,
        ...(event.workspace !== undefined ? { workspace: event.workspace } : {}),
        model: event.model,
        names: event.names,
      }),
    );
  };

  const onTurnEnded = (event: Extract<TapEvent, { type: "turn-ended" }>): void => {
    let turn = findTurn(event.runId, event, event.startedAt);
    if (turn === undefined) {
      // A Turn whose start the builder did not hear: its span comes from this event alone.
      turn = newTurn({
        runId: event.runId,
        keys: { ...(event.turnId !== undefined ? { turnId: event.turnId } : {}), key: event.key },
        startedAt: event.startedAt,
        agent: event.labels.agent,
        conversation: event.key,
        complete: false,
      });
      addTurn(turn);
    }
    if (turn.end !== undefined) return;
    const end: TurnEnd = {
      at: event.at,
      cause: event.labels.cause,
      ...(event.pending !== undefined ? { pending: event.pending } : {}),
      settled: false,
    };
    turn.end = end;
    const held = turn;
    held.cancels.push(
      schedule(() => {
        end.settled = true;
        if (!pendingOf(held)) sendTurn(held);
      }, TURN_SETTLE_MS),
    );
    held.cancels.push(schedule(() => sendTurn(held), USAGE_WAIT_MS));
  };

  /** Whether the Turn's last read of Usage is open. */
  const pendingOf = (turn: Turn): boolean => turn.end?.pending !== undefined && !turn.reads.has(turn.end.pending);

  const onTurnUsage = (event: Extract<TapEvent, { type: "turn-usage" }>): void => {
    const turn = findTurn(event.runId, event);
    if (turn === undefined || turn.sent) return;
    if (turn.reads.size >= MAX_TURN_READS) {
      const first = turn.reads.values().next().value;
      if (first !== undefined) turn.reads.delete(first);
    }
    turn.reads.add(event.submissionId);
    const usage = event.usage;
    if (usage === "unknown") turn.complete = false;
    else if (usage !== "none") {
      const sums = (turn.usage ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
      sums.input += finite(usage.input);
      sums.output += finite(usage.output);
      sums.cacheRead += finite(usage.cacheRead);
      sums.cacheWrite += finite(usage.cacheWrite);
      sums.cost += finite(usage.cost);
    }
    if (turn.end?.settled && !pendingOf(turn)) sendTurn(turn);
  };

  /** The end of the Turn's interval: its end, or now while it is open. */
  const turnHigh = (turn: Turn): number => Math.max(turn.end?.at ?? now(), turn.startedAt);

  const sendCall = (turn: Turn, call: Call, end?: number): void => {
    const high = turnHigh(turn);
    const start = clamp(call.at, turn.startedAt, high);
    emit(
      make(turn.runId, call.span, {
        key: call.id,
        parentSpanId: turn.spanId,
        name: spanName(call.span, call.name),
        start,
        end: clamp(end ?? high, start, high),
        values: { "jr2.tool.name": call.name },
      }),
    );
  };

  const sendTurn = (turn: Turn): void => {
    const end = turn.end;
    if (end === undefined || turn.sent) return;
    turn.sent = true;
    for (const cancel of turn.cancels) cancel();
    turn.cancels.length = 0;
    const complete = turn.complete && !pendingOf(turn);
    const model = turn.model !== undefined ? modelParts(turn.model) : undefined;
    const usage = turn.usage;
    const span = make(turn.runId, "turn", {
      key: turnKeyOf({
        ...(turn.turnId !== undefined ? { turnId: turn.turnId } : {}),
        key: turn.key,
        startedAt: turn.startedAt,
      }),
      parentSpanId: rootIdOf(turn.runId),
      name: spanName("turn", turn.agent),
      start: turn.startedAt,
      end: end.at,
      values: {
        "jr2.agent.name": turn.agent,
        "jr2.instance_id": turn.conversation,
        "jr2.turn.id": turn.turnId,
        "jr2.model": turn.model,
        "jr2.turn.cause": end.cause,
        ...(usage ? usageValues(usage) : {}),
        "jr2.usage.complete": complete,
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": turn.agent,
        "gen_ai.provider.name": model?.provider,
        "gen_ai.request.model": model?.model,
        "gen_ai.conversation.id": turn.conversation,
        "gen_ai.usage.input_tokens": usage ? usage.input + usage.cacheRead + usage.cacheWrite : undefined,
        "gen_ai.usage.output_tokens": usage?.output,
        "gen_ai.usage.cache_read.input_tokens": usage?.cacheRead,
        "gen_ai.usage.cache_creation.input_tokens": usage?.cacheWrite,
        "error.type": end.cause === TURN_ERROR_CAUSE ? end.cause : undefined,
      },
      events: turn.events,
    });
    emit(span);
    const open = turn.calls;
    turn.calls = [];
    for (const call of open) sendCall(turn, call, call.span === "pick" ? call.laterAt : undefined);
    turn.events.list = [];
    turn.cancels.push(schedule(() => dropTurn(turn), Math.max(0, end.at + ENDED_TURN_KEEP_MS - now())));
  };

  const onTurnMark = (
    event: Extract<TapEvent, { type: "turn-nudged" | "turn-woken" | "turn-rerolled" | "turn-notice" }>,
  ): void => {
    const turn = findTurn(event.runId, event);
    if (turn === undefined || turn.sent) return;
    switch (event.type) {
      case "turn-nudged":
        addEvent(turn.events, "turn", "nudge", event.at);
        return;
      case "turn-woken":
        addEvent(turn.events, "turn", "wake", event.at);
        return;
      case "turn-rerolled":
        turn.conversation = event.conversation;
        turn.conversations.add(event.conversation);
        addEvent(turn.events, "turn", "reroll", event.at, { "jr2.instance_id": event.conversation });
        return;
      case "turn-notice":
        addEvent(turn.events, "turn", "notice", event.at, { "jr2.notice.kind": event.notice });
        return;
    }
  };

  // --- Kept entries ---------------------------------------------------------------------------------------

  /** The Turn that a kept entry of conversation `instanceId` at `at` belongs to: of the Turns with that
   * conversation (or whose conversation it rerolled), the one whose interval holds `at`, else the
   * newest that started before `at`, else the oldest that starts at most ENTRY_SKEW_MS after `at`
   * (the Harness's clock is behind; the clamp moves the span to the Turn's start). Only a Turn whose
   * start the builder heard. */
  const turnOfEntry = (runId: string, instanceId: string, at: number): Turn | undefined => {
    const base = rerollBase(instanceId);
    let holding: Turn | undefined;
    let before: Turn | undefined;
    let after: Turn | undefined;
    for (const turn of turnsOfRun.get(runId) ?? []) {
      if (turn.names === undefined) continue;
      const ours =
        turn.conversations.has(instanceId) ||
        (base !== undefined && (turn.key === base || turn.conversations.has(base)));
      if (!ours) continue;
      if (turn.startedAt > at) {
        if (turn.startedAt - at <= ENTRY_SKEW_MS && (after === undefined || turn.startedAt < after.startedAt)) {
          after = turn;
        }
        continue;
      }
      if (turn.end === undefined || at <= turn.end.at) {
        if (holding === undefined || turn.startedAt >= holding.startedAt) holding = turn;
      }
      if (before === undefined || turn.startedAt >= before.startedAt) before = turn;
    }
    return holding ?? before ?? after;
  };

  const onKeptEntries = (event: Extract<TapEvent, { type: "kept-entries" }>): void => {
    for (const entry of event.entries) {
      const at = Date.parse(entry.at);
      if (!Number.isFinite(at)) continue;
      const turn = turnOfEntry(event.runId, event.instanceId, at);
      if (turn === undefined) continue;
      onEntry(turn, event.instanceId, entry.id, entry.kind, at);
    }
  };

  const onEntry = (turn: Turn, conversation: string, id: string, kind: string, at: number): void => {
    const names = turn.names;
    if (names === undefined) return;
    if (turn.sent) {
      // A late entry: a call's span goes at once and ends at the Turn's end.
      const call = callOf(kind, names, turn.agent);
      if (call) sendCall(turn, { id, kind, ...call, at, conversation, answerAt: at });
      return;
    }
    const answered = answerOf(kind);
    let answeredPick = false;
    const open: Call[] = [];
    for (const call of turn.calls) {
      if (call.conversation !== conversation) {
        open.push(call);
        continue;
      }
      if (call.span === "pick") {
        if (!answeredPick && answered === call.kind) {
          answeredPick = true;
          sendCall(turn, call, at);
          continue;
        }
        if (call.laterAt === undefined && at > call.at) call.laterAt = at;
        open.push(call);
      } else if (at - call.answerAt > SAME_ANSWER_MS) {
        // The first entry that is not of the call's own answer ends it.
        sendCall(turn, call, at);
      } else {
        // An entry of the same answer (a part that the Harness printed with the call): the call stays open.
        if (at > call.answerAt) call.answerAt = at;
        open.push(call);
      }
    }
    turn.calls = open;
    if (kind === COMPACTED_KIND) addEvent(turn.events, "turn", "compaction", at);
    const call = callOf(kind, names, turn.agent);
    if (call === undefined) return;
    if (turn.calls.length >= MAX_OPEN_CALLS) turn.calls.shift();
    turn.calls.push({ id, kind, ...call, at, conversation, answerAt: at });
  };

  // --- Other spans ----------------------------------------------------------------------------------------

  const onIncident = (event: Extract<TapEvent, { type: "incident" }>): void => {
    const root = runs.get(event.runId)?.root;
    if (root?.incidents !== undefined) root.incidents++;
    if (event.at === undefined) return;
    const at = event.at;
    let parent: Turn | undefined;
    if (event.agent !== undefined) {
      let holding: Turn | undefined;
      let newest: Turn | undefined;
      for (const turn of turnsOfRun.get(event.runId) ?? []) {
        if (turn.agent !== event.agent) continue;
        // The Workspace, where both the Turn and the Incident name one; else the label alone.
        if (turn.workspace !== undefined && event.workspace !== undefined && turn.workspace !== event.workspace) {
          continue;
        }
        if (turn.startedAt <= at && at <= (turn.end?.at ?? Infinity)) {
          if (holding === undefined || turn.startedAt >= holding.startedAt) holding = turn;
        }
        if (newest === undefined || turn.startedAt >= newest.startedAt) newest = turn;
      }
      parent = holding ?? newest;
    }
    const kind = event.labels.kind;
    emit(
      make(event.runId, "incident", {
        key: spanKey(kind, at, event.workspace),
        parentSpanId: parent?.spanId ?? rootIdOf(event.runId),
        name: spanName("incident", kind),
        start: at,
        end: at,
        values: {
          "jr2.incident.kind": kind,
          "jr2.agent.name": event.agent,
          "jr2.workspace.name": event.workspace,
          "error.type": kind,
        },
      }),
    );
  };

  const onGateClosed = (event: Extract<TapEvent, { type: "gate-closed" }>): void => {
    if (event.startedAt === undefined) return;
    const gate = event.labels.gate;
    const named = gate !== "chart" && gate !== "other";
    emit(
      make(event.runId, "gate", {
        key: spanKey(event.gateId, event.startedAt),
        parentSpanId: rootIdOf(event.runId),
        name: spanName("gate", gate),
        start: event.startedAt,
        end: event.at,
        values: {
          "jr2.gate.name": gate,
          "jr2.gate.answer": named ? event.answer?.type : undefined,
          "jr2.gate.via": event.answer?.via,
        },
      }),
    );
  };

  const onEffectEnded = (event: Extract<TapEvent, { type: "effect-ended" }>): void => {
    const { kind, outcome } = event.labels;
    emit(
      make(event.runId, "effect", {
        key: event.effectId,
        parentSpanId: rootIdOf(event.runId),
        name: spanName("effect", kind),
        start: Math.min(event.startedAt ?? event.at, event.at),
        end: event.at,
        values: {
          "jr2.effect.kind": kind,
          "jr2.effect.slot": event.slot,
          "jr2.effect.outcome": outcome,
          "jr2.effect.id": event.effectId,
          "jr2.script.programs": kind === "script" ? (event.parts ?? 0) : undefined,
          "jr2.query.calls": kind === "query" ? (event.parts ?? 0) : undefined,
          "error.type": isOneOf(EFFECT_ERROR_OUTCOMES, outcome) ? outcome : undefined,
        },
      }),
    );
  };

  const effectSpanOf = (event: { runId: string; effectId: string }): string =>
    spanIdOf(event.runId, "effect", event.effectId);

  const onFunctionStarted = (event: Extract<TapEvent, { type: "function-started" }>): void => {
    emit(
      make(event.runId, "function-wait", {
        key: event.effectId,
        parentSpanId: effectSpanOf(event),
        name: spanName("function-wait"),
        start: Math.min(event.startedAt, event.at),
        end: event.at,
        values: { "jr2.effect.kind": event.labels.kind, "jr2.effect.id": event.effectId },
      }),
    );
  };

  const onProgramEnded = (event: Extract<TapEvent, { type: "program-ended" }>): void => {
    if (event.nth > MAX_PART_SPANS) return;
    emit(
      make(event.runId, "program", {
        key: spanKey(event.function, event.program),
        parentSpanId: effectSpanOf(event),
        name: spanName("program"),
        start: Math.min(event.startedAt, event.at),
        end: event.at,
        values: {
          "jr2.program.outcome": event.labels.outcome,
          "jr2.program.code": event.code,
          "jr2.effect.id": event.effectId,
        },
      }),
    );
  };

  const onCallEnded = (event: Extract<TapEvent, { type: "call-ended" }>): void => {
    if (event.nth > MAX_PART_SPANS) return;
    emit(
      make(event.runId, "call", {
        key: spanKey(event.function, event.request, event.startedAt),
        parentSpanId: effectSpanOf(event),
        name: spanName("call", event.labels.kind),
        start: Math.min(event.startedAt, event.at),
        end: event.at,
        values: {
          "jr2.call.name": event.name,
          "jr2.call.outcome": event.labels.outcome,
          "jr2.call.status": event.status,
          "jr2.effect.id": event.effectId,
        },
      }),
    );
  };

  const onWorkspaceStarted = (event: Extract<TapEvent, { type: "workspace-started" }>): void => {
    emit(
      make(event.runId, "workspace-start", {
        key: spanKey(event.name, event.startedAt),
        parentSpanId: rootIdOf(event.runId),
        name: spanName("workspace-start"),
        start: event.startedAt,
        end: event.at,
        values: {
          "jr2.workspace.name": event.name,
          "jr2.workspace.outcome": event.outcome,
          "error.type": event.outcome === "ready" ? undefined : event.outcome,
        },
      }),
    );
  };

  const onWorkspacePlaced = (event: Extract<TapEvent, { type: "workspace-placed" }>): void => {
    emit(
      make(event.runId, "placing", {
        key: spanKey(event.name, event.startedAt),
        parentSpanId: spanIdOf(event.runId, "workspace-start", spanKey(event.name, event.placementStartedAt)),
        name: spanName("placing"),
        start: event.startedAt,
        end: event.at,
        values: {
          "jr2.workspace.name": event.name,
          "jr2.placing.on": event.on,
          "jr2.placing.outcome": event.outcome,
        },
      }),
    );
  };

  // --- The listener ---------------------------------------------------------------------------------------

  const hear = (event: TapEvent): void => {
    if ("standing" in event && event.standing) {
      // A standing run sends no span (ADR-0087); let go of anything held for it.
      if (event.type === "run-ended") dropRun(event.runId);
      return;
    }
    switch (event.type) {
      case "run-ended":
        return onRunEnded(event);
      case "run-usage":
        return onRunUsage(event);
      case "state-changed":
        return addEvent(runOf(event.runId).events, "run", "state", event.at, { "jr2.state": event.state });
      case "turn-started":
        return onTurnStarted(event);
      case "turn-ended":
        return onTurnEnded(event);
      case "turn-usage":
        return onTurnUsage(event);
      case "turn-nudged":
      case "turn-woken":
      case "turn-rerolled":
      case "turn-notice":
        return onTurnMark(event);
      case "kept-entries":
        return onKeptEntries(event);
      case "incident":
        return onIncident(event);
      case "gate-closed":
        return onGateClosed(event);
      case "effect-ended":
        return onEffectEnded(event);
      case "function-started":
        return onFunctionStarted(event);
      case "program-ended":
        return onProgramEnded(event);
      case "call-ended":
        return onCallEnded(event);
      case "workspace-started":
        return onWorkspaceStarted(event);
      case "workspace-placed":
        return onWorkspacePlaced(event);
      // These feed metrics only (metrics-tap.ts `FEEDS`).
      case "run-started":
      case "gate-answered":
      case "settlement":
      case "usage":
      case "usage-unknown":
      case "refusals":
      case "workspace-ready":
      case "workspace-peak":
      case "script-pod-taken":
      case "function-refused":
      case "read-ended":
      case "pool-ended":
      case "hook-delivery":
      case "run-restored":
      case "save-failed":
      case "http-response":
        return;
      default: {
        const unmapped: never = event;
        void unmapped;
      }
    }
  };

  return {
    listen: (event: TapEvent): void => {
      if (closed) return;
      try {
        hear(event);
      } catch (err) {
        fail("trace-builder-failed", err);
      }
    },
    close: (): void => {
      if (closed) return;
      try {
        for (const turn of [...turns.values()]) if (turn.end !== undefined && !turn.sent) sendTurn(turn);
        for (const run of [...runs.values()]) if (run.root) sendRoot(run);
      } catch (err) {
        fail("trace-builder-failed", err);
      }
      closed = true;
      for (const turn of [...turns.values()]) dropTurn(turn);
      for (const run of [...runs.values()]) dropRun(run.runId);
      runs.clear();
      turns.clear();
      turnsOfRun.clear();
    },
    held: (): TraceBuilderHeld => {
      let calls = 0;
      let waiting = 0;
      for (const turn of turns.values()) {
        calls += turn.calls.length;
        if (turn.end !== undefined && !turn.sent) waiting += 1;
      }
      for (const run of runs.values()) if (run.root) waiting += 1;
      return { runs: runs.size, turns: turns.size, calls, waiting };
    },
  };
}

/** The `jr2.usage.*` values of Usage sums. */
function usageValues(usage: Sums): Record<string, number> {
  return {
    "jr2.usage.input_tokens": usage.input,
    "jr2.usage.output_tokens": usage.output,
    "jr2.usage.cache_read_tokens": usage.cacheRead,
    "jr2.usage.cache_write_tokens": usage.cacheWrite,
    "jr2.usage.cost_usd": usage.cost,
  };
}
