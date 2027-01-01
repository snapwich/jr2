// A Script and a Query as states of a run, against the real program of the pod (ADR-0090): the run host, the ledger in a real
// store, the entry of the two Effects (effects/function-start.ts), the runner, the port of the Function objects, the mutual
// TLS and the pod as a process of its own are the real ones. The API server is the suite's fake, and the handler of a test
// answers from fixed values.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assign, type AnyStateMachine } from "xstate";
import { z } from "zod";
import { jr2Setup } from "../../src/authoring/setup.ts";
import type { FunctionAnswer } from "../../src/effects/function-run.ts";
import { http } from "../../src/effects/http-effect.ts";
import { query } from "../../src/effects/query-effect.ts";
import { script } from "../../src/effects/script-effect.ts";
import { fakeWorkspace, handles } from "../_effects.ts";
import { fakeKube } from "../_fake-kube.ts";
import { waitFor } from "../_fixtures.ts";
import { functionRig, recorder, withHandler } from "../_function-host.ts";
import { ASSEMBLY, writeAssembly } from "./_orchestrator.ts";
import { podProcesses } from "./_pod-processes.ts";

type Ctx = { result?: unknown; fault?: string };
const never = async (): Promise<never> => assert.fail("the Orchestrator calls no function");
const exited = (stdout: string): FunctionAnswer => ({
  answer: { call: "program", outcome: "exited", code: 0, stdout: stdout.length, stderr: 0, cut: false },
  body: Buffer.from(stdout),
});

/** A Machine with this slot. It has the keys of a Machine of the test's Assembly, so a slot has the address that the pod
 * walks there: the definition of the slot here is the Orchestrator's, and the function is that of the file. */
const machineOf = (key: string, slot: object, input: unknown): AnyStateMachine =>
  jr2Setup({
    types: {} as { context: Ctx },
    actors: { ws: fakeWorkspace(handles({ app: "/work/app" })), [key]: slot as never },
  }).createMachine({
    id: "m",
    context: {},
    invoke: { src: "ws" },
    initial: "running",
    states: {
      running: {
        invoke: {
          src: key,
          input: (() => input) as never,
          onDone: { target: "done", actions: assign({ result: ({ event }: any) => event.output }) },
          onError: { target: "done", actions: assign({ fault: ({ event }: any) => event.error.message }) },
        },
      },
      done: { type: "final" },
    },
    output: (({ context }: { context: Ctx }) => context) as never,
  } as never) as unknown as AnyStateMachine;

/** A Machine whose `body` is this one, as `workspace()` makes it. */
const inBody = (body: AnyStateMachine): AnyStateMachine =>
  jr2Setup({ types: {} as { context: Ctx }, actors: { body } }).createMachine({
    id: "outer",
    context: {},
    initial: "running",
    states: {
      running: {
        invoke: {
          src: "body",
          onDone: { target: "done", actions: assign({ result: ({ event }: any) => event.output }) },
        },
      },
      done: {},
    },
  } as never) as unknown as AnyStateMachine;

async function rigOf(t: TestContext, workflow: string, machine: AnyStateMachine) {
  const dir = mkdtempSync(join(tmpdir(), "jr2-run-pod-"));
  const root = join(dir, ".jr2", "assemblies", ASSEMBLY);
  mkdirSync(root, { recursive: true });
  writeAssembly(root);
  const kube = fakeKube();
  const { pods, connect } = podProcesses(t, kube);
  const rig = await functionRig(t, machine, undefined, { dir, kube, connect });
  const boot = () => {
    const next = rig.boot();
    next.host.register({ name: workflow, machine, provide: () => ({}), assembly: ASSEMBLY });
    return next;
  };
  return { ...rig, boot, pods };
}

