// The reads of a look and of a Source with a Query, and `relook()` (ADR-0011, ADR-0017, ADR-0090). The Machine, the run host,
// the store, the service of the functions and its bounds, and the port of the Function objects are the real ones. The pods
// are the small ones of `_function-pod.ts`, and no function here makes a call: test/function/query-and-effector.test.ts has
// a look and a Source with the real pod program and the real Effector.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { fromCallback, fromPromise, type AnyStateMachine } from "xstate";
import { z } from "zod";
import { gate, relook, type GateOutcome } from "../../src/authoring/gate.ts";
import { pool, source } from "../../src/authoring/pool.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import type { EffectRow } from "../../src/effects/effect.ts";
import { http } from "../../src/effects/http-effect.ts";
import { returnedOf } from "../../src/effects/outcome.ts";
import { query } from "../../src/effects/query-effect.ts";
import { queryBounds } from "../../src/effects/query-bounds.ts";
import { RunHost } from "../../src/runs/run-host.ts";
import { defineEvent } from "../../src/turns/define-event.ts";
import { FakeEffector } from "../_effector.ts";
import { mkStore, waitFor } from "../_fixtures.ts";
import { functionRig } from "../_function-host.ts";
import type { PodFunction } from "../_function-pod.ts";

const go = defineEvent({ name: "go", input: z.object({}) });
const never = async (): Promise<never> => assert.fail("the Orchestrator calls no function");
const runs = http({ method: "GET", url: "https://api.example.com/runs", idempotent: true });
const fact = () => query(never, { output: z.string(), uses: { runs } });
const effector = () => ({
  placement: "instance" as const,
  service: "s",
  transport: new FakeEffector().transport,
});
const all = () => true;

type LookOptions = { every?: `${number}s` | `${number}h`; look?: "none"; outcomes?: GateOutcome<unknown>[] };

/** A Machine whose Gate looks with `read`, until the fact is "yes". A comment on the forge makes it look again. */
function looking(read: object, { every = "1h", look, outcomes }: LookOptions = {}): AnyStateMachine {
  const review = gate({
    delivers: [go],
    hooks: { gitlab: { "note.MergeRequest": () => relook() } } as never,
    look:
      look ??
      ({
        read,
        every,
        input: () => undefined,
        until: (out: unknown) =>
          (typeof out === "string" ? out : returnedOf(out as never)) === "yes" ? { type: "go" } : undefined,
      } as never),
    reply: (outcome) => {
      outcomes?.push(outcome);
      return outcome.state;
    },
  });
  return jr2Setup({ events: [go], actors: { review } }).createMachine({
    id: "w",
    initial: "open",
    states: {
      open: { invoke: { src: "review", id: "review" }, on: { go: "done" } },
      done: {},
    },
  } as never) as unknown as AnyStateMachine;
}

const comment = (host: RunHost, delivery: string) =>
  host.deliverHook({
    hook: "gl",
    kind: "gitlab",
    key: "note.MergeRequest",
    delivery,
    payload: {},
    caller: { via: "hook", name: "gl" },
    may: all,
    person: true,
  });
const lookOf = (host: RunHost) => host.gateInbox(all)[0]?.look;

