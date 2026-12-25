// The Usage on the run's record (ADR-0087): the binding's `used`, `openUsageRead` and
// `closeUsageRead`, the mark on the admission ledger, the blob, `RunStatus.usage` behind the token,
// the cost of each row of `GET /runs`, `store.amend` and the `summary` column, and the open list at
// a restore.

import { test } from "node:test";
import assert from "node:assert/strict";
import { fromCallback, setup } from "xstate";
import { boundRun, type RunBinding } from "../../src/turns/registration.ts";
import { observe, RunHost, type RunStatus, type WorkflowDef } from "../../src/runs/run-host.ts";
import type { AgentAdmission } from "../../src/turns/actor.ts";
import type { UsageRecord } from "../../src/turns/usage.ts";
import { SqliteSnapshotStore, type SnapshotStore } from "../../src/runs/snapshot-store.ts";
import type { ModelUsage, Settlement } from "@jr2/agent-protocol/wire";
import { mkStore, waitFor } from "../_fixtures.ts";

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

type Blob = { usage?: UsageRecord; agents?: Record<string, AgentAdmission>; [k: string]: unknown };
const blobOf = async (store: SnapshotStore, runId: string): Promise<Blob> =>
  ((await store.load(runId))?.snapshot ?? {}) as Blob;

const MODEL = "openai/model-x";
const KEY = "run/coder";

const admissionOf = (submissionId: string, extra: Partial<AgentAdmission> = {}): AgentAdmission => ({
  streamUrl: "http://h/stream",
  offset: "0",
  submissionId,
  agent: "coder",
  model: MODEL,
  ...extra,
});

const usageOf = (input: number, output: number, cost: number): ModelUsage => ({
  input,
  output,
  cacheRead: 0,
  cacheWrite: 0,
  cost,
});

const settled = (submissionId: string, usage?: ModelUsage): Settlement => ({
  submissionId,
  outcome: "completed",
  ...(usage ? { usage } : {}),
});

/** Wait until the async `pred` holds, polling each 5 ms, for at most 10 s. */
async function until(pred: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("until: predicate never became true");
}

/** A cost compared with a tolerance: it is a sum of floats. */
const near = (actual: number | undefined, expected: number) =>
  assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-12, `${actual} is not ${expected}`);

/** A host with one held run, its binding, and the ledger entry `KEY` of the Submission `sub-1`. */
async function heldRun(store?: SnapshotStore) {
  const s = store ?? (await mkStore());
  const held = heldDef();
  const host = new RunHost({ store: s });
  host.register(held.def);
  const { runId } = await host.start("held");
  await waitFor(() => held.binding() !== undefined);
  return { store: s, host, held, runId, binding: held.binding() };
}

test("a Submission is counted once when its Settlement is given twice, and the mark is saved with the sum (ADR-0087)", async () => {
  const { store, host, held, runId, binding } = await heldRun();
  binding.recordAdmission!(KEY, admissionOf("sub-1"));
  const once = settled("sub-1", usageOf(100, 10, 0.00045));
  binding.used!(KEY, admissionOf("sub-1"), once);
  binding.used!(KEY, admissionOf("sub-1"), once);
  const usage = host.status(runId)!.usage!;
  assert.equal(usage.input, 100);
  assert.equal(usage.output, 10);
  near(usage.cost, 0.00045);
  assert.equal(usage.complete, true);
  assert.deepEqual(
    usage.by.map((r) => [r.agent, r.model, r.submissions]),
    [["coder", MODEL, 1]],
  );
  // The sum and the mark are in the same save.
  await until(async () => (await blobOf(store, runId)).agents?.[KEY]?.usageCounted === "sub-1");
  const blob = await blobOf(store, runId);
  assert.equal(blob.usage?.rows[0]?.input, 100);
  // A read of an entry that has no agent and no model: the ledger's stamps name the row.
  binding.recordAdmission!("run/other", admissionOf("sub-9", { agent: "reviewer" }));
  binding.used!(
    "run/other",
    { streamUrl: "u", offset: "0", submissionId: "sub-9" },
    settled("sub-9", usageOf(1, 1, 0)),
  );
  assert.deepEqual(
    host.status(runId)!.usage!.by.map((r) => [r.agent, r.model]),
    [
      ["coder", MODEL],
      ["reviewer", MODEL],
    ],
  );
  held.finish();
  await waitFor(() => host.status(runId) === undefined);
  // After the end, the saved mark still holds: the same Settlement adds nothing.
  binding.used!(KEY, admissionOf("sub-1"), once);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await host.read(runId))?.usage?.input, 101);
});

