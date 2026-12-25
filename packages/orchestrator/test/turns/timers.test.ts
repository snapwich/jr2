// A run's pending timers survive an Orchestrator restart (ADR-0007, src/turns/timers.ts).
//
// Two layers, side by side, so it is clear which one loses a timer and which one keeps it:
//   - RAW xstate: createActor → getPersistedSnapshot → JSON → createActor({ snapshot }). These
//     tests show that xstate 5 itself drops a pending timer on restore. They are the canary for an
//     xstate bump: when one of them fails, xstate changed the thing src/turns/timers.ts reads, and the
//     fix must be read again (on xstate 6, deleted).
//   - The REAL run host: RunHost.start → persist to a sqlite store → stop() → a second RunHost on
//     the same store → restore(). `stop()` keeps the row `live`, as a crash does (ADR-0024).
//
// No case compares a measured time with a nominal one: on a loaded computer a sleep, a save and a
// restore take any time. A run-host case arms a timer of LONG, which no test waits for, and stops
// the first host at once. The second host reads `later`, a clock that is ahead by all of LONG but
// LEFT: the Orchestrator was down for most of the delay. Then one of three things shows:
//   - the timer fires within the poll's bound, and not more than EARLY before its saved deadline on
//     `later` → the remaining time was kept;
//   - it fires at once, about LEFT before its deadline → the deadline was lost;
//   - it does not fire within the poll's bound → the timer was lost, or its full delay started
//     again.
// Each check is a lower bound on a time, or a bound far above what a slow computer needs, so load
// cannot fail a correct host. A case whose claim is a FRESH delay arms a real one and checks that
// the transition does not come before it.
//
// The hosts read deadlines on `clock` and `later`, which never step. A wall clock can step (a WSL2
// host steps back about 3 s every 30 s), and a step between the save and the restore moves every
// deadline: the clamp then gives the full delay, which is ADR-0007's rule and not what these tests
// measure.

import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import {
  assign,
  createActor,
  createMachine,
  fromCallback,
  fromPromise,
  raise,
  sendParent,
  sendTo,
  setup,
  type AnyActorRef,
} from "xstate";
import { z } from "zod";
import { defineEvent } from "../../src/turns/define-event.ts";
import { doneEvent, requestReviewEvent } from "../_example-events.ts";
import { agentActorWith, type AgentTurnInput, type AgentTurnPlacement } from "../../src/turns/actor.ts";
import { agent } from "../../src/turns/agent-slot.ts";
import { pool, source, type PoolNextInput } from "../../src/authoring/pool.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { RunHost, type WorkflowDef } from "../../src/runs/run-host.ts";
import { pendingTimers, startAndRearm, watchTimers, type PendingTimer } from "../../src/turns/timers.ts";
import { coderDefinition, mkStore, MockFlueClient } from "../_fixtures.ts";
import type { SnapshotStore } from "../../src/runs/snapshot-store.ts";

/** A real delay: the raw xstate cases, and a case that waits for a fresh delay in full. */
const DELAY = 400;
/** How far into DELAY the raw case of a re-entered child restarts, on the clock that it gives. */
const RESTART_AT = 150;
/** A delay that no test waits for: a timer that starts it again does not fire in a test. */
const LONG = 60_000;
/** What is left of LONG when the second host starts, less the time that the restart took. */
const LEFT = 300;
/** How long before its deadline a timer can be seen to fire. A timeout counts from the event loop's
 * time, which is behind the clock by as long as the current callback ran, so it can end that much
 * early. A timer that fires at once is about LEFT early. */
const EARLY = 100;
/** The bound of a poll for something that happens: far above what a slow computer needs, and far
 * below LONG. */
const FOUND = 10_000;
/** The bound of a wait for something that must not happen: well past LEFT. */
const NEVER = 1500;
/** How long a case waits for a second copy of a timer that fired: a copy has the same deadline. */
const SETTLE = 200;

/** A wall clock for the hosts that does not step: see the header. */
const clock = () => performance.timeOrigin + performance.now();
/** The second host's clock: the Orchestrator was down for all of LONG but LEFT. */
const later = () => clock() + LONG - LEFT;

/** The time on `now` at which `pred` is first seen to hold, or "never" within `limit` ms. */
async function when(pred: () => boolean, now: () => number = clock, limit = FOUND): Promise<number | "never"> {
  const t0 = performance.now();
  while (performance.now() - t0 < limit) {
    if (pred()) return now();
    await sleep(5);
  }
  return "never";
}

/** A re-armed timer kept its saved deadline `due`: it was seen to fire at `at`, within the poll's
 * bound (its full delay did not start again) and not more than EARLY before `due` (it did not fire
 * at once). `at` and `due` are times on one clock. */
function assertKept(at: number | "never", due: number, label: string): void {
  assert.ok(typeof at === "number", `${label}: no timer fired in ${FOUND} ms: lost, or its full delay started again`);
  assert.ok(at >= due - EARLY, `${label}: fired ${Math.round(due - at)} ms before its saved deadline`);
}

// ---- Raw xstate: the canary -----------------------------------------------------------------

