// pool(worker, spec) — ADR-0017. Driven through a REAL RunHost so spawn-under-cap, completion
// collection, the wake gate, the poll timer, and the three-valued terminal triage (drained /
// deadlocked / waiting) are exercised the way a run experiences them.

import { test } from "node:test";
import assert from "node:assert/strict";
import { assign, fromPromise, setup } from "xstate";
import { z } from "zod";
import { defineEvent } from "../../src/turns/define-event.ts";
import { fail } from "../../src/turns/fail.ts";
import { pool, source, type PoolNextInput } from "../../src/authoring/pool.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { vocabularyOf } from "../../src/turns/vocabulary.ts";
import { RunHost } from "../../src/runs/run-host.ts";
import type { Tap } from "../../src/turns/tap.ts";
import { mkStore, waitFor } from "../_fixtures.ts";
import { telemetry } from "../_telemetry.ts";

type Item = { id: string; label: string };

const finish = defineEvent({ name: "finish", input: z.object({}) });
const workReady = defineEvent({ name: "work_ready", audience: "external", input: z.object({}) });

/** A worker that parks on a per-item gate until an external `finish` settles it. */
const gatedWorker = jr2Setup({
  types: {} as {
    context: { item: Item };
    input: { item: Item };
    output: { label: string };
  },
  events: [finish],
}).createMachine({
  id: "workerBody",
  context: ({ input }) => ({ item: input.item }),
  initial: "working",
  states: {
    working: {
      invoke: { src: "gate", input: ({ context }) => ({ gate: context.item.id }) },
      on: { finish: "done" },
    },
    done: { type: "final" },
  },
  output: ({ context }) => ({ label: context.item.label }),
});

/** An in-memory ready-set: hand out `ready` items not already active; report `open` stragglers. */
function memorySource(items: Item[], opts: { open?: () => number } = {}) {
  const claims: string[][] = [];
  const src = source<Item>({
    next: fromPromise(async ({ input }: { input: PoolNextInput }) => {
      claims.push([...input.active]);
      const item = items.find((i) => !input.active.includes(i.id)) ?? null;
      if (item) items.splice(items.indexOf(item), 1);
      const open = opts.open?.() ?? 0;
      return { item, open };
    }),
    wake: workReady,
    pollEvery: 5,
  });
  return { src, claims };
}

async function mkPool(items: Item[], opts: { cap?: number; open?: () => number; tap?: Tap } = {}) {
  const { src, claims } = memorySource(items, opts);
  const machine = pool(gatedWorker, {
    id: "run",
    source: src,
    itemId: (i) => i.id,
    cap: opts.cap ?? 2,
    itemInput: (i) => ({ item: i }),
    onDrained: "final",
  });
  const host = new RunHost({ store: await mkStore(), ...(opts.tap ? { tap: opts.tap } : {}) });
  host.register({ name: "run", machine, provide: () => ({}) });
  const { runId } = await host.start("run");
  return { host, runId, claims };
}

test("spawns one worker per item under the cap; completions free slots; drained is final", async () => {
  const { host, runId } = await mkPool([
    { id: "F-1", label: "one" },
    { id: "F-2", label: "two" },
    { id: "F-3", label: "three" },
  ]);

  // Cap 2: F-1 and F-2 spawned (each parked on its own gate), F-3 waits for a slot.
  await waitFor(() => host.gates(runId).filter((g) => g.gate.startsWith("F-")).length === 2);
  assert.deepEqual(
    host
      .gates(runId)
      .map((g) => g.gate)
      .filter((g) => g.startsWith("F-"))
      .sort(),
    ["F-1", "F-2"],
  );
  assert.equal(JSON.stringify(host.status(runId)?.value), '"saturated"');

  // Settle F-1 → its slot frees → F-3 claims it.
  host.sendToGate(runId, "F-1", { type: "finish" });
  await waitFor(() => host.gates(runId).some((g) => g.gate === "F-3"));

  // Settle the rest → the source drains → the run reaches final with collected outputs.
  host.sendToGate(runId, "F-2", { type: "finish" });
  host.sendToGate(runId, "F-3", { type: "finish" });
  await waitFor(() => host.status(runId) === undefined);
  const final = await host.read(runId);
  assert.equal(final?.status, "done");
  const output = (final?.context as { status?: string; items?: Record<string, { label: string }> }) ?? {};
  // Root output reads outcome-from-context; the persisted terminal context carries both.
  assert.equal(output.status, "drained");
  assert.deepEqual(output.items, { "F-1": { label: "one" }, "F-2": { label: "two" }, "F-3": { label: "three" } });
});

