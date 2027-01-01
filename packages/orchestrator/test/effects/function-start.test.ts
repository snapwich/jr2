// The entry of a Script and of a Query (ADR-0067, ADR-0090): what it refuses, what it gives to the function and to the handler,
// and the row of the ledger with the restart of the Orchestrator. The run host, the store, the service of the functions and
// the port of the Function objects are the real ones; the pods are those of `_function-pod.ts`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { assign, setup, type AnyStateMachine } from "xstate";
import { z } from "zod";
import { jr2Setup } from "../../src/authoring/setup.ts";
import type { EffectRow } from "../../src/effects/effect.ts";
import { functionService } from "../../src/effects/function-service.ts";
import type { FunctionAnswer } from "../../src/effects/function-run.ts";
import type { FunctionSeat, HandlerOf } from "../../src/effects/function-start.ts";
import { http } from "../../src/effects/http-effect.ts";
import { query } from "../../src/effects/query-effect.ts";
import { script } from "../../src/effects/script-effect.ts";
import { RunHost } from "../../src/runs/run-host.ts";
import { defineEvent } from "../../src/turns/define-event.ts";
import { fakeWorkspace, handles } from "../_effects.ts";
import { mkStore, waitFor } from "../_fixtures.ts";
import { attribute, telemetry } from "../_telemetry.ts";
import { functionRig, recorder, withHandler } from "../_function-host.ts";
import type { PodFunction, PodOptions } from "../_function-pod.ts";
import { encodeFrame } from "../../src/effects/function-wire.ts";

const go = defineEvent({ name: "go", input: z.object({}) });
const Any = z.any() as z.ZodType;
const never = async (): Promise<never> => assert.fail("the Orchestrator calls no function");
const runs = http({ method: "GET", url: "https://api.example.com/runs", idempotent: true });
type Ctx = { result?: unknown; fault?: string };

/** A Machine that invokes `slot` in its first state, in a Workspace with these Repo Slots. */
function machineOf(slot: object, input: unknown, repos: Record<string, string> = {}): AnyStateMachine {
  return jr2Setup({
    types: {} as { context: Ctx },
    events: [go],
    actors: { ws: fakeWorkspace(handles(repos)), slot: slot as never },
  }).createMachine({
    id: "w",
    context: {},
    invoke: { src: "ws" },
    initial: "running",
    states: {
      running: {
        invoke: [
          {
            src: "slot",
            input: (() => input) as never,
            onDone: { target: "done", actions: assign({ result: ({ event }: any) => event.output }) },
            onError: { target: "done", actions: assign({ fault: ({ event }: any) => event.error.message }) },
          },
          { src: "gate", id: "leave" },
        ],
        on: { go: "left" },
      },
      done: {},
      left: {},
    },
  } as never) as unknown as AnyStateMachine;
}
const rowsOf = async (store: { load(id: string): Promise<{ snapshot: unknown } | null> }, runId: string) =>
  Object.values(((await store.load(runId))!.snapshot as { effects?: Record<string, EffectRow> }).effects ?? {});
const ended = async (host: RunHost, runId: string): Promise<Ctx> => {
  await waitFor(() => host.status(runId)?.value === "done");
  return host.status(runId)!.context as Ctx;
};
const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
};

test("a Script runs through the entry: the function gets the input with no Worktree, the handler gets the seat, and the feed marks its lines", async (t) => {
  const seen: Array<{ input: string; cwd?: string }> = [];
  const h = recorder(() => ({
    answer: { call: "program", outcome: "exited", code: 0, stdout: 2, stderr: 0, cut: false },
    body: Buffer.from("ok"),
  }));
  const slot = script(never, { output: z.object({ n: z.number() }), input: z.object({ version: z.string() }) });
  const rig = await functionRig(
    t,
    machineOf(withHandler(slot, h.handlerOf), { version: "1", worktree: "/work/app/fix" }, { app: "/work/app" }),
    () => ({
      fn: async (f: PodFunction) => {
        seen.push({ input: f.input, cwd: f.cwd! });
        f.feed("a line");
        await f.ask({ call: "program", argv: ["true"], timeoutMs: 1000, maxOutput: 10 });
        return { n: 3 };
      },
    }),
  );
  const { host, start, feed } = rig.boot();
  const runId = await start();
  assert.deepEqual(await ended(host, runId), { result: { outcome: "returned", value: { n: 3 } } });
  assert.deepEqual(seen, [{ input: '{"version":"1"}', cwd: "/work/app/fix" }]);
  const [seat] = h.seats;
  assert.deepEqual(
    [seat!.slot, seat!.worktree, seat!.cwd, seat!.input, seat!.ambient?.sandbox, seat!.binding.runId],
    ["slot", "/work/app/fix", "/work/app/fix", { version: "1" }, "ws-1", runId],
  );
  assert.equal(h.asked[0]!.function, seat!.id);
  assert.deepEqual(h.ended, [seat!.id]);
  const [name] = rig.written();
  assert.deepEqual(rig.kube.object("functions", name!).spec.take, {
    workspace: { name: "ws-1", uid: "uid-ws-1" },
    unit: { kind: "unpinned" },
  });
  const lines = feed.filter((e) => e.kind === "effect").map((e) => [e.stage, e.by, e.text]);
  assert.ok(
    lines.some(([stage, by, text]) => stage === "output" && by === "function" && text === "a line\n"),
    JSON.stringify(lines),
  );
  // The settled row keeps the outcome, and the value goes with the save of the transition.
  await waitFor(() => host.status(runId)?.value === "done");
  const [row] = await rowsOf(rig.store, runId);
  assert.ok(row?.state === "settled" && row.kind === "script");
  assert.equal((row.output as { outcome: string }).outcome, "returned");
  assert.deepEqual(host.status(runId)!.waiting, []);
});