const waiting = createMachine({
  id: "m",
  initial: "waiting",
  states: { waiting: { after: { [DELAY]: "done" } }, done: {} },
});

test("raw xstate: a restore loses a pending `after` (the canary — this is why src/turns/timers.ts exists)", async () => {
  const first = createActor(waiting).start();
  const persisted = JSON.parse(JSON.stringify(first.getPersistedSnapshot()));
  const scheduled = Object.values(first.system.getSnapshot()._scheduledEvents);
  first.stop();

  // The persisted snapshot has no timer in it: the timer lives on the actor SYSTEM.
  assert.deepEqual(Object.keys(persisted).sort(), ["children", "context", "historyValue", "status", "value"]);
  assert.equal(scheduled.length, 1, "the system did hold the timer at persist time");

  const restored = createActor(waiting, { snapshot: persisted }).start();
  const t = await when(() => restored.getSnapshot().value === "done", clock, NEVER);
  restored.stop();
  assert.equal(t, "never");
});

test("raw xstate: the system's `snapshot.scheduler` seam is not wired — passing it changes nothing", async () => {
  const first = createActor(waiting).start();
  const scheduler = first.system.getSnapshot()._scheduledEvents;
  const persisted = { ...JSON.parse(JSON.stringify(first.getPersistedSnapshot())), scheduler };
  first.stop();

  // createSystem reads `options.snapshot.scheduler`, but the Actor constructor calls createSystem
  // with { clock, logger } only.
  const restored = createActor(waiting, { snapshot: persisted as never }).start();
  const t = await when(() => restored.getSnapshot().value === "done", clock, NEVER);
  restored.stop();
  assert.equal(t, "never");
});

test("raw xstate + pendingTimers: a timer is recorded with its absolute deadline, JSON-safe", async () => {
  const now = 1_000_000;
  // The wall-clock window around xstate's own stamp and the read, so the bound holds however the
  // event loop schedules the sleep (a timer may fire a millisecond early on `Date.now()`).
  const before = Date.now();
  const actor = createActor(waiting).start();
  const started = Date.now();
  await sleep(20);
  const read = Date.now();
  const timers = pendingTimers(actor, now);
  const after = Date.now();
  actor.stop();
  assert.equal(timers.length, 1);
  const [t] = timers as [PendingTimer];
  assert.deepEqual(
    { source: t.source, target: t.target, id: t.id, event: t.event, delay: t.delay },
    {
      source: [],
      target: [],
      id: `xstate.after.${DELAY}.m.waiting`,
      event: { type: `xstate.after.${DELAY}.m.waiting` },
      delay: DELAY,
    },
  );
  // Read at `now`, some 20 ms after xstate scheduled it: what remains, on the host's clock.
  assert.ok(
    t.deadline >= now + DELAY - (after - before) && t.deadline <= now + DELAY - (read - started),
    `deadline ${t.deadline}, window ${after - before} ms, slept ${read - started} ms`,
  );
  assert.deepEqual(JSON.parse(JSON.stringify(timers)), timers);
});

test("raw xstate + startAndRearm: a backwards wall clock cannot push a timer past its own delay", async () => {
  const first = createActor(waiting).start();
  const persisted = JSON.parse(JSON.stringify(first.getPersistedSnapshot()));
  first.stop();
  const restored = createActor(waiting, { snapshot: persisted });
  const now = 1_000_000;
  // A deadline an hour out: the clock that wrote it ran ahead of this one.
  startAndRearm(
    restored,
    [
      {
        source: [],
        target: [],
        id: `xstate.after.${DELAY}.m.waiting`,
        event: { type: `xstate.after.${DELAY}.m.waiting` },
        delay: DELAY,
        deadline: now + 3_600_000,
      },
    ],
    now,
  );
  // The delay that the scheduler got, not a time that this test measures.
  const armed = Object.values(restored.system.getSnapshot()._scheduledEvents);
  restored.stop();
  assert.deepEqual(
    armed.map((t) => t.delay),
    [DELAY],
    "clamped to the delay",
  );
});

test("raw xstate + watchTimers: a fired timer is told from an event sent at once", async () => {
  const m = createMachine({
    initial: "a",
    states: {
      a: {
        entry: [sendTo(({ self }) => self, { type: "now" }), raise({ type: "later" }, { delay: 10 })],
        after: { 20: "b" },
        on: { now: {}, later: {} },
      },
      b: {},
    },
  });
  const seen: Array<[string, boolean]> = [];
  let fired: ((source: unknown, event: unknown) => boolean) | undefined;
  const actor = createActor(m, {
    inspect: (ev) => {
      if (ev.type === "@xstate.actor" && !fired) fired = watchTimers((ev.actorRef as AnyActorRef).system);
      if (ev.type === "@xstate.event" && !ev.event.type.startsWith("xstate.init"))
        seen.push([ev.event.type, fired!(ev.sourceRef, ev.event)]);
    },
  }).start();
  await sleep(40);
  actor.stop();
  assert.deepEqual(seen, [
    ["now", false],
    ["later", true],
    ["xstate.after.20.(machine).a", true],
  ]);
});