test("the mark goes on the entry only when it is the counted Submission's: a continued Turn's entry is its own (ADR-0087)", async () => {
  const { store, host, runId, binding } = await heldRun();
  binding.recordAdmission!(KEY, admissionOf("sub-1"));
  // A continued Turn replaced the entry before the read of `sub-1` ended.
  binding.recordAdmission!(KEY, admissionOf("sub-2"));
  binding.used!(KEY, admissionOf("sub-1"), settled("sub-1", usageOf(100, 10, 0.1)));
  assert.equal(host.status(runId)!.usage!.input, 100);
  await until(async () => (await blobOf(store, runId)).usage?.rows.length === 1);
  assert.equal((await blobOf(store, runId)).agents?.[KEY]?.usageCounted, undefined, "no mark on sub-2's entry");
  // So `sub-2`'s own Settlement counts, and then its mark is set.
  binding.used!(KEY, admissionOf("sub-2"), settled("sub-2", usageOf(50, 5, 0.05)));
  binding.used!(KEY, admissionOf("sub-2"), settled("sub-2", usageOf(50, 5, 0.05)));
  const usage = host.status(runId)!.usage!;
  assert.equal(usage.input, 150);
  near(usage.cost, 0.15);
  assert.equal(usage.by[0]!.submissions, 2);
  await until(async () => (await blobOf(store, runId)).agents?.[KEY]?.usageCounted === "sub-2");
});

test("a second read of a Submission that a read of this process holds open is not made, and counts nothing (ADR-0087)", async () => {
  const { host, runId, binding } = await heldRun();
  binding.recordAdmission!(KEY, admissionOf("sub-1"));
  assert.equal(binding.openUsageRead!(KEY, "sub-1"), "opened");
  assert.equal(binding.openUsageRead!(KEY, "sub-1"), "held", "the first read counts it");
  // A later admission replaces the entry: the one read still counts `sub-1` once.
  binding.recordAdmission!(KEY, admissionOf("sub-3"));
  binding.used!(KEY, admissionOf("sub-1"), settled("sub-1", usageOf(10, 0, 0)));
  const usage = host.status(runId)!.usage!;
  assert.deepEqual(
    { input: usage.input, unknown: usage.unknown, complete: usage.complete, submissions: usage.by[0]!.submissions },
    { input: 10, unknown: undefined, complete: true, submissions: 1 },
  );
});

test("a read past the open list's bound counts as not known, and its ledger entry gets the mark: a later restore does not count it again (ADR-0087)", async () => {
  const { store, host, runId, binding } = await heldRun();
  for (let i = 0; i < 64; i++) assert.equal(binding.openUsageRead!(`run/k${i}`, `s${i}`), "opened");
  binding.recordAdmission!(KEY, admissionOf("sub-1"));
  assert.equal(binding.openUsageRead!(KEY, "sub-1"), "unknown");
  assert.equal(host.status(runId)!.usage!.unknown, 1);
  await until(async () => (await blobOf(store, runId)).agents?.[KEY]?.usageCounted === "sub-1");
});

test("a Settlement with no usage, and a read with no Settlement, count as not known (ADR-0087)", async () => {
  const { host, runId, binding } = await heldRun();
  assert.equal(host.status(runId)!.usage, undefined, "a run with no Submission shows no usage");
  binding.recordAdmission!(KEY, admissionOf("sub-1"));
  binding.used!(KEY, admissionOf("sub-1"), settled("sub-1"));
  binding.used!("run/x", admissionOf("sub-2"), "unknown");
  const usage = host.status(runId)!.usage!;
  assert.deepEqual(
    { complete: usage.complete, unknown: usage.unknown, by: usage.by, cost: usage.cost },
    { complete: false, unknown: 2, by: [], cost: 0 },
  );
  // The list shows no cost (none is counted), and that it is not complete.
  const row = (await host.history({ live: true, limit: 10 }, "all")).runs[0]!;
  assert.equal("cost" in row, false);
  assert.equal(row.costComplete, false);
});