test("a Script in a run: the real pod walks to the function of the workflow file, runs it, and goes on over a restart of the Orchestrator", async (t) => {
  let asks = 0;
  let answer!: (a: FunctionAnswer) => void;
  const answered = new Promise<FunctionAnswer>((resolve) => (answer = resolve));
  const h = recorder(() => (++asks, answered));
  const slot = withHandler(script(never, { output: z.any(), input: z.looseObject({}) }), h.handlerOf);
  const machine = inBody(machineOf("verify", slot, { ref: "main", worktree: "/work/app/default" }));
  const rig = await rigOf(t, "scripts", machine);
  const first = rig.boot();
  const runId = await first.start("scripts");
  await waitFor(() => h.asked.length === 1, 30_000);
  assert.deepEqual(h.asked[0]!.ask.call === "program" && h.asked[0]!.ask.argv, ["git", "rev-parse", "main"]);
  first.functions.stop();
  await first.host.stop(runId);

  const next = rig.boot();
  await next.host.restore();
  // The function still waits for its program: the pod asks for the same request, and the handler hears that it can know it.
  await waitFor(() => h.asked.length === 2, 30_000);
  const [one, two] = h.asked;
  assert.deepEqual([two!.function, two!.request, two!.again], [one!.function, one!.request, true]);
  answer(exited("abc\n"));
  await waitFor(() => next.host.status(runId)?.value === "done", 30_000);
  const { result } = next.host.status(runId)!.context as { result: Ctx };
  const value = { sha: "abc", cwd: "/work/app/default", name: "MAIN" };
  assert.deepEqual(result.result, { outcome: "returned", value });
  assert.equal(rig.pods.length, 1);
  assert.deepEqual(h.ended, [one!.function]);
});

test("a Query in a run: each call of the real function goes to the handler, and its pod goes at the end", async (t) => {
  const pages = [[{ id: 1 }], []];
  const h = recorder((r) => {
    const { page } = JSON.parse(Buffer.from(r.body).toString()) as { page: number };
    const body = JSON.stringify(pages[page - 1]);
    return {
      answer: { call: "effect" },
      body: Buffer.from(JSON.stringify({ outcome: "response", status: 200, headers: {}, body, truncated: false })),
    };
  });
  const runs = http({ method: "GET", url: "https://api.example.com/runs", idempotent: true });
  const slot = withHandler(query(never, { output: z.any(), uses: { runs } }), h.handlerOf);
  const rig = await rigOf(t, "queries", machineOf("pages", slot, undefined));
  const { host, start } = rig.boot();
  const runId = await start("queries");
  await waitFor(() => host.status(runId) === undefined || host.status(runId)!.status !== "active", 30_000);
  const { result } = (await host.read(runId))!.context as Ctx;
  assert.deepEqual(result, { outcome: "returned", value: { found: [{ id: 1 }], status: 200 } });
  assert.equal(h.asked.length, 2);
  await waitFor(() => rig.kube.object("functions", rig.written()[0]!) === undefined);
});

test("a Query whose real pod is lost, and an Orchestrator that starts again in the wait for the next pod: the function runs again and the wait does not count (ADR-0090)", async (t) => {
  let answers = false;
  const h = recorder(() =>
    answers
      ? {
          answer: { call: "effect" },
          body: Buffer.from(
            JSON.stringify({ outcome: "response", status: 200, headers: {}, body: "[]", truncated: false }),
          ),
        }
      : new Promise<FunctionAnswer>(() => {}),
  );
  const runs = http({ method: "GET", url: "https://api.example.com/runs", idempotent: true });
  const logic = query(never, { output: z.any(), uses: { runs }, timeout: "10s" });
  const rig = await rigOf(t, "queries", machineOf("pages", withHandler(logic, h.handlerOf), undefined));
  const first = rig.boot();
  const runId = await first.start("queries");
  await waitFor(() => h.asked.length === 1, 30_000);
  const placeOf = async () => {
    const { effects } = (await rig.store.load(runId))!.snapshot as unknown as {
      effects: Record<string, { place: { run: number; spentMs: number; lost?: true } }>;
    };
    return Object.values(effects)[0]!.place;
  };
  // The node of the pod goes, and the Instance permits no more pods for now.
  rig.limits.maxQueryPods = 0;
  rig.pods[0]!.process.kill("SIGKILL");
  rig.kube.setStatus("functions", rig.written()[0]!, { phase: "Lost", lost: { reason: "Evicted", message: "gone" } });
  await waitFor(() => first.host.status(runId)!.waiting.length === 1, 10_000);
  const place = await placeOf();
  assert.deepEqual([place.run, place.lost], [1, true]);
  first.functions.stop();
  await first.host.stop(runId);

  answers = true;
  rig.limits.maxQueryPods = 1;
  const next = rig.boot();
  await next.host.restore();
  await waitFor(() => next.host.status(runId) === undefined || next.host.status(runId)!.status !== "active", 30_000);
  const { result } = (await next.host.read(runId))!.context as Ctx;
  assert.deepEqual(result, { outcome: "returned", value: { found: [], status: 200 } });
  assert.equal(rig.pods.length, 2);
  const [one] = h.asked;
  assert.deepEqual(h.ended, [one!.function, `${one!.function}.2`]);
  await waitFor(() => rig.written().every((name) => rig.kube.object("functions", name) === undefined));
});
