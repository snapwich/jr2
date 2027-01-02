// The Effects in the status of a run that are no Script and no Query (ADR-0067): what each row of the ledger gives, which
// rows are left out, and the Machine that invoked each one.

import { test } from "node:test";
import assert from "node:assert/strict";
import { dispatch } from "../../src/effects/dispatch-effect.ts";
import type { EffectRow } from "../../src/effects/effect.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { observe, RunHost, type RunEffect } from "../../src/runs/run-host.ts";
import { mkStore, waitFor } from "../_fixtures.ts";

const at = (n: number) => new Date(Date.UTC(2026, 10, 6, 10, 0, n)).toISOString();

/** The `effects` of an ended run that has these rows. */
async function effectsOf(effects: Record<string, unknown>) {
  const store = await mkStore();
  const snapshot = { status: "done", value: "done", context: {}, children: {} };
  await store.save("r1", { workflow: "w", instanceId: "i", startedAt: at(0), effects, snapshot } as never, "done");
  return (await new RunHost({ store }).read("r1"))!;
}
const settled = (kind: string, n: number, output: object, more: Partial<EffectRow> = {}) => ({
  state: "settled",
  kind,
  slot: `s${n}`,
  output,
  at: at(n),
  ...more,
});

test("the status has how each Effect ended, the oldest first, and none of its output", async () => {
  const status = await effectsOf({
    f: { state: "aborted", kind: "push", slot: "s6", at: at(6) },
    a: settled("command", 1, { outcome: "ready", branch: "private", head: "0" }, { child: "ws/body" }),
    b: settled("http", 2, { outcome: "response", status: 404, body: "private" }),
    c: settled("command", 3, { outcome: "exited", ok: false, code: 2, stderr: "private" }),
    d: settled("push", 4, { outcome: "refused", reason: "x".repeat(400) }),
    e: settled("dispatch", 5, { outcome: "settled", run: "private", status: "done" }),
    g: settled("mcp", 7, { outcome: "returned", isError: true }),
    look: settled("http", 8, { outcome: "response", status: 200 }, { look: "gate" }),
    script: settled("script", 9, { outcome: "returned" }),
  });
  const line = ({ kind: _k, effect: _e, at: _a, ...rest }: RunEffect) => rest;
  assert.deepEqual(status.effects!.map(line), [
    { slot: "s1", child: "ws/body", outcome: "ready", passed: true },
    { slot: "s2", child: "", outcome: "response", passed: false, status: 404 },
    { slot: "s3", child: "", outcome: "exited", passed: false, code: 2 },
    { slot: "s4", child: "", outcome: "refused", passed: false, reason: "x".repeat(300) },
    { slot: "s5", child: "", outcome: "settled", passed: true, status: "done" },
    { slot: "s6", child: "", outcome: "aborted" },
    { slot: "s7", child: "", outcome: "returned", passed: false },
  ]);
  assert.ok(!JSON.stringify(status.effects).includes("private"));
  assert.equal("effects" in observe(status), false, "behind the token (ADR-0014)");
});

test("the status has the newest 50 that ended and each one that runs, and it counts the older ones", async () => {
  const rows = Object.fromEntries(
    Array.from({ length: 53 }, (_, n) => [`e${n}`, settled("http", n + 1, { outcome: "response", status: 200 })]),
  );
  const status = await effectsOf({ ...rows, old: { state: "intent", kind: "http", slot: "runs", at: at(0) } });
  assert.deepEqual([status.effects!.length, status.effectsDropped], [51, 3]);
  assert.deepEqual([status.effects![0]!.outcome, status.effects![1]!.slot], ["running", "s4"]);
});

test("the row of an Effect names the Machine that invokes it, from its start to its end", async () => {
  const callee = jr2Setup({}).createMachine({ id: "callee", initial: "waits", states: { waits: {} } });
  const inner = jr2Setup({ actors: { start: dispatch("callee") } }).createMachine({
    id: "inner",
    initial: "starting",
    states: { starting: { invoke: { src: "start", input: {}, onDone: "waits" } }, waits: {} },
  });
  const outer = jr2Setup({ actors: { inner: inner as never } }).createMachine({
    id: "outer",
    initial: "runs",
    states: { runs: { invoke: { src: "inner", id: "body" } } },
  } as never);
  const host = new RunHost({ store: await mkStore() });
  host.register({ name: "callee", machine: callee as never, provide: () => ({}) });
  host.register({ name: "outer", machine: outer as never, provide: () => ({}) });
  const { runId } = await host.start("outer");
  await waitFor(() => host.status(runId)!.effects?.[0]?.outcome === "started");
  const [effect] = host.status(runId)!.effects!;
  assert.deepEqual([effect!.kind, effect!.slot, effect!.child, effect!.passed], ["dispatch", "start", "body", true]);
  for (const run of host.list()) await host.cancel(run.runId);
});