test("the Usage is behind the token: observe() does not carry it (ADR-0014, ADR-0087)", async () => {
  const { host, runId, binding } = await heldRun();
  binding.recordAdmission!(KEY, admissionOf("sub-1"));
  binding.used!(KEY, admissionOf("sub-1"), settled("sub-1", usageOf(1, 2, 0.5)));
  const status = host.status(runId)! as RunStatus;
  assert.ok(status.usage);
  assert.equal("usage" in observe(status), false);
  assert.equal(JSON.stringify(observe(status)).includes("coder"), false);
});

test("the list shows the cost of a live row and of an ended row; amend writes the summary again and not listed_at (ADR-0009, ADR-0087)", async () => {
  const store = (await mkStore()) as SqliteSnapshotStore;
  const { host, held, runId, binding } = await heldRun(store);
  binding.recordAdmission!(KEY, admissionOf("sub-1"));
  // A Submission of cost 0 is counted: the cost shows, as 0.
  binding.used!(KEY, admissionOf("sub-1"), settled("sub-1", usageOf(10, 1, 0)));
  let row = (await host.history({ live: true, limit: 10 }, "all")).runs[0]!;
  assert.equal(row.runId, runId);
  assert.equal(row.cost, 0);
  assert.equal("costComplete" in row, false);
  // A read that is open makes the cost a lower bound.
  assert.equal(binding.openUsageRead!(KEY, "sub-2"), "opened");
  row = (await host.history({ live: true, limit: 10 }, "all")).runs[0]!;
  assert.equal(row.costComplete, false);
  assert.equal(host.status(runId)!.usage!.complete, false);

  held.finish();
  await waitFor(() => host.status(runId) === undefined);
  const ended = async () => (await host.history({ live: false, ended: ["done"], limit: 10 }, "all")).runs[0]!;
  row = await ended();
  assert.equal(row.status, "done");
  assert.equal(row.cost, 0);
  assert.equal(row.costComplete, false);

  const db = (store as unknown as { db: { prepare(sql: string): { get(...a: unknown[]): unknown } } }).db;
  const times = () =>
    db.prepare(`SELECT listed_at, updated_at FROM machine_snapshots WHERE run_id = ?`).get(runId) as {
      listed_at: string;
      updated_at: string;
    };
  const before = times();
  // The open read ends after the run's last save: `amend` writes it, and the summary with it.
  binding.used!(KEY, admissionOf("sub-2"), settled("sub-2", usageOf(100, 10, 0.25)));
  await until(async () => (await ended()).cost !== 0);
  row = await ended();
  near(row.cost, 0.25);
  assert.equal("costComplete" in row, false);
  assert.deepEqual(times(), before, "amend changes neither listed_at nor updated_at");
  const read = (await host.read(runId))!;
  assert.equal(read.usage?.complete, true);
  assert.equal(read.usage?.input, 110);
  assert.equal((await blobOf(store, runId)).usage?.open, undefined);
});

