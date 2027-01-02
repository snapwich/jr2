// The span builder (ADR-0087), driven by tap events alone with a fake clock: each span of `SPANS`
// with its parent and ids, the waits for Usage and their bounds, the tool calls and picks from kept
// entries, the Incidents, a standing run, `close`, and no span that holds text of a conversation.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AppendedEntries } from "../../src/runs/conversations.ts";
import type { TapEvent, TurnNames } from "../../src/turns/tap.ts";
import {
  checkSpan,
  isErrorSpan,
  MAX_PART_SPANS,
  SPANS,
  spanIdOf,
  spanKey,
  type Span,
  type SpanKind,
} from "../../src/telemetry/trace.ts";
import { traceIdOf } from "../../src/turns/trace-id.ts";
import { workingToolNames } from "../../src/turns/actor.ts";
import {
  createTraceBuilder,
  ENDED_TURN_KEEP_MS,
  MAX_HELD_TURNS,
  TURN_SETTLE_MS,
  USAGE_WAIT_MS,
} from "../../src/telemetry/trace-tap.ts";

const RUN = "0b6e0c8e-4f0b-4c4e-9a7a-6a1f2d3c4b5a";
const T0 = Date.parse("2026-12-15T10:00:00.000Z");
const WF = { workflow: "review" };
const IID = `${RUN}/coder`;
const NAMES: TurnNames = { working: ["bash", "read"], menu: ["finish", "ask"], mcp: ["github"] };
const ROOT = spanIdOf(RUN, "run");

/** A builder on a fake clock. `advance` runs each timer that falls due, in order. */
function rig() {
  let clock = T0;
  type Timer = { due: number; fn: () => void; live: boolean };
  const timers: Timer[] = [];
  const spans: Span[] = [];
  const lines: string[] = [];
  const builder = createTraceBuilder({
    send: (span) => spans.push(span),
    now: () => clock,
    timer: (fn, ms) => {
      const t: Timer = { due: clock + ms, fn, live: true };
      timers.push(t);
      return () => void (t.live = false);
    },
    log: (line) => lines.push(line),
  });
  const advance = (ms: number): void => {
    const until = clock + ms;
    for (;;) {
      const next = timers.filter((t) => t.live && t.due <= until).sort((a, b) => a.due - b.due)[0];
      if (next === undefined) break;
      clock = Math.max(clock, next.due);
      next.live = false;
      next.fn();
    }
    clock = until;
  };
  const live = (): number => timers.filter((t) => t.live).length;
  return {
    builder,
    spans,
    lines,
    advance,
    live,
    emit: (...events: TapEvent[]) => events.forEach((e) => builder.listen(e)),
    at: (offset: number) => T0 + offset,
    now: () => clock,
    set: (at: number) => void (clock = at),
  };
}

/** The spans of one kind, each checked against its row. */
function ofKind(spans: readonly Span[], kind: SpanKind): Span[] {
  return spans.filter((s) => s.kind === kind);
}

/** The spans of a list, when it has at least `n`. */
function need(list: readonly Span[], n: number = 1): [Span, Span, Span, Span, Span] {
  assert.ok(list.length >= n, `${list.length} spans, not ${n}`);
  return list as unknown as [Span, Span, Span, Span, Span];
}

function checked(spans: readonly Span[]): void {
  for (const span of spans) assert.deepEqual(checkSpan(span), [], `${span.kind} ${span.name}`);
  for (const span of spans) assert.equal(span.traceId, traceIdOf(RUN));
}

const value = (span: Span, name: string): unknown => span.attributes[name]?.value;

// --- Event makers ---------------------------------------------------------------------------------------

const started = (
  turnId: string | undefined,
  startedAt: number,
  more: Partial<{
    agent: string;
    conversation: string;
    restored: boolean;
    names: TurnNames;
    key: string;
    model: string;
    workspace: string;
  }> = {},
): TapEvent => ({
  type: "turn-started",
  runId: RUN,
  labels: { ...WF, agent: more.agent ?? "coder" },
  startedAt,
  restored: more.restored ?? false,
  conversation: more.conversation ?? IID,
  model: more.model ?? "anthropic/claude-sonnet-5-5",
  names: more.names ?? NAMES,
  ...(more.workspace !== undefined ? { workspace: more.workspace } : {}),
  ...(turnId !== undefined ? { turnId } : {}),
  key: more.key ?? IID,
});

const ended = (
  turnId: string | undefined,
  startedAt: number,
  at: number,
  more: Partial<{ cause: string; pending: string; agent: string; key: string }> = {},
): TapEvent => ({
  type: "turn-ended",
  runId: RUN,
  labels: { ...WF, agent: more.agent ?? "coder", cause: more.cause ?? "pick" },
  at,
  startedAt,
  ...(more.pending !== undefined ? { pending: more.pending } : {}),
  ...(turnId !== undefined ? { turnId } : {}),
  key: more.key ?? IID,
});

const usage = (turnId: string, submissionId: string, at: number, u: "unknown" | "none" | number): TapEvent => ({
  type: "turn-usage",
  runId: RUN,
  labels: { ...WF, agent: "coder" },
  at,
  submissionId,
  usage: typeof u === "number" ? { input: u, output: 2 * u, cacheRead: 3 * u, cacheWrite: 4 * u, cost: u / 100 } : u,
  turnId,
  key: IID,
});

const entries = (instanceId: string, list: ReadonlyArray<[kind: string, at: number]>, idPrefix = "e"): TapEvent => ({
  type: "kept-entries",
  runId: RUN,
  instanceId,
  entries: list.map(([kind, at], i) => ({
    id: `${idPrefix}${i}`,
    seq: i,
    at: new Date(at).toISOString(),
    kind,
  })),
});

const runEnded = (
  at: number,
  more: Partial<Extract<TapEvent, { type: "run-ended" }>> & { status?: string } = {},
): TapEvent => {
  const { status, ...rest } = more;
  return {
    type: "run-ended",
    runId: RUN,
    labels: { ...WF, status: status ?? "done" },
    at,
    startedAt: T0,
    starter: "caller",
    usage: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, cost: 0.5, complete: true },
    openReads: 0,
    ...rest,
  } as TapEvent;
};

// --- The root ---------------------------------------------------------------------------------------------