test("relook() makes the look read again now, and each one that comes during a read makes one read more after it, not one each", async () => {
  let answer = "no";
  let reads = 0;
  const holds: Array<() => void> = [];
  const read = fromPromise(async () => {
    reads++;
    const seen = answer;
    await new Promise<void>((resolve) => holds.push(resolve));
    return seen;
  });
  const outcomes: GateOutcome<unknown>[] = [];
  const host = new RunHost({ store: await mkStore() });
  host.register({ name: "w", machine: looking(read, { outcomes }), provide: () => ({}) });
  const { runId } = await host.start("w");
  await waitFor(() => holds.length === 1);
  assert.deepEqual(lookOf(host), { failed: 0 }, "no read ended yet");
  holds.shift()!();
  await waitFor(() => lookOf(host)?.last !== undefined);
  assert.equal(reads, 1, "`every` is one hour");

  const fan = await comment(host, "d1");
  assert.deepEqual(fan.relooked, [{ run: runId, workflow: "w", gate: "review" }]);
  assert.deepEqual([fan.delivered, fan.refused, fan.ignored], [[], [], 0]);
  assert.deepEqual([fan.replies![0]!.text, outcomes], ["relooked", [{ state: "relooked", run: runId }]]);
  await waitFor(() => holds.length === 1);
  // This read did not see the change that comes now.
  answer = "yes";
  await comment(host, "d2");
  await comment(host, "d3");
  assert.equal(reads, 2, "no read beside the one that runs");
  holds.shift()!();
  await waitFor(() => holds.length === 1);
  assert.equal(host.status(runId)!.value, "open");
  assert.equal(lookOf(host)!.last!.cause, "relook");
  holds.shift()!();
  await waitFor(() => host.status(runId)?.value === "done");
  assert.equal(reads, 3);
  await host.close();
});

test("relook() is refused with its reason at a Gate with no look, and at one whose look gave its event", async () => {
  const none = new RunHost({ store: await mkStore() });
  none.register({ name: "w", machine: looking({}, { look: "none" }), provide: () => ({}) });
  const { runId } = await none.start("w");
  const fan = await comment(none, "d1");
  const reason = "its handler gave relook(), and this Gate has no look that can read again";
  assert.deepEqual(fan.refused, [{ run: runId, gate: "review", reason }]);
  assert.equal("relooked" in fan, false);
  assert.equal(lookOf(none), undefined);
  await none.close();

  // The Gate stays open after its event: a second read would give the same event again.
  let reads = 0;
  const machine = looking(fromPromise(async () => (reads++, "yes")));
  const stays = jr2Setup({ events: [go], actors: machine.implementations.actors as never }).createMachine({
    id: "w",
    context: { took: 0 },
    initial: "open",
    states: { open: { invoke: { src: "review", id: "review" }, on: { go: { actions: () => {} } } } },
  } as never) as unknown as AnyStateMachine;
  const host = new RunHost({ store: await mkStore() });
  host.register({ name: "w", machine: stays, provide: () => ({}) });
  await host.start("w");
  await waitFor(() => lookOf(host)?.last !== undefined);
  assert.match((await comment(host, "d1")).refused[0]!.reason, /^the run took the event of the look, /);
  assert.equal(reads, 1);
  await host.close();
});

test("a look with a Query gets its value; a failed read shows in the inbox with its reason on one line and the count, and `until` gets its output", async (t) => {
  t.mock.method(console, "error", () => {});
  let n = 0;
  const fn = async (): Promise<string> => {
    if (++n < 3) throw new Error(`the tracker\n\u001b[2Jis down ${n}`);
    return n === 3 ? "no" : "yes";
  };
  const rig = await functionRig(t, looking(fact(), { every: "0.05s" }), () => ({ fn }), undefined, { effector });
  const { host, start } = rig.boot();
  const runId = await start();
  const seen: NonNullable<ReturnType<typeof lookOf>>[] = [];
  await waitFor(() => {
    const look = lookOf(host);
    if (look?.last && look.last.at !== seen.at(-1)?.last!.at) seen.push(look);
    return host.status(runId)?.value === "done";
  }, 5000);
  const failed = seen.filter((l) => l.last!.outcome === "failed");
  assert.deepEqual(failed.at(-1), {
    last: { at: failed.at(-1)!.last!.at, cause: "timer", outcome: "failed", reason: "the tracker [2Jis down 2" },
    failed: 2,
  });
  const passed = seen.find((l) => l.last!.outcome === "passed")!;
  assert.deepEqual([passed.failed, "reason" in passed.last!], [0, false]);
  assert.deepEqual(
    host.status(runId)!.functions!.map((f) => [f.slot, f.child, f.outcome]),
    ["threw", "threw", "returned", "returned"].map((outcome) => ["look", "review", outcome]),
  );
});