test("waiting: nothing ready + workers parked keeps the run open; wake re-queries early", async () => {
  const items = [{ id: "F-1", label: "one" }];
  const { host, runId, claims } = await mkPool(items, { cap: 2 });

  await waitFor(() => host.gates(runId).some((g) => g.gate === "F-1"));
  // One worker parked, source empty → the pool parks (healthy waiting, jr exit 3): run stays open.
  await waitFor(() => JSON.stringify(host.status(runId)?.value) === '"parked"');
  assert.ok(host.status(runId), "waiting is an OPEN run, not a terminal state");

  // The wake gate is a standing surface; pushing work_ready re-queries immediately.
  const before = claims.length;
  items.push({ id: "F-2", label: "two" });
  host.sendToGate(runId, "source", { type: "work_ready" });
  await waitFor(() => host.gates(runId).some((g) => g.gate === "F-2"));
  assert.ok(claims.length > before, "wake caused a re-query");

  host.sendToGate(runId, "F-1", { type: "finish" });
  host.sendToGate(runId, "F-2", { type: "finish" });
  await waitFor(() => host.status(runId) === undefined);
});

test("deadlocked: idle with open-but-never-ready items is final and DISTINCT from drained", async () => {
  const seen = telemetry();
  const { host, runId } = await mkPool([], { open: () => 3, tap: seen.tap });
  await waitFor(() => host.status(runId) === undefined);
  const final = await host.read(runId);
  assert.equal(final?.status, "done");
  assert.equal((final?.context as { status?: string }).status, "deadlocked");
  assert.deepEqual(seen.series("jr2_pools_ended"), { "workflow=run,status=deadlocked": 1 });
  assert.deepEqual(seen.series("jr2_reads_ended"), {}, "the next of a pull Source is not counted");
});

test("the poll timer re-queries a mutating set with no push at all", async () => {
  // One worker parks (so the pool WAITS instead of draining), then a new item appears with no
  // wake pushed — only the pollEvery cadence can find it.
  const items = [{ id: "F-1", label: "one" }];
  const { host, runId } = await mkPool(items, { cap: 2 });
  await waitFor(() => JSON.stringify(host.status(runId)?.value) === '"parked"');

  items.push({ id: "F-2", label: "two" });
  await waitFor(() => host.gates(runId).some((g) => g.gate === "F-2"));

  host.sendToGate(runId, "F-1", { type: "finish" });
  host.sendToGate(runId, "F-2", { type: "finish" });
  await waitFor(() => host.status(runId) === undefined);
});

test("the pool machine's vocabulary is its OWN wake def; the worker keeps its own (ADR-0049)", async () => {
  const { src } = memorySource([]);
  const machine = pool(gatedWorker, { source: src, itemId: (i) => i.id });
  assert.deepEqual([...vocabularyOf(machine)!.keys()], ["work_ready"]);
  // The worker's `finish` never migrates up: the worker's gate resolves against the worker.
  assert.deepEqual([...vocabularyOf(gatedWorker)!.keys()], ["finish"]);
});

test("a wake def sharing a worker event's NAME is no collision — the scopes are separate", async () => {
  // Same name, different payload, one run: legal since the sets never merge (ADR-0011/0049).
  const clash = defineEvent({ name: "finish", audience: "external", input: z.object({ why: z.string() }) });
  const src = source<Item>({ next: fromPromise<Item | null, PoolNextInput>(async () => null), wake: clash });
  const machine = pool(gatedWorker, { source: src, itemId: (i) => i.id });
  assert.equal(vocabularyOf(machine)!.get("finish"), clash);
  assert.notEqual(vocabularyOf(gatedWorker)!.get("finish"), clash);
});

test("a plain-setup worker with no vocabulary still pools (wake def only)", () => {
  const bare = setup({}).createMachine({ id: "w", initial: "done", states: { done: { type: "final" } } });
  const { src } = memorySource([]);
  const machine = pool(bare, { source: src, itemId: (i) => i.id });
  assert.deepEqual([...vocabularyOf(machine)!.keys()], ["work_ready"]);
});

/** A worker that fails at once when its item's label is `fail`, throws a plain error when it is
 * `throw`, and is done otherwise. It waits a little first, so the Pool claims every item before a
 * worker settles. */
