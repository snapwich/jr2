// The `command` Effect (ADR-0067), through the real `jr2Setup` walk and the real `RunHost`: an actor
// slot whose output the Machine routes on, an intent row on disk before the call, D1 on state exit,
// and a restore that re-attaches by id or settles `unknown` — never a second run. A fake Harness
// exec is settled by hand; one test runs real processes through the Harness's own `ExecCalls`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assign } from "xstate";
import { z } from "zod";
import { defineEvent } from "../../src/turns/define-event.ts";
import { ExecCalls } from "@jr2/harness/exec-calls";
import { testChildren } from "@jr2/harness/test-children";
import { arg, type CommandOutput, type EffectLogic, type EffectRow } from "../../src/effects/effect.ts";
import type { ExecCall } from "@jr2/agent-protocol/wire";
import { ExecBusy, ExecNotSent, type ExecPort, type ExecPortFactory } from "../../src/turns/exec-port.ts";
import { commandWith } from "../../src/effects/command-effect.ts";
import type { CommandInput } from "../../src/effects/command-parts.ts";
import { agentActorWith } from "../../src/turns/actor.ts";
import { RunHost, type RunFeedEvent, type WorkflowDef } from "../../src/runs/run-host.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import type { SnapshotStore } from "../../src/runs/snapshot-store.ts";
import { callsPort, fakeWorkspace, FakeHarnessExec, handles, instantly, ran } from "../_effects.ts";
import { placementKey } from "../../src/cluster/placement-key.ts";
import { coderDefinition, mkStore, MockFlueClient, waitFor } from "../_fixtures.ts";

const go = defineEvent({ name: "go", input: z.object({ filter: z.string() }) });
const leave = defineEvent({ name: "leave", input: z.object({}) });
const begin = defineEvent({ name: "begin", input: z.object({}) });
const build = defineEvent({ name: "build", input: z.object({}) });

type Ctx = { filter?: string; result?: CommandOutput; fault?: string };

/** The Worktree a command names. `null` names none. */
const RUN = "/work/app/run-1";
type Named = `/work/${string}/${string}` | null;
const worktreeOf = (named: Named) => (named === null ? {} : { worktree: named });

/** The real calls, in this package's folder. The test host has no `/work`, so the start loses its
 * Worktree. */
const hereIn = (calls: ExecCalls): ExecPort => {
  const port = callsPort(calls);
  return {
    ...port,
    startCall: (id, n, { worktree: _worktree, ...req }, bytes, signal) =>
      port.startCall(id, n, req as ExecCall, bytes, signal),
  };
};
const callsIn = (work?: string) =>
  new ExecCalls({ children: testChildren(work ? { work } : {}), workRoot: process.cwd() });

function machineWith(factory: ExecPortFactory, repos?: Record<string, string>, named: Named = RUN) {
  const tests = commandWith(factory, ["pnpm", "test", "--filter", arg("filter")], { timeout: "90s", tail: 100 });
  return jr2Setup({
    types: {} as { context: Ctx },
    events: [go, leave],
    actors: { ws: fakeWorkspace(handles(repos)), tests },
  }).createMachine({
    id: "wf",
    context: {},
    invoke: { src: "ws" },
    initial: "waiting",
    states: {
      waiting: {
        invoke: { src: "gate", id: "start" },
        on: { go: { target: "running", actions: assign({ filter: ({ event }) => event.filter }) } },
      },
      running: {
        invoke: [
          {
            src: "tests",
            input: ({ context }) => ({ filter: context.filter!, ...worktreeOf(named) }),
            onDone: { target: "done", actions: assign({ result: ({ event }) => event.output }) },
            onError: {
              target: "faulted",
              actions: assign({ fault: ({ event }) => (event.error as Error).message }),
            },
          },
          { src: "gate", id: "ctl" },
        ],
        on: { leave: "left" },
      },
      done: {},
      left: {},
      faulted: {},
    },
  });
}

const defOf = (factory: ExecPortFactory, repos?: Record<string, string>, named?: Named): WorkflowDef => ({
  name: "fx",
  machine: machineWith(factory, repos, named),
  provide: () => ({}),
});

type Rig = { host: RunHost; store: SnapshotStore; runId: string; feed: RunFeedEvent[] };