test("relook() during a read that is in a query pod starts no second pod beside it", async (t) => {
  let live = 0;
  let most = 0;
  const holds: Array<(value: string) => void> = [];
  const fn = async (): Promise<string> => {
    most = Math.max(most, ++live);
    const value = await new Promise<string>((resolve) => holds.push(resolve));
    live--;
    return value;
  };
  const rig = await functionRig(t, looking(fact()), () => ({ fn }), undefined, { effector });
  const { host, start } = rig.boot();
  const runId = await start();
  await waitFor(() => holds.length === 1);
  for (const id of ["d1", "d2", "d3"]) assert.equal((await comment(host, id)).relooked!.length, 1);
  assert.equal(rig.written().length, 1);
  holds.shift()!("no");
  await waitFor(() => holds.length === 1);
  holds.shift()!("yes");
  await waitFor(() => host.status(runId)?.value === "done");
  assert.deepEqual([rig.written().length, most], [2, 1]);
});

test("a restart in a read: the look ends the Query that the ended Orchestrator left, deletes its pod, and reads anew", async (t) => {
  const fn = (_f: PodFunction, n: number) => (n === 1 ? new Promise<never>(() => {}) : Promise.resolve("yes"));
  const rig = await functionRig(t, looking(fact()), (n) => ({ fn: (f) => fn(f, n) }), undefined, { effector });
  const first = rig.boot();
  const runId = await first.start();
  await waitFor(() => first.feed.some((e) => e.kind === "effect" && e.stage === "started"));
  first.functions.stop();
  await first.host.stop(runId);

  const { host } = rig.boot();
  await host.restore();
  await waitFor(() => host.status(runId)?.value === "done");
  assert.deepEqual(
    host.status(runId)!.functions!.map((f) => f.outcome),
    ["aborted", "returned"],
  );
  await waitFor(() => rig.kube.object("functions", rig.written()[0]!) === undefined);
  assert.equal(rig.written().length, 2);
});

test("a look that reads for a long time keeps the rows of its newest 20 reads, and the status of a run has the newest 50 that ended and each one that runs", async (t) => {
  let n = 0;
  const fn = async (): Promise<string> => (++n <= 30 ? "no" : new Promise<never>(() => {}));
  const rig = await functionRig(t, looking(fact(), { every: "0.001s" }), () => ({ fn }), undefined, { effector });
  const { host, start } = rig.boot();
  const runId = await start();
  await waitFor(() => n === 31, 20_000);
  const { functions, functionsDropped } = host.status(runId)!;
  assert.deepEqual([functions!.length, functions!.at(-1)!.outcome, functionsDropped], [21, "running", undefined]);
  await host.stop(runId);
  const { effects } = (await rig.store.load(runId))!.snapshot as { effects: Record<string, EffectRow> };
  assert.equal(Object.keys(effects).length, 21);

  // A state in a loop keeps each row (ADR-0067), and the status bounds the list.
  let passes = 0;
  const loop = jr2Setup({ events: [], actors: { count: fact(), hangs: fact() } }).createMachine({
    id: "w",
    invoke: { src: "hangs" },
    initial: "a",
    states: {
      a: { invoke: { src: "count", onDone: [{ guard: () => ++passes >= 53, target: "end" }, { target: "b" }] } },
      b: { always: "a" },
      end: {},
    },
  } as never) as unknown as AnyStateMachine;
  let calls = 0;
  const hangs = async (): Promise<string> => (++calls === 1 ? new Promise<never>(() => {}) : "x");
  const other = await functionRig(t, loop, () => ({ fn: hangs }), undefined, { effector });
  const booted = other.boot();
  const id = await booted.start();
  await waitFor(() => booted.host.status(id)?.value === "end" || calls > 60, 20_000);
  const status = booted.host.status(id)!;
  assert.deepEqual([status.functions!.length, status.functionsDropped], [51, 3]);
  assert.equal(status.functions!.filter((f) => f.outcome === "running").length, 1, "the oldest one runs, and stays");
});