test("a function with no address in the Machine of the run is refused at its start, with no pod and no row (ADR-0090)", async (t) => {
  const h = recorder();
  const made = withHandler(query(never, { output: Any, uses: { runs } }), h.handlerOf);
  // A state that holds the logic itself, with no key of `actors`: no path leads a pod to it.
  const machine = setup({ types: {} as { context: Ctx } }).createMachine({
    id: "w",
    context: {},
    initial: "running",
    states: {
      running: {
        invoke: {
          src: made,
          onError: { target: "done", actions: assign({ fault: ({ event }: any) => event.error.message }) },
        } as never,
      },
      done: {},
    },
  });
  const rig = await functionRig(t, machine as unknown as AnyStateMachine);
  const { host, start } = rig.boot();
  const runId = await start();
  assert.match((await ended(host, runId)).fault!, /has no address in the Machine of its run, so no pod can find/);
  assert.deepEqual([h.seats.length, rig.written().length], [0, 0]);
  assert.deepEqual(await rowsOf(rig.store, runId), []);
});

test("an input that is wrong runs nothing: a word of the run is `invalid`, and a defect of the Machine is onError", async (t) => {
  const h = recorder();
  const input = z.object({ version: z.string() });
  const plain = withHandler(script(never, { output: Any, input }), h.handlerOf);
  const pinned = withHandler(script(never, { output: Any, pin: true }), h.handlerOf);
  const app = { app: "/work/app" };
  const of = async (slot: object, given: unknown, repos: Record<string, string>): Promise<Ctx> => {
    const rig = await functionRig(t, machineOf(slot, given, repos));
    const { host, start } = rig.boot();
    const got = await ended(host, await start());
    assert.equal(rig.written().length, 0);
    return got;
  };
  const refused = (await of(plain, { version: 1 }, {})).result as { outcome: string; message: string };
  assert.equal(refused.outcome, "invalid");
  assert.match(refused.message, /the input schema refused it — version/);
  const other = (await of(plain, { version: "1", worktree: "/work/web/fix" }, app)).result as { message: string };
  assert.match(other.message, /names Repo Slot "web"/);
  assert.match((await of(plain, { version: "1" }, app)).fault!, /Repo Slots \(app\) and its input names no `worktree`/);
  const short = { sha: "abc", worktree: "/work/app/default" };
  assert.match((await of(pinned, short, app)).fault!, /its input's sha is not a full commit id/);
  assert.equal(h.seats.length, 0);
});

test("with no `input` schema a function gets no key that the state gives: `{}` for a Script, `sha` too with a pin, and nothing for a Query (ADR-0090)", async (t) => {
  const given = { said: "a word that no schema read", n: 1 };
  const sha = "a".repeat(40);
  const cases: [slot: object, input: object, repos: Record<string, string>, got: string][] = [
    [script(never, { output: Any }), given, {}, "{}"],
    [
      script(never, { output: Any, pin: true }),
      { ...given, sha, worktree: "/work/app/default" },
      { app: "/work/app" },
      JSON.stringify({ sha }),
    ],
    [query(never, { output: Any, uses: { runs } }), given, {}, ""],
  ];
  for (const [slot, input, repos, got] of cases) {
    const seen: string[] = [];
    const h = recorder();
    const rig = await functionRig(t, machineOf(withHandler(slot as never, h.handlerOf), input, repos), () => ({
      fn: async (f: PodFunction) => {
        seen.push(f.input);
        return 1;
      },
    }));
    const { host, start } = rig.boot();
    await ended(host, await start());
    assert.deepEqual(seen, [got]);
  }
});

test("an `input` schema that gives a value with no plain JSON form is `invalid`, and nothing runs (ADR-0090)", async (t) => {
  const h = recorder();
  const input = z.object({ at: z.coerce.date() });
  const slot = withHandler(query(never, { output: Any, input, uses: { runs } }), h.handlerOf);
  const rig = await functionRig(t, machineOf(slot, { at: "2026-01-01" }));
  const { host, start } = rig.boot();
  const { result } = await ended(host, await start());
  const message = "the input of the state: the input schema gave a value that is not plain JSON: at is a Date";
  assert.deepEqual(result, { outcome: "invalid", message });
  assert.deepEqual([h.seats.length, rig.written().length], [0, 0]);
});

test("an input that a wide schema takes and that the function cannot get is `invalid`: too large, too deep, or with a key that reaches a prototype (ADR-0090)", async (t) => {
  const deep = (levels: number): unknown => Array.from({ length: levels }).reduce((v) => [v], 1);
  const cases: [given: unknown, why: RegExp][] = [
    ["x".repeat(1 << 20), /the function cannot get: it is \d+ bytes as JSON, and the bound is 1048576$/],
    [deep(64), /the function cannot get it: the value is more than 64 deep$/],
    [deep(50_000), /the function cannot get it: the value is more than 64 deep$/],
    [JSON.parse('{ "__proto__": { "ok": true } }'), /the function cannot get it: the value has the key __proto__$/],
    [{ constructor: 1 }, /the function cannot get it: the value has the key constructor$/],
  ];
  for (const [given, why] of cases) {
    const h = recorder();
    // The schema is code of the author on this thread: it gets a plain tree only.
    const seen: unknown[] = [];
    const input = z.object({ any: z.any().transform((value) => (seen.push(value), value)) });
    const slot = withHandler(query(never, { output: Any, input, uses: { runs } }), h.handlerOf);
    // The Machine makes the value from a function: a run's own data does not hold one that JSON cannot write.
    const rig = await functionRig(t, machineOf(slot, { any: given }));
    const { host, start } = rig.boot();
    const result = (await ended(host, await start())).result as { outcome: string; message: string };
    assert.equal(result.outcome, "invalid");
    assert.match(result.message, why);
    assert.equal(seen.length, typeof given === "string" ? 1 : 0);
    assert.deepEqual([h.seats.length, rig.written().length], [0, 0]);
  }
});

test("with no cluster, with no Workspace object, and with no handler, the state hears why", async (t) => {
  const h = recorder();
  const slot = query(never, { output: Any, uses: { runs } });
  const bare = new RunHost({ store: await mkStore() });
  bare.register({ name: "w", machine: machineOf(withHandler(slot, h.handlerOf), undefined), provide: () => ({}) });
  assert.match((await ended(bare, (await bare.start("w")).runId)).fault!, /this Orchestrator has no cluster/);

  const rig = await functionRig(t, machineOf(withHandler(script(never, { output: Any }), h.handlerOf), undefined));
  rig.objects.clear();
  const first = rig.boot();
  const { result } = await ended(first.host, await first.start());
  assert.equal((result as { outcome: string }).outcome, "unknown");
  assert.match((result as { reason: string }).reason, /the Workspace object "ws-1" of its Sandbox is gone/);

  const none = await functionRig(t, machineOf(slot, undefined));
  const next = none.boot();
  const runId = await next.start();
  assert.match(
    (await ended(next.host, runId)).fault!,
    /query "slot": its calls run in the Instance Effector, and this Orchestrator knows none/,
  );
  assert.equal(none.written().length, 0);
});

test("a function that is refused without end writes 10 lines for each reason, and one line with the count of the rest (ADR-0087)", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "error", (line: string) => void lines.push(line));
  const seen = telemetry();
  const h = recorder(() => ({ refused: "no such name" }));
  const machine = machineOf(withHandler(query(never, { output: Any, uses: { runs } }), h.handlerOf), undefined);
  const rig = await functionRig(
    t,
    machine,
    () => ({
      fn: async (f: PodFunction) => {
        for (let n = 0; n < 200; n++) await f.ask({ call: "effect", name: "nope" });
        return "done";
      },
    }),
    undefined,
    { tap: seen.tap },
  );
  const { host, start } = rig.boot();
  const runId = await start();
  assert.deepEqual((await ended(host, runId)).result, { outcome: "returned", value: "done" });
  assert.equal(h.asked.length, 200);
  const refused = lines.filter((line) => line.includes("action=function-refused"));
  assert.equal(refused.length, 11);
  for (const line of refused.slice(0, 10)) assert.match(line, /reason=request msg="no such name"$/);
  assert.deepEqual(seen.series("jr2_function_refusals"), { "kind=query,reason=request": 200 });
  assert.match(refused[10]!, new RegExp(`run=${runId} slot=slot effect=\\S+ reason=request more=190$`));
});

