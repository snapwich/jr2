// What the RunHost tells the tap for the spans of a run (ADR-0087): the fields of `run-ended` and
// `run-usage` that the root span reads, `gate-closed`, the keys of `effect-ended`, the time, Agent
// and Workspace of `incident`, `state-changed`, and `standing` on each fact of a standing run.
// Through a real RunHost with a tap, as the metrics' tests do.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { fromCallback, setup } from "xstate";
import { z } from "zod";
import { boundRun, type RunBinding } from "../../src/turns/registration.ts";
import { RunHost, stateChange, type WorkflowDef } from "../../src/runs/run-host.ts";
import type { AgentAdmission } from "../../src/turns/actor.ts";
import type { EffectRow } from "../../src/effects/effect.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { createTap, type TapEvent } from "../../src/turns/tap.ts";
import { countTap } from "../../src/telemetry/metrics-tap.ts";
import { createMetrics } from "../../src/telemetry/metrics.ts";
import type { SnapshotStore } from "../../src/runs/snapshot-store.ts";
import type { ModelUsage, Settlement } from "@jr2/agent-protocol/wire";
import { dispatch } from "../../src/effects/dispatch-effect.ts";
import { carry, pool, source } from "../../src/authoring/pool.ts";
import { approveDef, mkStore, waitFor } from "../_fixtures.ts";

/** A tap whose events the test reads. */
function tapped() {
  const tap = createTap();
  const events: TapEvent[] = [];
  tap.listen((e) => events.push(e));
  const of = <T extends TapEvent["type"]>(type: T) =>
    events.filter((e): e is Extract<TapEvent, { type: T }> => e.type === type);
  return { tap, events, of };
}

const hosts: RunHost[] = [];
after(async () => {
  for (const host of hosts) {
    await host.close();
    for (const s of host.list()) await host.stop(s.runId);
  }
});

function hostOf(
  store: SnapshotStore,
  tap: ReturnType<typeof createTap>,
  extra: Partial<ConstructorParameters<typeof RunHost>[0]> = {},
): RunHost {
  const host = new RunHost({ store, tap, ...extra });
  hosts.push(host);
  return host;
}

/** A Machine whose one actor hands the test the run's binding, and ends the run on `finish()`. */
function heldDef(name = "held"): { def: WorkflowDef; binding: () => RunBinding; finish: () => void } {
  let captured: RunBinding | undefined;
  let send: ((e: { type: string }) => void) | undefined;
  const machine = setup({
    actors: {
      hold: fromCallback(({ system, sendBack }) => {
        captured = boundRun(system);
        send = sendBack;
      }),
    },
  }).createMachine({
    id: name,
    initial: "holding",
    states: {
      holding: { invoke: { src: "hold" }, on: { finish: "done" } },
      done: { type: "final" },
    },
  });
  return {
    def: { name, machine, provide: () => ({}) },
    binding: () => captured!,
    finish: () => send!({ type: "finish" }),
  };
}

/** A Workflow that waits at the Gate `gate` for `approve`, then ends `done`. */
function gated(name: string, gate = "go"): WorkflowDef {
  const machine = jr2Setup({ events: [approveDef] }).createMachine({
    id: name,
    initial: "waiting",
    states: {
      waiting: { invoke: { src: "gate", id: gate, input: { gate, accepts: ["approve"] } }, on: { approve: "done" } },
      done: { type: "final" },
    },
  });
  return { name, machine, provide: () => ({}) };
}

const KEY = "run/coder";
const CODER = { agent: "coder" };
const admissionOf = (submissionId: string, agent = "coder"): AgentAdmission => ({
  streamUrl: "http://h/stream",
  offset: "0",
  submissionId,
  agent,
  model: "openai/model-x",
});
const usageOf = (input: number, output: number, cost: number): ModelUsage => ({
  input,
  output,
  cacheRead: 0,
  cacheWrite: 0,
  cost,
});
const settled = (submissionId: string, usage: ModelUsage): Settlement => ({
  submissionId,
  outcome: "completed",
  usage,
});

/** Wait until `pred` holds, polling each 5 ms, for at most 10 s. */
async function until(pred: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("until: predicate never became true");
}