test("raw xstate + watchTimers: a re-armed timer is a timer too", async () => {
  const first = createActor(waiting).start();
  const timers = pendingTimers(first);
  const persisted = JSON.parse(JSON.stringify(first.getPersistedSnapshot()));
  first.stop();
  const seen: Array<[string, boolean]> = [];
  let fired: ((source: unknown, event: unknown) => boolean) | undefined;
  const restored = createActor(waiting, {
    snapshot: persisted,
    inspect: (ev) => {
      if (ev.type === "@xstate.actor" && !fired) fired = watchTimers((ev.actorRef as AnyActorRef).system);
      if (ev.type === "@xstate.event" && !ev.event.type.startsWith("xstate.init"))
        seen.push([ev.event.type, fired!(ev.sourceRef, ev.event)]);
    },
  });
  startAndRearm(restored, timers);
  await when(() => restored.getSnapshot().value === "done");
  restored.stop();
  assert.deepEqual(seen, [[`xstate.after.${DELAY}.m.waiting`, true]]);
});

// ---- The run host, driven like a restart ----------------------------------------------------

/** Each host that a case made. A case that fails does not stop its run, and the run's timer of LONG
 * would hold the process: `close()` leaves the run as it is, and no timer of it holds the process. */
const hosts: RunHost[] = [];
function hostOn(store: SnapshotStore, now: () => number): RunHost {
  const host = new RunHost({ store, now });
  hosts.push(host);
  return host;
}
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close();
});

/** Wait until the store holds this run as `live` with the snapshot `value` given. */
async function persistedAt(store: SnapshotStore, runId: string, value: unknown): Promise<void> {
  for (const t0 = performance.now(); performance.now() - t0 < FOUND; await sleep(2)) {
    const row = await store.load(runId);
    const blob = row?.snapshot as { snapshot?: { value?: unknown } } | undefined;
    if (row?.status === "live" && JSON.stringify(blob?.snapshot?.value) === JSON.stringify(value)) return;
  }
  throw new Error(`run ${runId} never persisted at ${JSON.stringify(value)}`);
}

/** Start `def` on a first host, let it persist at `value`, and stop the host's actor at once. The
 * row stays `live`, as after a crash. */
async function runThenStop(def: WorkflowDef, value: unknown) {
  const store = await mkStore();
  const a = hostOn(store, clock);
  a.register(def);
  const { runId } = await a.start(def.name);
  await persistedAt(store, runId, value);
  await a.stop(runId);
  return { store, runId };
}

/** Restore the run on a second host, which reads `now`: `later` unless the case gives a clock. */
async function restoreOn(
  store: SnapshotStore,
  def: WorkflowDef,
  runId: string,
  now: () => number = later,
): Promise<RunHost> {
  const host = hostOn(store, now);
  host.register(def);
  assert.deepEqual((await host.restore()).reattached, [runId]);
  return host;
}

/** The run's saved timers. */
async function savedTimers(store: SnapshotStore, runId: string): Promise<PendingTimer[]> {
  return ((await store.load(runId))!.snapshot as { timers: PendingTimer[] }).timers;
}

/** The deadline of the run's one saved timer, on the first host's clock. */
async function dueOf(store: SnapshotStore, runId: string): Promise<number> {
  const timers = await savedTimers(store, runId);
  assert.equal(timers.length, 1, "the host records the pending timer beside the snapshot");
  return timers[0]!.deadline;
}

function workflow(name: string, machine: WorkflowDef["machine"]): WorkflowDef {
  return { name, machine, provide: () => ({}) };
}

type Count = { fired: number };
const firedOf = (host: RunHost, runId: string) => (host.status(runId)?.context as Count).fired;

/** `waiting` leaves for `done` after LONG, counting each time it fires. */
const counting = workflow(
  "counting",
  setup({
    types: {} as { context: Count },
    actions: { count: assign({ fired: ({ context }) => context.fired + 1 }) },
  }).createMachine({
    id: "m",
    context: { fired: 0 },
    initial: "waiting",
    states: { waiting: { after: { [LONG]: { target: "done", actions: "count" } } }, done: {} },
  }),
);

test("run host, with the timers dropped from the blob: the restore loses the `after`", async () => {
  const { store, runId } = await runThenStop(counting, "waiting");
  const row = (await store.load(runId))!;
  const { timers, ...blob } = row.snapshot as { timers?: unknown[] };
  assert.equal(timers?.length, 1, "the host records the pending timer beside the snapshot");
  await store.save(runId, blob, "live"); // the blob of a host that does not record timers

  // On `later` a timer that was armed again would fire within LEFT.
  const b = await restoreOn(store, counting, runId);
  const t = await when(() => b.status(runId)?.value === "done", later, NEVER);
  await b.stop(runId);
  assert.equal(t, "never");
});

