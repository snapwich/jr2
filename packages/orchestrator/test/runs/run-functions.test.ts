// What the status of a run and the Gate inbox say of its Scripts and Queries (ADR-0090): how each one ended, the runs that it
// used, the programs of a Script, and the wait of a look for its query pod. Then what is left in the cluster after a run
// ends. The run host, the store, the service of the functions and the port of the Function objects are the real ones; the
// pods are those of `_function-pod.ts`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { assign, type AnyStateMachine } from "xstate";
import { z } from "zod";
import { gate } from "../../src/authoring/gate.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { http } from "../../src/effects/http-effect.ts";
import { query } from "../../src/effects/query-effect.ts";
import { script } from "../../src/effects/script-effect.ts";
import { observe, type RunFunction } from "../../src/runs/run-host.ts";
import { defineEvent } from "../../src/turns/define-event.ts";
import { fakeWorkspace, handles } from "../_effects.ts";
import { waitFor } from "../_fixtures.ts";
import { functionRig, recorder, withHandler } from "../_function-host.ts";

const go = defineEvent({ name: "go", input: z.object({}) });
const Any = z.any() as z.ZodType;
const never = async (): Promise<never> => assert.fail("the Orchestrator calls no function");
const runs = http({ method: "GET", url: "https://api.example.com/runs", idempotent: true });
const forever = () => new Promise<never>(() => {});
const all = () => true;

/** A Machine that invokes a Script and then a Query, and waits at a Gate after them or in place of one. */
function machineOf(slots: { verify: object; count: object }): AnyStateMachine {
  const next = (target: string) => ({ target, actions: assign({}) });
  return jr2Setup({
    events: [go],
    actors: { ws: fakeWorkspace(handles({})), verify: slots.verify as never, count: slots.count as never },
  }).createMachine({
    id: "w",
    invoke: { src: "ws" },
    initial: "verifying",
    states: {
      verifying: {
        invoke: [
          { src: "verify", input: {}, onDone: next("counting"), onError: "failed" },
          { src: "gate", id: "leave" },
        ],
        on: { go: "left" },
      },
      counting: { invoke: { src: "count", onDone: next("left"), onError: "failed" } },
      left: { invoke: { src: "gate", id: "end" }, on: { go: "done" } },
      failed: {},
      done: { type: "final" },
    },
  } as never) as unknown as AnyStateMachine;
}
const shape = ({ kind, slot, outcome, runs, programs, programsDropped }: RunFunction) => ({
  kind,
  slot,
  outcome,
  runs,
  ...(programs ? { programs } : {}),
  ...(programsDropped !== undefined ? { programsDropped } : {}),
});

test("the status of a run has each Script and each Query: the runs that it used, how it ended, and the programs of a Script, also after a restart and after the end (ADR-0090)", async (t) => {
  const s = recorder();
  const q = recorder();
  const verify = withHandler(script(never, { output: Any, idempotent: true }), s.handlerOf);
  const count = withHandler(query(never, { output: Any, uses: { runs } }), q.handlerOf);
  let returns!: () => void;
  const returned = new Promise<void>((resolve) => (returns = resolve));
  const rig = await functionRig(t, machineOf({ verify, count }), (n) => ({
    fn: () => (n === 1 ? forever() : returned.then(() => 1)),
  }));
  const first = rig.boot();
  const runId = await first.start();
  const functions = () => first.host.status(runId)!.functions!.map(shape);
  const started = () => first.feed.filter((e) => e.kind === "effect" && e.stage === "started").length;
  await waitFor(() => started() === 1);
  assert.deepEqual(functions(), [{ kind: "script", slot: "verify", outcome: "running", runs: 1, programs: [] }]);

  rig.operator!.lose(rig.written().at(-1)!);
  await waitFor(() => started() === 2);
  const ended = [
    { n: 4, program: "git", outcome: "exited" as const, code: 0 },
    { n: 5, program: "sleep", outcome: "timeout" as const },
  ];
  s.seats[0]!.programs({ run: 2, started: 5, list: ended });
  const live = {
    kind: "script",
    slot: "verify",
    outcome: "running",
    runs: 2,
    programs: ended,
    programsDropped: 3,
  };
  assert.deepEqual(functions(), [live]);
  assert.equal("functions" in observe(first.host.status(runId)!), false, "behind the token (ADR-0014)");
  first.functions.stop();
  await first.host.stop(runId);

  const next = rig.boot();
  await next.host.restore();
  assert.deepEqual(next.host.status(runId)!.functions!.map(shape), [live]);
  returns();
  await waitFor(() => next.host.status(runId)?.value === "left");
  const both = [
    { ...live, outcome: "returned" },
    { kind: "query", slot: "count", outcome: "returned", runs: 1 },
  ];
  // A program that ends after the result does not take the settled row of its Script back to a row that runs.
  s.seats[1]!.programs({ run: 2, started: 0, list: [] });
  s.seats[1]!.keep({ late: true });
  assert.deepEqual(next.host.status(runId)!.functions!.map(shape), both);
  next.host.sendToGate(runId, "end", { type: "go" } as never);
  await waitFor(() => next.host.status(runId) === undefined);
  const stored = (await next.host.read(runId))!;
  assert.equal(stored.status, "done");
  assert.deepEqual(stored.functions!.map(shape), both);
  assert.ok(stored.functions!.every((f) => f.effect !== "" && Date.parse(f.at) > 0));
});