test("an old blob, with no Usage, reads as no Usage and lists no cost (ADR-0087)", async () => {
  const { store, host, held, runId } = await heldRun();
  held.finish();
  await waitFor(() => host.status(runId) === undefined);
  const old = await blobOf(store, runId);
  assert.equal("usage" in old, false, "a run with no Submission saves no Usage");
  // A blob of an older Orchestrator, and one whose Usage is out of its shape.
  await store.save(runId, old, "done");
  assert.equal("usage" in (await host.read(runId))!, false);
  await store.save(runId, { ...old, usage: { rows: "x", unknown: -1 } }, "done");
  assert.equal("usage" in (await host.read(runId))!, false);
  const row = (await host.history({ live: false, ended: ["done"], limit: 10 }, "all")).runs[0]!;
  assert.equal("cost" in row || "costComplete" in row, false);
  // An old ledger entry, with no model and no mark: not counted, under the model `other`.
  const parked = await heldRun(store);
  await parked.host.stop(parked.runId);
  const live = await blobOf(store, parked.runId);
  const entry = { streamUrl: "u", offset: "0", submissionId: "s" };
  await store.save(parked.runId, { ...live, agents: { [KEY]: entry } }, "live");
  const heldB = heldDef();
  const hostB = new RunHost({ store });
  hostB.register(heldB.def);
  assert.deepEqual((await hostB.restore()).reattached, [parked.runId]);
  await waitFor(() => heldB.binding() !== undefined);
  heldB.binding().used!(KEY, entry, settled("s", usageOf(1, 1, 0)));
  assert.deepEqual(
    hostB.status(parked.runId)!.usage!.by.map((r) => [r.agent, r.model]),
    [["", "other"]],
  );
  await until(async () => (await blobOf(store, parked.runId)).agents?.[KEY]?.usageCounted === "s");
  await hostB.stop(parked.runId);
});

test("a restore counts each read still open as not known (ADR-0087)", async () => {
  const { store, host, runId, binding } = await heldRun();
  binding.recordAdmission!(KEY, admissionOf("sub-1"));
  binding.used!(KEY, admissionOf("sub-1"), settled("sub-1", usageOf(100, 10, 0.1)));
  assert.equal(binding.openUsageRead!("run/a", "sub-a"), "opened");
  assert.equal(binding.openUsageRead!("run/b", "sub-b"), "opened");
  // A read that ends with nothing to count leaves the list.
  binding.closeUsageRead!("run/b", "sub-b");
  await until(async () => (await blobOf(store, runId)).usage?.open?.length === 1);
  await host.stop(runId);

  const heldB = heldDef();
  const hostB = new RunHost({ store });
  hostB.register(heldB.def);
  assert.deepEqual((await hostB.restore()).reattached, [runId]);
  await waitFor(() => heldB.binding() !== undefined);
  const usage = hostB.status(runId)!.usage!;
  assert.equal(usage.unknown, 1);
  assert.equal(usage.complete, false);
  assert.equal(usage.input, 100);
  heldB.finish();
  await waitFor(() => hostB.status(runId) === undefined);
  const saved = (await blobOf(store, runId)).usage!;
  assert.equal(saved.open, undefined);
  assert.equal(saved.unknown, 1);
});

test("the first restore closes the open reads of a run that ended, and only the first (ADR-0087)", async () => {
  const { store, host, held, runId, binding } = await heldRun();
  assert.equal(binding.openUsageRead!(KEY, "sub-1"), "opened");
  held.finish();
  await waitFor(() => host.status(runId) === undefined);
  assert.equal((await blobOf(store, runId)).usage?.open?.length, 1);
  assert.deepEqual(await store.incompleteUsage(), [runId]);

  const hostB = new RunHost({ store });
  await hostB.restore();
  const usage = (await hostB.read(runId))!.usage!;
  assert.deepEqual({ complete: usage.complete, unknown: usage.unknown }, { complete: false, unknown: 1 });
  assert.equal((await blobOf(store, runId)).usage?.open, undefined);

  // A run that ends while this process reads: a later restore (a publish) leaves its read open.
  const heldC = heldDef();
  hostB.register(heldC.def);
  const second = await hostB.start("held");
  await waitFor(() => heldC.binding() !== undefined);
  const bindingC = heldC.binding();
  assert.equal(bindingC.openUsageRead!(KEY, "sub-2"), "opened");
  heldC.finish();
  await waitFor(() => hostB.status(second.runId) === undefined);
  await hostB.restore();
  assert.equal((await blobOf(store, second.runId)).usage?.open?.length, 1);
  // A read that opens after the run's end opens on its saved record, and its count arrives there.
  assert.equal(bindingC.openUsageRead!("run/late", "sub-3"), "opened");
  await until(async () => (await blobOf(store, second.runId)).usage?.open?.length === 2);
  bindingC.used!("run/late", admissionOf("sub-3"), settled("sub-3", usageOf(4, 0, 0)));
  await until(async () => (await blobOf(store, second.runId)).usage?.open?.length === 1);
  assert.equal((await blobOf(store, second.runId)).usage?.rows[0]?.input, 4);
  assert.equal((await blobOf(store, second.runId)).usage?.unknown, 0);
});