async function started(
  factory: ExecPortFactory,
  store?: SnapshotStore,
  repos?: Record<string, string>,
  named?: Named,
): Promise<Rig> {
  const s = store ?? (await mkStore());
  const host = new RunHost({ store: s });
  host.register(defOf(factory, repos, named));
  const { runId } = await host.start("fx");
  const feed: RunFeedEvent[] = [];
  host.subscribe(runId, (ev) => feed.push(ev));
  host.sendToGate(runId, "start", { type: "go", filter: "unit; rm -rf /" });
  return { host, store: s, runId, feed };
}

/** Every ledger the store was asked to save, in order: what reached the disk, row by row. */
function savedLedgers(store: SnapshotStore): Array<Record<string, EffectRow>> {
  const saved: Array<Record<string, EffectRow>> = [];
  const save = store.save.bind(store);
  store.save = (runId, blob, status) => {
    saved.push(structuredClone((blob as { effects?: Record<string, EffectRow> }).effects ?? {}));
    return save(runId, blob, status);
  };
  return saved;
}

const ledger = async (store: SnapshotStore, runId: string): Promise<Record<string, EffectRow>> =>
  ((await store.load(runId))?.snapshot as { effects?: Record<string, EffectRow> }).effects ?? {};
const valueOf = (rig: Rig) => rig.host.status(rig.runId)?.value;
const contextOf = (rig: Rig) => rig.host.status(rig.runId)?.context as Ctx;

test("a command runs in its Workspace's Harness: argv filled by name, one argument each, in the Worktree that its input names", async () => {
  const fake = new FakeHarnessExec();
  const rig = await started(fake.factory);
  await waitFor(() => fake.starts.length === 1);
  const [exec] = fake.starts;
  assert.deepEqual(exec!.req, {
    call: "program",
    argv: ["pnpm", "test", "--filter", "unit; rm -rf /"],
    worktree: RUN,
    timeoutMs: 90_000,
    // The last half of it holds a tail of 100 characters.
    maxOutput: 608,
  });
  assert.equal(exec!.endpoint, "http://harness.invalid", "the Workspace's Harness");
  fake.write("ok 1\n");
  fake.settle({ outcome: "exited", code: 1, stdout: "ok 1\nnot ok 2\n", stderr: "1 failed\n" });
  await waitFor(() => valueOf(rig) === "done");
  assert.deepEqual(contextOf(rig).result, ran(1, "ok 1\nnot ok 2\n", "1 failed\n"));
  // The feed carries the start, the stream, and the output.
  const lines = rig.feed.filter((e) => e.kind === "effect").map((e) => (e as { stage: string }).stage);
  assert.deepEqual(lines, ["started", "output", "settled"]);
});

test("a command whose Harness has no room for its output waits and starts one time (ADR-0067)", async () => {
  const fake = new FakeHarnessExec();
  // No room until the wait is told: jr2 tells it after `TELL_WAIT_MS`, and the back-off is random, so a
  // count of refusals can end before that.
  let room = false;
  let refused = 0;
  const factory: ExecPortFactory = (endpoint) => {
    const port = fake.port(endpoint);
    const startCall: typeof port.startCall = async (...call) => {
      if (!room) {
        refused += 1;
        throw new ExecBusy("no room; nothing started");
      }
      return port.startCall(...call);
    };
    return { ...port, startCall };
  };
  const rig = await started(factory);
  const waiting = () => rig.host.status(rig.runId)!.waiting;
  await waitFor(() => waiting().length === 1);
  const [wait] = waiting();
  assert.ok(wait!.on === "effect");
  assert.deepEqual([wait!.child, wait!.message], ["", "no room; nothing started"]);
  assert.equal(fake.starts.length, 0);
  room = true;
  await waitFor(() => fake.starts.length === 1);
  assert.deepEqual(waiting(), []);
  fake.settle({ outcome: "exited", code: 0, stdout: "ok\n", stderr: "" });
  await waitFor(() => valueOf(rig) === "done");
  assert.deepEqual(contextOf(rig).result, ran(0, "ok\n", ""));
  assert.ok(refused > 1, "it was asked again");
  assert.equal(fake.starts.length, 1);
});

test("a command goes on its Workspace Harness's mutual TLS when the host has a pinned config for the placement (ADR-0058)", async () => {
  const fake = new FakeHarnessExec();
  const given: Array<{ pinned?: unknown }> = [];
  const factory: ExecPortFactory = (endpoint, pinned) => {
    given.push(pinned ? { pinned } : {});
    return fake.port(endpoint);
  };
  const pinned = { own: placementKey(Buffer.alloc(32, 1), "ws-1"), harnessKey: "" };
  const host = new RunHost({
    store: await mkStore(),
    harnessPinned: (placement) => {
      if (placement !== "ws-1") throw new Error(`no placement ${placement}`);
      return pinned;
    },
  });
  host.register(defOf(factory));
  const { runId } = await host.start("fx");
  host.sendToGate(runId, "start", { type: "go", filter: "unit" });
  await waitFor(() => fake.starts.length === 1);
  assert.equal(given.length, 1);
  assert.equal(given[0]!.pinned, pinned, "the exec port is given the placement's pinned config");
  await host.stop(runId);
});

