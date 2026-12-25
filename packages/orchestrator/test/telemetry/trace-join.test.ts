// The join of the tap sites and the span builder (ADR-0087), with no event made by hand: a real
// RunHost with real Agent actors over the mock Harness port, the real tap, the kept entries of a
// real ConversationStore (wired to the tap as instance.ts wires them), the real builder and a
// `send` that collects. Each site tells its events in the order that it really has (a Turn's
// Usage read after its end, the Gate's close one microtask after the close, `run-usage` after the
// run's end, a restore's `run-ended` that is the whole root), and each span that is made passes
// `checkSpan` and has its parent and its run's trace id.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { assign } from "xstate";
import { z } from "zod";
import { defineEvent } from "../../src/turns/define-event.ts";
import { ConversationStore, type SentEntry } from "../../src/runs/conversations.ts";
import { dispatch } from "../../src/effects/dispatch-effect.ts";
import { RunHost, type WorkflowDef } from "../../src/runs/run-host.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import type { SnapshotStore } from "../../src/runs/snapshot-store.ts";
import { createTap, type Tap, type TapEvent } from "../../src/turns/tap.ts";
import { checkSpan, spanIdOf, turnKeyOf, type Span, type SpanKind } from "../../src/telemetry/trace.ts";
import { traceIdOf } from "../../src/turns/trace-id.ts";
import { createTraceBuilder, type TraceTimer } from "../../src/telemetry/trace-tap.ts";
import type { ModelUsage, Settlement } from "@jr2/agent-protocol/wire";
import { admittedIid, codingDef, mkStore, type MockFlueClient, waitFor } from "../_fixtures.ts";

const hosts: RunHost[] = [];
after(async () => {
  for (const host of hosts) {
    await host.close();
    for (const s of host.list()) await host.stop(s.runId);
  }
});

const USAGE: ModelUsage = { input: 100, output: 10, cacheRead: 40, cacheWrite: 5, cost: 0.25 };

/**
 * One process's tap and builder: the builder hears the tap, the store's kept entries reach the tap
 * as `kept-entries`, and each span that the builder sends is collected. The builder's waits are on
 * timers that `drain` fires, in the order that they fall due; the test drains only after the
 * events that a span waits for were told, as they are in a live process within its waits.
 */
function process() {
  const tap = createTap();
  const told: TapEvent[] = [];
  tap.listen((e) => told.push(e));
  type Timer = { due: number; seq: number; fn: () => void; live: boolean };
  const timers: Timer[] = [];
  let clock = 0;
  let seq = 0;
  const timer: TraceTimer = (fn, ms) => {
    const t: Timer = { due: clock + ms, seq: seq++, fn, live: true };
    timers.push(t);
    return () => void (t.live = false);
  };
  const spans: Span[] = [];
  const lines: string[] = [];
  const builder = createTraceBuilder({ send: (span) => spans.push(span), timer, log: (l) => lines.push(l) });
  tap.listen(builder.listen);
  const conversations = new ConversationStore(":memory:");
  conversations.init();
  conversations.onAppended((appended) => tap.emit({ type: "kept-entries", ...appended }));
  const drain = (): void => {
    for (;;) {
      const next = timers.filter((t) => t.live).sort((a, b) => a.due - b.due || a.seq - b.seq)[0];
      if (next === undefined) return;
      clock = Math.max(clock, next.due);
      next.live = false;
      next.fn();
    }
  };
  const of = <T extends TapEvent["type"]>(type: T) =>
    told.filter((e): e is Extract<TapEvent, { type: T }> => e.type === type);
  return { tap, told, of, spans, lines, builder, conversations, drain };
}

function hostOf(store: SnapshotStore, tap: Tap): RunHost {
  const host = new RunHost({ store, tap });
  hosts.push(host);
  return host;
}

/** Each span passes its row's check, and has the trace id of `runId` (by the run of its kind). */
function checked(spans: readonly Span[], runId: string): void {
  for (const span of spans) {
    assert.deepEqual(checkSpan(span), [], `${span.kind} ${span.name}`);
    assert.equal(span.traceId, traceIdOf(runId), `${span.kind} ${span.name}`);
  }
}