test("an `after` fires exactly once after a restore, after the REMAINING time", async () => {
  const { store, runId } = await runThenStop(counting, "waiting");
  const due = await dueOf(store, runId);
  const b = await restoreOn(store, counting, runId);
  const at = await when(() => b.status(runId)?.value === "done", later);
  assertKept(at, due, "after restore");
  await sleep(SETTLE);
  assert.equal(firedOf(b, runId), 1, "once, not twice");
  await persistedAt(store, runId, "done");
  await b.stop(runId);
  assert.deepEqual(await savedTimers(store, runId), [], "a timer that fired is not saved again");
});

test("re-arming comes after start(): a self-re-entering timer fires once per period after a restore", async () => {
  // xstate's own `system.start()` schedules whatever is in the system's table. Re-armed BEFORE
  // `start()`, each timer is armed twice and fires twice at its deadline; this loop re-enters
  // itself, so it accepts the second copy too, and counts it.
  const def = workflow(
    "loop",
    setup({
      types: {} as { context: Count },
      actions: { count: assign({ fired: ({ context }) => context.fired + 1 }) },
    }).createMachine({
      id: "m",
      context: { fired: 0 },
      initial: "waiting",
      states: {
        waiting: {
          initial: "tick",
          states: { tick: { after: { [LONG]: { target: "tick", reenter: true, actions: "count" } } } },
        },
      },
    }),
  );
  const { store, runId } = await runThenStop(def, { waiting: "tick" });
  const due = await dueOf(store, runId);
  const b = await restoreOn(store, def, runId);
  const at = await when(() => firedOf(b, runId) >= 1, later);
  assertKept(at, due, "the first tick");
  await sleep(SETTLE); // a second copy has the same deadline; the next period is LONG away
  assert.equal(firedOf(b, runId), 1);
  await b.stop(runId);
});

test("a deadline that passed while the Orchestrator was down fires promptly", async () => {
  const { store, runId } = await runThenStop(counting, "waiting");
  // Down past the deadline: the second host's clock is ahead by more than the whole delay. A timer
  // that fires within the poll's bound did not wait for a part of LONG.
  const b = await restoreOn(store, counting, runId, () => clock() + 2 * LONG);
  const at = await when(() => b.status(runId)?.value === "done");
  assert.ok(typeof at === "number", "an overdue timer fires at the restore");
  assert.equal(firedOf(b, runId), 1);
  await b.stop(runId);
});

test("a timer that a state exit cancelled before the restart does not fire after it", async () => {
  // `waiting` holds two timers; the short one leaves the state, which cancels the long one.
  const def = workflow(
    "cancel",
    createMachine({
      id: "m",
      initial: "waiting",
      states: {
        waiting: {
          initial: "inner",
          states: { inner: { after: { [LONG]: "#m.late" } } },
          after: { 100: "left" },
        },
        left: {},
        late: {},
      },
    }),
  );
  const { store, runId } = await runThenStop(def, "left");
  assert.deepEqual(await savedTimers(store, runId), []);
  // Overdue on this clock: a cancelled timer that the host armed again would fire at once.
  const b = await restoreOn(store, def, runId, () => clock() + 2 * LONG);
  await sleep(SETTLE);
  assert.equal(b.status(runId)?.value, "left", "the cancelled timer stayed cancelled");
  await b.stop(runId);
});

test("two restores in a row keep the one deadline", async () => {
  const { store, runId } = await runThenStop(counting, "waiting");
  const due = await dueOf(store, runId);
  const b = await restoreOn(store, counting, runId);
  await sleep(LEFT / 3);
  await b.stop(runId);
  const c = await restoreOn(store, counting, runId);
  const at = await when(() => c.status(runId)?.value === "done", later);
  assertKept(at, due, "second restore");
  assert.equal(firedOf(c, runId), 1);
  await c.stop(runId);
});

test("the host writes and reads deadlines on its own clock (`now`), not on Date.now", async () => {
  // The first host runs 10 s ahead of Date.now, and the second host is `later` than it. A host that
  // read either side on Date.now would see a deadline 10 s off: at once, or not within the poll.
  const ahead = () => clock() + 10_000;
  const laterAhead = () => ahead() + LONG - LEFT;
  const store = await mkStore();
  const a = hostOn(store, ahead);
  a.register(counting);
  const before = ahead();
  const { runId } = await a.start(counting.name);
  await persistedAt(store, runId, "waiting");
  const after = ahead();
  const due = await dueOf(store, runId);
  // The timer was armed between the two reads, so its deadline is LONG after a time between them.
  assert.ok(
    due >= before + LONG - EARLY && due <= after + LONG + EARLY,
    `the deadline is a time on \`now\`: ${due}, armed between ${before} and ${after}`,
  );
  await a.stop(runId);
  const b = await restoreOn(store, counting, runId, laterAhead);
  const at = await when(() => b.status(runId)?.value === "done", laterAhead);
  assertKept(at, due, "on the host's clock");
  await b.stop(runId);
});