test("200 looks that read again and again under the two bounds of the Instance: never more pods than the bound, each read that waits says why, and no read is lost", async (t) => {
  const LOOKS = 200;
  const MOST = 16;
  const STARTS = 100;
  let live = 0;
  let most = 0;
  const reads = new Map<string, number>();
  const fn = async (f: PodFunction): Promise<string> => {
    most = Math.max(most, ++live);
    const { of } = JSON.parse(f.input) as { of: string };
    reads.set(of, (reads.get(of) ?? 0) + 1);
    await new Promise((resolve) => setTimeout(resolve, 2));
    live--;
    return "not yet";
  };
  const read = query(never, { input: z.object({ of: z.string() }), output: z.string(), uses: { runs } });
  const review = gate({
    meta: z.object({ of: z.string() }),
    delivers: [go],
    look: {
      read: read as never,
      every: "1s",
      input: ((meta: { of: string }) => ({ of: meta.of })) as never,
      until: () => undefined,
    },
  });
  const names = Array.from({ length: LOOKS }, (_, n) => `g${n}`);
  const machine = jr2Setup({ events: [go], actors: { review } }).createMachine({
    id: "w",
    type: "parallel",
    states: Object.fromEntries(
      names.map((of) => [
        of,
        {
          initial: "open",
          states: {
            open: { invoke: { src: "review", id: of, input: { meta: { of } } }, on: { go: { target: "done" } } },
            done: {},
          },
        },
      ]),
    ),
  } as never) as unknown as AnyStateMachine;
  const rig = await functionRig(t, machine, () => ({ fn }), undefined, { effector });
  rig.limits.maxQueryPods = MOST;
  rig.limits.queryPodStartsPerSecond = STARTS;
  const { host, start, functions } = rig.boot();
  const runId = await start();
  let objects = 0;
  let waited = 0;
  await waitFor(() => {
    const serving = functions.runner.pods.counts().filter((c) => c.state === "serving");
    objects = Math.max(objects, ...serving.map((c) => c.count));
    waited = Math.max(waited, host.gateInbox(all).filter((g) => g.look?.waits !== undefined).length);
    return [...reads.values()].filter((n) => n >= 2).length === LOOKS;
  }, 60_000);
  assert.ok(most <= MOST && objects <= MOST, `${most} functions and ${objects} pods at one time`);
  assert.ok(waited > LOOKS / 2, `${waited} Gates said that their look waits`);
  assert.equal(reads.size, LOOKS);
  await host.stop(runId);
});

test("with the default bounds, the first read of each of 200 looks starts within 100 seconds, in the order of the asks", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  const bounds = queryBounds(
    () => ({ maxQueryPods: 16, queryPodStartsPerSecond: 2 }),
    () => now,
  );
  const { signal } = new AbortController();
  const order: number[] = [];
  for (let n = 0; n < 200; n++) {
    // A read of 1.5 seconds.
    void bounds.take({ signal, waits: () => {} }).then((free) => {
      order.push(n);
      setTimeout(free, 1500);
    });
  }
  for (; now < 100_000 && order.length < 200; now += 100) {
    t.mock.timers.tick(100);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(order.length <= 2 * (Math.floor(now / 1000) + 2), `${order.length} starts at ${now} ms`);
  }
  assert.deepEqual(
    order,
    Array.from({ length: 200 }, (_, n) => n),
  );
});

// --- A Gate that closes in a read ----------------------------------------------------------------------------

/** Two Gates, `a` and `b`, that look with one Query each. `after`: one timer closes the two in one transition. With a
 * timer for each, the read that waits could take the free place between the two, and that is correct: its Gate is open. */