/** Some turns of the event loop, so a write that would tell has had its time. */
const settle = () => new Promise((r) => setTimeout(r, 30));

async function heldRun(
  opts: { store?: SnapshotStore; start?: Parameters<RunHost["start"]>[2]; now?: () => number } = {},
) {
  const store = opts.store ?? (await mkStore());
  const t = tapped();
  const held = heldDef();
  const host = hostOf(store, t.tap, opts.now ? { now: opts.now } : {});
  host.register(held.def);
  const { runId } = await host.start("held", {}, opts.start ?? {});
  await waitFor(() => held.binding() !== undefined);
  return { store, host, held, runId, binding: held.binding(), ...t };
}

// --- The root span: run-ended and run-usage ----------------------------------------------------

test("run-ended carries the starter, the run that dispatched it, the Usage view of the record and its open reads (ADR-0087)", async () => {
  const { host, held, binding, runId, of } = await heldRun({
    start: { dispatchedBy: { run: "starter-run", slot: "fan", effect: "effect-1", depth: 1, key: "item-7" } },
  });
  binding.recordAdmission!(KEY, admissionOf("sub-1"));
  binding.used!(KEY, admissionOf("sub-1"), settled("sub-1", usageOf(10, 4, 0.5)), CODER);
  held.finish();
  await waitFor(() => host.status(runId) === undefined);
  const [ended] = of("run-ended");
  assert.ok(ended);
  assert.equal(ended.starter, "run");
  assert.deepEqual(ended.dispatchedBy, { run: "starter-run", effect: "effect-1", key: "item-7" });
  assert.deepEqual(ended.usage, { input: 10, output: 4, cacheRead: 0, cacheWrite: 0, cost: 0.5, complete: true });
  assert.equal(ended.openReads, 0);
  assert.equal(ended.cost, 0.5, "the metrics' fields stay");
  assert.equal(ended.tokens, 14);
  assert.equal("standing" in ended, false, "a run that is not standing has no flag");
});

test("a run with no Usage and no dispatch: run-ended has its Caller starter, no usage, and 0 open reads (ADR-0087)", async () => {
  const { host, held, runId, of } = await heldRun({
    start: { startedBy: { kind: "caller", via: "jwt", name: "alice@example.com" } },
  });
  held.finish();
  await waitFor(() => host.status(runId) === undefined);
  const [ended] = of("run-ended");
  assert.equal(ended!.starter, "caller");
  assert.equal(ended!.usage, undefined);
  assert.equal(ended!.dispatchedBy, undefined);
  assert.equal(ended!.openReads, 0);
  assert.ok(!JSON.stringify(ended).includes("alice"), "never the Caller's name");
});

test("a run that ends with a read open tells run-usage at each change of its saved Usage: the open count, then the count (ADR-0087)", async () => {
  const { host, held, binding, runId, of } = await heldRun();
  binding.recordAdmission!(KEY, admissionOf("sub-1"));
  assert.equal(binding.openUsageRead!(KEY, "sub-1"), "opened");
  held.finish();
  await waitFor(() => host.status(runId) === undefined);
  const [ended] = of("run-ended");
  assert.equal(ended!.openReads, 1);
  assert.equal(ended!.usage?.complete, false);
  assert.equal(of("run-usage").length, 0, "nothing changed after the end yet");
  binding.used!(KEY, admissionOf("sub-1"), settled("sub-1", usageOf(7, 1, 0.25)), CODER);
  await until(() => of("run-usage").length === 1);
  const [usage] = of("run-usage");
  assert.equal(usage!.runId, runId);
  assert.equal(usage!.labels.workflow, "held");
  assert.equal(usage!.openReads, 0);
  assert.deepEqual(usage!.usage, { input: 7, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.25, complete: true });
  // A second Settlement of the same Submission changes nothing: no second event.
  binding.used!(KEY, admissionOf("sub-1"), settled("sub-1", usageOf(7, 1, 0.25)), CODER);
  await settle();
  assert.equal(of("run-usage").length, 1);
});