test("a state exit after the restore cancels a re-armed timer", async () => {
  // At the restore, `leave` has LEFT left and the `after` has twice that. `leave` exits `waiting`,
  // which must cancel the re-armed `after`; `other` enters `waiting` again 100 ms later, with a
  // fresh delay that no test waits for. A re-armed timer that the exit missed would fire at its
  // saved deadline into the fresh `waiting`.
  type Rounds = Count & { entered: number };
  const def = workflow(
    "exit-after",
    setup({
      types: {} as { context: Rounds; events: { type: "leave" } },
      actions: {
        count: assign({ fired: ({ context }) => context.fired + 1 }),
        enter: assign({ entered: ({ context }) => context.entered + 1 }),
      },
    }).createMachine({
      id: "m",
      context: { fired: 0, entered: 0 },
      entry: raise({ type: "leave" }, { delay: LONG }),
      initial: "waiting",
      states: {
        waiting: {
          entry: "enter",
          after: { [LONG + LEFT]: { target: "done", actions: "count" } },
          on: { leave: "other" },
        },
        other: { after: { 100: "waiting" } },
        done: {},
      },
    }),
  );
  const { store, runId } = await runThenStop(def, "waiting");
  const due = Math.max(...(await savedTimers(store, runId)).map((t) => t.deadline));
  const b = await restoreOn(store, def, runId);
  const entered = () => (b.status(runId)?.context as Rounds).entered;
  assert.notEqual(await when(() => entered() === 2), "never", "`leave` fired, and `waiting` was entered again");
  while (later() < due + SETTLE) await sleep(20); // past the deadline of the re-armed `after`
  assert.equal(b.status(runId)?.value, "waiting", "the fresh `after` holds, not the re-armed one");
  assert.equal(firedOf(b, runId), 0);
  await b.stop(runId);
});

test("a state exit during start() on restore cancels the saved timer", async () => {
  // `start()` drains the mailbox: the restored `cb` sends `leave` while it starts, before anything is
  // re-armed. That exit must still cancel the saved `after`: `other` enters `waiting` again 100 ms
  // later, with a fresh delay that no test waits for, and the saved row (LEFT left) must not fire
  // into it.
  type Rounds = Count & { entered: number };
  let sendOnStart = false;
  const machine = setup({
    types: {} as { context: Rounds; events: { type: "leave" } },
    actions: {
      count: assign({ fired: ({ context }) => context.fired + 1 }),
      enter: assign({ entered: ({ context }) => context.entered + 1 }),
    },
    actors: { cb: fromCallback(() => {}) },
  }).createMachine({
    id: "m",
    context: { fired: 0, entered: 0 },
    initial: "waiting",
    states: {
      waiting: {
        entry: "enter",
        invoke: { src: "cb" },
        after: { [LONG]: { target: "done", actions: "count" } },
        on: { leave: "other" },
      },
      other: { after: { 100: "waiting" } },
      done: {},
    },
  });
  const def: WorkflowDef = {
    name: "exit-during-start",
    machine,
    provide: () => ({
      actors: {
        cb: fromCallback(({ sendBack }) => {
          if (!sendOnStart) return;
          sendOnStart = false;
          sendBack({ type: "leave" });
        }),
      },
    }),
  };
  const { store, runId } = await runThenStop(def, "waiting");
  const due = await dueOf(store, runId);
  sendOnStart = true;
  const b = await restoreOn(store, def, runId);
  // Only the restored `cb` sends `leave`, and only while it starts.
  const entered = () => (b.status(runId)?.context as Rounds).entered;
  assert.notEqual(await when(() => entered() === 2), "never", "the exit happened inside start()");
  while (later() < due + SETTLE) await sleep(20); // past the deadline of the saved row
  assert.equal(b.status(runId)?.value, "waiting", "the fresh `after` holds, not the saved one");
  assert.equal(firedOf(b, runId), 0);
  await b.stop(runId);
});

test("a child Machine stopped during start() on restore takes its saved timer with it", async () => {
  // xstate stops a child with `scheduler.cancelAll`, not `cancel`, and on restore that walks an
  // empty table: no cancel is seen. The restored `cb` sends `again` while it starts, so `running` is
  // exited and entered again inside start(), and a NEW `kid` (same id, so the same path) arms a
  // fresh delay. The saved row (LEFT left) belongs to the stopped `kid` and must not fire into the
  // new one, nor overwrite its timeout. This case waits for the fresh delay in full, so the delay
  // is a real one, long enough that the first host stops well before it ends.
  const FRESH = 1500;
  let sendOnStart = false;
  const kid = setup({}).createMachine({
    id: "kid",
    initial: "waiting",
    states: { waiting: { after: { [FRESH]: "over" } }, over: { type: "final" } },
  });
  const machine = setup({
    types: {} as { events: { type: "again" } },
    actors: { kid, cb: fromCallback(() => {}) },
  }).createMachine({
    id: "m",
    initial: "running",
    states: {
      running: {
        invoke: [{ src: "cb" }, { id: "kid", src: "kid", onDone: "done" }],
        on: { again: { target: "running", reenter: true } },
      },
      done: {},
    },
  });
  const def: WorkflowDef = {
    name: "child-stopped-during-start",
    machine,
    provide: () => ({
      actors: {
        cb: fromCallback(({ sendBack }) => {
          if (!sendOnStart) return;
          sendOnStart = false;
          sendBack({ type: "again" });
        }),
      },
    }),
  };
  const { store, runId } = await runThenStop(def, "running");
  sendOnStart = true;
  // The new `kid` arms its delay after this read, so `done` is not before FRESH from it.
  const t0 = performance.now();
  const b = await restoreOn(store, def, runId, () => clock() + FRESH - LEFT);
  const t = await when(
    () => b.status(runId)?.value === "done",
    () => performance.now() - t0,
  );
  assert.ok(
    typeof t === "number" && t >= FRESH - EARLY,
    `done after ${t} ms: the new child's fresh \`after\` is ${FRESH} ms, the stopped child's saved one about ${LEFT}`,
  );
  await b.stop(runId);
});