test("a seam that cannot resolve the placement fails the Effect before any call leaves (ADR-0058)", async () => {
  const fake = new FakeHarnessExec();
  const host = new RunHost({
    store: await mkStore(),
    harnessPinned: (placement) => {
      throw new Error(`no mutual TLS for ${placement}`);
    },
  });
  host.register(defOf(fake.factory));
  const { runId } = await host.start("fx");
  host.sendToGate(runId, "start", { type: "go", filter: "unit" });
  await waitFor(() => host.status(runId)?.value === "faulted");
  assert.match((host.status(runId)?.context as Ctx).fault!, /no mutual TLS for ws-1/);
  assert.equal(fake.starts.length, 0, "nothing was started on the plain path");
  await host.stop(runId);
});

test("write-ahead: the intent row is on disk, with the snapshot that holds the Effect, before the call leaves", async () => {
  const fake = new FakeHarnessExec();
  const store = await mkStore();
  const seen: Array<{ row?: EffectRow; child: boolean }> = [];
  // What the store holds at the moment the call leaves: read synchronously inside `start`.
  const watching: ExecPortFactory = (endpoint) => {
    const port = fake.port(endpoint);
    return {
      ...port,
      startCall: async (id, n, req, bytes, signal) => {
        const [row] = await store.live();
        const blob = row!.snapshot as { effects?: Record<string, EffectRow>; snapshot: unknown };
        seen.push({ row: blob.effects?.[id], child: JSON.stringify(blob.snapshot).includes(id) });
        return port.startCall(id, n, req, bytes, signal);
      },
    };
  };
  const rig = await started(watching, store);
  await waitFor(() => seen.length === 1);
  assert.equal(seen[0]!.row?.state, "intent");
  assert.ok(seen[0]!.child, "the same persist holds the Effect child and its id");
  const saved = savedLedgers(store);
  fake.settle({ outcome: "exited", code: 0, tail: "" });
  await waitFor(() => valueOf(rig) === "done");
  assert.ok(
    saved.some((rows) => Object.values(rows).some((r) => r.state === "settled")),
    "the settled row reached the disk",
  );
  // The settled row rides the persist that carries its transition, and stays: the record of what ran.
  const blob = (await store.load(rig.runId))!.snapshot as { snapshot: { value?: unknown } };
  assert.equal(blob.snapshot.value, "done", "this persist carries the transition");
  const rows = Object.values(await ledger(store, rig.runId));
  assert.deepEqual(
    rows.map((r) => [r.state, r.slot, (r as { output?: unknown }).output]),
    [["settled", "tests", ran(0, "")]],
    "and it holds the settled row",
  );
});

test("D1: its state exits while it runs — the exec is killed, the ledger and the feed say `outcome unknown`, the Machine hears nothing", async () => {
  const fake = new FakeHarnessExec();
  const store = await mkStore();
  const saved = savedLedgers(store);
  const rig = await started(fake.factory, store);
  await waitFor(() => fake.starts.length === 1);
  rig.host.sendToGate(rig.runId, "ctl", { type: "leave" });
  await waitFor(() => fake.kills.length === 1);
  assert.equal(fake.kills[0], fake.starts[0]!.id);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(valueOf(rig), "left");
  assert.equal(contextOf(rig).result, undefined, "the Machine never got the abort");
  assert.deepEqual(
    saved.flatMap((rows) => Object.values(rows).map((r) => r.state)).filter((s, i, all) => s !== all[i - 1]),
    ["intent", "aborted"],
    "the abort reached the ledger on disk",
  );
  assert.deepEqual(
    Object.values(await ledger(store, rig.runId)).map((r) => r.state),
    ["aborted"],
    "and it stays there: the record that it was cut",
  );
  const aborted = rig.feed.find((e) => e.kind === "effect" && e.stage === "aborted");
  assert.match((aborted as { text: string }).text, /outcome unknown/);
});