function twoGates(after?: number): AnyStateMachine {
  const read = query(never, { input: z.object({ of: z.string() }), output: z.string(), uses: { runs } });
  const events = ["a", "b"].map((of) => defineEvent({ name: `go_${of}`, input: z.object({}) }));
  const slots = ["a", "b"].map((of, n) => [
    `review_${of}`,
    gate({
      meta: z.object({ of: z.string() }),
      delivers: [events[n]!],
      hooks: {
        gitlab: {
          "note.MergeRequest": ({ payload }: { payload: { of?: string } }) =>
            payload.of === of ? { type: `go_${of}` } : undefined,
        },
      } as never,
      look: { read, every: "1h", input: (meta: { of: string }) => ({ of: meta.of }), until: () => undefined } as never,
    }),
  ]);
  return jr2Setup({ events, actors: Object.fromEntries(slots) }).createMachine({
    id: "w",
    type: "parallel",
    ...(after !== undefined ? { after: { [after]: [{ target: [".a.closed", ".b.closed"] }] } } : {}),
    states: Object.fromEntries(
      ["a", "b"].map((of) => [
        of,
        {
          initial: "open",
          states: {
            open: {
              invoke: { src: `review_${of}`, id: of, input: { meta: { of } } },
              on: { [`go_${of}`]: "closed" },
            },
            closed: {},
          },
        },
      ]),
    ),
  } as never) as unknown as AnyStateMachine;
}

/** A run of `twoGates` under a bound of one query pod: the look of one Gate reads, and that of the other one waits. */
async function readsAndWaits(t: TestContext, after?: number) {
  const reads: string[] = [];
  const fn = (f: PodFunction): Promise<string> => {
    reads.push((JSON.parse(f.input) as { of: string }).of);
    return new Promise(() => {});
  };
  const rig = await functionRig(t, twoGates(after), () => ({ fn }), undefined, { effector });
  rig.limits.maxQueryPods = 1;
  const { host, start } = rig.boot();
  const runId = await start();
  await waitFor(() => reads.length === 1);
  const runs = reads[0]!;
  const waits = runs === "a" ? "b" : "a";
  const waitsOf = (gate: string) => host.gateInbox(all).find((g) => g.gate === gate)!.look!.waits;
  await waitFor(() => waitsOf(waits) !== undefined && waitsOf(runs) === undefined);
  const outcomeOf = async (gate: string) =>
    (await host.read(runId))!.functions!.filter((f) => f.child === gate).map((f) => f.outcome);
  return { rig, host, runId, reads, waits, runs, outcomeOf };
}