const choosyWorker = setup({
  types: {} as { context: { item: Item }; input: { item: Item } },
  actors: {
    fail: fail(),
    boom: fromPromise(async () => {
      throw new Error("a bug");
    }),
  },
}).createMachine({
  id: "choosy",
  context: ({ input }) => ({ item: input.item }),
  initial: "deciding",
  states: {
    deciding: {
      always: [
        { guard: ({ context }) => context.item.label === "fail", target: "waiting" },
        { guard: ({ context }) => context.item.label === "throw", target: "throwing" },
        { target: "working" },
      ],
    },
    waiting: { after: { 1: "failing" } },
    working: { after: { 5: "done" } },
    failing: { invoke: { src: "fail", input: ({ context }) => ({ reason: `no ${context.item.id}` }) } },
    throwing: { invoke: { src: "boom" } },
    done: { type: "final" },
  },
  output: ({ context }) => ({ label: context.item.label }),
});

async function runChoosy(items: Item[], failures?: "fail" | "report", open?: () => number, tap?: Tap) {
  const { src } = memorySource(items, open ? { open } : {});
  const machine = pool(choosyWorker, {
    id: "run",
    source: src,
    itemId: (i) => i.id,
    cap: 2,
    itemInput: (i) => ({ item: i }),
    ...(failures ? { failures } : {}),
  });
  const host = new RunHost({ store: await mkStore(), ...(tap ? { tap } : {}) });
  host.register({ name: "run", machine, provide: () => ({}) });
  const { runId } = await host.start("run");
  await waitFor(() => host.status(runId) === undefined);
  return host.read(runId);
}

test("a worker's Failure is caught, and the Pool goes on; drained with failures, it fails the run by default (ADR-0017, ADR-0073)", async () => {
  for (const failures of [undefined, "fail"] as const) {
    const final = await runChoosy(
      [
        { id: "F-1", label: "fail" },
        { id: "F-2", label: "two" },
        { id: "F-3", label: "three" },
      ],
      failures,
    );
    assert.equal(final?.status, "failed", String(failures));
    assert.equal(final?.fault, undefined, "a Failure is not a fault");
    // The sibling workers went on to their end: one failed item stops no other.
    assert.deepEqual(final?.output, {
      reason: "1 of 3 items failed",
      detail: {
        status: "drained",
        items: { "F-2": { label: "two" }, "F-3": { label: "three" } },
        failures: { "F-1": { reason: "no F-1" } },
      },
    });
  }
});

test('`failures: "report"`: a drained Pool with failures ends `done`, with the failures in its output (ADR-0017)', async () => {
  const final = await runChoosy(
    [
      { id: "F-1", label: "fail" },
      { id: "F-2", label: "two" },
    ],
    "report",
  );
  assert.equal(final?.status, "done");
  const ctx = final?.context as { status?: string; items?: unknown; failures?: unknown };
  assert.equal(ctx.status, "drained");
  assert.deepEqual(ctx.items, { "F-2": { label: "two" } });
  assert.deepEqual(ctx.failures, { "F-1": { reason: "no F-1" } });
});

test('a deadlocked Pool with failures fails the run by default, and ends `done` with `failures: "report"` (ADR-0017, ADR-0073)', async () => {
  // A Source over a tracker that keeps an item open that never becomes ready, as the dependent of a
  // failed ticket does: when the workers settle, `next` gives `{ item: null, open: 1 }`.
  const items = (): Item[] => [
    { id: "F-1", label: "fail" },
    { id: "F-2", label: "two" },
  ];
  for (const failures of [undefined, "fail"] as const) {
    const seen = telemetry();
    const final = await runChoosy(items(), failures, () => 1, seen.tap);
    assert.equal(final?.status, "failed", String(failures));
    assert.deepEqual(seen.series("jr2_pools_ended"), { "workflow=run,status=deadlocked": 1 });
    assert.equal(final?.fault, undefined, "a Failure is not a fault");
    assert.deepEqual(final?.output, {
      reason: "1 of 2 items failed",
      detail: {
        status: "deadlocked",
        items: { "F-2": { label: "two" } },
        failures: { "F-1": { reason: "no F-1" } },
      },
    });
  }
  const reported = await runChoosy(items(), "report", () => 1);
  assert.equal(reported?.status, "done");
  const ctx = reported?.context as { status?: string; failures?: unknown };
  assert.equal(ctx.status, "deadlocked");
  assert.deepEqual(ctx.failures, { "F-1": { reason: "no F-1" } });
});