test("the first restore does not cut a read that this process holds: a run that ends while the restore runs keeps it (ADR-0087)", async () => {
  const { store, host, held, runId, binding } = await heldRun();
  held.finish();
  await waitFor(() => host.status(runId) === undefined);
  // The read opens after the end, in this process, and the first restore runs before it ends.
  binding.recordAdmission!(KEY, admissionOf("sub-1"));
  assert.equal(binding.openUsageRead!(KEY, "sub-1"), "opened");
  await until(async () => (await blobOf(store, runId)).usage?.open?.length === 1);
  await host.restore();
  assert.equal((await blobOf(store, runId)).usage?.open?.length, 1, "the read is held, not cut");
  binding.used!(KEY, admissionOf("sub-1"), settled("sub-1", usageOf(100, 0, 0)));
  let usage: Awaited<ReturnType<RunHost["read"]>> | undefined;
  await until(async () => {
    usage = await host.read(runId);
    return usage?.usage?.complete === true;
  });
  assert.deepEqual(
    { input: usage!.usage!.input, unknown: usage!.usage!.unknown, submissions: usage!.usage!.by[0]!.submissions },
    { input: 100, unknown: undefined, submissions: 1 },
  );
});

test("the mark of a Submission first counted after the run ended is saved with the sum (ADR-0087)", async () => {
  const { store, host, held, runId, binding } = await heldRun();
  binding.recordAdmission!(KEY, admissionOf("sub-1"));
  held.finish();
  await waitFor(() => host.status(runId) === undefined);
  assert.equal((await blobOf(store, runId)).agents?.[KEY]?.usageCounted, undefined);
  binding.used!(KEY, admissionOf("sub-1"), settled("sub-1", usageOf(7, 1, 0)));
  await until(async () => (await blobOf(store, runId)).usage?.rows[0]?.input === 7);
  assert.equal((await blobOf(store, runId)).agents?.[KEY]?.usageCounted, "sub-1");
});

test("the first restore closes the open reads of each ended run, also after a save of one run failed, and names that run (ADR-0087)", async (t) => {
  const store = await mkStore();
  const host = new RunHost({ store });
  const ids: string[] = [];
  for (let i = 0; i < 2; i++) {
    const held = heldDef();
    host.register(held.def);
    const { runId } = await host.start("held");
    await waitFor(() => held.binding() !== undefined);
    assert.equal(held.binding().openUsageRead!(KEY, `sub-${i}`), "opened");
    held.finish();
    await waitFor(() => host.status(runId) === undefined);
    ids.push(runId);
  }
  const order = await store.incompleteUsage();
  assert.deepEqual([...order].sort(), [...ids].sort());
  const [first, second] = order as [string, string];

  const amend = store.amend.bind(store);
  t.mock.method(store, "amend", (runId: string, ...rest: unknown[]) =>
    runId === first ? Promise.reject(new Error("disk full")) : (amend as (...a: unknown[]) => unknown)(runId, ...rest),
  );
  const said: string[] = [];
  t.mock.method(console, "error", (line: unknown) => said.push(String(line)));

  await new RunHost({ store }).restore();
  assert.equal((await blobOf(store, second)).usage?.open, undefined, "the later run's read is closed");
  assert.equal((await blobOf(store, first)).usage?.open?.length, 1, "the failed save left its read open");
  const failed = said.filter((l) => l.includes("action=usage-record-failed"));
  assert.equal(failed.length, 1, said.join("\n"));
  const line = failed[0]!;
  assert.ok(line.includes(`run=${first}`) && line.includes(`error="disk full"`), line);
});