test("each other thing that a pod of a function can do wrong counts one time with its reason: value, frame, late, and a call above maxCalls (ADR-0087)", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "error", (line: string) => void lines.push(line));
  const result = encodeFrame({ frame: "result", outcome: "returned" }, Buffer.from('"one"'));
  const call = (f: PodFunction) => f.ask({ call: "effect", name: "runs" });
  const flood = async (f: PodFunction): Promise<void> => {
    for (let n = 0; n < 2000; n++) f.feed("x");
    await f.ended;
  };
  const cases: [reason: string, outcome: string, pod: (n: number) => PodOptions][] = [
    ["value", "returned", (n) => (n === 1 ? { value: "0".repeat(64) } : {})],
    ["frame", "unknown", () => ({ fn: flood })],
    ["late", "returned", () => ({ fn: (f) => (f.raw(Buffer.concat([result, result])), new Promise(() => {})) })],
    ["request", "returned", () => ({ fn: async (f) => (await call(f), await call(f), "two calls") })],
  ];
  for (const [reason, outcome, pod] of cases) {
    lines.length = 0;
    const seen = telemetry();
    const made = query(never, { output: Any, uses: { runs }, ...(reason === "request" ? { maxCalls: 1 } : {}) });
    const h = recorder(() => ({ answer: { call: "effect" }, body: Buffer.from("1") }));
    const machine = machineOf(withHandler(made, h.handlerOf), undefined);
    const rig = await functionRig(t, machine, pod, undefined, { tap: seen.tap });
    const { host, start } = rig.boot();
    const got = await ended(host, await start());
    assert.equal((got.result as { outcome: string } | undefined)?.outcome, outcome, `${reason}: ${got.fault}`);
    await waitFor(() => Object.keys(seen.series("jr2_function_refusals")).length > 0);
    assert.deepEqual(seen.series("jr2_function_refusals"), { [`kind=query,reason=${reason}`]: 1 });
    const refused = lines.filter((line) => line.includes("action=function-refused"));
    assert.equal(refused.length, 1);
    assert.match(refused[0]!, new RegExp(` reason=${reason} msg=`));
  }
});