test("D1: a cancel mid-command kills the exec, and the aborted row reaches the disk before the run is untracked", async () => {
  const fake = new FakeHarnessExec();
  const store = await mkStore();
  const rig = await started(fake.factory, store);
  await waitFor(() => fake.starts.length === 1);
  await rig.host.cancel(rig.runId);
  await waitFor(() => fake.kills.length === 1);
  assert.equal(fake.kills[0], fake.starts[0]!.id);
  const stored = await store.load(rig.runId);
  assert.equal(stored?.status, "cancelled");
  assert.deepEqual(
    Object.values(await ledger(store, rig.runId)).map((r) => r.state),
    ["aborted"],
    "the cancel's final save carries the abort",
  );
});

test("park is not an exit: the exec runs on, and the restored run re-attaches by id — one run", async () => {
  const fake = new FakeHarnessExec();
  const rig = await started(fake.factory);
  await waitFor(() => fake.starts.length === 1);
  fake.write("half\n");
  await rig.host.stop(rig.runId);
  assert.deepEqual(fake.kills, [], "a park kills nothing");

  const host = new RunHost({ store: rig.store });
  host.register(defOf(fake.factory));
  const { reattached } = await host.restore();
  assert.deepEqual(reattached, [rig.runId]);
  await waitFor(() => fake.reads.filter((r) => r.offset === undefined).length === 1);
  fake.settle({ outcome: "exited", code: 0, tail: "half\nall\n" });
  await waitFor(() => host.status(rig.runId)?.value === "done");
  assert.equal(fake.starts.length, 1, "started once, across the restart");
  assert.deepEqual((host.status(rig.runId)?.context as Ctx).result, ran(0, "half\nall\n"));
});

test("restore after the Harness lost it: output `unknown`, routed by the Machine — never run again", async () => {
  const fake = new FakeHarnessExec();
  const rig = await started(fake.factory);
  await waitFor(() => fake.starts.length === 1);
  await rig.host.stop(rig.runId);
  fake.forgetAll();

  const host = new RunHost({ store: rig.store });
  host.register(defOf(fake.factory));
  await host.restore();
  await waitFor(() => host.status(rig.runId)?.value === "done");
  const result = (host.status(rig.runId)?.context as Ctx).result;
  assert.equal(result?.outcome, "unknown");
  assert.match((result as { reason: string }).reason, /not run again/);
  assert.equal(fake.starts.length, 1);
});

test("restore of a settled row whose transition was not saved: the output is delivered, nothing is called", async () => {
  const fake = new FakeHarnessExec();
  const rig = await started(fake.factory);
  await waitFor(() => fake.starts.length === 1);
  await rig.host.stop(rig.runId);
  // The settled row reached the disk; the transition it drives did not.
  const stored = (await rig.store.load(rig.runId))!.snapshot as { effects: Record<string, EffectRow> };
  const [id] = Object.keys(stored.effects);
  stored.effects[id!] = {
    ...stored.effects[id!]!,
    state: "settled",
    output: ran(0, ""),
  } as EffectRow;
  await rig.store.save(rig.runId, stored);

  const host = new RunHost({ store: rig.store });
  host.register(defOf(fake.factory));
  await host.restore();
  await waitFor(() => host.status(rig.runId)?.value === "done");
  assert.equal(fake.starts.length, 1);
  assert.equal(fake.reads.filter((r) => r.offset === undefined).length, 0, "not even a read");
});

test("refused outside a Workspace, and under Repo Slots with no Worktree named: an error, never output", async () => {
  const fake = new FakeHarnessExec();
  const tests = commandWith(fake.factory, ["true"]);
  const bare = jr2Setup({ types: {} as { context: Ctx }, events: [begin], actors: { tests } }).createMachine({
    id: "bare",
    context: {},
    initial: "waiting",
    states: {
      waiting: { invoke: { src: "gate", id: "start" }, on: { begin: "running" } },
      running: {
        invoke: {
          src: "tests",
          onError: { target: "faulted", actions: assign({ fault: ({ event }) => (event.error as Error).message }) },
        },
      },
      faulted: {},
    },
  });
  const host = new RunHost({ store: await mkStore() });
  host.register({ name: "bare", machine: bare, provide: () => ({}) });
  const { runId } = await host.start("bare");
  host.sendToGate(runId, "start", { type: "begin" });
  await waitFor(() => host.status(runId)?.value === "faulted");
  assert.match((host.status(runId)?.context as Ctx).fault!, /not inside a workspace\(\)/);

  const two = { app: "/work/app", docs: "/work/docs" };
  const none = await started(fake.factory, undefined, two, null);
  await waitFor(() => valueOf(none) === "faulted");
  assert.match(contextOf(none).fault!, /Repo Slots \(app, docs\) and its input names no `worktree`/);
  assert.equal(fake.starts.length, 0);

  await started(fake.factory, undefined, two, "/work/docs/b");
  await waitFor(() => fake.starts.length === 1);
  assert.equal(fake.starts[0]!.req.worktree, "/work/docs/b");
});