test("raw xstate + startAndRearm: a re-entered child's own timer is not doubled by its predecessor's row", async () => {
  // A self-re-entering child timer, its parent state re-entered during start(). Re-armed on the new
  // child, the stale row would arm a second timeout under the id the new child already armed, and
  // the loop would tick at double rate from then on.
  let sendOnStart = false;
  const ticker = setup({}).createMachine({
    id: "ticker",
    initial: "waiting",
    states: {
      waiting: { after: { [DELAY]: { target: "waiting", reenter: true, actions: sendParent({ type: "tick" }) } } },
    },
  });
  const parent = setup({
    types: {} as { context: Count; events: { type: "again" } | { type: "tick" } },
    actions: { count: assign({ fired: ({ context }) => context.fired + 1 }) },
    actors: {
      ticker,
      cb: fromCallback(({ sendBack }) => {
        if (!sendOnStart) return;
        sendOnStart = false;
        sendBack({ type: "again" });
      }),
    },
  }).createMachine({
    id: "m",
    context: { fired: 0 },
    initial: "a",
    states: {
      a: {
        invoke: [{ src: "cb" }, { id: "c", src: "ticker" }],
        on: { again: { target: "a", reenter: true }, tick: { actions: "count" } },
      },
    },
  });
  const a = createActor(parent).start();
  const saved = Date.now();
  const snapshot = JSON.parse(JSON.stringify(a.getPersistedSnapshot()));
  const timers: PendingTimer[] = JSON.parse(JSON.stringify(pendingTimers(a, saved)));
  a.stop();
  assert.deepEqual(
    timers.map((t) => t.source),
    [["c"]],
    "the child's timer is saved",
  );

  sendOnStart = true;
  const b = createActor(parent, { snapshot });
  // The restart is RESTART_AT after the save, on the clock that this case gives: the stale row
  // falls due inside the new child's first period. The new child arms its timer after `t0`, and
  // each tick arms the next one, so the third tick is not before three periods from `t0`.
  const t0 = performance.now();
  startAndRearm(b, timers, saved + RESTART_AT);
  const third = await when(
    () => (b.getSnapshot().context as Count).fired >= 3,
    () => performance.now() - t0,
  );
  b.stop();
  assert.ok(
    typeof third === "number" && third >= 3 * DELAY - EARLY,
    `the third tick came after ${third} ms: one tick per DELAY from the re-entry is ${3 * DELAY} ms or more`,
  );
});

test("timers that fell due while the Orchestrator was down fire in deadline order", async () => {
  // The outer `after` is scheduled first and falls due last. Uninterrupted, the inner one fires
  // first and its exit cancels the outer: the run ends `inner`. Restored after both deadlines, it
  // must end the same way, not `timeout`.
  const def = workflow(
    "overdue-order",
    createMachine({
      id: "m",
      initial: "outer",
      states: {
        outer: {
          after: { [LONG + LEFT]: "timeout" },
          initial: "a",
          states: { a: { after: { [LONG]: "#m.inner" } } },
        },
        inner: {},
        timeout: {},
      },
    }),
  );
  const { store, runId } = await runThenStop(def, { outer: "a" });
  assert.deepEqual(
    (await savedTimers(store, runId)).map((t) => t.delay),
    [LONG + LEFT, LONG],
    "saved in the order xstate scheduled them",
  );
  // Down past both deadlines: the second host's clock is ahead by more than both delays.
  const b = await restoreOn(store, def, runId, () => clock() + 2 * LONG);
  const at = await when(() => typeof b.status(runId)?.value === "string");
  assert.ok(typeof at === "number", "the overdue timers fire at the restore");
  assert.equal(b.status(runId)?.value, "inner");
  await b.stop(runId);
});

test("a named delay is re-armed with the remaining time", async () => {
  const def = workflow(
    "named",
    setup({
      types: {} as { context: Count },
      actions: { count: assign({ fired: ({ context }) => context.fired + 1 }) },
      delays: { patience: LONG },
    }).createMachine({
      id: "m",
      context: { fired: 0 },
      initial: "waiting",
      states: { waiting: { after: { patience: { target: "done", actions: "count" } } }, done: {} },
    }),
  );
  const { store, runId } = await runThenStop(def, "waiting");
  const due = await dueOf(store, runId);
  const b = await restoreOn(store, def, runId);
  const at = await when(() => b.status(runId)?.value === "done", later);
  assertKept(at, due, "named delay");
  await sleep(SETTLE);
  assert.equal(firedOf(b, runId), 1);
  await b.stop(runId);
});