const ofKind = (spans: readonly Span[], kind: SpanKind): Span[] => spans.filter((s) => s.kind === kind);
const one = (spans: readonly Span[], kind: SpanKind): Span => {
  const list = ofKind(spans, kind);
  assert.equal(list.length, 1, `one ${kind} span, not ${list.length}`);
  return list[0]!;
};
const value = (span: Span, name: string): unknown => span.attributes[name]?.value;

/** Keep entries of the conversation `iid` as its Harness sends them: each stamped when it is
 * printed, one ms or more apart. */
async function keep(
  p: ReturnType<typeof process>,
  runId: string,
  iid: string,
  kinds: readonly string[],
  from: number,
): Promise<number> {
  const sent: SentEntry[] = [];
  let n = from;
  for (const kind of kinds) {
    await sleep(2);
    sent.push({ id: `e${n}`, seq: n, at: new Date().toISOString(), kind, text: "never in a span" });
    n += 1;
  }
  p.conversations.append(runId, iid, "coder", sent);
  return n;
}

/** The Settlement that a sweep gives a swept read of `admission`: the Turn's Usage. */
const sweptWith =
  (usage: ModelUsage) =>
  (admission: { submissionId: string }): Settlement => ({
    submissionId: admission.submissionId,
    outcome: "completed",
    usage,
  });

test("a Turn with Usage and a pick: the Turn under the root, its calls and its pick under the Turn, the Usage on both (ADR-0087)", async () => {
  const p = process();
  const clients = new Map<string, MockFlueClient>();
  const host = hostOf(await mkStore(), p.tap);
  host.register(codingDef(clients));
  const { runId, instanceId } = await host.start("coding");
  const client = clients.get(instanceId)!;
  const iid = await admittedIid(client);
  await waitFor(() => p.of("turn-started").length === 1);
  client.sweptSettlement = sweptWith(USAGE);
  // One answer with two calls, then the next answer with text and the pick.
  let n = await keep(p, runId, iid, ["prompt", "thinking", "bash", "read"], 0);
  n = await keep(p, runId, iid, ["text", "request_review"], n);
  host.sendToAgent(iid, { type: "request_review", summary: "PR up" });
  n = await keep(p, runId, iid, ["request_review answer", "text", "done"], n);
  host.sendToAgent(iid, { type: "done" });
  await waitFor(() => host.status(runId) === undefined);
  await keep(p, runId, iid, ["done answer"], n);
  // The Turn's read of Usage after its sweep, and the root's Usage, are told before the waits end.
  await waitFor(() => p.of("turn-usage").length > 0);
  await waitFor(() => {
    const ended = p.of("run-ended")[0];
    if (ended === undefined) return false;
    return (ended.openReads ?? 0) === 0 || p.of("run-usage").some((u) => u.openReads === 0);
  });
  p.drain();

  checked(p.spans, runId);
  const root = one(p.spans, "run");
  assert.equal(root.parentSpanId, undefined);
  assert.equal(root.spanId, spanIdOf(runId, "run"));
  assert.equal(value(root, "jr2.run.status"), "done");
  assert.equal(value(root, "jr2.usage.input_tokens"), USAGE.input);
  assert.equal(value(root, "jr2.usage.complete"), true);
  assert.ok(root.events.some((e) => e.name === "state"));

  const started = p.of("turn-started")[0]!;
  const turn = one(p.spans, "turn");
  assert.equal(turn.parentSpanId, root.spanId);
  assert.equal(turn.spanId, spanIdOf(runId, "turn", turnKeyOf(started)));
  assert.equal(turn.start, started.startedAt);
  assert.equal(value(turn, "jr2.agent.name"), "coder");
  assert.equal(value(turn, "jr2.turn.cause"), "pick");
  assert.equal(value(turn, "jr2.usage.input_tokens"), USAGE.input);
  assert.equal(value(turn, "jr2.usage.output_tokens"), USAGE.output);
  assert.equal(value(turn, "gen_ai.usage.input_tokens"), USAGE.input + USAGE.cacheRead + USAGE.cacheWrite);
  assert.equal(value(turn, "jr2.usage.complete"), true);

  const tools = ofKind(p.spans, "tool");
  assert.deepEqual(
    tools.map((s) => s.name),
    ["tool bash", "tool read"],
  );
  const picks = ofKind(p.spans, "pick");
  assert.deepEqual(picks.map((s) => s.name).sort(), ["pick done", "pick request_review"]);
  for (const span of [...tools, ...picks]) {
    assert.equal(span.parentSpanId, turn.spanId);
    assert.ok(span.start >= turn.start && span.end <= turn.end, `${span.name} is inside its Turn`);
  }
  // No span holds the text of a conversation.
  assert.ok(!JSON.stringify(p.spans).includes("never in a span"));
  assert.ok(!JSON.stringify(p.spans).includes("PR up"));
  assert.deepEqual(p.lines, []);
  assert.deepEqual(p.builder.held(), { runs: 0, turns: 0, calls: 0, waiting: 0 });
});