test("a read that opens and closes with no count on an ended run tells the open count each time (ADR-0087)", async () => {
  const { host, held, binding, runId, of } = await heldRun();
  held.finish();
  await waitFor(() => host.status(runId) === undefined);
  assert.equal(binding.openUsageRead!(KEY, "sub-9"), "opened");
  await until(() => of("run-usage").length === 1);
  assert.equal(of("run-usage")[0]!.openReads, 1);
  assert.equal(of("run-usage")[0]!.usage.complete, false);
  binding.closeUsageRead!(KEY, "sub-9");
  await until(() => of("run-usage").length === 2);
  assert.equal(of("run-usage")[1]!.openReads, 0);
  assert.equal(of("run-usage")[1]!.usage.complete, true);
});

test("a restore that marks a run lost tells run-ended with the blob's start and starter; a row with no blob has the row's start (ADR-0087)", async () => {
  let clock = 1_700_000_000_000;
  const first = await heldRun({
    now: () => clock,
    start: { dispatchedBy: { run: "starter-run", slot: "fan", effect: "effect-1", depth: 1 } },
  });
  clock += 1_000;
  await until(async () => (await first.store.load(first.runId))?.snapshot != null);
  await first.host.stop(first.runId);
  // No Workflow "held" is registered here: the run is lost.
  const t = tapped();
  const host = hostOf(first.store, t.tap);
  assert.deepEqual((await host.restore()).lost, [first.runId]);
  const ended = t.of("run-ended");
  assert.equal(ended.length, 1);
  assert.equal(ended[0]!.labels.status, "lost");
  assert.equal(ended[0]!.startedAt, 1_700_000_000_000);
  assert.equal(ended[0]!.starter, "run");
  assert.deepEqual(ended[0]!.dispatchedBy, { run: "starter-run", effect: "effect-1" });
  assert.equal(ended[0]!.openReads, 0);
  assert.equal(ended[0]!.incidents, 0);
  assert.equal(t.of("state-changed").length, 0);
});

