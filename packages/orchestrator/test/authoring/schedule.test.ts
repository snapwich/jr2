// The Schedule (ADR-0017): the Source adapter for time. Its `next` against a clock that the test
// holds, the refusals of `schedule()`, of `pool()` and of the load walk, and a real standing Pool
// over a Schedule, through a RunHost and an in-memory store.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createActor, toPromise, type AnyActorLogic } from "xstate";
import { z } from "zod";
import { defineEvent } from "../../src/turns/define-event.ts";
import { dispatch } from "../../src/effects/dispatch-effect.ts";
import { pool, standingPoolOf, type PoolNextInput, type SourceSpec } from "../../src/authoring/pool.ts";
import {
  schedule,
  scheduleOf,
  scheduleSource,
  SCHEDULE_POLL_MS,
  type ScheduleSpec,
  type Tick,
} from "../../src/authoring/schedule.ts";
import { scheduleRefusals } from "../../src/assembly/assembly-checks.ts";
import type { JR2Config } from "../../src/config/config.ts";
import { RunHost, type WorkflowDef } from "../../src/runs/run-host.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import type { SnapshotStore } from "../../src/runs/snapshot-store.ts";
import { mkStore } from "../_fixtures.ts";

const at = (iso: string) => Date.parse(iso);
const MIN = 60_000;
const HOUR = 60 * MIN;

/** 03:00 each Monday in Denver, which is 10:00 UTC in winter. */
const weekly: ScheduleSpec = { id: "deps-weekly", cron: "0 3 * * 1", timeZone: "America/Denver", maxLate: "6d" };

/** Ask a Schedule's `next` at the time `now`. */
function ask(
  spec: ScheduleSpec,
  now: number,
  known: Partial<Pick<PoolNextInput, "active" | "settled">> = {},
): Promise<Tick | null> {
  const source = scheduleSource(spec, { now: () => now, pollEvery: SCHEDULE_POLL_MS });
  const input: PoolNextInput = { active: [], settled: [], input: {}, ...known };
  return toPromise(createActor(source.next as AnyActorLogic, { input }).start()) as Promise<Tick | null>;
}

// --- 1. `next` ---------------------------------------------------------------------------------------

test("next gives the latest due time as a tick: its id is the Schedule's id and the due time, in UTC", async () => {
  assert.deepEqual(await ask(weekly, at("2026-12-30T00:00:00Z")), {
    id: "deps-weekly@2026-12-28T10:00:00Z",
    at: "2026-12-28T10:00:00Z",
  });
});

test("a tick is due at its time and not before it", async () => {
  const wide: ScheduleSpec = { ...weekly, maxLate: "1w" };
  assert.equal((await ask(wide, at("2026-12-28T10:00:00.000Z")))?.at, "2026-12-28T10:00:00Z");
  assert.equal((await ask(wide, at("2026-12-28T10:00:00.400Z")))?.at, "2026-12-28T10:00:00Z");
  // One millisecond before, the latest due time is that of the week before.
  assert.equal((await ask(wide, at("2026-12-28T09:59:59.999Z")))?.at, "2026-12-21T10:00:00Z");
});

test("a tick older than maxLate is dropped, and a tick of exactly that age is not", async () => {
  const strict: ScheduleSpec = { ...weekly, maxLate: "1h" };
  const due = at("2026-12-28T10:00:00Z");
  assert.equal((await ask(strict, due + 59 * MIN))?.at, "2026-12-28T10:00:00Z");
  assert.equal((await ask(strict, due + HOUR))?.at, "2026-12-28T10:00:00Z");
  assert.equal(await ask(strict, due + HOUR + 1), null);
  // The tick of last week never comes back.
  assert.equal(await ask(strict, due + 3 * 24 * HOUR), null);
});