test("a run's root span has the count of its Incidents, also when it ended done, with one that comes while the root waits", () => {
  const r = rig();
  const incident: TapEvent = { type: "incident", runId: RUN, labels: { ...WF, kind: "provider-error" }, at: r.at(5) };
  // Before the end: the record's count has it.
  r.emit(incident);
  r.emit(runEnded(r.at(10), { incidents: 4, openReads: 1 }));
  r.advance(0);
  r.emit(incident);
  r.advance(60_000);
  const [root] = need(ofKind(r.spans, "run"), 1);
  checked(r.spans);
  assert.equal(value(root, "jr2.run.incidents"), 5);
  assert.equal(value(root, "jr2.run.status"), "done");
  assert.equal(value(root, "error.type"), undefined);
});

test("a run's root span comes one tick after its end, with its Usage, status and events", () => {
  const r = rig();
  r.emit(
    { type: "state-changed", runId: RUN, labels: WF, at: r.at(10), state: "work" },
    { type: "state-changed", runId: RUN, labels: WF, at: r.at(20), state: "review.wait, side" },
  );
  r.emit(runEnded(r.at(1000)));
  assert.equal(r.spans.length, 0, "the root waits one tick");
  r.advance(0);
  const [root] = need(r.spans, 1);
  checked(r.spans);
  assert.equal(root.kind, "run");
  assert.equal(root.name, "run review");
  assert.equal(root.spanId, ROOT);
  assert.equal(root.traceId, traceIdOf(RUN));
  assert.equal(root.parentSpanId, undefined);
  assert.equal(root.start, T0);
  assert.equal(root.end, r.at(1000));
  assert.equal(value(root, "jr2.run.id"), RUN);
  assert.equal(value(root, "jr2.run.status"), "done");
  assert.equal(value(root, "jr2.run.starter"), "caller");
  assert.equal(value(root, "jr2.usage.input_tokens"), 10);
  assert.equal(value(root, "jr2.usage.cost_usd"), 0.5);
  assert.equal(value(root, "jr2.usage.complete"), true);
  assert.equal(root.attributes["error.type"], undefined);
  assert.deepEqual(
    root.events.map((e) => [e.name, e.at, e.attributes["jr2.state"]?.value]),
    [
      ["state", r.at(10), "work"],
      ["state", r.at(20), "review.wait, side"],
    ],
  );
  assert.deepEqual(r.builder.held(), { runs: 0, turns: 0, calls: 0, waiting: 0 });
  assert.equal(r.live(), 0, "no timer stays");
});

test("the root waits for the open reads of Usage, and goes when run-usage says none is open", () => {
  const r = rig();
  r.emit(
    runEnded(r.at(1000), {
      openReads: 1,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, complete: false },
    }),
  );
  r.advance(0);
  assert.equal(r.spans.length, 0);
  assert.equal(r.builder.held().waiting, 1);
  r.advance(10_000);
  r.emit({
    type: "run-usage",
    runId: RUN,
    labels: WF,
    at: r.now(),
    usage: { input: 7, output: 8, cacheRead: 0, cacheWrite: 0, cost: 0.25, complete: true },
    openReads: 0,
  });
  checked(r.spans);
  assert.equal(r.spans.length, 1);
  assert.equal(value(need(r.spans, 1)[0], "jr2.usage.input_tokens"), 7);
  assert.equal(value(need(r.spans, 1)[0], "jr2.usage.complete"), true);
  assert.equal(r.live(), 0);
});

test("a read that the run's stop opens in the same tick holds the root", () => {
  const r = rig();
  r.emit(runEnded(r.at(1000), { openReads: 0 }));
  r.emit({
    type: "run-usage",
    runId: RUN,
    labels: WF,
    at: r.at(1000),
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, complete: false },
    openReads: 1,
  });
  r.advance(0);
  assert.equal(r.spans.length, 0);
  r.advance(USAGE_WAIT_MS);
  assert.equal(r.spans.length, 1, "the bound sends it");
  checked(r.spans);
  assert.equal(value(need(r.spans, 1)[0], "jr2.usage.complete"), false);
});

test("lost and drifted roots are errors; a run with no start has no root", () => {
  for (const status of ["lost", "drifted", "failed", "error"]) {
    const r = rig();
    r.emit(runEnded(r.at(5), { status, usage: undefined, starter: undefined, openReads: undefined }));
    r.advance(0);
    checked(r.spans);
    assert.equal(need(r.spans, 1)[0].attributes["error.type"]?.value, status);
    assert.equal(need(r.spans, 1)[0].attributes["jr2.usage.input_tokens"], undefined);
    // A run that a restore ended lost or drifted with no Usage view: its Usage was not seen.
    assert.equal(
      value(need(r.spans, 1)[0], "jr2.usage.complete"),
      status === "lost" || status === "drifted" ? false : true,
    );
  }
  {
    // A lost run whose record has a complete Usage view keeps it.
    const r = rig();
    r.emit(runEnded(r.at(5), { status: "lost" }));
    r.advance(0);
    assert.equal(value(need(r.spans, 1)[0], "jr2.usage.complete"), true);
  }
  const r = rig();
  r.emit({ type: "state-changed", runId: RUN, labels: WF, at: r.at(1), state: "a" });
  r.emit(runEnded(r.at(5), { status: "lost", startedAt: undefined }));
  r.advance(USAGE_WAIT_MS);
  assert.equal(r.spans.length, 0);
  assert.deepEqual(r.builder.held(), { runs: 0, turns: 0, calls: 0, waiting: 0 });
});

test("a dispatched run's root links to the starter's Effect span", () => {
  const r = rig();
  const starter = "1b6e0c8e-4f0b-4c4e-9a7a-6a1f2d3c4b5a";
  r.emit(runEnded(r.at(5), { starter: "run", dispatchedBy: { run: starter, effect: "fx-1", key: "item-7" } }));
  r.advance(0);
  checked(r.spans);
  const [root] = need(r.spans, 1);
  assert.deepEqual(root.links, [{ traceId: traceIdOf(starter), spanId: spanIdOf(starter, "effect", "fx-1") }]);
  assert.equal(value(root, "jr2.run.starter"), "run");
  assert.equal(value(root, "jr2.starter.run"), starter);
  assert.equal(value(root, "jr2.dispatch.key"), "item-7");
});