test("a drained Pool with no failures ends `done` in either mode (ADR-0017)", async () => {
  for (const failures of ["fail", "report"] as const) {
    const final = await runChoosy([{ id: "F-2", label: "two" }], failures);
    assert.equal(final?.status, "done", failures);
  }
});

test("a worker's defect is not caught: it ends the Pool run error (ADR-0073)", async () => {
  const final = await runChoosy([{ id: "F-1", label: "throw" }]);
  assert.equal(final?.status, "error");
  assert.match(final?.fault ?? "", /a bug/);
});

test('the walk lists the Pool\'s `failing` state by default, and no such state with `failures: "report"` (ADR-0017, ADR-0073)', async () => {
  const { partsOf } = await import("../../src/authoring/parts.ts");
  const { src } = memorySource([]);
  const spec = { id: "run", source: src, itemId: (i: Item) => i.id, itemInput: (i: Item) => ({ item: i }) };
  assert.deepEqual(
    partsOf([pool(choosyWorker, spec)]).failures.filter((f) => f.machine === "run"),
    [{ machine: "run", path: [], slot: "fail", state: "run.failing" }],
  );
  assert.deepEqual(
    partsOf([pool(choosyWorker, { ...spec, failures: "report" })]).failures.filter((f) => f.machine === "run"),
    [],
  );
});

// ADR-0033: a wrapper's door under a parent.
const doorPool = (seen: unknown[]) =>
  pool(gatedWorker, {
    id: "doored",
    input: z.object({ workers: z.number(), note: z.string().default("kept") }),
    cap: ({ input }) => input.workers,
    source: source<Item, { workers: number; note: string }>({
      next: fromPromise(async ({ input }: { input: PoolNextInput<{ workers: number; note: string }> }) => {
        seen.push(input.input);
        return { item: null as Item | null, open: 0 };
      }),
    }),
    itemId: (item: Item) => item.id,
    itemInput: (item: Item) => ({ item }),
    onDrained: "final",
  });

const poolParent = (machine: ReturnType<typeof doorPool>, passed: unknown) =>
  setup({
    types: {} as { context: { why?: string } },
    actors: { work: machine },
  }).createMachine({
    id: "pool-parent",
    context: {},
    initial: "running",
    states: {
      running: {
        invoke: {
          src: "work",
          input: () => passed as never,
          onDone: "done",
          onError: { target: "caught", actions: assign({ why: ({ event }) => (event.error as Error).message }) },
        },
      },
      caught: { type: "final" },
      done: { type: "final" },
    },
    output: ({ context }) => ({ why: context.why }),
  });

const runParent = async (machine: ReturnType<typeof poolParent>) => {
  const host = new RunHost({ store: await mkStore() });
  host.register({ name: "parent", machine, provide: () => ({}) });
  const { runId } = await host.start("parent", {});
  await waitFor(() => host.status(runId) === undefined);
  const final = await host.read(runId);
  assert.equal(final?.status, "done");
  return (final?.context ?? {}) as { why?: string };
};

test("a parent that passes less than a pool()'s door requires fails the invoke, its onError takes it, and no Source is asked (ADR-0033)", async () => {
  const seen: unknown[] = [];
  const { why } = await runParent(poolParent(doorPool(seen), { nope: 1 }));
  assert.match(why ?? "", /^pool input invalid, before any worker: /);
  assert.match(why ?? "", /workers/);
  assert.deepEqual(seen, []);
});

test("a pool()'s door under a parent gives the Source the parsed value, and the handles and instanceId ride beside it (ADR-0033)", async () => {
  const seen: unknown[] = [];
  const passed = { workers: 2, stray: 1, instanceId: "i", workspace: { repos: {} } };
  const { why } = await runParent(poolParent(doorPool(seen), passed));
  assert.equal(why, undefined);
  assert.deepEqual(seen[0], { workers: 2, note: "kept", instanceId: "i", workspace: { repos: {} } });
});

test("a root pool()'s input is RunHost's: the pool does not parse a door twice", async () => {
  const seen: unknown[] = [];
  const host = new RunHost({ store: await mkStore() });
  host.register({ name: "root", machine: doorPool(seen), provide: () => ({}) });
  const { runId } = await host.start("root", { workers: 1 });
  await waitFor(() => host.status(runId) === undefined);
  assert.equal((seen[0] as { note: string }).note, "kept");
});