test("a Script whose state exits is `aborted` in the status, and it keeps its programs; a run with no function has no field", async (t) => {
  const s = recorder();
  const verify = withHandler(script(never, { output: Any }), s.handlerOf);
  const count = withHandler(query(never, { output: Any, uses: { runs } }), recorder().handlerOf);
  const rig = await functionRig(t, machineOf({ verify, count }), () => ({ fn: forever }));
  const { host, start, feed } = rig.boot();
  const runId = await start();
  await waitFor(() => feed.some((e) => e.kind === "effect" && e.stage === "started"));
  s.seats[0]!.programs({ run: 1, started: 1, list: [{ n: 1, program: "npm", outcome: "exited", code: 1 }] });
  host.sendToGate(runId, "leave", { type: "go" } as never);
  await waitFor(() => host.status(runId)?.value === "left");
  await waitFor(() => host.status(runId)!.functions![0]!.outcome === "aborted");
  assert.deepEqual(host.status(runId)!.functions!.map(shape), [
    {
      kind: "script",
      slot: "verify",
      outcome: "aborted",
      runs: 1,
      programs: [{ n: 1, program: "npm", outcome: "exited", code: 1 }],
    },
  ]);

  const plain = jr2Setup({ events: [] }).createMachine({ id: "p", initial: "a", states: { a: {} } });
  host.register({ name: "plain", machine: plain as unknown as AnyStateMachine, provide: () => ({}) });
  const { runId: other } = await host.start("plain");
  assert.equal("functions" in host.status(other)!, false);
  await host.stop(other);
});

/** A Machine whose Gate looks with a Query. */
function looking(read: object): AnyStateMachine {
  const review = gate({
    delivers: [go],
    look: { read: read as never, input: () => ({}), until: () => ({ type: "go" }) } as never,
  });
  return jr2Setup({ events: [go], actors: { review } }).createMachine({
    id: "w",
    initial: "open",
    states: {
      open: {
        invoke: [
          { src: "review", id: "review" },
          { src: "gate", id: "other" },
        ],
        on: { go: "done" },
      },
      done: {},
    },
  } as never) as unknown as AnyStateMachine;
}

test("a look that waits for a query pod, or for a bound on them, shows at its Gate in the inbox with the reason, and at no other Gate (ADR-0011, ADR-0090)", async (t) => {
  const read = withHandler(query(never, { output: Any, uses: { runs } }), recorder().handlerOf);
  const rig = await functionRig(t, looking(read), () => ({ fn: async () => 1 }));
  rig.limits.maxQueryPods = 0;
  const { host, start } = rig.boot();
  const runId = await start();
  const at = (name: string) => host.gateInbox(all).find((g) => g.gate.endsWith(name));
  await waitFor(() => at("review")?.look !== undefined);
  const { waits } = at("review")!.look!;
  assert.match(waits!.message, /functions\.maxQueryPods/);
  assert.ok(Date.parse(waits!.since) > 0);
  assert.equal(at("other")!.look, undefined);
  assert.equal(host.status(runId)!.waiting.length, 1, "`jr2 status` shows the same wait");
  await host.stop(runId);

  rig.limits.maxQueryPods = 1;
  const next = rig.boot();
  await next.host.restore();
  await waitFor(() => next.host.status(runId)?.value === "done");
  assert.deepEqual(next.host.status(runId)!.waiting, []);
});