test("the root keeps at most 128 events and counts the others", () => {
  const r = rig();
  for (let i = 0; i < 130; i++) r.emit({ type: "state-changed", runId: RUN, labels: WF, at: r.at(i), state: `s${i}` });
  r.emit(runEnded(r.at(500)));
  r.advance(0);
  checked(r.spans);
  assert.equal(need(r.spans, 1)[0].events.length, 128);
  assert.equal(need(r.spans, 1)[0].droppedEvents, 2);
});

test("a standing run sends no span and holds nothing", () => {
  const r = rig();
  const s = { standing: true as const };
  r.emit(
    { type: "state-changed", runId: RUN, labels: WF, at: r.at(1), state: "wait", ...s },
    { ...(started("t1", r.at(2)) as Extract<TapEvent, { type: "turn-started" }>), ...s },
    {
      type: "gate-closed",
      runId: RUN,
      labels: { ...WF, gate: "source" },
      at: r.at(3),
      startedAt: r.at(1),
      gateId: "g",
      ...s,
    },
    {
      type: "effect-ended",
      runId: RUN,
      labels: { ...WF, kind: "dispatch", outcome: "aborted" },
      at: r.at(4),
      startedAt: r.at(1),
      effectId: "fx",
      slot: "item",
      ...s,
    },
    { type: "incident", runId: RUN, labels: { ...WF, kind: "orchestrator-restart" }, at: r.at(4), ...s },
    {
      type: "workspace-started",
      runId: RUN,
      labels: WF,
      at: r.at(5),
      startedAt: r.at(1),
      name: "w",
      outcome: "ready",
      ...s,
    },
    {
      type: "workspace-placed",
      runId: RUN,
      labels: WF,
      at: r.at(5),
      startedAt: r.at(1),
      placementStartedAt: r.at(1),
      name: "w",
      on: "node",
      outcome: "placed",
      ...s,
    },
    { ...(runEnded(r.at(10)) as Extract<TapEvent, { type: "run-ended" }>), ...s },
  );
  r.advance(USAGE_WAIT_MS * 3);
  assert.equal(r.spans.length, 0);
  assert.deepEqual(r.builder.held(), { runs: 0, turns: 0, calls: 0, waiting: 0 });
});

// --- Turns ------------------------------------------------------------------------------------------------

test("a Turn's span: its parent, ids, events, Usage and GenAI names, 5 s after its end", () => {
  const r = rig();
  r.emit(started("t1", r.at(0)));
  r.emit(
    { type: "turn-nudged", runId: RUN, labels: { ...WF, agent: "coder" }, at: r.at(100), turnId: "t1", key: IID },
    { type: "turn-woken", runId: RUN, labels: { ...WF, agent: "coder" }, at: r.at(200), turnId: "t1", key: IID },
    {
      type: "turn-notice",
      runId: RUN,
      labels: { ...WF, agent: "coder" },
      at: r.at(300),
      notice: "memory-limit",
      turnId: "t1",
      key: IID,
    },
    {
      type: "turn-rerolled",
      runId: RUN,
      labels: { ...WF, agent: "coder" },
      at: r.at(400),
      conversation: `${IID}-r1`,
      turnId: "t1",
      key: IID,
    },
    usage("t1", "s1", r.at(500), 1),
    usage("t1", "s2", r.at(600), 10),
    usage("t1", "s3", r.at(650), "none"),
  );
  r.set(r.at(1000));
  r.emit(ended("t1", r.at(0), r.at(1000)));
  r.advance(TURN_SETTLE_MS - 1);
  assert.equal(r.spans.length, 0, "the Turn waits 5 s");
  r.advance(1);
  checked(r.spans);
  const [turn] = need(ofKind(r.spans, "turn"), 1);
  assert.equal(turn.name, "turn coder");
  assert.equal(turn.spanId, spanIdOf(RUN, "turn", "t1"));
  assert.equal(turn.parentSpanId, ROOT);
  assert.equal(turn.start, r.at(0));
  assert.equal(turn.end, r.at(1000));
  assert.equal(value(turn, "jr2.agent.name"), "coder");
  assert.equal(value(turn, "jr2.instance_id"), `${IID}-r1`);
  assert.equal(value(turn, "gen_ai.conversation.id"), `${IID}-r1`);
  assert.equal(value(turn, "jr2.turn.id"), "t1");
  assert.equal(value(turn, "jr2.model"), "anthropic/claude-sonnet-5-5");
  assert.equal(value(turn, "gen_ai.provider.name"), "anthropic");
  assert.equal(value(turn, "gen_ai.request.model"), "claude-sonnet-5-5");
  assert.equal(value(turn, "gen_ai.operation.name"), "invoke_agent");
  assert.equal(value(turn, "gen_ai.agent.name"), "coder");
  assert.equal(value(turn, "jr2.turn.cause"), "pick");
  assert.equal(value(turn, "jr2.usage.input_tokens"), 11);
  assert.equal(value(turn, "jr2.usage.output_tokens"), 22);
  assert.equal(value(turn, "jr2.usage.cache_read_tokens"), 33);
  assert.equal(value(turn, "jr2.usage.cache_write_tokens"), 44);
  assert.equal(value(turn, "gen_ai.usage.input_tokens"), 11 + 33 + 44);
  assert.equal(value(turn, "gen_ai.usage.output_tokens"), 22);
  assert.equal(value(turn, "gen_ai.usage.cache_read.input_tokens"), 33);
  assert.equal(value(turn, "gen_ai.usage.cache_creation.input_tokens"), 44);
  assert.ok(Math.abs((value(turn, "jr2.usage.cost_usd") as number) - 0.11) < 1e-9);
  assert.equal(value(turn, "jr2.usage.complete"), true);
  assert.equal(turn.attributes["error.type"], undefined);
  assert.deepEqual(
    turn.events.map((e) => [e.name, e.at]),
    [
      ["nudge", r.at(100)],
      ["wake", r.at(200)],
      ["notice", r.at(300)],
      ["reroll", r.at(400)],
    ],
  );
  assert.equal(turn.events[2]?.attributes["jr2.notice.kind"]?.value, "memory-limit");
  assert.equal(turn.events[3]?.attributes["jr2.instance_id"]?.value, `${IID}-r1`);
});