test("a restart: the function goes on in its pod, the next process attaches, takes the result, and starts no second one (ADR-0007)", async (t) => {
  const { open, opened } = gate();
  let calls = 0;
  const h = recorder();
  const rig = await functionRig(
    t,
    machineOf(withHandler(script(never, { output: Any }), h.handlerOf), undefined),
    () => ({
      fn: async () => {
        calls++;
        await opened;
        return "one";
      },
    }),
  );
  const first = rig.boot();
  const runId = await first.start();
  await waitFor(() => first.feed.some((e) => e.kind === "effect" && e.stage === "started"));
  const [before] = await rowsOf(rig.store, runId);
  assert.ok(before?.state === "intent" && before.kind === "script");
  assert.equal(before.place!.object, rig.written()[0]);
  assert.equal(before.place!.run, 1);
  assert.ok(before.place!.startedAt! > 0, "when the clock of the timeout started");
  assert.equal(before.workspace!.uid, "uid-ws-1");
  // The process stops: it parks nothing, it ends nothing.
  first.functions.stop();
  await first.host.stop(runId);
  assert.deepEqual(h.ended, []);

  const next = rig.boot();
  assert.deepEqual((await next.host.restore()).reattached, [runId]);
  open();
  assert.deepEqual((await ended(next.host, runId)).result, { outcome: "returned", value: "one" });
  assert.deepEqual([calls, rig.written().length], [1, 1]);
  assert.deepEqual(h.ended, [h.seats[0]!.id]);
});