test("a command in a Workspace with no Repo Slot runs in /work, named, never the image's WORKDIR (ADR-0051)", async () => {
  const fake = new FakeHarnessExec();
  await started(fake.factory, undefined, {}, null);
  await waitFor(() => fake.starts.length === 1);
  const { req } = fake.starts[0]!;
  assert.deepEqual([req.worktree, req.cwd], [undefined, undefined], "a call with neither runs in the work root");
});

test("real processes through the Harness's own exec: a metacharacter stays inside its one argument", async () => {
  const calls = callsIn();
  const echo = commandWith(
    () => hereIn(calls),
    [process.execPath, "-e", "console.log(JSON.stringify(process.argv.slice(1)))", arg("filter")],
  );
  const machine = jr2Setup({
    types: {} as { context: Ctx },
    events: [go],
    actors: { ws: fakeWorkspace(handles()), echo },
  }).createMachine({
    id: "real",
    context: {},
    invoke: { src: "ws" },
    initial: "waiting",
    states: {
      waiting: {
        invoke: { src: "gate", id: "start" },
        on: { go: { target: "running", actions: assign({ filter: ({ event }) => event.filter }) } },
      },
      running: {
        invoke: {
          src: "echo",
          input: ({ context }) => ({ filter: context.filter!, worktree: RUN }),
          onDone: { target: "done", actions: assign({ result: ({ event }) => event.output }) },
        },
      },
      done: {},
    },
  });
  const host = new RunHost({ store: await mkStore() });
  host.register({ name: "real", machine, provide: () => ({}) });
  const { runId } = await host.start("real");
  host.sendToGate(runId, "start", { type: "go", filter: "a; echo pwned $(id) | cat" });
  await waitFor(() => host.status(runId)?.value === "done");
  const result = (host.status(runId)?.context as Ctx).result!;
  assert.equal(result.outcome, "exited");
  assert.deepEqual(JSON.parse((result as { stdout: string }).stdout), ["a; echo pwned $(id) | cat"]);
});

test("the ledger keeps every row, and drops each output tail once its transition is saved: a loop does not grow the blob by its tails", async () => {
  // Each pass settles at once, with a large tail, then re-enters the state that runs it.
  const tail = "x".repeat(50_000);
  const instant: ExecPortFactory = () => instantly(tail);
  const loop = commandWith(instant, ["make"], { tail: tail.length });
  const machine = jr2Setup({
    types: {} as { context: { n: number } },
    events: [begin],
    actors: { ws: fakeWorkspace(handles()), loop },
  }).createMachine({
    id: "loop",
    context: { n: 0 },
    invoke: { src: "ws" },
    initial: "waiting",
    states: {
      waiting: { invoke: { src: "gate", id: "start" }, on: { begin: "running" } },
      running: {
        invoke: {
          src: "loop",
          input: { worktree: RUN },
          onDone: [
            { guard: ({ context }) => context.n >= 4, target: "done" },
            { target: "running", reenter: true, actions: assign({ n: ({ context }) => context.n + 1 }) },
          ],
        },
      },
      done: {},
    },
  });
  const store = await mkStore();
  const saved = savedLedgers(store);
  const host = new RunHost({ store });
  host.register({ name: "loop", machine, provide: () => ({}) });
  const { runId } = await host.start("loop");
  host.sendToGate(runId, "start", { type: "begin" });
  await waitFor(() => host.status(runId)?.value === "done");
  assert.equal((host.status(runId)?.context as { n: number }).n, 4, "five passes");
  const rows = Object.values(await ledger(store, runId));
  assert.equal(rows.length, 5, "one row per pass, each by its own id");
  // Each finished row keeps its id, kind and outcome; the tail is on the feed. The last pass's row
  // still has its tail on disk: the save that carries its transition is the run's last.
  assert.deepEqual(
    rows.slice(0, 4).map((r) => [r.state, r.kind, r.slot, (r as { output?: unknown }).output]),
    Array.from({ length: 4 }, () => ["settled", "command", "loop", { outcome: "exited", ok: true, code: 0 }]),
  );
  // No save carries more than one tail: the tail of the pass that settles, never the passes before.
  const tails = saved.map((rows) => Object.values(rows).filter((r) => JSON.stringify(r).includes(tail)).length);
  assert.ok(Math.max(...tails) === 1, JSON.stringify(tails));
});