test("a Turn with a pending read waits for its turn-usage, at most 30 s", () => {
  const r = rig();
  r.emit(started("t1", r.at(0)), usage("t1", "s1", r.at(10), 1));
  r.set(r.at(100));
  r.emit(ended("t1", r.at(0), r.at(100), { pending: "s2" }));
  r.advance(TURN_SETTLE_MS);
  assert.equal(r.spans.length, 0, "the read of s2 is open");
  r.advance(3_000);
  r.emit(usage("t1", "s2", r.now(), 2));
  assert.equal(r.spans.length, 1, "it goes at once when the read ends");
  checked(r.spans);
  assert.equal(value(need(r.spans, 1)[0], "jr2.usage.input_tokens"), 3);
  assert.equal(value(need(r.spans, 1)[0], "jr2.usage.complete"), true);

  const late = rig();
  late.emit(started("t1", late.at(0)));
  late.set(late.at(100));
  late.emit(ended("t1", late.at(0), late.at(100), { pending: "s9" }));
  late.advance(USAGE_WAIT_MS - 1);
  assert.equal(late.spans.length, 0);
  late.advance(1);
  checked(late.spans);
  assert.equal(late.spans.length, 1, "the bound sends it");
  assert.equal(value(need(late.spans, 1)[0], "jr2.usage.complete"), false);
  assert.equal(need(late.spans, 1)[0].attributes["jr2.usage.input_tokens"], undefined, "no Submission was counted");
});

test("a read that ended before the Turn's end is not pending; an unknown Usage is not complete", () => {
  const r = rig();
  r.emit(started("t1", r.at(0)), usage("t1", "s2", r.at(50), "unknown"));
  r.set(r.at(100));
  r.emit(ended("t1", r.at(0), r.at(100), { pending: "s2", cause: "fault" }));
  r.advance(TURN_SETTLE_MS);
  checked(r.spans);
  assert.equal(r.spans.length, 1);
  assert.equal(value(need(r.spans, 1)[0], "jr2.usage.complete"), false);
  assert.equal(value(need(r.spans, 1)[0], "error.type"), "fault");
});

test("a restored Turn is not complete, and a second turn-started for a held Turn does nothing", () => {
  const r = rig();
  r.emit(started("t1", r.at(0), { restored: true }), usage("t1", "s1", r.at(10), 1));
  r.emit(started("t1", r.at(50), { restored: true }));
  assert.equal(r.builder.held().turns, 1);
  r.set(r.at(100));
  r.emit(ended("t1", r.at(0), r.at(100)));
  r.advance(TURN_SETTLE_MS);
  checked(r.spans);
  assert.equal(r.spans.length, 1);
  assert.equal(need(r.spans, 1)[0].start, r.at(0));
  assert.equal(value(need(r.spans, 1)[0], "jr2.usage.complete"), false);
});

test("a Turn whose start was not heard comes from its end alone, with no tool spans", () => {
  const r = rig();
  r.emit(entries(IID, [["bash", r.at(10)]]));
  r.set(r.at(100));
  r.emit(ended(undefined, r.at(0), r.at(100)));
  r.emit(entries(IID, [["bash", r.at(50)]], "late"));
  r.advance(TURN_SETTLE_MS);
  checked(r.spans);
  assert.equal(r.spans.length, 1);
  const [turn] = need(r.spans, 1);
  assert.equal(turn.spanId, spanIdOf(RUN, "turn", spanKey(IID, r.at(0))));
  assert.equal(value(turn, "jr2.instance_id"), IID);
  assert.equal(value(turn, "jr2.usage.complete"), false);
  assert.equal(turn.attributes["jr2.turn.id"], undefined);
});

test("a run's end lets go of its Turns that did not end; an ended Turn keeps its wait", () => {
  const r = rig();
  r.emit(
    started("open", r.at(0)),
    started("done", r.at(0), { key: `${RUN}/reviewer`, agent: "reviewer", conversation: `${RUN}/reviewer` }),
  );
  r.emit(ended("done", r.at(0), r.at(50), { agent: "reviewer", key: `${RUN}/reviewer` }));
  r.emit(runEnded(r.at(60)));
  r.advance(0);
  assert.deepEqual(
    r.spans.map((s) => s.kind),
    ["run"],
  );
  assert.equal(r.builder.held().turns, 1);
  r.advance(TURN_SETTLE_MS);
  checked(r.spans);
  assert.deepEqual(
    r.spans.map((s) => s.name),
    ["run review", "turn reviewer"],
  );
  r.advance(ENDED_TURN_KEEP_MS);
  assert.deepEqual(r.builder.held(), { runs: 0, turns: 0, calls: 0, waiting: 0 });
  assert.equal(r.live(), 0);
});

test("the Turns held are bounded", () => {
  const r = rig();
  for (let i = 0; i <= MAX_HELD_TURNS; i++) r.emit(started(`t${i}`, r.at(i)));
  assert.equal(r.builder.held().turns, MAX_HELD_TURNS);
});

// --- Tool calls and picks ---------------------------------------------------------------------------------

test("jr2's engine: one answer with two calls, then a pick; the calls of one answer end together", () => {
  const r = rig();
  const t1 = r.at(1_000);
  const t4 = r.at(9_000);
  const t5 = r.at(9_500);
  r.emit(started("t1", r.at(0)));
  r.set(t1 + 50);
  // Answer A1: the Harness stamps each printed block with its own time, so two calls of one answer
  // can be 1 ms apart (keep.ts).
  r.emit(
    entries(IID, [
      ["prompt", r.at(0)],
      ["thinking", t1],
      ["bash", t1],
      ["bash", t1 + 1],
    ]),
  );
  // Both calls are of one answer (SAME_ANSWER_MS): an entry of that answer ends neither.
  assert.equal(r.builder.held().calls, 2);
  r.set(t4 + 50);
  // Answer A2: text, then the pick.
  r.emit(
    entries(
      IID,
      [
        ["text", t4],
        ["finish", t4],
      ],
      "a2-",
    ),
  );
  const calls = ofKind(r.spans, "tool");
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.name, "tool bash");
    assert.equal(value(call, "jr2.tool.name"), "bash");
    assert.equal(call.parentSpanId, spanIdOf(RUN, "turn", "t1"));
  }
  // The calls of one answer end together, at the model's next answer.
  assert.deepEqual(
    calls.map((c) => [c.start, c.end]),
    [
      [t1, t4],
      [t1 + 1, t4],
    ],
  );
  assert.deepEqual(
    calls.map((c) => c.spanId),
    [spanIdOf(RUN, "tool", "e2"), spanIdOf(RUN, "tool", "e3")],
  );
  // The pick's delivery ends the Turn before the pick's answer prints.
  const turnEnd = t4 + 100;
  r.set(turnEnd);
  r.emit(ended("t1", r.at(0), turnEnd));
  r.set(t5 + 200);
  r.emit(entries(IID, [["finish answer", t5]], "a3-"));
  const [pick] = need(ofKind(r.spans, "pick"), 1);
  assert.equal(pick.name, "pick finish");
  assert.equal(value(pick, "jr2.tool.name"), "finish");
  assert.equal(pick.start, t4);
  assert.equal(pick.end, turnEnd, "the pick's end is put inside its Turn");
  assert.equal(pick.parentSpanId, spanIdOf(RUN, "turn", "t1"));
  r.advance(TURN_SETTLE_MS);
  checked(r.spans);
  assert.deepEqual(r.spans.map((s) => s.kind).sort(), ["pick", "tool", "tool", "turn"]);
});