const closers: Record<string, (host: RunHost, runId: string, gate: string) => unknown> = {
  "jr2 send": (host, runId, gate) => host.sendToGate(runId, gate, { type: `go_${gate}` }),
  "a Hook": (host, _runId, gate) =>
    host.deliverHook({
      hook: "gl",
      kind: "gitlab",
      key: "note.MergeRequest",
      delivery: `d-${gate}`,
      payload: { of: gate },
      caller: { via: "hook", name: "gl" },
      may: all,
      person: true,
    }),
};
for (const [by, close] of Object.entries(closers)) {
  test(`${by} closes a Gate while its look reads, and one while its look waits for a query pod: the run goes on, and each read ends with its Gate`, async (t) => {
    const { rig, host, runId, reads, waits, runs, outcomeOf } = await readsAndWaits(t);
    await close(host, runId, waits);
    assert.deepEqual([host.status(runId)?.fault, host.status(runId)?.status], [undefined, "active"]);
    await waitFor(() => host.status(runId)!.waiting.length === 0);
    assert.deepEqual([await outcomeOf(waits), await outcomeOf(runs)], [["aborted"], ["running"]]);

    await close(host, runId, runs);
    assert.deepEqual(host.status(runId)!.value, { a: "closed", b: "closed" });
    assert.deepEqual(await outcomeOf(runs), ["aborted"]);
    // Its pod goes, and the read that waited does not take the free place.
    await waitFor(() => rig.kube.object("functions", rig.written()[0]!) === undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual([rig.written().length, reads], [1, [runs]]);
    assert.equal(host.status(runId)!.status, "active");
  });
}

test("an `after` closes both Gates while one look reads and the other one waits: the run goes on, and both reads end", async (t) => {
  const { rig, host, runId, waits, runs, outcomeOf } = await readsAndWaits(t, 400);
  await waitFor(() => (host.status(runId)?.value as { a: string } | undefined)?.a === "closed", 3000);
  await waitFor(() => rig.kube.object("functions", rig.written()[0]!) === undefined);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const { status, fault, waiting } = host.status(runId)!;
  assert.deepEqual([status, fault, waiting], ["active", undefined, []]);
  assert.deepEqual([await outcomeOf(waits), await outcomeOf(runs)], [["aborted"], ["aborted"]]);
  assert.equal(rig.written().length, 1);
});

test("a cancel of the run ends the read that runs and the read that waits, and starts no pod", async (t) => {
  const { rig, host, runId, waits, runs, outcomeOf } = await readsAndWaits(t);
  await host.cancel(runId);
  assert.deepEqual([await outcomeOf(waits), await outcomeOf(runs)], [["aborted"], ["aborted"]]);
  await waitFor(() => rig.kube.object("functions", rig.written()[0]!) === undefined);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(rig.written().length, 1);
  const { status, waiting } = (await host.read(runId))!;
  assert.deepEqual([status, waiting], ["cancelled", []]);
});

test("a Gate closes while the promise or the `http` of its look reads: the run goes on, and nothing follows the read", async () => {
  let aborted = false;
  const promised = fromPromise(({ signal }) => {
    signal.addEventListener("abort", () => (aborted = true));
    return new Promise<never>(() => {});
  });
  const fake = new FakeEffector();
  const started: Array<[object, () => boolean]> = [
    [promised, () => true],
    [runs, () => fake.starts.length === 1],
  ];
  for (const [read, reads] of started) {
    const store = await mkStore();
    const host = new RunHost({ store, effector: () => ({ ...effector(), transport: fake.transport }) });
    host.register({ name: "w", machine: looking(read), provide: () => ({}) });
    const { runId } = await host.start("w");
    await waitFor(reads);
    await new Promise((resolve) => setTimeout(resolve, 5));
    host.sendToGate(runId, "review", { type: "go" });
    assert.deepEqual([host.status(runId)?.value, host.status(runId)?.status], ["done", "active"]);
    assert.equal(host.gateInbox(all).length, 0);
    // The save after the transition has the row.
    await new Promise((resolve) => setImmediate(resolve));
    await host.stop(runId);
    if (read === runs) assert.deepEqual(await rowsOf(store, runId), ["aborted"]);
    else assert.equal(aborted, true);
    await host.close();
  }
});

test("a restore whose Gate closes before its look begins: the look still ends the Query that the ended Orchestrator left", async (t) => {
  let boots = 0;
  const review = gate({
    delivers: [go],
    look: { read: fact(), every: "1h", input: () => undefined, until: () => undefined } as never,
  });
  // As a sibling whose output was on the disk, and its transition was not.
  const sibling = fromCallback(({ sendBack }) => {
    if (++boots === 2) sendBack({ type: "go" });
  });
  const machine = jr2Setup({ events: [go], actors: { review, sibling } }).createMachine({
    id: "w",
    initial: "open",
    states: {
      open: { invoke: [{ src: "review", id: "review" }, { src: "sibling" }], on: { go: "done" } },
      done: {},
    },
  } as never) as unknown as AnyStateMachine;
  const rig = await functionRig(t, machine, () => ({ fn: () => new Promise<never>(() => {}) }), undefined, {
    effector,
  });
  const first = rig.boot();
  const runId = await first.start();
  await waitFor(() => first.feed.some((e) => e.kind === "effect" && e.stage === "started"));
  first.functions.stop();
  await first.host.stop(runId);

  const { host } = rig.boot();
  await host.restore();
  await waitFor(() => rig.kube.object("functions", rig.written()[0]!) === undefined);
  const { value, functions } = host.status(runId)!;
  assert.deepEqual([value, functions!.map((f) => f.outcome)], ["done", ["aborted"]]);
  assert.equal(rig.written().length, 1);
});

// --- The rows of the reads -------------------------------------------------------------------------------------

/** The state of each row in the saved ledger of a run, the oldest first. */
async function rowsOf(store: Awaited<ReturnType<typeof mkStore>>, runId: string): Promise<string[]> {
  const { effects = {} } = (await store.load(runId))!.snapshot as { effects?: Record<string, EffectRow> };
  return Object.values(effects).map((row) => row.state);
}

test("an `http` look keeps the rows of its newest 20 reads over each opening of its Gate and over a restart, which ends the read that was left", async () => {
  const again = defineEvent({ name: "again", input: z.object({}) });
  const review = gate({
    delivers: [again],
    look: { read: runs, every: "0.001s", input: () => undefined, until: () => undefined } as never,
  });
  const machine = jr2Setup({ events: [again], actors: { review } }).createMachine({
    id: "w",
    initial: "open",
    states: {
      open: { invoke: { src: "review", id: "review" }, on: { again: "between" } },
      between: { always: "open" },
    },
  } as never) as unknown as AnyStateMachine;
  const fake = new FakeEffector();
  const store = await mkStore();
  const boot = (): RunHost => {
    const host = new RunHost({ store, effector: () => ({ ...effector(), transport: fake.transport }) });
    host.register({ name: "w", machine, provide: () => ({}) });
    return host;
  };
  /** Settle each read up to the one with number `n`, and leave that one open. */
  const readsTo = (n: number): Promise<void> =>
    waitFor(() => {
      if (fake.starts.length >= n) return true;
      fake.settle({ outcome: "response", status: 200, headers: {}, contentType: "text/plain", size: 0, body: "" });
      return false;
    }, 10_000);
  const first = boot();
  const { runId } = await first.start("w");
  for (const n of [13, 26, 39]) {
    await readsTo(n);
    first.sendToGate(runId, "review", { type: "again" });
  }
  await readsTo(42);
  // The Effector keeps no answer of a read that ended: a look of each second would fill its bound (ADR-0068). The three reads
  // that their Gate ended had an answer later, and that one goes too.
  await waitFor(() => new Set(fake.dropped).size === 41, 10_000);
  await first.stop(runId);
  assert.ok((await rowsOf(store, runId)).length <= 21, "20 that ended, and the one that reads");

  const host = boot();
  await host.restore();
  await waitFor(() => fake.starts.length === 43);
  const rows = await rowsOf(store, runId);
  assert.ok(rows.length <= 22, `${rows.length} rows`);
  assert.equal(rows.filter((state) => state === "intent").length, 1, "only the read that runs now");
  await host.stop(runId);
  await host.close();
  await first.close();
});

test("the rows of a Query of a state stay, also when the path of its Machine is that of a Gate", async (t) => {
  const inner = jr2Setup({ events: [], actors: { count: fact() } }).createMachine({
    id: "inner",
    initial: "count",
    states: { count: { invoke: { src: "count", onDone: "end" } }, end: { type: "final" } },
  } as never);
  const review = gate({
    delivers: [go],
    look: { read: fact(), every: "0.001s", input: () => undefined, until: () => undefined } as never,
  });
  const machine = jr2Setup({ events: [go], actors: { review, inner: inner as never } }).createMachine({
    id: "w",
    initial: "work",
    states: {
      work: { invoke: { src: "inner", id: "review", onDone: "open" } },
      open: { invoke: { src: "review", id: "review" }, on: { go: "done" } },
      done: {},
    },
  } as never) as unknown as AnyStateMachine;
  let n = 0;
  const fn = async (): Promise<string> => (++n <= 25 ? "no" : new Promise<never>(() => {}));
  const rig = await functionRig(t, machine, () => ({ fn }), undefined, { effector });
  const { host, start } = rig.boot();
  const runId = await start();
  await waitFor(() => n === 26, 20_000);
  const { functions } = host.status(runId)!;
  assert.deepEqual([functions![0]!.slot, functions!.length], ["count", 22]);
});

// --- A Source ----------------------------------------------------------------------------------------------

const Items = z.array(z.object({ n: z.number() }));
/** A Machine with a Pool of children over a Query. The same definition is a slot of `actors` too. */
function drains(): AnyStateMachine {
  const worker = jr2Setup({ types: {} as { context: { n: number }; input: { n: number } } }).createMachine({
    id: "one",
    context: ({ input }) => ({ n: input.n }),
    initial: "end",
    states: { end: { type: "final" } },
    output: ({ context }) => context.n,
  });
  const read = query(never, { output: Items, uses: { runs } });
  const reader = pool(worker, {
    id: "reader",
    source: source({ read }),
    itemId: (i: { n: number }) => `n-${i.n}`,
    failures: "report",
  });
  return jr2Setup({ events: [], actors: { reader: reader as never, own: read } }).createMachine({
    id: "w",
    initial: "own",
    states: {
      own: { invoke: { src: "own", onDone: "reading" } },
      reading: { invoke: { src: "reader", id: "reader", onDone: "done" } },
      done: { type: "final" },
    },
  } as never) as unknown as AnyStateMachine;
}

test("a Source reads with a Query, also one that is a slot of `actors` too: its items are the value, and the Pool drains", async (t) => {
  const rig = await functionRig(t, drains(), () => ({ fn: async () => [{ n: 1 }] }), undefined, { effector });
  const { host, start } = rig.boot();
  const runId = await start();
  await waitFor(() => host.status(runId) === undefined, 5000);
  const status = (await host.read(runId))!;
  assert.equal(status.status, "done", JSON.stringify(status.output));
  assert.deepEqual(
    status.functions!.map((f) => [f.slot, f.child, f.outcome]),
    [
      ["own", "", "returned"],
      ["read", "reader", "returned"],
      ["read", "reader", "returned"],
    ],
  );
});

test("a restart in the read of a Source goes on with its Query in the same pod", async (t) => {
  let release = (): void => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const fn = async (n: number) => (n === 2 && (await held), [{ n: 1 }]);
  const rig = await functionRig(t, drains(), (n) => ({ fn: () => fn(n) }), undefined, { effector });
  const first = rig.boot();
  const runId = await first.start();
  await waitFor(() => first.feed.filter((e) => e.kind === "effect" && e.stage === "started").length === 2);
  first.functions.stop();
  await first.host.stop(runId);

  const { host } = rig.boot();
  await host.restore();
  assert.equal(rig.written().length, 2);
  release();
  await waitFor(() => host.status(runId) === undefined, 5000);
  const status = (await host.read(runId))!;
  assert.equal(status.status, "done", JSON.stringify(status.output));
  assert.deepEqual(
    status.functions!.map((f) => f.outcome),
    ["returned", "returned", "returned"],
  );
  assert.equal(rig.written().length, 3, "the state, the read, and the read after the worker");
});

test("a Source whose last read with a Query failed ends its Pool `unread`, and the run fails with the reason of that read, for each way that a Query fails", async (t) => {
  const ways = [
    { fn: async () => Promise.reject(new Error("the tracker is down")), says: /: the tracker is down$/ },
    { fn: async () => "no list", says: /output/ },
  ];
  for (const { fn, says } of ways) {
    // The state and the first read of the Source pass, and one worker ends. The read after it fails.
    const rig = await functionRig(
      t,
      drains(),
      (n) => ({ fn: n <= 2 ? async () => [{ n: 1 }] : (fn as () => Promise<unknown>) }),
      undefined,
      { effector },
    );
    const { host, start } = rig.boot();
    const runId = await start();
    await waitFor(() => host.status(runId) === undefined, 5000);
    const { status, output } = (await host.read(runId))!;
    const { reason, detail } = output as { reason: string; detail: unknown };
    assert.equal(status, "failed");
    assert.match(reason, /^the last read of the Source failed: /);
    assert.match(reason, says);
    assert.deepEqual(detail, { status: "unread", items: { "n-1": 1 }, failures: {} });
  }
});