// --- A dispatch, its Effect, and a Gate that a Caller answers ---------------------------------------

const finish = defineEvent({ name: "finish", input: z.object({}) });
const intakeDoor = z.object({ ticket: z.string() });

const intake = jr2Setup({
  types: {} as { context: { ticket: string }; input: { ticket: string } },
  events: [finish],
}).createMachine({
  id: "intake",
  input: intakeDoor,
  context: ({ input }) => ({ ticket: input.ticket }),
  initial: "waiting",
  states: {
    waiting: { invoke: { src: "gate", id: "ctl" }, on: { finish: "done" } },
    done: { type: "final" },
  },
});

const caller = jr2Setup({
  types: {} as { context: { started?: unknown } },
  actors: { start: dispatch("intake", { input: intakeDoor }) },
}).createMachine({
  id: "caller",
  context: {},
  initial: "calling",
  states: {
    calling: {
      invoke: {
        src: "start",
        input: () => ({ ticket: "PROJ-7" }),
        onDone: { target: "done", actions: assign({ started: ({ event }) => event.output }) },
      },
    },
    done: { type: "final" },
  },
});

const def = (name: string, machine: unknown): WorkflowDef => ({ name, machine: machine as never, provide: () => ({}) });

test("a run that a dispatch started links to the starter's Effect span; its Gate that a Caller answered has the answer and the via (ADR-0087)", async () => {
  const p = process();
  const host = hostOf(await mkStore(), p.tap);
  host.register(def("caller", caller));
  host.register(def("intake", intake));
  const { runId: starter } = await host.start("caller");
  await waitFor(() => host.status(starter) === undefined);
  const callee = host.list().find((s) => s.workflow === "intake")?.runId;
  assert.ok(callee, "the dispatch started a run");
  host.sendToGate(callee, "ctl", { type: "finish" }, { via: "jwt", name: "alice@example.com" });
  await waitFor(() => host.status(callee) === undefined);
  await waitFor(() => p.of("run-ended").length === 2 && p.of("gate-closed").length === 1);
  p.drain();

  const starterSpans = p.spans.filter((s) => s.traceId === traceIdOf(starter));
  const calleeSpans = p.spans.filter((s) => s.traceId === traceIdOf(callee));
  assert.equal(starterSpans.length + calleeSpans.length, p.spans.length);
  checked(starterSpans, starter);
  checked(calleeSpans, callee);

  const starterRoot = one(starterSpans, "run");
  const effect = one(starterSpans, "effect");
  const ended = p.of("effect-ended")[0]!;
  assert.equal(effect.parentSpanId, starterRoot.spanId);
  assert.equal(effect.spanId, spanIdOf(starter, "effect", ended.effectId));
  assert.equal(effect.name, "effect dispatch");
  assert.equal(value(effect, "jr2.effect.slot"), "start");
  assert.ok(effect.start <= effect.end);

  const calleeRoot = one(calleeSpans, "run");
  assert.deepEqual(calleeRoot.links, [{ traceId: traceIdOf(starter), spanId: effect.spanId }]);
  assert.equal(value(calleeRoot, "jr2.starter.run"), starter);
  assert.equal(value(calleeRoot, "jr2.run.starter"), "run");

  const gate = one(calleeSpans, "gate");
  assert.equal(gate.parentSpanId, calleeRoot.spanId);
  assert.equal(gate.name, "gate ctl");
  assert.equal(value(gate, "jr2.gate.answer"), "finish");
  assert.equal(value(gate, "jr2.gate.via"), "jwt");
  assert.ok(!JSON.stringify(p.spans).includes("alice"));
  assert.deepEqual(p.lines, []);
});