test("the start of a run that a restore ended lost or drifted is for its span: the metrics count its end with no duration (ADR-0087)", () => {
  const metrics = createMetrics({ version: "v" });
  const count = countTap(metrics);
  for (const status of ["lost", "drifted"]) {
    count({
      type: "run-ended",
      runId: "r",
      at: 10_000,
      startedAt: 1_000,
      openReads: 0,
      labels: { workflow: "w", status },
    });
  }
  const text = metrics.text();
  assert.ok(text.includes('jr2_runs_ended_total{workflow="w",status="lost"} 1.0'));
  assert.ok(text.includes('jr2_runs_ended_total{workflow="w",status="drifted"} 1.0'));
  assert.ok(!/^jr2_run_duration_seconds_count\{/m.test(text), "no duration");
});

// --- Gates -------------------------------------------------------------------------------------

test("a Gate that a Caller answered closes once, with its start, its id, the answer's type and the Caller's via, never its name (ADR-0087)", async () => {
  const { tap, of } = tapped();
  let clock = 5_000_000;
  const host = hostOf(await mkStore(), tap, { now: () => clock });
  host.register(gated("review", "F-12"));
  const { runId } = await host.start("review");
  clock += 90_000;
  host.sendToGate(runId, "F-12", { type: "approve" }, { via: "jwt", name: "alice@example.com" });
  await waitFor(() => host.status(runId) === undefined);
  assert.deepEqual(of("gate-closed"), [
    {
      type: "gate-closed",
      runId,
      at: 5_090_000,
      startedAt: 5_000_000,
      gateId: "F-12",
      answer: { type: "approve", via: "jwt" },
      labels: { workflow: "review", gate: "F-12" },
    },
  ]);
  assert.equal(of("gate-answered").length, 1, "the metric keeps its rule");
  assert.ok(!JSON.stringify(of("gate-closed")).includes("alice"));
});

test("a Gate answered with no Caller, and a Gate that a cancel closed, close with no answer (ADR-0087)", async () => {
  const { tap, of } = tapped();
  const host = hostOf(await mkStore(), tap);
  host.register(gated("review", "go"));
  const a = await host.start("review");
  host.sendToGate(a.runId, "go", { type: "approve" });
  await waitFor(() => host.status(a.runId) === undefined);
  const b = await host.start("review");
  await host.cancel(b.runId);
  const closed = of("gate-closed");
  assert.deepEqual(
    closed.map((e) => [e.runId, e.gateId, e.answer]),
    [
      [a.runId, "go", undefined],
      [b.runId, "go", undefined],
    ],
  );
});

test("a Gate of a run that the host parks does not close; its restore keeps its time, and its answer closes it once (ADR-0087)", async () => {
  const { tap, of } = tapped();
  let clock = 1_000_000;
  const store = await mkStore();
  const host = hostOf(store, tap, { now: () => clock });
  host.register(gated("review", "go"));
  const { runId } = await host.start("review");
  await until(async () => (await store.load(runId))?.snapshot != null);
  await host.stop(runId);
  assert.equal(of("gate-closed").length, 0, "a park is not a close");

  const t = tapped();
  clock += 5_000;
  const next = hostOf(store, t.tap, { now: () => clock });
  next.register(gated("review", "go"));
  assert.deepEqual((await next.restore()).reattached, [runId]);
  next.sendToGate(runId, "go", { type: "approve" }, { via: "token", name: "ci" });
  await waitFor(() => next.status(runId) === undefined);
  const closed = t.of("gate-closed");
  assert.equal(closed.length, 1);
  assert.equal(closed[0]!.startedAt, 1_000_000);
  assert.deepEqual(closed[0]!.answer, { type: "approve", via: "token" });
});

// --- Effects -----------------------------------------------------------------------------------

test("effect-ended carries the Effect's id and its slot; an Effect with no intent row has no start (ADR-0087)", async () => {
  const { binding, of } = await heldRun();
  const intent: EffectRow = {
    state: "intent",
    kind: "http",
    slot: "notify",
    placement: "instance",
    idempotent: false,
    at: "2026-12-15T00:00:00.000Z",
  };
  binding.recordEffect!("fx-1", intent);
  binding.recordEffect!("fx-1", {
    state: "settled",
    kind: "http",
    slot: "notify",
    output: { outcome: "response" },
    at: "2026-12-15T00:00:02.000Z",
  });
  binding.recordEffect!("fx-2", { state: "aborted", kind: "command", slot: "build", at: "2026-12-15T00:00:03.000Z" });
  const ended = of("effect-ended");
  assert.deepEqual(
    ended.map((e) => [e.effectId, e.slot, e.startedAt, e.at, e.labels.outcome]),
    [
      ["fx-1", "notify", Date.parse("2026-12-15T00:00:00.000Z"), Date.parse("2026-12-15T00:00:02.000Z"), "response"],
      ["fx-2", "build", undefined, Date.parse("2026-12-15T00:00:03.000Z"), "aborted"],
    ],
  );
});

// --- Incidents ---------------------------------------------------------------------------------

test("incident carries its time, its Agent's label and its Workspace, live and after the end (ADR-0087)", async () => {
  const { host, held, binding, runId, of } = await heldRun();
  binding.recordAdmission!(KEY, admissionOf("sub-1"));
  binding.openTurns!.set(KEY, CODER);
  binding.openTurns!.delete(KEY);
  binding.incident!("k1", {
    kind: "runaway",
    at: "2026-12-15T00:00:00.000Z",
    agent: "coder",
    workspace: "ws-a",
    reroll: false,
  });
  // An Agent that no Turn gave a label to: its name is never told.
  binding.incident!("k2", { kind: "provider-error", at: "2026-12-15T00:00:01.000Z", agent: "someone", limit: true });
  held.finish();
  await waitFor(() => host.status(runId) === undefined);
  assert.equal(of("run-ended")[0]!.incidents, 2, "the count of the record at the end");
  binding.incident!("k3", { kind: "provider-error", at: "2026-12-15T00:00:02.000Z", agent: "coder", limit: false });
  await until(() => of("incident").length === 3);
  assert.deepEqual(
    of("incident").map((e) => [e.labels.kind, e.at, e.agent, e.workspace]),
    [
      ["runaway", Date.parse("2026-12-15T00:00:00.000Z"), "coder", "ws-a"],
      ["provider-error", Date.parse("2026-12-15T00:00:01.000Z"), undefined, undefined],
      ["provider-error", Date.parse("2026-12-15T00:00:02.000Z"), "coder", undefined],
    ],
  );
  assert.ok(!JSON.stringify(of("incident")).includes("someone"));
});

test("an Agent named by a run-time name gets the label that its Turn gave, never the name (ADR-0087)", async () => {
  const { binding, of } = await heldRun();
  binding.recordAdmission!("run/x", admissionOf("sub-1", "made-at-run-time-7"));
  binding.openTurns!.set("run/x", { agent: "other" });
  binding.incident!("k1", {
    kind: "runaway",
    at: "2026-12-15T00:00:00.000Z",
    agent: "made-at-run-time-7",
    reroll: true,
  });
  assert.equal(of("incident")[0]!.agent, "other");
});

// --- State changes -----------------------------------------------------------------------------

test("state-changed: the first state, then each change, with its time; a restore tells none and no second end (ADR-0087)", async () => {
  const { tap, of } = tapped();
  let clock = 2_000_000;
  const store = await mkStore();
  const host = hostOf(store, tap, { now: () => clock });
  host.register(gated("review", "go"));
  const { runId } = await host.start("review");
  await until(() => of("state-changed").length === 1);
  assert.deepEqual(of("state-changed")[0], {
    type: "state-changed",
    runId,
    at: 2_000_000,
    state: "waiting",
    labels: { workflow: "review" },
  });
  await until(async () => (await store.load(runId))?.snapshot != null);
  await host.stop(runId);

  const t = tapped();
  const next = hostOf(store, t.tap, { now: () => clock });
  next.register(gated("review", "go"));
  assert.deepEqual((await next.restore()).reattached, [runId]);
  await settle();
  assert.equal(t.of("state-changed").length, 0, "a restored state is not a change");
  assert.equal(t.of("run-ended").length, 0);
  clock += 10;
  next.sendToGate(runId, "go", { type: "approve" });
  await waitFor(() => next.status(runId) === undefined);
  assert.deepEqual(
    t.of("state-changed").map((e) => [e.at, e.state]),
    [[2_000_010, "done"]],
  );
  assert.equal(t.of("run-ended").length, 1);
});

test("state-changed of parallel regions and a child Machine: the new leaf paths, the child's by its src (ADR-0087)", async () => {
  const child = setup({}).createMachine({
    id: "inner",
    initial: "one",
    states: { one: { on: { next: "two" } }, two: {} },
  });
  const machine = jr2Setup({ events: [approveDef], actors: { inner: child } }).createMachine({
    id: "par",
    type: "parallel",
    states: {
      left: {
        initial: "a",
        states: {
          a: { invoke: { src: "gate", id: "go", input: { gate: "go", accepts: ["approve"] } }, on: { approve: "b" } },
          b: {},
        },
      },
      right: { initial: "x", states: { x: { invoke: { src: "inner", id: "item-from-a-payload" } } } },
    },
  });
  const store = await mkStore();
  const { tap, of } = tapped();
  const host = hostOf(store, tap);
  host.register({ name: "par", machine, provide: () => ({}) });
  const { runId } = await host.start("par");
  await until(() => of("state-changed").length === 1);
  const first = of("state-changed")[0]!.state;
  assert.equal(first, "left.a, right.x, inner/one");
  assert.ok(!first.includes("item-from-a-payload"), "a child's id is never in a path");
  await until(async () => (await store.load(runId))?.snapshot != null);
  await host.stop(runId);
  // A restore of the regions and the child Machine is no change.
  const t = tapped();
  const next = hostOf(store, t.tap);
  next.register({ name: "par", machine, provide: () => ({}) });
  assert.deepEqual((await next.restore()).reattached, [runId]);
  await settle();
  assert.equal(t.of("state-changed").length, 0);
  next.sendToGate(runId, "go", { type: "approve" });
  await until(() => t.of("state-changed").length === 1);
  assert.equal(t.of("state-changed")[0]!.state, "left.b");
});

test("stateChange: the leaves that are new, else every leaf; bound to 256 characters", () => {
  assert.equal(stateChange([], ["a.b", "c"]), "a.b, c");
  assert.equal(stateChange(["a.b", "c"], ["a.d", "c"]), "a.d");
  assert.equal(stateChange(["a.b", "c"], ["c"]), "c");
  assert.equal(stateChange([], ["x".repeat(300)]).length, 256);
  assert.equal(Array.from(stateChange([], ["é".repeat(300)])).length, 256);
});

// --- A standing run ----------------------------------------------------------------------------

const triageDoor = z.object({ sha: z.string() });
const triage = jr2Setup({ types: {} as { context: { body: unknown } } }).createMachine({
  id: "triage",
  input: triageDoor,
  context: ({ input }) => ({ body: input }),
  initial: "waiting",
  states: { waiting: {} },
});
const alerts = () =>
  pool(dispatch("triage", { input: triageDoor, wait: true }), {
    id: "alerts",
    standing: true,
    source: source({
      item: z.object({ sha: z.string() }),
      hooks: { gitlab: { "pipeline.failed": ({ payload }) => carry({ sha: payload.object_attributes.sha }) } },
    }),
    itemId: (a: { sha: string }) => `alert-${a.sha}`,
    cap: 1,
    itemInput: (a: { sha: string }) => ({ sha: a.sha }),
  });

test("each fact of a standing run carries `standing`, also after a restore; its worker's do not (ADR-0087)", async () => {
  const { tap, events } = tapped();
  const store = await mkStore();
  const host = hostOf(store, tap);
  host.register({ name: "alerts", machine: alerts(), provide: () => ({}) });
  host.register({ name: "triage", machine: triage, provide: () => ({}) });
  await host.keepStanding("boot");
  await host.deliverHook({
    hook: "gl",
    kind: "gitlab",
    key: "pipeline.failed",
    delivery: "d-1",
    payload: { object_attributes: { sha: "s1", status: "failed" } },
    caller: { via: "hook", name: "gl" },
    may: () => true,
  });
  await waitFor(() => host.list().some((s) => s.workflow === "triage"));
  const standingRun = host.list().find((s) => s.workflow === "alerts")!.runId;
  const worker = host.list().find((s) => s.workflow === "triage")!.runId;
  // The worker's end names the standing run and its dispatch Effect: the link of its root.
  await host.cancel(worker);
  await settle();
  const ofRun = (runId: string) => events.filter((e) => "runId" in e && e.runId === runId && "labels" in e);
  const [workerEnd] = ofRun(worker).filter((e) => e.type === "run-ended") as Array<
    Extract<TapEvent, { type: "run-ended" }>
  >;
  assert.equal(workerEnd?.starter, "run");
  assert.equal(workerEnd?.dispatchedBy?.run, standingRun);
  assert.equal(workerEnd?.dispatchedBy?.key, "alert-s1");
  assert.equal(typeof workerEnd?.dispatchedBy?.effect, "string");
  const standingFacts = ofRun(standingRun).filter((e) => e.type !== "run-restored" && e.type !== "save-failed");
  assert.ok(standingFacts.length > 0);
  assert.ok(
    standingFacts.every((e) => (e as { standing?: true }).standing === true),
    JSON.stringify(standingFacts.map((e) => e.type)),
  );
  assert.ok(
    standingFacts.some((e) => e.type === "effect-ended"),
    "the dispatch Effect of the worker ended",
  );
  assert.ok(ofRun(worker).every((e) => !("standing" in e)));

  await host.stop(standingRun);
  const t = tapped();
  const next = hostOf(store, t.tap);
  next.register({ name: "alerts", machine: alerts(), provide: () => ({}) });
  next.register({ name: "triage", machine: triage, provide: () => ({}) });
  await next.restore();
  await next.cancel(standingRun);
  const after = t.events.filter(
    (e) => "runId" in e && e.runId === standingRun && "labels" in e && e.type !== "run-restored",
  );
  assert.ok(after.some((e) => e.type === "run-ended"));
  assert.ok(after.every((e) => (e as { standing?: true }).standing === true));
});