test("a delayed `raise` is re-armed and fires once", async () => {
  // `done` takes `go` too, and counts it, so a second copy would show.
  const def = workflow(
    "raise",
    setup({
      types: {} as { context: Count; events: { type: "go" } },
      actions: { count: assign({ fired: ({ context }) => context.fired + 1 }) },
    }).createMachine({
      id: "m",
      context: { fired: 0 },
      initial: "waiting",
      states: {
        waiting: { entry: raise({ type: "go" }, { delay: LONG }), on: { go: { target: "done", actions: "count" } } },
        done: { on: { go: { actions: "count" } } },
      },
    }),
  );
  const { store, runId } = await runThenStop(def, "waiting");
  const due = await dueOf(store, runId);
  const b = await restoreOn(store, def, runId);
  const at = await when(() => b.status(runId)?.value === "done", later);
  assertKept(at, due, "delayed raise");
  await sleep(SETTLE);
  assert.equal(firedOf(b, runId), 1);
  await b.stop(runId);
});

/** A child Machine that reports each `poke` up as `poked`. */
const poked = setup({}).createMachine({
  id: "kid",
  on: { poke: { actions: sendParent({ type: "poked" }) } },
});

test("a delayed `sendTo` a child Machine is re-armed and delivered once", async () => {
  const def = workflow(
    "send-to-child",
    setup({
      types: {} as { context: Count; events: { type: "poked" } },
      actions: { count: assign({ fired: ({ context }) => context.fired + 1 }) },
      actors: { kid: poked },
    }).createMachine({
      id: "m",
      context: { fired: 0 },
      initial: "running",
      states: {
        running: {
          invoke: { id: "kid", src: "kid" },
          initial: "waiting",
          states: {
            waiting: {
              entry: sendTo("kid", { type: "poke" }, { delay: LONG }),
              on: { poked: { target: "done", actions: "count" } },
            },
            done: { on: { poked: { actions: "count" } } },
          },
        },
      },
    }),
  );
  const { store, runId } = await runThenStop(def, { running: "waiting" });
  const timers = await savedTimers(store, runId);
  assert.deepEqual(
    timers.map((t) => [t.source, t.target]),
    [[[], ["kid"]]],
  );
  const due = timers[0]!.deadline;
  const b = await restoreOn(store, def, runId);
  const at = await when(() => JSON.stringify(b.status(runId)?.value) === JSON.stringify({ running: "done" }), later);
  assertKept(at, due, "delayed sendTo a child");
  await sleep(SETTLE);
  assert.equal(firedOf(b, runId), 1);
  await b.stop(runId);
});

test("a delayed `sendParent` from a child Machine is re-armed and delivered once", async () => {
  const kid = setup({}).createMachine({ id: "kid", entry: sendParent({ type: "poked" }, { delay: LONG }) });
  const def = workflow(
    "send-parent",
    setup({
      types: {} as { context: Count; events: { type: "poked" } },
      actions: { count: assign({ fired: ({ context }) => context.fired + 1 }) },
      actors: { kid },
    }).createMachine({
      id: "m",
      context: { fired: 0 },
      initial: "running",
      states: {
        running: { invoke: { id: "kid", src: "kid" }, on: { poked: { target: "done", actions: "count" } } },
        done: { on: { poked: { actions: "count" } } },
      },
    }),
  );
  const { store, runId } = await runThenStop(def, "running");
  const due = await dueOf(store, runId);
  const b = await restoreOn(store, def, runId);
  const at = await when(() => b.status(runId)?.value === "done", later);
  assertKept(at, due, "delayed sendParent");
  await sleep(SETTLE);
  assert.equal(firedOf(b, runId), 1);
  await b.stop(runId);
});

test("an `after` in a child Machine is re-armed with the remaining time", async () => {
  const kid = setup({}).createMachine({
    id: "kid",
    initial: "waiting",
    states: { waiting: { after: { [LONG]: "over" } }, over: { type: "final" } },
  });
  const def = workflow(
    "child",
    setup({ actors: { kid } }).createMachine({
      id: "m",
      initial: "running",
      states: { running: { invoke: { id: "kid", src: "kid", onDone: "done" } }, done: {} },
    }),
  );
  const { store, runId } = await runThenStop(def, "running");
  const due = await dueOf(store, runId);
  const b = await restoreOn(store, def, runId);
  const at = await when(() => b.status(runId)?.value === "done", later);
  assertKept(at, due, "child Machine");
  await b.stop(runId);
});