test("a guest harness: a call ends at the next entry that is not of its answer, and a pick at its answer", () => {
  const r = rig();
  // The Working names that `turn-started` gives a guest harness's Turn: the pinned `claude`'s tools.
  const names: TurnNames = { working: workingToolNames({ guestHarness: "claude-code" }), menu: ["finish"], mcp: [] };
  r.emit(started("t1", r.at(0), { names }));
  r.set(r.at(10_000));
  r.emit(
    entries(IID, [
      ["guest harness", r.at(0)],
      ["prompt", r.at(1)],
      ["Bash", r.at(1_000)],
      ["mcp__made__up", r.at(2_000)],
      ["finish", r.at(3_000)],
      ["finish answer", r.at(4_000)],
    ]),
  );
  r.emit(ended("t1", r.at(0), r.at(10_000)));
  r.advance(TURN_SETTLE_MS);
  checked(r.spans);
  const got = r.spans.filter((s) => s.kind !== "turn").map((s) => [s.name, s.start - T0, s.end - T0]);
  assert.deepEqual(got, [
    ["tool Bash", 1_000, 2_000],
    ["tool other", 2_000, 3_000],
    ["pick finish", 3_000, 4_000],
  ]);
});

test("an MCP name, a made-up name, a Chart Agent's pick; kinds that are not calls make no span", () => {
  const r = rig();
  r.emit(started("t1", r.at(0)));
  r.emit(
    started("c1", r.at(0), {
      agent: "chart",
      key: `${RUN}/chart`,
      conversation: `${RUN}/chart`,
      names: { working: [], menu: ["approve_plan_x"], mcp: [] },
    }),
  );
  r.set(r.at(100));
  r.emit(
    entries(IID, [
      ["prompt", r.at(1)],
      ["text", r.at(1)],
      ["thinking", r.at(1)],
      ["compacted", r.at(2)],
      ["thinking level", r.at(2)],
      ["guest harness", r.at(2)],
      ["line", r.at(2)],
      ["cut", r.at(2)],
      ["finish answer", r.at(2)],
      ["bash error", r.at(2)],
      ["github/create_issue", r.at(10)],
      ["unknown/create_issue", r.at(20)],
      ["github/bad name!", r.at(30)],
      ["frobnicate", r.at(40)],
    ]),
  );
  r.emit(entries(`${RUN}/chart`, [["approve_plan_x", r.at(50)]], "c"));
  r.emit(ended("t1", r.at(0), r.at(100)), ended("c1", r.at(0), r.at(100), { agent: "chart", key: `${RUN}/chart` }));
  r.advance(TURN_SETTLE_MS);
  checked(r.spans);
  assert.deepEqual(
    r.spans.filter((s) => s.kind === "tool" || s.kind === "pick").map((s) => s.name),
    ["tool github/create_issue", "tool other", "tool other", "tool other", "pick chart"],
  );
  const turn = r.spans.find((s) => s.spanId === spanIdOf(RUN, "turn", "t1"));
  assert.deepEqual(
    turn?.events.map((e) => [e.name, e.at]),
    [["compaction", r.at(2)]],
  );
});

test("a reroll's entries reach their Turn, also with no reroll event", () => {
  const r = rig();
  r.emit(started("t1", r.at(0)));
  r.emit({
    type: "turn-rerolled",
    runId: RUN,
    labels: { ...WF, agent: "coder" },
    at: r.at(10),
    conversation: `${IID}-r1`,
    turnId: "t1",
    key: IID,
  });
  r.set(r.at(1_000));
  r.emit(
    entries(
      `${IID}-r1`,
      [
        ["bash", r.at(20)],
        ["text", r.at(300)],
      ],
      "r1-",
    ),
  );
  r.emit(
    entries(
      `${IID}-r2`,
      [
        ["read", r.at(400)],
        ["text", r.at(700)],
      ],
      "r2-",
    ),
  );
  r.emit(
    entries(
      `${RUN}/other`,
      [
        ["bash", r.at(800)],
        ["text", r.at(900)],
      ],
      "x-",
    ),
  );
  r.emit(ended("t1", r.at(0), r.at(1_000)));
  r.advance(TURN_SETTLE_MS);
  checked(r.spans);
  assert.deepEqual(
    ofKind(r.spans, "tool").map((s) => [s.name, s.start - T0, s.end - T0]),
    [
      ["tool bash", 20, 300],
      ["tool read", 400, 700],
    ],
  );
});

test("continued Turns on one conversation: an entry goes to the Turn whose time holds it", () => {
  const r = rig();
  r.emit(started("a", r.at(0)));
  r.set(r.at(10_000));
  r.emit(ended("a", r.at(0), r.at(10_000)));
  r.emit(started("b", r.at(20_000)));
  r.set(r.at(30_000));
  r.emit(
    entries(IID, [
      ["read", r.at(-6_000)],
      ["bash", r.at(-5)],
      ["read", r.at(5_000)],
      ["text", r.at(6_000)],
      ["bash", r.at(25_000)],
      ["text", r.at(26_000)],
    ]),
  );
  r.emit(ended("b", r.at(20_000), r.at(30_000)));
  r.advance(TURN_SETTLE_MS);
  checked(r.spans);
  const parents = ofKind(r.spans, "tool").map((s) => [s.name, s.parentSpanId]);
  assert.equal(ofKind(r.spans, "tool")[0]?.start, r.at(0));
  // An entry at most 5 s before the first Turn's start (the Harness's clock is behind) goes to it,
  // moved to its start; one more than 5 s before makes no span.
  assert.deepEqual(parents, [
    ["tool bash", spanIdOf(RUN, "turn", "a")],
    ["tool read", spanIdOf(RUN, "turn", "a")],
    ["tool bash", spanIdOf(RUN, "turn", "b")],
  ]);
});