test("a loop below the Agent's state grows the blob by its tails only while the pick is outstanding: the answer drops the chain", async () => {
  // The pick's state runs a command three times (a build loop), then rests. While the pick is
  // outstanding, each pass's output rides the hold's chain whole — an `answer` action may read it
  // after a restore. Once answered, no save carries the chain: one tail stays, the answer's.
  const tail = "y".repeat(20_000);
  const instant: ExecPortFactory = () => instantly(tail);
  const coder = new MockFlueClient();
  const machine = jr2Setup({
    types: {} as { context: { n: number } },
    events: [build],
    actors: {
      ws: fakeWorkspace(handles()),
      coder: agentActorWith(() => coder, coderDefinition),
      make: commandWith(instant, ["make"], { tail: tail.length }),
    },
  }).createMachine({
    on: { "agent.fault": {} },
    id: "held-loop",
    context: { n: 0 },
    invoke: { src: "ws" },
    initial: "working",
    states: {
      working: {
        invoke: { src: "coder", input: { prompt: "Build it.", endpoint: "http://harness.invalid", cwd: RUN } },
        initial: "rest",
        states: {
          rest: {},
          build: {
            invoke: {
              src: "make",
              input: { worktree: RUN },
              onDone: [
                { guard: ({ context }) => context.n >= 2, target: "rest" },
                { target: "build", reenter: true, actions: assign({ n: ({ context }) => context.n + 1 }) },
              ],
            },
          },
        },
        on: { build: ".build" },
      },
    },
  });
  const store = await mkStore();
  const saved: Array<Array<{ chain?: unknown[]; answer?: unknown }>> = [];
  const save = store.save.bind(store);
  store.save = (runId, blob, status) => {
    saved.push(structuredClone((blob as { holds?: Array<{ chain?: unknown[]; answer?: unknown }> }).holds ?? []));
    return save(runId, blob, status);
  };
  const host = new RunHost({ store });
  host.register({ name: "held-loop", machine, provide: () => ({}) });
  const { runId } = await host.start("held-loop");
  await waitFor(() => coder.admits.length === 1);
  const iid = coder.admits[0]!.instanceId;
  const picked = host.sendToAgent(iid, { type: "build" });
  assert.equal(picked.outstanding, true);
  const answered = await host.awaitDelivery(iid, picked.deliveryId!);
  assert.deepEqual(answered?.answer, { kind: "output", actor: "make", output: ran(0, tail) });
  assert.equal((host.status(runId)?.context as { n: number }).n, 2, "three passes");
  // While outstanding: the chain grew by one whole link per pass. The third pass's link is read in
  // the save that answers, so no save holds three.
  const lengths = [...new Set(saved.map((holds) => holds[0]?.chain?.length ?? 0))].filter((n) => n > 0);
  assert.deepEqual(lengths, [1, 2], "one link per pass while the pick is outstanding");
  // Once answered: the saved hold keeps the answer and no chain — one tail, not one per pass.
  const last = (await store.load(runId))?.snapshot as { holds?: Array<{ chain?: unknown; answer?: unknown }> };
  assert.equal(last.holds?.length, 1);
  assert.equal(last.holds![0]!.chain, undefined, "the answer drops the chain");
  assert.ok(last.holds![0]!.answer !== undefined);
  assert.equal(JSON.stringify(last.holds).split(tail).length - 1, 1, "one tail in the holds: the answer's");
});