// The timer moves the Turn into a mode (ADR-0029): the restored Turn's Allowed picks follow it.
test("an `after` below a state that invokes an Agent is re-armed; the Turn is re-attached, not admitted again, and its Allowed picks follow the mode it enters", async () => {
  const machine = jr2Setup({
    types: {} as { context: Record<string, never> },
    events: [doneEvent, requestReviewEvent],
    actors: { coder: agent(coderDefinition) },
  }).createMachine({
    on: { "agent.fault": {} },
    id: "m",
    context: {},
    initial: "active",
    states: {
      active: {
        invoke: {
          id: "coder",
          src: "coder",
          input: (): AgentTurnInput & AgentTurnPlacement => ({ endpoint: "http://harness.invalid", prompt: "do work" }),
        },
        on: { done: "#m.done" },
        initial: "running",
        states: {
          running: { after: { [LONG]: "review" } },
          review: { on: { request_review: "#m.done" } },
        },
      },
      done: { type: "final" },
    },
  });
  const clients: MockFlueClient[] = [];
  const def: WorkflowDef = {
    name: "agent",
    machine,
    provide: () => {
      const client = new MockFlueClient();
      clients.push(client);
      return { actors: { coder: agentActorWith(() => client, coderDefinition) } };
    },
  };
  const store = await mkStore();
  const a = hostOn(store, clock);
  a.register(def);
  const { runId } = await a.start(def.name);
  // Persisted with the admission ledgered, so the restore re-attaches the Turn.
  for (const t0 = performance.now(); performance.now() - t0 < FOUND; await sleep(2)) {
    const blob = (await store.load(runId))?.snapshot as { agents?: object } | undefined;
    if (blob?.agents && Object.keys(blob.agents).length) break;
  }
  await a.stop(runId);
  const due = await dueOf(store, runId);

  const iid = clients[0]!.admits[0]!.instanceId;

  const b = await restoreOn(store, def, runId);
  // The timer is a timeout of what was left, so before its deadline on `later`, less EARLY, it has
  // not fired. The clock read and the read of the picks have no wait between them.
  if (later() < due - EARLY) {
    assert.deepEqual(b.agentSurface(iid)?.allowed, [], "restored in the mode the timer has not left: it holds Rest");
  }
  const at = await when(() => JSON.stringify(b.status(runId)?.value) === JSON.stringify({ active: "review" }), later);
  assertKept(at, due, "below an Agent's state");
  assert.deepEqual(b.agentSurface(iid)?.allowed, ["done", "request_review"], "the re-armed timer moved the mode");
  const second = clients.at(-1)!;
  assert.equal(second.admits.length, 0, "the Turn was re-attached, not admitted again");
  assert.equal(second.settled.length, 1);
  await b.stop(runId);
});

// ---- Pool's `pollEvery` with a parked worker ------------------------------------------------

type Item = { id: string };
const finish = defineEvent({ name: "finish", input: z.object({}) });
const parkedWorker = jr2Setup({
  types: {} as { context: { item: Item }; input: { item: Item } },
  events: [finish],
}).createMachine({
  id: "workerBody",
  context: ({ input }) => ({ item: input.item }),
  initial: "working",
  states: {
    working: { invoke: { src: "gate", input: ({ context }) => ({ gate: context.item.id }) }, on: { finish: "done" } },
    done: { type: "final" },
  },
});

function pollingPool(items: Item[], claims: string[][]) {
  return pool(parkedWorker, {
    id: "run",
    source: source<Item>({
      next: fromPromise(async ({ input }: { input: PoolNextInput }) => {
        claims.push([...input.active]);
        const item = items.find((i) => !input.active.includes(i.id)) ?? null;
        if (item) items.splice(items.indexOf(item), 1);
        return { item, open: 0 };
      }),
      pollEvery: LONG,
    }),
    itemId: (i) => i.id,
    cap: 4,
    itemInput: (i) => ({ item: i }),
  });
}

test("Pool's `pollEvery` keeps polling after a restore, after the remaining time", async () => {
  const items: Item[] = [{ id: "F-1" }];
  const claims: string[][] = [];
  const def = workflow("run", pollingPool(items, claims));
  const { store, runId } = await runThenStop(def, "parked");
  const due = await dueOf(store, runId);
  const before = claims.length;

  // The set changes while the Orchestrator is down; only the poll can see it.
  items.push({ id: "F-2" });
  const b = await restoreOn(store, def, runId);
  const at = await when(() => claims.length > before, later);
  assertKept(at, due, "Pool poll");
  // …and it claimed the new item, beside the parked worker F-1.
  await when(() => (b.status(runId)?.context as { active: string[] }).active.length === 2);
  assert.deepEqual((b.status(runId)?.context as { active: string[] }).active, ["F-1", "F-2"]);
  // …and keeps polling: the next period is armed again, a full period after the poll. No test waits
  // for LONG, so the saved deadline of the next poll is the measure: the timer was armed not before
  // the poll and not after this read.
  let next: number | undefined;
  for (const t0 = performance.now(); performance.now() - t0 < FOUND && next === undefined; await sleep(5)) {
    next = (await savedTimers(store, runId)).find((t) => t.deadline > due + LONG / 2)?.deadline;
  }
  assert.ok(
    next !== undefined && next >= due - EARLY + LONG && next <= later() + LONG + EARLY,
    `the next poll is due ${next === undefined ? "never" : Math.round(next - due)} ms after the first, and a period is ${LONG}`,
  );
  await b.stop(runId);
});