test("a stop of the service alone parks each function: its row stays an intent, and the Machine hears nothing", async (t) => {
  const h = recorder();
  const rig = await functionRig(
    t,
    machineOf(withHandler(script(never, { output: Any }), h.handlerOf), undefined),
    () => ({
      fn: () => new Promise(() => {}),
    }),
  );
  const first = rig.boot();
  const runId = await first.start();
  await waitFor(() => first.feed.some((e) => e.kind === "effect" && e.stage === "started"));
  first.functions.stop();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(first.host.status(runId)!.value, "running");
  assert.equal((await rowsOf(rig.store, runId))[0]!.state, "intent");
  assert.deepEqual(h.ended, []);
  await first.host.stop(runId);
});

test("a restart keeps the count of the runs: a Query that lost two pods before it runs one more time, and no fourth", async (t) => {
  const h = recorder();
  const slot = withHandler(query(never, { output: Any, uses: { runs } }), h.handlerOf);
  const seen = telemetry();
  const forEver = () => ({ fn: () => new Promise(() => {}) });
  const rig = await functionRig(t, machineOf(slot, undefined), forEver, undefined, { tap: seen.tap });
  const first = rig.boot();
  const runId = await first.start();
  const started = (feed: typeof first.feed) =>
    feed.flatMap((e) => (e.kind === "effect" && e.stage === "started" ? [e.text!] : []));
  for (const n of [1, 2]) {
    await waitFor(() => started(first.feed).length === n);
    rig.operator!.lose(rig.written().at(-1)!);
  }
  await waitFor(() => started(first.feed).length === 3);
  assert.match(started(first.feed)[2]!, /^workflows\/w\.ts: run 3 of at most 3, because the one before was lost: /);
  const [row] = await rowsOf(rig.store, runId);
  assert.ok(row?.state === "intent" && row.kind === "query" && row.place!.run === 3 && row.place!.spentMs > 0);
  first.functions.stop();
  await first.host.stop(runId);

  const next = rig.boot();
  await next.host.restore();
  rig.operator!.lose(rig.written().at(-1)!);
  const { result } = await ended(next.host, runId);
  assert.equal((result as { outcome: string }).outcome, "unknown");
  assert.match((result as { reason: string }).reason, /each of 3 runs was lost/);
  // Three runs in two processes have one first start, and its wait is from the intent (ADR-0087).
  assert.deepEqual(seen.series("jr2_function_ready_seconds"), { "workflow=w,kind=query": 1 });
  const [wait, ...more] = seen.named("function wait");
  const [effect] = seen.named("effect query");
  assert.deepEqual([more.length, wait!.parentSpanId, wait!.start], [0, effect!.spanId, effect!.start]);
  assert.equal(attribute(effect!, "jr2.query.calls"), 0);
  assert.deepEqual(seen.series("jr2_script_pods_taken"), {}, "a Query takes no pod of the pool");
  assert.equal(rig.written().length, 3);
});

test("an outcome that was saved before its transition is delivered after a restart, with its value, and nothing runs", async (t) => {
  const h = recorder();
  const rig = await functionRig(
    t,
    machineOf(withHandler(script(never, { output: Any }), h.handlerOf), undefined),
    () => ({
      fn: () => new Promise(() => {}),
    }),
  );
  const first = rig.boot();
  const runId = await first.start();
  await waitFor(() => first.feed.some((e) => e.kind === "effect" && e.stage === "started"));
  first.functions.stop();
  await first.host.stop(runId);
  await rig.store.amend(runId, (snapshot) => {
    const blob = snapshot as { effects: Record<string, EffectRow> };
    const id = Object.keys(blob.effects)[0]!;
    const output = { outcome: "returned", value: { n: 1 } };
    const row: EffectRow = { state: "settled", kind: "script", slot: "slot", output, at: "2026-01-01T00:00:00.000Z" };
    return { ...blob, effects: { [id]: row } } as never;
  });
  const next = rig.boot();
  await next.host.restore();
  assert.deepEqual((await ended(next.host, runId)).result, { outcome: "returned", value: { n: 1 } });
  assert.equal(rig.written().length, 1);
});