test("next gives no tick that a worker has or that settled, and never an older one in its place", async () => {
  const minute: ScheduleSpec = { id: "m", cron: "* * * * *", timeZone: "UTC", maxLate: "1h" };
  const now = at("2026-12-28T10:05:30Z");
  const latest = "m@2026-12-28T10:05:00Z";
  assert.equal((await ask(minute, now))?.id, latest);
  assert.equal(await ask(minute, now, { active: [latest] }), null);
  // Five ticks came and none ran: the Pool gets one item, and nothing after it settles.
  assert.equal(await ask(minute, now, { settled: [latest] }), null);
});

test("at a change to daylight saving time, a local time that does not exist and one that occurs two times are each due one time", async () => {
  // 02:30 does not exist in Denver on 2027-03-14: the tick is due at 03:00 MDT.
  const gap: ScheduleSpec = { id: "gap", cron: "30 2 * * *", timeZone: "America/Denver", maxLate: "1d" };
  assert.equal((await ask(gap, at("2027-03-14T12:00:00Z")))?.at, "2027-03-14T09:00:00Z");
  assert.equal((await ask(gap, at("2027-03-14T08:59:00Z")))?.at, "2027-03-13T09:30:00Z");
  // 01:30 occurs two times on 2027-11-07: the tick is due at the first (MDT), and not at the second (MST).
  const twice: ScheduleSpec = { id: "twice", cron: "30 1 * * *", timeZone: "America/Denver", maxLate: "1d" };
  assert.equal((await ask(twice, at("2027-11-07T07:31:00Z")))?.at, "2027-11-07T07:30:00Z");
  assert.equal((await ask(twice, at("2027-11-07T08:31:00Z")))?.at, "2027-11-07T07:30:00Z");
  assert.equal((await ask(twice, at("2027-11-08T08:31:00Z")))?.at, "2027-11-08T08:30:00Z");
});

// --- 2. What `schedule()` refuses ---------------------------------------------------------------------

test("schedule() refuses what it cannot read, naming the fix", () => {
  const refuses = (spec: Record<string, unknown>, text: RegExp) =>
    assert.throws(() => schedule({ ...weekly, ...spec } as never), text);
  refuses({ id: "" }, /schedule\(\): it has no id/);
  refuses({ id: undefined }, /schedule\(\): it has no id/);
  // Seconds, a name, and too few fields.
  refuses(
    { cron: "0 0 3 * * 1" },
    /schedule\("deps-weekly"\): its cron "0 0 3 \* \* 1" is not an expression of 5 fields/,
  );
  refuses({ cron: "@weekly" }, /not an expression of 5 fields/);
  refuses({ cron: "0 3 * *" }, /not an expression of 5 fields/);
  refuses({ cron: "61 3 * * 1" }, /its cron "61 3 \* \* 1" does not parse/);
  refuses({ timeZone: undefined }, /it has no timeZone/);
  refuses({ timeZone: "Mars/Olympus" }, /its timeZone "Mars\/Olympus" is not an IANA time zone/);
  refuses({ maxLate: undefined }, /its maxLate undefined is not a duration/);
  refuses({ maxLate: "soon" }, /its maxLate "soon" is not a duration/);
  refuses({ maxLate: "90s" }, /its maxLate "90s" is not a duration/);
  refuses({ maxLate: "1m" }, /its maxLate "1m" is shorter than "2m"/);
  assert.match(
    (() => {
      try {
        schedule({ ...weekly, maxLate: "1m" });
      } catch (err) {
        return String(err);
      }
      return "";
    })(),
    /\(ADR-0017\)$/,
  );
});

test("a Schedule is a pull Source that a parked Pool asks each minute, and it says what it is", () => {
  const source = schedule(weekly);
  assert.equal(source.pollEvery, 60_000);
  assert.equal(typeof source.next, "object");
  assert.deepEqual(scheduleOf(source), { ...weekly, maxLateMs: 6 * 24 * HOUR });
  assert.deepEqual(scheduleOf({ ...source }), { ...weekly, maxLateMs: 6 * 24 * HOUR }, "a spread keeps the mark");
  assert.equal(scheduleOf({ next: source.next }), undefined);
});