// --- A restore -----------------------------------------------------------------------------------

test("a restore in the middle of a Turn: the new process's Turn keeps its id and its saved start, and its Usage is not complete (ADR-0087)", async () => {
  const store = await mkStore();
  const first = process();
  const clients = new Map<string, MockFlueClient>();
  const host = hostOf(store, first.tap);
  host.register(codingDef(clients));
  const { runId, instanceId } = await host.start("coding");
  const iid = await admittedIid(clients.get(instanceId)!);
  await waitFor(() => first.of("turn-started").length === 1);
  const startedFirst = first.of("turn-started")[0]!;
  let live: string | undefined;
  await waitFor(() => {
    void store.load(runId).then((s) => (live = s?.status));
    return live === "live";
  });
  await host.stop(runId);
  first.drain();
  // The process that stopped sends no span of the open Turn, and none of the run that goes on.
  assert.deepEqual(ofKind(first.spans, "turn"), []);
  assert.deepEqual(ofKind(first.spans, "run"), []);

  const second = process();
  const clients2 = new Map<string, MockFlueClient>();
  const host2 = hostOf(store, second.tap);
  host2.register(codingDef(clients2));
  assert.deepEqual((await host2.restore()).reattached, [runId]);
  await waitFor(() => second.of("turn-started").length === 1);
  const restored = second.of("turn-started")[0]!;
  assert.equal(restored.restored, true);
  const client2 = [...clients2.values()][0]!;
  client2.sweptSettlement = sweptWith(USAGE);
  const n = await keep(second, runId, iid, ["bash", "done"], 0);
  host2.sendToAgent(iid, { type: "done" });
  await waitFor(() => host2.status(runId) === undefined);
  await keep(second, runId, iid, ["done answer"], n);
  await waitFor(() => second.of("run-ended").length === 1);
  await waitFor(() => second.of("turn-ended").length === 1);
  await sleep(20);
  second.drain();

  checked(second.spans, runId);
  const turn = one(second.spans, "turn");
  assert.equal(turn.spanId, spanIdOf(runId, "turn", turnKeyOf(startedFirst)), "the same Turn, the same span id");
  assert.equal(turn.start, startedFirst.startedAt, "the saved start");
  assert.equal(value(turn, "jr2.usage.complete"), false);
  const root = one(second.spans, "run");
  assert.equal(turn.parentSpanId, root.spanId);
  assert.deepEqual(
    ofKind(second.spans, "tool").map((s) => [s.name, s.parentSpanId]),
    [["tool bash", turn.spanId]],
  );
  assert.deepEqual(
    ofKind(second.spans, "pick").map((s) => [s.name, s.parentSpanId]),
    [["pick done", turn.spanId]],
  );
});

test("a restore that ends a run lost: its run-ended is the whole root, with its saved start, and its Usage is not complete (ADR-0087)", async () => {
  const store = await mkStore();
  const first = process();
  const clients = new Map<string, MockFlueClient>();
  const host = hostOf(store, first.tap);
  host.register(codingDef(clients));
  const { runId, instanceId } = await host.start("coding");
  await admittedIid(clients.get(instanceId)!);
  await waitFor(() => first.of("turn-started").length === 1);
  let live: string | undefined;
  await waitFor(() => {
    void store.load(runId).then((s) => (live = s?.status));
    return live === "live";
  });
  await host.stop(runId);

  // No Workflow "coding" is registered here: the restore ends the run lost.
  const second = process();
  const host2 = hostOf(store, second.tap);
  assert.deepEqual((await host2.restore()).lost, [runId]);
  second.drain();
  checked(second.spans, runId);
  const root = one(second.spans, "run");
  assert.equal(second.spans.length, 1);
  assert.equal(value(root, "jr2.run.status"), "lost");
  assert.equal(value(root, "error.type"), "lost");
  assert.equal(root.start, second.of("run-ended")[0]!.startedAt);
  assert.equal(value(root, "jr2.usage.complete"), false, "this process never saw the run's Usage");
});