test("an Orchestrator that ends between the outcome and the end of the programs: the next one ends them, and then gives the outcome", async (t) => {
  const ends: Array<{ id: string; kept: unknown; value: unknown }> = [];
  let host!: RunHost;
  let runId!: string;
  let hangs = true;
  const handlerOf: HandlerOf = (seat) => ({
    ask: async () => {
      seat.keep({ function: seat.id, sent: 1 });
      return { answer: { call: "exists", exists: true } };
    },
    end: async (id) => {
      ends.push({ id, kept: seat.kept, value: host.status(runId)?.value });
      if (hangs) await new Promise(() => {});
    },
  });
  const slot = withHandler(script(never, { output: Any }), handlerOf);
  const rig = await functionRig(t, machineOf(slot, undefined), () => ({
    fn: async (f: PodFunction) => {
      await f.ask({ call: "exists", path: "a" });
      return "one";
    },
  }));
  const first = rig.boot();
  ({ host } = first);
  runId = await first.start();
  await waitFor(() => ends.length === 1);
  const [row] = await rowsOf(rig.store, runId);
  const kept = { function: ends[0]!.id, sent: 1 };
  assert.ok(row?.state === "settled");
  assert.deepEqual(row.ends, { function: ends[0]!.id, kept });
  first.functions.stop();
  await first.host.stop(runId);

  hangs = false;
  const next = rig.boot();
  ({ host } = next);
  await next.host.restore();
  assert.deepEqual((await ended(next.host, runId)).result, { outcome: "returned", value: "one" });
  assert.deepEqual(ends.slice(1), [{ id: ends[0]!.id, kept, value: "running" }]);
  const [after] = await rowsOf(rig.store, runId);
  assert.ok(after?.state === "settled" && after.ends === undefined);
  assert.equal(rig.written().length, 1);
});

for (const kind of ["query", "pinned script"] as const) {
  test(`an Orchestrator that ends between the outcome and the delete of the pod of a ${kind}: the next one deletes the Function object (ADR-0090)`, async (t) => {
    let ends = 0;
    const handlerOf: HandlerOf = () => ({
      ask: async () => ({ refused: "no" }),
      end: () => (++ends === 1 ? new Promise(() => {}) : Promise.resolve()),
    });
    const input = { sha: "a".repeat(40), worktree: "/work/app/fix" };
    const machine =
      kind === "query"
        ? machineOf(withHandler(query(never, { output: Any, uses: { runs } }), handlerOf), undefined)
        : machineOf(withHandler(script(never, { output: Any, pin: true }), handlerOf), input, { app: "/work/app" });
    const rig = await functionRig(t, machine, () => ({ fn: async () => "one" }));
    const first = rig.boot();
    const runId = await first.start();
    await waitFor(() => ends === 1);
    first.functions.stop();
    await first.host.stop(runId);
    const object = rig.written()[0]!;
    assert.ok(rig.kube.object("functions", object) !== undefined);

    const next = rig.boot();
    await next.host.restore();
    assert.deepEqual((await ended(next.host, runId)).result, { outcome: "returned", value: "one" });
    await waitFor(() => rig.kube.object("functions", object) === undefined);
  });
}

test("the sweep deletes the object of a Query of a live run whose row says that it ended, and no other one (ADR-0001)", async (t) => {
  const h = recorder();
  const slot = withHandler(query(never, { output: Any, uses: { runs } }), h.handlerOf);
  const rig = await functionRig(t, machineOf(slot, undefined), () => ({ fn: () => new Promise(() => {}) }));
  const { host, start, feed, functions } = rig.boot();
  const runId = await start();
  await waitFor(() => feed.some((e) => e.kind === "effect" && e.stage === "started"));
  const live = (run: string, effect?: string) =>
    host.status(run) !== undefined && (effect === undefined || host.functionRuns(run, effect) === true);
  assert.deepEqual(await functions.sweep(live), []);
  // Its state exits, and the Orchestrator ends before the delete: the object is there, and the row is `aborted`.
  const name = rig.written()[0]!;
  const object = structuredClone(rig.kube.object("functions", name)!);
  host.sendToGate(runId, "leave", { type: "go" } as never);
  await waitFor(() => rig.kube.object("functions", name) === undefined);
  rig.kube.seed("functions", object);
  assert.deepEqual(await functions.sweep(live), [name]);
  assert.equal(rig.kube.object("functions", name), undefined);
});

test("a defect that was saved before its transition is the `onError` of the state after a restart, with its message, and nothing runs", async (t) => {
  const h = recorder();
  const slot = withHandler(query(never, { output: Any, uses: { runs } }), h.handlerOf);
  const rig = await functionRig(t, machineOf(slot, undefined), () => ({ fn: () => new Promise(() => {}) }));
  const first = rig.boot();
  const runId = await first.start();
  await waitFor(() => first.feed.some((e) => e.kind === "effect" && e.stage === "started"));
  first.functions.stop();
  await first.host.stop(runId);
  await rig.store.amend(runId, (snapshot) => {
    const blob = snapshot as { effects: Record<string, EffectRow> };
    const [[id, row]] = Object.entries(blob.effects) as [[string, EffectRow]];
    return { ...blob, effects: { [id]: { ...row, defect: "the Harness refused it" } } } as never;
  });
  const next = rig.boot();
  await next.host.restore();
  assert.equal((await ended(next.host, runId)).fault, "the Harness refused it");
  assert.equal(rig.written().length, 1);
  await waitFor(() => rig.kube.object("functions", rig.written()[0]!) === undefined);
});