// --- 3. What `pool()` and the load walk refuse ---------------------------------------------------------

const finish = defineEvent({ name: "finish", input: z.object({}) });
const depsDoor = z.object({ dueAt: z.string() });
const deps = jr2Setup({ types: {} as { context: { body: unknown } }, events: [finish] }).createMachine({
  id: "deps",
  input: depsDoor,
  context: ({ input }) => ({ body: input }),
  initial: "waiting",
  states: {
    waiting: { invoke: { src: "gate", id: "ctl" }, on: { finish: "done" } },
    done: { type: "final" },
  },
});

function weeklyPool(source: SourceSpec<Tick> = schedule(weekly)) {
  return pool(dispatch("deps", { input: depsDoor, wait: true }), {
    id: "deps-weekly",
    standing: true,
    cap: 1,
    source,
    itemId: (tick: Tick) => tick.id,
    itemInput: (tick: Tick) => ({ dueAt: tick.at }),
  });
}

test("pool() refuses a Schedule on a Pool that does not stand, and an itemId that is not the tick's id", () => {
  const base = { cap: 1, source: schedule(weekly), itemId: (tick: Tick) => tick.id };
  assert.throws(
    () => pool(deps, base as never),
    /pool\("pool"\): a Schedule needs a standing Pool of runs .*would end before the first tick/,
  );
  assert.throws(
    () =>
      pool(dispatch("deps", { input: depsDoor, wait: true }), {
        ...base,
        standing: true,
        itemId: (tick: Tick) => tick.at,
      }),
    /its source is a Schedule, and a tick carries the key of its run: `itemId: \(tick\) => tick\.id`/,
  );
  // What passes says its Schedule to the load walk.
  assert.deepEqual(standingPoolOf(weeklyPool())?.schedule, { ...weekly, maxLateMs: 6 * 24 * HOUR });
});

test("the load walk refuses a Schedule whose maxLate is not shorter than runs.retain, with both fixes", () => {
  const workflow = (maxLate: ScheduleSpec["maxLate"]) => [
    { name: "deps-weekly", machine: weeklyPool(schedule({ ...weekly, maxLate })) },
  ];
  const config = (retain: string) => ({ runs: { retain } }) as unknown as JR2Config;
  assert.deepEqual(scheduleRefusals(workflow("6d"), undefined), []);
  assert.deepEqual(scheduleRefusals(workflow("29d"), undefined), []);
  const byDefault = scheduleRefusals(workflow("30d"), undefined);
  assert.equal(byDefault.length, 1);
  assert.match(
    byDefault[0]!,
    /^workflow "deps-weekly": the Schedule "deps-weekly" has maxLate "30d", which is not shorter than runs\.retain \("30d", the default\)/,
  );
  assert.match(byDefault[0]!, /give the Schedule a shorter maxLate, or keep ended runs for longer in jr2\.config\.ts/);
  // The Instance's own `runs.retain` moves the limit.
  assert.deepEqual(scheduleRefusals(workflow("30d"), config("90d")), []);
  assert.match(scheduleRefusals(workflow("13w"), config("90d"))[0]!, /maxLate "13w".*runs\.retain \("90d"\)/);
  assert.match(scheduleRefusals(workflow("6d"), config("2d"))[0]!, /maxLate "6d".*runs\.retain \("2d"\)/);
  // A standing Pool with another Source has no line.
  assert.deepEqual(scheduleRefusals([{ name: "deps", machine: deps }], undefined), []);
});

// --- 4. A standing Pool over a Schedule ---------------------------------------------------------------

const def = (name: string, machine: unknown, assembly = "a"): WorkflowDef => ({
  name,
  machine: machine as never,
  provide: () => ({}),
  assembly,
});

const hosts: RunHost[] = [];
after(async () => {
  for (const host of hosts) {
    await host.close();
    for (const s of host.list()) await host.stop(s.runId);
  }
});