test("D1 holds a fast exit through the real exec: a kill that overtakes its start keeps it from running", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jr2-effect-"));
  const execs = callsIn(dir);
  const marker = join(dir, "ran");
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let kills = 0;
  // The start is on the wire, held; the state exits and the kill reaches the Harness first.
  const racing: ExecPortFactory = () => {
    const port = hereIn(execs);
    return {
      ...port,
      startCall: async (id, n, req, bytes, signal) => {
        await held;
        return port.startCall(id, n, req, bytes, signal);
      },
      endCalls: async (id) => {
        kills++;
        return port.endCalls(id);
      },
    };
  };
  const writes = commandWith(racing, [
    process.execPath,
    "-e",
    `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")`,
  ]);
  const machine = jr2Setup({
    types: {} as { context: Ctx },
    events: [begin, leave],
    actors: { ws: fakeWorkspace(handles()), writes },
  }).createMachine({
    id: "fast",
    context: {},
    invoke: { src: "ws" },
    initial: "waiting",
    states: {
      waiting: { invoke: { src: "gate", id: "start" }, on: { begin: "running" } },
      running: {
        invoke: [
          { src: "writes", input: { worktree: RUN }, onDone: "done" },
          { src: "gate", id: "ctl" },
        ],
        on: { leave: "left" },
      },
      done: {},
      left: {},
    },
  });
  const host = new RunHost({ store: await mkStore() });
  host.register({ name: "fast", machine, provide: () => ({}) });
  const { runId } = await host.start("fast");
  host.sendToGate(runId, "start", { type: "begin" });
  await waitFor(() => host.status(runId)?.value === "running");
  host.sendToGate(runId, "ctl", { type: "leave" });
  await waitFor(() => kills === 1);
  release();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(host.status(runId)?.value, "left");
  assert.equal(existsSync(marker), false, "the late start ran nothing");
});