test("after the end of a run no Function object of it is left, and nothing waits: a Query goes with its result or its run, and a script pod with its Workspace (ADR-0001)", async (t) => {
  const verify = withHandler(script(never, { output: Any }), recorder().handlerOf);
  const count = withHandler(query(never, { output: Any, uses: { runs } }), recorder().handlerOf);
  const rig = await functionRig(t, machineOf({ verify, count }), (n) => ({
    fn: n === 2 ? forever : async () => 1,
  }));
  const { host, functions, start } = rig.boot();
  const runId = await start();
  await waitFor(() => host.status(runId)?.value === "counting" && rig.written().length === 2);
  await waitFor(() => host.status(runId)!.functions!.at(-1)!.runs === 1);
  const serving = () => functions.runner.pods.counts().filter((c) => c.state === "serving");
  await waitFor(() => serving().length === 2, 5000);
  await host.cancel(runId);
  await waitFor(() => host.status(runId) === undefined);
  const left = () => rig.written().filter((name) => rig.kube.object("functions", name) !== undefined);
  // The Query goes at the exit of its state. `workspace()` releases the script pod when it closes, and the Workspace of
  // this test is a fake, so the test does what the close does.
  await waitFor(() => left().length === 1);
  await functions.runner.pods.releaseWorkspace("uid-ws-1");
  await waitFor(() => left().length === 0);
  await waitFor(() => serving().length === 0);
  const status = (await host.read(runId))!;
  assert.deepEqual([status.status, status.waiting], ["cancelled", []]);
  assert.deepEqual(status.functions!.map(shape), [
    { kind: "script", slot: "verify", outcome: "returned", runs: 1, programs: [] },
    { kind: "query", slot: "count", outcome: "aborted", runs: 1 },
  ]);
  // The sweep of the next boot finds nothing of the run.
  assert.deepEqual(await functions.sweep(() => false), []);
});

test("the host says which Effect of a run can still have a function, so a sweep deletes the object that an ended Orchestrator left (ADR-0001)", async (t) => {
  const verify = withHandler(query(never, { output: Any, uses: { runs } }), recorder().handlerOf);
  const count = withHandler(query(never, { output: Any, uses: { runs } }), recorder().handlerOf);
  const rig = await functionRig(t, machineOf({ verify, count }), (n) => ({ fn: n === 1 ? async () => 1 : forever }));
  const first = rig.boot();
  // The API server takes no delete, and the Orchestrator ends before it does.
  let answers = false;
  rig.kube.refuse((call) =>
    !answers && call.method === "DELETE" ? rig.kube.status(503, "ServiceUnavailable", "no answer") : undefined,
  );
  const runId = await first.start();
  await waitFor(() => rig.written().length === 2);
  first.functions.stop();
  await first.host.stop(runId);
  answers = true;

  const { host, functions } = rig.boot();
  assert.equal(host.functionRuns(runId, "any"), undefined);
  await host.restore();
  const [ended, running] = host.status(runId)!.functions!.map((f) => f.effect);
  assert.deepEqual([host.functionRuns(runId, ended!), host.functionRuns(runId, running!)], [false, true]);
  const [old, live] = rig.written();
  assert.deepEqual(await functions.sweep((run, effect) => host.functionRuns(run, effect!) === true), [old]);
  assert.equal(rig.kube.object("functions", old!), undefined);
  assert.ok(rig.kube.object("functions", live!));
  await host.cancel(runId);
});