test("an open call ends at its Turn's end; a late entry within 60 s still makes its span; later, none", () => {
  const r = rig();
  r.emit(started("t1", r.at(0)));
  r.set(r.at(500));
  r.emit(entries(IID, [["bash", r.at(100)]]));
  r.emit(ended("t1", r.at(0), r.at(500)));
  r.advance(TURN_SETTLE_MS);
  const [first] = need(ofKind(r.spans, "tool"), 1);
  assert.equal(first.end, r.at(500));
  r.emit(entries(IID, [["read", r.at(400)]], "late-"));
  const late = ofKind(r.spans, "tool")[1];
  assert.equal(late?.name, "tool read");
  assert.deepEqual([late.start, late.end], [r.at(400), r.at(500)]);
  r.advance(ENDED_TURN_KEEP_MS);
  r.emit(entries(IID, [["bash", r.at(450)]], "later-"));
  assert.equal(ofKind(r.spans, "tool").length, 2);
  assert.equal(r.builder.held().turns, 0);
  checked(r.spans);
});

test("a call's times are put inside its Turn's start and end", () => {
  const r = rig();
  r.emit(started("t1", r.at(1_000)));
  r.set(r.at(2_000));
  // The Harness's clock is behind and ahead of the Orchestrator's.
  r.emit(
    entries(IID, [
      ["bash", r.at(1_000)],
      ["read", r.at(1_500)],
      ["text", r.at(9_000)],
    ]),
  );
  r.emit(ended("t1", r.at(1_000), r.at(2_000)));
  r.advance(TURN_SETTLE_MS);
  checked(r.spans);
  for (const s of ofKind(r.spans, "tool")) {
    assert.ok(s.start >= r.at(1_000) && s.end <= r.at(2_000), `${s.name} ${s.start - T0}..${s.end - T0}`);
  }
});

test("an entry whose time does not parse is skipped", () => {
  const r = rig();
  r.emit(started("t1", r.at(0)));
  r.emit({
    type: "kept-entries",
    runId: RUN,
    instanceId: IID,
    entries: [{ id: "x", seq: 0, at: "not a time", kind: "bash" }],
  });
  assert.equal(r.builder.held().calls, 0);
});

// --- Incidents ------------------------------------------------------------------------------------------

test("an Incident is a span under the Turn whose time holds it, else the Agent's newest Turn, else the root", () => {
  const r = rig();
  const incident = (at: number, agent?: string, workspace?: string): TapEvent => ({
    type: "incident",
    runId: RUN,
    labels: { ...WF, kind: "memory-kill" },
    at,
    ...(agent !== undefined ? { agent } : {}),
    ...(workspace !== undefined ? { workspace } : {}),
  });
  r.emit(started("t1", r.at(0)));
  r.emit(incident(r.at(50), "coder", "ws"));
  r.set(r.at(100));
  r.emit(ended("t1", r.at(0), r.at(100)));
  r.emit(incident(r.at(5_000), "coder", "ws"));
  r.emit(incident(r.at(5_001)));
  r.emit(incident(r.at(5_002), "reviewer"));
  r.advance(TURN_SETTLE_MS);
  r.emit(runEnded(r.at(6_000)));
  r.advance(ENDED_TURN_KEEP_MS);
  r.emit(incident(r.at(90_000), "coder", "ws"));
  r.emit({ type: "incident", runId: RUN, labels: { ...WF, kind: "memory-kill" } });
  checked(r.spans);
  const incidents = ofKind(r.spans, "incident");
  const turnId = spanIdOf(RUN, "turn", "t1");
  assert.deepEqual(
    incidents.map((s) => s.parentSpanId),
    [turnId, turnId, ROOT, ROOT, ROOT],
    "during, after its Turn's end, no Agent, an Agent with no Turn, after its run's end",
  );
  const [first] = need(incidents, 1);
  assert.equal(first.name, "incident memory-kill");
  assert.equal(first.start, first.end);
  assert.equal(first.spanId, spanIdOf(RUN, "incident", spanKey("memory-kill", r.at(50), "ws")));
  assert.equal(value(first, "error.type"), "memory-kill");
  assert.equal(value(first, "jr2.agent.name"), "coder");
  assert.equal(value(first, "jr2.workspace.name"), "ws");
});

test("an Incident of a Workspace is a span under its Agent's Turn in that Workspace; with no Workspace on a side, by the label alone", () => {
  const r = rig();
  const incident = (at: number, workspace?: string): TapEvent => ({
    type: "incident",
    runId: RUN,
    labels: { ...WF, kind: "memory-kill" },
    at,
    agent: "coder",
    ...(workspace !== undefined ? { workspace } : {}),
  });
  // One label, two Workspaces, at the same time: B's Turn is the newer one.
  r.emit(started("ta", r.at(0), { workspace: "ws-a", key: "inst-a", conversation: "inst-a" }));
  r.emit(started("tb", r.at(10), { workspace: "ws-b", key: "inst-b", conversation: "inst-b" }));
  r.emit(incident(r.at(50), "ws-a"));
  r.emit(incident(r.at(51), "ws-b"));
  r.emit(incident(r.at(52)));
  r.emit(incident(r.at(53), "ws-c"));
  checked(r.spans);
  const incidents = ofKind(r.spans, "incident");
  const a = spanIdOf(RUN, "turn", "ta");
  const b = spanIdOf(RUN, "turn", "tb");
  assert.deepEqual(
    incidents.map((s) => s.parentSpanId),
    [a, b, b, ROOT],
    "its own Workspace's Turn; no Workspace on the Incident: the label's newest Turn; a Workspace of no Turn: the root",
  );
});

// --- Gates, Effects, Workspaces -------------------------------------------------------------------------