test("D1: a kill lost to a transport fault is sent again until the Harness keeps it", async () => {
  const fake = new FakeHarnessExec();
  let attempts = 0;
  const flaky: ExecPortFactory = (endpoint) => {
    const port = fake.port(endpoint);
    return {
      ...port,
      endCalls: async (id) => {
        attempts++;
        if (attempts < 3) throw new Error("harness exec POST /exec/x/kill failed: ECONNRESET");
        return port.endCalls(id);
      },
    };
  };
  const rig = await started(flaky);
  await waitFor(() => fake.starts.length === 1);
  rig.host.sendToGate(rig.runId, "ctl", { type: "leave" });
  // The kill's backoff waits up to 750 ms in all; the bound of 10 s gives a slow host room.
  for (let i = 0; i < 200 && fake.kills.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(attempts, 3, "sent again after each fault");
  assert.deepEqual(fake.kills, [fake.starts[0]!.id], "and kept once");
  assert.equal(valueOf(rig), "left");
});

test("an Effect with no onDone settles in place: xstate keeps the done child, and the ledger keeps its settled row", async () => {
  const fake = new FakeHarnessExec();
  const lint = commandWith(fake.factory, ["pnpm", "lint"]);
  const machine = jr2Setup({
    types: {} as { context: Ctx },
    events: [begin, leave],
    actors: { ws: fakeWorkspace(handles()), lint },
  }).createMachine({
    id: "inplace",
    context: {},
    invoke: { src: "ws" },
    initial: "waiting",
    states: {
      waiting: { invoke: { src: "gate", id: "start" }, on: { begin: "linting" } },
      linting: {
        invoke: [
          { src: "lint", id: "lint", input: { worktree: RUN } },
          { src: "gate", id: "ctl" },
        ],
        on: { leave: "left" },
      },
      left: {},
    },
  });
  const store = await mkStore();
  const saved = savedLedgers(store);
  const host = new RunHost({ store });
  host.register({ name: "inplace", machine, provide: () => ({}) });
  const { runId } = await host.start("inplace");
  host.sendToGate(runId, "start", { type: "begin" });
  await waitFor(() => fake.starts.length === 1);
  fake.settle({ outcome: "exited", code: 0, tail: "" });
  await waitFor(() => saved.some((rows) => Object.values(rows).some((r) => r.state === "settled")));
  await new Promise((r) => setTimeout(r, 20));
  const blob = (await store.load(runId))!.snapshot as { snapshot: unknown };
  assert.match(JSON.stringify(blob.snapshot), /"status":"done"/, "the settled child is still in the snapshot");
  assert.equal(host.status(runId)?.value, "linting", "settled in place: no route");
  assert.deepEqual(
    Object.values(await ledger(store, runId)).map((r) => r.state),
    ["settled"],
    "and its settled row is on the disk",
  );
});

/** A one-state Machine that runs `logic` once `begin` arrives and keeps its output. */
function onceMachine(id: string, logic: EffectLogic<CommandInput<[]>, CommandOutput>) {
  return jr2Setup({
    types: {} as { context: Ctx },
    events: [begin],
    actors: { ws: fakeWorkspace(handles()), logic },
  }).createMachine({
    id,
    context: {},
    invoke: { src: "ws" },
    initial: "waiting",
    states: {
      waiting: { invoke: { src: "gate", id: "start" }, on: { begin: "running" } },
      running: {
        invoke: {
          src: "logic",
          input: { worktree: RUN },
          onDone: { target: "done", actions: assign({ result: ({ event }) => event.output }) },
        },
      },
      done: {},
    },
  });
}

/** How long a wait on a node process that a test starts may take: a node start on a loaded host can
 * take seconds, and the bound only ends a test whose process never runs. */
const PROCESS_WAIT_MS = 30_000;

async function runOnce(id: string, logic: EffectLogic<CommandInput<[]>, CommandOutput>): Promise<CommandOutput> {
  const host = new RunHost({ store: await mkStore() });
  host.register({ name: id, machine: onceMachine(id, logic), provide: () => ({}) });
  const { runId } = await host.start(id);
  host.sendToGate(runId, "start", { type: "begin" });
  // The command is a node process: its start is the host's, not the test's (PROCESS_WAIT_MS).
  await waitFor(() => host.status(runId)?.value === "done", PROCESS_WAIT_MS);
  return (host.status(runId)?.context as Ctx).result!;
}

/** argv that appends one "x" to `file` each time it runs. */
const appendsTo = (file: string): [string, string, string] => [
  process.execPath,
  "-e",
  `require("node:fs").appendFileSync(${JSON.stringify(file)}, "x")`,
];

for (const [name, options] of [
  ["", {}],
  [" with `tail: 0`", { tail: 0 }],
] as const)
  test(`no second fire: a start that reached a Harness which then restarted is never sent again${name} — "unknown", one run`, async () => {
    const work = mkdtempSync(join(tmpdir(), "jr2-effect-"));
    const marks = join(work, "marks");
    let execs = callsIn(work);
    let starts = 0;
    // The first start runs the command, then the Harness restarts before it answers.
    const restarting: ExecPortFactory = () => {
      const live = () => hereIn(execs);
      return {
        ...live(),
        startCall: async (id, n, req, bytes, signal) => {
          starts++;
          await live().startCall(id, n, req, bytes, signal);
          await waitFor(() => existsSync(marks), PROCESS_WAIT_MS);
          execs = callsIn(work);
          throw new Error("harness exec POST /exec/x failed: ECONNRESET");
        },
        streamCall: (id, n, offset, signal) => live().streamCall(id, n, offset, signal),
        readCall: (id, n, most, signal) => live().readCall(id, n, most, signal),
        endCalls: (id) => live().endCalls(id),
      };
    };
    const result = await runOnce("restarting", commandWith(restarting, appendsTo(marks), options));
    assert.equal(result.outcome, "unknown");
    assert.match((result as { reason: string }).reason, /may have reached the Harness.*not run again/);
    assert.equal(starts, 1, "the start was not sent again");
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(readFileSync(marks, "utf8"), "x", "the command ran once");
  });

test("a start whose answer was lost while its Harness lives on: it is read by id and followed — one run, its real output", async () => {
  const work = mkdtempSync(join(tmpdir(), "jr2-effect-"));
  const marks = join(work, "marks");
  const execs = callsIn(work);
  let starts = 0;
  const lossy: ExecPortFactory = () => {
    const port = hereIn(execs);
    return {
      ...port,
      startCall: async (id, n, req, bytes, signal) => {
        starts++;
        await port.startCall(id, n, req, bytes, signal);
        throw new Error("harness exec POST /exec/x failed: ECONNRESET");
      },
    };
  };
  const result = await runOnce("lossy", commandWith(lossy, appendsTo(marks)));
  assert.deepEqual(result, ran(0, ""));
  assert.equal(starts, 1);
  assert.equal(readFileSync(marks, "utf8"), "x");
});

test("a start that never left (the connection was refused) is sent again until it lands — one run", async () => {
  const work = mkdtempSync(join(tmpdir(), "jr2-effect-"));
  const marks = join(work, "marks");
  const execs = callsIn(work);
  let starts = 0;
  const refusing: ExecPortFactory = () => {
    const port = hereIn(execs);
    return {
      ...port,
      startCall: async (id, n, req, bytes, signal) => {
        starts++;
        if (starts === 1) throw new ExecNotSent("connect ECONNREFUSED");
        return port.startCall(id, n, req, bytes, signal);
      },
    };
  };
  const result = await runOnce("refusing", commandWith(refusing, appendsTo(marks)));
  assert.deepEqual(result, ran(0, ""));
  assert.equal(starts, 2, "sent again after the refused connection");
  assert.equal(readFileSync(marks, "utf8"), "x");
});