test("a program that runs when its Script ends is in the status with no outcome: at the timeout, at the exit of the state, and at a cancel of the run (ADR-0090)", async (t) => {
  const count = withHandler(query(never, { output: Any, uses: { runs } }), recorder().handlerOf);
  const cases = [
    { ends: "timeout", timeout: "0.3s" },
    { ends: "aborted", timeout: "1h", leave: true },
    { ends: "aborted", timeout: "1h", cancel: true },
  ] as const;
  for (const c of cases) {
    const s = recorder();
    const verify = withHandler(script(never, { output: Any, timeout: c.timeout }), s.handlerOf);
    const rig = await functionRig(t, machineOf({ verify, count }), () => ({ fn: forever }));
    const { host, start, feed } = rig.boot();
    const runId = await start();
    await waitFor(() => feed.some((e) => e.kind === "effect" && e.stage === "started"));
    const programs = [{ n: 3, program: "sleep" }];
    s.seats[0]!.programs({ run: 1, started: 3, list: programs });
    if ("leave" in c) host.sendToGate(runId, "leave", { type: "go" } as never);
    if ("cancel" in c) await host.cancel(runId);
    await waitFor(() => s.ended.length === 1);
    const want = { kind: "script", slot: "verify", outcome: c.ends, runs: 1, programs, programsDropped: 2 };
    const said = await host.read(runId);
    assert.deepEqual(shape(said!.functions![0]!), want);
    if ("cancel" in c) assert.equal(said!.status, "cancelled");
    await host.stop(runId);
    // It is on the disk, too.
    if (!("cancel" in c)) assert.deepEqual(shape((await host.read(runId))!.functions![0]!), want);
  }
});

test("each Script and each Query says the Machine that invokes it, so two Machines with one slot name are two entries that a reader can tell apart", async (t) => {
  const verify = withHandler(script(never, { output: Any }), recorder().handlerOf);
  const child = jr2Setup({ events: [], actors: { verify: verify as never } }).createMachine({
    id: "worker",
    initial: "verifying",
    states: { verifying: { invoke: { src: "verify", input: {}, onDone: "kept" } }, kept: {} },
  } as never);
  const machine = jr2Setup({
    events: [],
    actors: { ws: fakeWorkspace(handles({})), worker: child as never },
  }).createMachine({
    id: "w",
    invoke: [{ src: "ws" }, { src: "worker", id: "F-1" }, { src: "worker", id: "F-2" }],
    initial: "on",
    states: { on: {} },
  } as never) as unknown as AnyStateMachine;
  // The two run in one script pod.
  let calls = 0;
  const rig = await functionRig(t, machine, () => ({ fn: () => (++calls === 1 ? Promise.resolve(1) : forever()) }));
  const { host, start } = rig.boot();
  const runId = await start();
  const said = () => host.status(runId)!.functions ?? [];
  await waitFor(() => said().length === 2 && said().some((f) => f.outcome === "returned"));
  assert.deepEqual(
    said()
      .map((f) => f.child)
      .sort(),
    ["F-1", "F-2"],
  );
  await host.cancel(runId);
  const ended = (await host.read(runId))!.functions!;
  assert.deepEqual(ended.map((f) => f.child).sort(), ["F-1", "F-2"], "a settled and an aborted row keep it");
  assert.deepEqual(ended.map((f) => f.outcome).sort(), ["aborted", "returned"]);
});

test("a Script whose state took `onError` does not run any more, and the status says so", async (t) => {
  const verify = withHandler(script(never, { output: Any }), recorder().handlerOf);
  const machine = jr2Setup({
    events: [],
    actors: { ws: fakeWorkspace(handles({})), verify: verify as never },
  }).createMachine({
    id: "w",
    invoke: { src: "ws" },
    initial: "on",
    states: {
      on: { invoke: { src: "verify", onDone: "off", onError: "failed" } },
      off: {},
      failed: {},
    },
  } as never) as unknown as AnyStateMachine;
  const rig = await functionRig(t, machine, () => ({ unfound: "the file does not load" }));
  const { host, start } = rig.boot();
  const runId = await start();
  await waitFor(() => host.status(runId)?.value === "failed");
  assert.deepEqual(host.status(runId)!.functions!.map(shape), [
    { kind: "script", slot: "verify", outcome: "error", runs: 1, programs: [] },
  ]);
  await host.stop(runId);
});