test("a defect is on the row with its message, for the next Orchestrator", async (t) => {
  const h = recorder();
  const slot = withHandler(query(never, { output: Any, uses: { runs } }), h.handlerOf);
  const rig = await functionRig(t, machineOf(slot, undefined), () => ({ unfound: "the file does not load" }));
  const { host, start } = rig.boot();
  const runId = await start();
  const { fault } = await ended(host, runId);
  assert.match(fault!, /the file does not load/);
  const [row] = await rowsOf(rig.store, runId);
  assert.ok(row?.state === "intent" && "defect" in row && row.defect === fault);
  // So the sweep deletes its object, also when an API server that was away kept it.
  const { effect } = host.status(runId)!.functions![0]!;
  assert.equal(host.functionRuns(runId, effect), false);
});

test("an Orchestrator that stops while it ends the programs of an ended function gives the outcome when they ended, and else the next one does", async (t) => {
  for (const ends of [true, false]) {
    let calls = 0;
    let answer!: (ok: boolean) => void;
    const handlerOf: HandlerOf = () => ({
      ask: async () => ({ refused: "no" }),
      end: () =>
        ++calls > 1
          ? Promise.resolve()
          : new Promise((resolve, reject) => (answer = (ok) => (ok ? resolve() : reject(new Error("no answer"))))),
    });
    const slot = withHandler(script(never, { output: Any }), handlerOf);
    const rig = await functionRig(t, machineOf(slot, undefined), () => ({ fn: async () => "one" }));
    const first = rig.boot();
    const runId = await first.start();
    await waitFor(() => calls === 1);
    first.functions.stop();
    answer(ends);
    const returned = { outcome: "returned", value: "one" };
    if (ends) assert.deepEqual((await ended(first.host, runId)).result, returned);
    else {
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(first.host.status(runId)!.value, "running");
    }
    await first.host.stop(runId);
    const [row] = await rowsOf(rig.store, runId);
    assert.ok(row?.state === "settled");
    assert.equal(row.ends === undefined, ends);
    if (ends) continue;
    const next = rig.boot();
    await next.host.restore();
    assert.deepEqual((await ended(next.host, runId)).result, returned);
    assert.equal(calls, 2);
    const [after] = await rowsOf(rig.store, runId);
    assert.ok(after?.state === "settled" && after.ends === undefined);
  }
});

test("a state that exits ends the function and its programs, and its row is `aborted`", async (t) => {
  const h = recorder();
  const slot = withHandler(query(never, { output: Any, uses: { runs } }), h.handlerOf);
  const rig = await functionRig(t, machineOf(slot, undefined), () => ({ fn: () => new Promise(() => {}) }));
  const { host, start, feed } = rig.boot();
  const runId = await start();
  await waitFor(() => feed.some((e) => e.kind === "effect" && e.stage === "started"));
  host.sendToGate(runId, "leave", { type: "go" } as never);
  await waitFor(() => host.status(runId)?.value === "left" && h.ended.length === 1);
  await waitFor(() => rig.kube.object("functions", rig.written()[0]!) === undefined);
  await waitFor(() => feed.some((e) => e.kind === "effect" && e.stage === "aborted"));
  const [row] = await rowsOf(rig.store, runId);
  assert.deepEqual([row!.state, row!.kind, row!.slot], ["aborted", "query", "slot"]);
});

test("a function that waits for its pod is in the status of the run with its reason, and the wait goes when it starts", async (t) => {
  const h = recorder((): FunctionAnswer => ({ refused: "no" }));
  const slot = withHandler(query(never, { output: Any, uses: { runs } }), h.handlerOf);
  const { open, opened } = gate();
  const rig = await functionRig(t, machineOf(slot, undefined), () => ({ fn: () => opened.then(() => 1) }));
  rig.limits.maxQueryPods = 0;
  const { host, start } = rig.boot();
  const runId = await start();
  await waitFor(() => host.status(runId)!.waiting.length === 1);
  const [wait] = host.status(runId)!.waiting;
  assert.ok(wait!.on === "function");
  assert.deepEqual([wait!.child, wait!.slot], ["", "slot"]);
  const waits = (of: RunHost) => of.levels().filter((level) => level.metric === "jr2_functions_waiting");
  assert.deepEqual(waits(host), [{ metric: "jr2_functions_waiting", labels: { kind: "query" }, value: 1 }]);
  assert.match(wait!.message, /functions\.maxQueryPods/);
  assert.ok(Date.parse(wait!.since) > 0);
  await host.stop(runId);
  assert.equal(rig.written().length, 0, "nothing is asked for above the bound");

  rig.limits.maxQueryPods = 1;
  const next = rig.boot();
  await next.host.restore();
  open();
  assert.deepEqual((await ended(next.host, runId)).result, { outcome: "returned", value: 1 });
  assert.deepEqual(waits(next.host), []);
  assert.deepEqual(next.host.status(runId)!.waiting, []);
});