/** About 10 s at the least: a loaded computer can be slow, and a condition that holds returns at once. */
async function until(pred: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 2_000; i++) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`never: ${what}`);
}

/** The key of each run of `workflow` that the store holds, in any status. */
function keysIn(store: SnapshotStore, workflow: string): string[] {
  const db = (store as unknown as { db: { prepare(s: string): { all(...a: unknown[]): unknown[] } } }).db;
  return db
    .prepare(`SELECT dispatch_effect FROM machine_snapshots WHERE dispatch_workflow = ?`)
    .all(workflow)
    .map((r) => (r as { dispatch_effect: string }).dispatch_effect)
    .sort();
}

test("a standing Pool over a Schedule starts one run for a tick, holds the next tick while cap is full, and starts no second run after a hand-over", async () => {
  let now = at("2026-12-28T10:00:30Z");
  const everyMinute = () =>
    weeklyPool(
      scheduleSource(
        { id: "deps-weekly", cron: "* * * * *", timeZone: "UTC", maxLate: "2m" },
        { now: () => now, pollEvery: 10 },
      ),
    );
  const store = await mkStore();
  const host = new RunHost({ store });
  hosts.push(host);
  host.register(def("deps-weekly", everyMinute()));
  host.register(def("deps", deps));
  const live = () => host.list().filter((s) => s.workflow === "deps");
  const keyOf = (runId: string) => host.status(runId)?.dispatchedBy?.key;
  const quiet = () => new Promise((r) => setTimeout(r, 60));

  // The Pool starts, and the tick that is due starts one run. Its body is what `itemInput` made.
  await host.keepStanding("boot");
  await until(() => live().length === 1, "the run of the first tick");
  const first = live()[0]!;
  assert.equal(keyOf(first.runId), "deps-weekly@2026-12-28T10:00:00Z");
  assert.equal((first.context as { body: { dueAt: string } }).body.dueAt, "2026-12-28T10:00:00Z");

  // The next tick comes while the run is live: `cap: 1` holds it, through many polls.
  now = at("2026-12-28T10:01:30Z");
  await quiet();
  assert.deepEqual(keysIn(store, "deps"), ["deps-weekly@2026-12-28T10:00:00Z"]);
  // The run ends, and the tick that waited starts.
  host.sendToGate(first.runId, "ctl", { type: "finish" });
  await until(() => live().some((s) => keyOf(s.runId) === "deps-weekly@2026-12-28T10:01:00Z"), "the second tick");
  const second = live().find((s) => keyOf(s.runId) === "deps-weekly@2026-12-28T10:01:00Z")!;

  // The second run ends. The Pool polls on, and starts nothing for a tick that settled.
  host.sendToGate(second.runId, "ctl", { type: "finish" });
  await until(() => live().length === 0, "no live run");
  await quiet();
  assert.equal(keysIn(store, "deps").length, 2);

  // A publish hands the Pool over. The new run does not know which tick settled: it asks for the
  // tick again, the key finds the run that ended, and no second run starts.
  const old = host.list().find((s) => s.workflow === "deps-weekly")!.runId;
  host.register(def("deps-weekly", everyMinute(), "b"));
  await host.keepStanding("publish");
  const next = host.list().find((s) => s.workflow === "deps-weekly")!;
  assert.notEqual(next.runId, old);
  await quiet();
  assert.equal(keysIn(store, "deps").length, 2, "the tick that ran has one run");
  assert.equal(host.list().filter((s) => s.workflow === "deps-weekly").length, 1, "the Pool stands");

  // Ten minutes with no poll: the Pool starts one run, for the latest tick, and none for the nine before it.
  now = at("2026-12-28T10:11:30Z");
  await until(() => live().length === 1, "the run of the latest tick");
  await quiet();
  assert.deepEqual(keysIn(store, "deps"), [
    "deps-weekly@2026-12-28T10:00:00Z",
    "deps-weekly@2026-12-28T10:01:00Z",
    "deps-weekly@2026-12-28T10:11:00Z",
  ]);
});