test("a Gate's span: a Caller's answer and its via, none for a look, no answer type for `chart`", () => {
  const r = rig();
  const gate = (gateId: string, label: string, answer?: { type: string; via: "token" | "jwt" | "hook" }): TapEvent => ({
    type: "gate-closed",
    runId: RUN,
    labels: { ...WF, gate: label },
    at: r.at(500),
    startedAt: r.at(100),
    gateId,
    ...(answer ? { answer } : {}),
  });
  r.emit(gate("approve", "approve", { type: "approve", via: "jwt" }));
  r.emit(gate("look", "look"));
  r.emit(gate("chart.g", "chart", { type: "secret_event", via: "token" }));
  r.emit({ type: "gate-closed", runId: RUN, labels: { ...WF, gate: "x" }, at: r.at(500), gateId: "nostart" });
  checked(r.spans);
  const [a, b, c] = need(r.spans, 3);
  assert.equal(r.spans.length, 3, "a Gate with no open time has no span");
  assert.equal(a.name, "gate approve");
  assert.equal(a.parentSpanId, ROOT);
  assert.equal(a.spanId, spanIdOf(RUN, "gate", spanKey("approve", r.at(100))));
  assert.deepEqual([a.start, a.end], [r.at(100), r.at(500)]);
  assert.equal(value(a, "jr2.gate.answer"), "approve");
  assert.equal(value(a, "jr2.gate.via"), "jwt");
  assert.equal(b.attributes["jr2.gate.answer"], undefined);
  assert.equal(b.attributes["jr2.gate.via"], undefined);
  assert.equal(c.attributes["jr2.gate.answer"], undefined);
  assert.equal(value(c, "jr2.gate.via"), "token");
  assert.ok(!JSON.stringify(r.spans).includes("chart.g"), "the Gate's id is never sent");
});

test("an Effect's span: no start gives no length, an aborted Effect is not an error, a failure word is", () => {
  const r = rig();
  const effect = (effectId: string, outcome: string, startedAt?: number): TapEvent => ({
    type: "effect-ended",
    runId: RUN,
    labels: { ...WF, kind: "command", outcome },
    at: r.at(900),
    ...(startedAt !== undefined ? { startedAt } : {}),
    effectId,
    slot: "build",
  });
  r.emit(effect("fx-1", "exited", r.at(100)), effect("fx-2", "aborted", r.at(100)), effect("fx-3", "timeout"));
  checked(r.spans);
  assert.equal(r.spans.length, 3);
  const [a, b, c] = need(r.spans, 3);
  assert.equal(a.name, "effect command");
  assert.equal(a.spanId, spanIdOf(RUN, "effect", "fx-1"));
  assert.equal(a.parentSpanId, ROOT);
  assert.deepEqual([a.start, a.end], [r.at(100), r.at(900)]);
  assert.equal(value(a, "jr2.effect.slot"), "build");
  assert.equal(value(a, "jr2.effect.id"), "fx-1");
  assert.equal(a.attributes["error.type"], undefined);
  assert.equal(value(b, "jr2.effect.outcome"), "aborted");
  assert.equal(b.attributes["error.type"], undefined);
  assert.deepEqual([c.start, c.end], [r.at(900), r.at(900)]);
  assert.equal(value(c, "error.type"), "timeout");
});

test("a Workspace's start span and its child Placing", () => {
  const r = rig();
  r.emit({
    type: "workspace-placed",
    runId: RUN,
    labels: WF,
    at: r.at(300),
    startedAt: r.at(100),
    placementStartedAt: r.at(50),
    name: "ws-1",
    on: "quota",
    outcome: "placed",
  });
  r.emit({
    type: "workspace-started",
    runId: RUN,
    labels: WF,
    at: r.at(400),
    startedAt: r.at(50),
    name: "ws-1",
    outcome: "ready",
  });
  r.emit({
    type: "workspace-started",
    runId: RUN,
    labels: WF,
    at: r.at(400),
    startedAt: r.at(60),
    name: "ws-2",
    outcome: "failed",
  });
  checked(r.spans);
  const [placing, start, failed] = need(r.spans, 3);
  assert.equal(start.name, "workspace start");
  assert.equal(start.parentSpanId, ROOT);
  assert.equal(start.spanId, spanIdOf(RUN, "workspace-start", spanKey("ws-1", r.at(50))));
  assert.equal(placing.name, "placing");
  assert.equal(placing.parentSpanId, start.spanId);
  assert.equal(placing.spanId, spanIdOf(RUN, "placing", spanKey("ws-1", r.at(100))));
  assert.equal(value(placing, "jr2.placing.on"), "quota");
  assert.equal(value(placing, "jr2.placing.outcome"), "placed");
  assert.equal(start.attributes["error.type"], undefined);
  assert.equal(value(failed, "error.type"), "failed");
});

// --- Every span, close, failures, text ------------------------------------------------------------------

/** The events of the parts of the Effect `fx`: its first start, its program and its call, at this place of the Effect. */
const functionEvents = (at: number, nth: number): TapEvent[] => {
  const of = { runId: RUN, at: at + 9, startedAt: at + 5, effectId: "fx", nth, function: "fx" };
  return [
    {
      type: "function-started",
      runId: RUN,
      at: at + 4,
      startedAt: at,
      effectId: "fx",
      labels: { ...WF, kind: "script" },
    },
    { type: "program-ended", ...of, program: nth, code: 1, labels: { ...WF, outcome: "exited" } },
    { type: "call-ended", ...of, request: nth, name: "page", labels: { ...WF, kind: "mcp", outcome: "unknown" } },
  ];
};

test("one Effect gives at most 128 spans of programs and 128 of calls, and a program that failed is no ERROR (ADR-0087)", () => {
  const r = rig();
  for (let nth = 1; nth <= MAX_PART_SPANS + 5; nth++) r.emit(...functionEvents(r.at(0), nth).slice(1));
  checked(r.spans);
  for (const kind of ["program", "call"]) {
    const spans = r.spans.filter((s) => s.kind === kind);
    assert.equal(spans.length, MAX_PART_SPANS);
    assert.equal(new Set(spans.map((s) => s.spanId)).size, MAX_PART_SPANS);
    assert.ok(spans.every((s) => !isErrorSpan(s)));
  }
});