test("an answer that waits for its place in the pod is in the status of the run, and the wait goes with it", async (t) => {
  const h = recorder(
    (): FunctionAnswer => ({ answer: { call: "read", size: 16 << 20 }, body: Buffer.alloc(16 << 20) }),
  );
  const slot = withHandler(script(never, { output: Any }), h.handlerOf);
  const { open, opened } = gate();
  const rig = await functionRig(t, machineOf(slot, {}), () => ({
    takes: () => opened,
    fn: async (f: PodFunction) => {
      const read = { call: "read", path: "big", maxOutput: 8 << 20 } as const;
      await Promise.all([1, 2, 3].map(() => f.ask(read)));
      return 1;
    },
  }));
  const { host, start } = rig.boot();
  const runId = await start();
  await waitFor(() => host.status(runId)!.waiting.some((w) => /32 MiB together/.test(w.message)));
  open();
  assert.deepEqual((await ended(host, runId)).result, { outcome: "returned", value: 1 });
  assert.deepEqual(host.status(runId)!.waiting, []);
});

test("the service: the selection and the Levels of a Workspace, and the pool of the selections that have a Script", async () => {
  const kept: unknown[] = [];
  const service = functionService({
    pods: { keepReady: (w: unknown) => void kept.push(w), stop: () => {} } as never,
    bounds: () => ({ maxQueryPods: 1, queryPodStartsPerSecond: 1, readyScriptPods: (c) => (c === "highmem" ? 3 : 1) }),
    tree: async () => new Uint8Array(),
    workspaceObject: async (name) => (name === "ws-1" ? { uid: "u-1", assembly: "aaaaaaaaaaaa" } : undefined),
  });
  service.keepReady("0123456789ab", []);
  assert.deepEqual(kept, [], "an Instance with no Script starts no watch");
  service.keepReady("0123456789ab", [undefined, "highmem", undefined]);
  service.keepReady("0123456789ab", []);
  assert.deepEqual(kept, [
    [
      { assembly: "0123456789ab", size: 1 },
      { assembly: "0123456789ab", nodeClass: "highmem", size: 3 },
    ],
    [],
  ]);
  assert.deepEqual(await service.workspaceOf({ sandbox: "ws-1", nodes: { nodeClass: "highmem", docker: true } }), {
    name: "ws-1",
    uid: "u-1",
    selection: { assembly: "aaaaaaaaaaaa", nodeClass: "highmem" },
    levels: { kernel: ["own"] },
  });
  assert.deepEqual((await service.workspaceOf({ sandbox: "ws-1", nodes: { docker: false } }))!.levels, {});
  assert.equal(await service.workspaceOf({ sandbox: "ws-2" }), undefined);
  service.stop();
  assert.ok(service.stopping.aborted);
});

test("what a handler keeps or says after the outcome changes no row, and `invalid` is the outcome with no pod", async (t) => {
  const h = recorder();
  let seat!: FunctionSeat;
  const late: HandlerOf = (given) => {
    seat = given;
    return h.handlerOf(given);
  };
  const slot = script(never, { output: Any });
  const rig = await functionRig(t, machineOf(withHandler(slot, late), undefined), () => ({ fn: async () => "one" }));
  const { host, start } = rig.boot();
  const runId = await start();
  await ended(host, runId);
  const before = await rowsOf(rig.store, runId);
  seat.programs({ run: 1, started: 1, list: [{ n: 1, program: "a" }] });
  seat.keep({ function: "x", sent: 1 });
  assert.deepEqual(await rowsOf(rig.store, runId), before);
  assert.equal(before[0]!.state, "settled");

  const next = await functionRig(
    t,
    machineOf(
      withHandler(slot, () => ({ invalid: "no such Worktree" })),
      undefined,
    ),
  );
  const wrong = next.boot();
  const { result } = await ended(wrong.host, await wrong.start());
  assert.deepEqual(result, { outcome: "invalid", message: "the input of the state: no such Worktree" });
  assert.deepEqual(next.written(), []);
});