test("the builder makes each span of SPANS, and each passes its row's check", () => {
  const r = rig();
  r.emit(started("t1", r.at(0)));
  r.set(r.at(200));
  r.emit(
    entries(IID, [
      ["bash", r.at(10)],
      ["finish", r.at(20)],
      ["finish answer", r.at(30)],
    ]),
  );
  r.emit({ type: "incident", runId: RUN, labels: { ...WF, kind: "memory-kill" }, at: r.at(40), agent: "coder" });
  r.emit({
    type: "gate-closed",
    runId: RUN,
    labels: { ...WF, gate: "approve" },
    at: r.at(50),
    startedAt: r.at(0),
    gateId: "g",
  });
  r.emit({
    type: "effect-ended",
    runId: RUN,
    labels: { ...WF, kind: "command", outcome: "exited" },
    at: r.at(60),
    startedAt: r.at(0),
    effectId: "fx",
    slot: "s",
  });
  r.emit({
    type: "workspace-placed",
    runId: RUN,
    labels: WF,
    at: r.at(5),
    startedAt: r.at(1),
    placementStartedAt: r.at(0),
    name: "w",
    on: "node",
    outcome: "placed",
  });
  r.emit({
    type: "workspace-started",
    runId: RUN,
    labels: WF,
    at: r.at(6),
    startedAt: r.at(0),
    name: "w",
    outcome: "ready",
  });
  r.emit(...functionEvents(r.at(0), 1));
  r.emit(ended("t1", r.at(0), r.at(200)), runEnded(r.at(300)));
  r.advance(USAGE_WAIT_MS);
  checked(r.spans);
  assert.deepEqual(new Set(r.spans.map((s) => s.kind)), new Set(SPANS.map((d) => d.kind)));
  const ids = new Set(r.spans.map((s) => s.spanId));
  for (const span of r.spans) {
    if (span.parentSpanId !== undefined) assert.ok(ids.has(span.parentSpanId), `${span.name} has its parent`);
  }
});

test("close sends each span that waits, with what is known, and holds nothing more", () => {
  const r = rig();
  r.emit(started("t1", r.at(0)), started("open", r.at(0), { key: `${RUN}/x`, conversation: `${RUN}/x` }));
  r.set(r.at(100));
  r.emit(entries(IID, [["bash", r.at(10)]]));
  r.emit(ended("t1", r.at(0), r.at(100), { pending: "s1" }));
  r.emit(runEnded(r.at(200), { openReads: 2 }));
  r.advance(0);
  assert.equal(r.spans.length, 0);
  r.builder.close();
  checked(r.spans);
  assert.deepEqual(r.spans.map((s) => s.kind).sort(), ["run", "tool", "turn"]);
  for (const s of r.spans.filter((x) => x.kind !== "tool")) assert.equal(value(s, "jr2.usage.complete"), false);
  assert.deepEqual(r.builder.held(), { runs: 0, turns: 0, calls: 0, waiting: 0 });
  assert.equal(r.live(), 0, "each timer is stopped");
  r.emit(started("t2", r.at(300)), ended("t2", r.at(300), r.at(400)), runEnded(r.at(500)));
  r.emit({
    type: "effect-ended",
    runId: RUN,
    labels: { ...WF, kind: "command", outcome: "exited" },
    at: r.at(60),
    effectId: "fx",
    slot: "s",
  });
  r.advance(USAGE_WAIT_MS * 3);
  assert.equal(r.spans.length, 3, "events after the close do nothing");
});

test("a send that throws is caught, and its first failure prints one line", () => {
  const lines: string[] = [];
  const builder = createTraceBuilder({
    send: () => {
      throw new Error("full");
    },
    log: (line) => lines.push(line),
  });
  const effect: TapEvent = {
    type: "effect-ended",
    runId: RUN,
    labels: { ...WF, kind: "command", outcome: "exited" },
    at: T0,
    effectId: "fx",
    slot: "s",
  };
  builder.listen(effect);
  builder.listen(effect);
  assert.deepEqual(lines, ["jr2.orchestrator action=trace-send-failed error=full"]);
  builder.close();
});

test("no span holds a conversation's text, a Caller's name, a Steering message or a Chart's names", () => {
  // The kept entries carry no text: the type has none to give.
  type Lacks<T, K extends PropertyKey> = [Extract<keyof T, K>] extends [never] ? true : false;
  const noText: Lacks<AppendedEntries["entries"][number], "text"> = true;
  const noAuthor: Lacks<Extract<TapEvent, { type: "turn-notice" }>, "text" | "author" | "name"> = true;
  const noCaller: Lacks<NonNullable<Extract<TapEvent, { type: "gate-closed" }>["answer"]>, "name"> = true;
  assert.ok(noText && noAuthor && noCaller);

  const SECRET = "SECRET-from-the-conversation";
  const r = rig();
  // A runtime Chart: its Agent's Menu events and its Gate's answer are names that an Agent wrote.
  r.emit(
    started("c1", r.at(0), {
      agent: "chart",
      key: `${RUN}/chart`,
      conversation: `${RUN}/chart`,
      names: { working: [], menu: [`${SECRET}_pick`], mcp: [] },
    }),
  );
  r.set(r.at(100));
  // An entry with text at run time (a store that gave too much): the builder reads only its kind.
  const leaky = {
    type: "kept-entries",
    runId: RUN,
    instanceId: `${RUN}/chart`,
    entries: [
      { id: "e0", seq: 0, at: new Date(r.at(10)).toISOString(), kind: `${SECRET}_pick`, text: SECRET },
      { id: "e1", seq: 1, at: new Date(r.at(20)).toISOString(), kind: `made-up ${SECRET}`, text: SECRET },
    ],
  } as unknown as TapEvent;
  r.emit(leaky);
  r.emit({
    type: "turn-notice",
    runId: RUN,
    labels: { ...WF, agent: "chart" },
    at: r.at(30),
    notice: "pick-answer",
    turnId: "c1",
    key: `${RUN}/chart`,
  });
  r.emit({
    type: "gate-closed",
    runId: RUN,
    labels: { ...WF, gate: "chart" },
    at: r.at(40),
    startedAt: r.at(0),
    gateId: `${SECRET}.gate`,
    answer: { type: `${SECRET}_answer`, via: "jwt" },
  });
  r.emit(ended("c1", r.at(0), r.at(100), { agent: "chart", key: `${RUN}/chart` }));
  r.advance(TURN_SETTLE_MS);
  checked(r.spans);
  assert.deepEqual(
    r.spans.map((s) => s.name),
    ["gate chart", "turn chart", "pick chart", "tool other"],
  );
  assert.ok(!JSON.stringify(r.spans).includes("SECRET"), "no span holds the text or a name that an Agent wrote");
});
