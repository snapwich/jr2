// The metrics of the run's record (ADR-0087): the facts that the RunHost tells the tap once the
// record holds them — Usage, Settlements, Submissions whose Usage is not known, Incidents, the
// refusals of a Custodian and the peak memory at the read before the delete — and the `workflow`
// and `model` labels that it gives them.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createMachine, fromCallback, setup } from "xstate";
import { agent } from "../../src/turns/harness-client.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { workspace } from "../../src/authoring/workspace.ts";
import { boundRun, type RunBinding } from "../../src/turns/registration.ts";
import { RunHost, usageModelsOf, workflowLabel, type WorkflowDef } from "../../src/runs/run-host.ts";
import type { AgentAdmission } from "../../src/turns/actor.ts";
import { createTap, type TapEvent } from "../../src/turns/tap.ts";
import type { SnapshotStore } from "../../src/runs/snapshot-store.ts";
import type { SandboxPort } from "../../src/authoring/workspace.ts";
import type { FinalRead } from "../../src/turns/registration.ts";
import type { ModelUsage, Settlement, SubmissionUsage, WorkspaceReport } from "../../src/turns/wire.ts";
import { countSubmission, countUsage, MAX_USAGE_ROWS, unknownAdded } from "../../src/turns/usage.ts";
import {
  foldReport,
  MAX_BOOTS,
  MAX_FOLDED,
  MAX_WORKSPACES,
  peakRatio,
  refusalsAdded,
} from "../../src/turns/incidents.ts";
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

const MODEL = "openai/model-x";
const KEY = "run/coder";
const CODER = { agent: "coder" };

const admissionOf = (submissionId: string): AgentAdmission => ({
  streamUrl: "http://h/stream",
  offset: "0",
  submissionId,
  agent: "coder",
  model: MODEL,
});

const usageOf = (input: number, output: number, cost: number, cacheRead = 0, cacheWrite = 0): ModelUsage => ({
  input,
  output,
  cacheRead,
  cacheWrite,
  cost,
});

const settled = (submissionId: string, usage?: SubmissionUsage, extra: Partial<Settlement> = {}): Settlement => ({
  submissionId,
  outcome: "completed",
  ...(usage ? { usage } : {}),
  ...extra,
});

/** A tap whose events the test reads. */
function tapped() {
  const tap = createTap();
  const events: TapEvent[] = [];
  tap.listen((e) => events.push(e));
  const of = <T extends TapEvent["type"]>(type: T) =>
    events.filter((e): e is Extract<TapEvent, { type: T }> => e.type === type);
  return { tap, events, of };
}

/** Wait until `pred` holds, polling each 5 ms, for at most 10 s. */
async function until(pred: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("until: predicate never became true");
}

/** Some turns of the event loop, so a write that would count has had its time. */
const settle = () => new Promise((r) => setTimeout(r, 30));

/** A host with a tap and one held run. */
async function heldRun(opts: { store?: SnapshotStore; sandbox?: SandboxPort } = {}) {
  const store = opts.store ?? (await mkStore());
  const t = tapped();
  const held = heldDef();
  const host = new RunHost({ store, tap: t.tap, ...(opts.sandbox ? { sandbox: opts.sandbox } : {}) });
  host.register(held.def);
  const { runId } = await host.start("held");
  await waitFor(() => held.binding() !== undefined);
  return { store, host, held, runId, binding: held.binding(), ...t };
}

/** A Sandbox port whose read before the delete answers `answer()`. */
function finalPort(answer: () => FinalRead): SandboxPort {
  return {
    async finalRead() {
      return answer();
    },
    async destroy() {},
  } as unknown as SandboxPort;
}

/** Each `console.error` line while the test runs. */
function errors(t: TestContext): string[] {
  const said: string[] = [];
  t.mock.method(console, "error", (line: unknown) => said.push(String(line)));
  return said;
}

// --- The `workflow` label (M7) ---------------------------------------------------------------

const plain: WorkflowDef = { name: "task", machine: heldDef().def.machine, provide: () => ({}) };
const chartDef = (name: string, origin: "file" | "runtime"): WorkflowDef => ({
  ...plain,
  name: `planner/${name}`,
  chart: { wrapper: "planner", name, text: "", hash: "h", origin },
});

test("the workflow label: a Workflow's name, a file Chart's full name, a runtime Chart's wrapper (ADR-0087)", () => {
  const registry = new Map<string, WorkflowDef>([
    ["task", plain],
    ["planner", { ...plain, name: "planner" }],
    ["planner/fix", chartDef("fix", "file")],
    ["planner/mine", chartDef("mine", "runtime")],
  ]);
  const registered = (n: string) => registry.get(n);
  // A plain Workflow, with its def and by the registry.
  assert.equal(workflowLabel("task", plain, registered), "task");
  assert.equal(workflowLabel("task", undefined, registered), "task");
  // A Chart of a file: its full name, an author wrote it.
  assert.equal(workflowLabel("planner/fix", chartDef("fix", "file"), registered), "planner/fix");
  assert.equal(workflowLabel("planner/fix", undefined, registered), "planner/fix");
  // A named runtime Chart: a Caller wrote its name, so the wrapper's.
  assert.equal(workflowLabel("planner/mine", chartDef("mine", "runtime"), registered), "planner");
  assert.equal(workflowLabel("planner/mine", undefined, registered), "planner");
  // A one-shot Chart in the door's input runs under the wrapper's own def and name.
  assert.equal(workflowLabel("planner", registry.get("planner"), registered), "planner");
  // A restored run's def has no `chart`: the registry says.
  assert.equal(workflowLabel("planner/fix", { ...plain, name: "planner/fix" }, registered), "planner/fix");
  assert.equal(workflowLabel("planner/mine", { ...plain, name: "planner/mine" }, registered), "planner");
  // A name that the registry no longer holds: the wrapper's, never the Caller's text.
  assert.equal(workflowLabel("planner/gone", undefined, registered), "planner");
  assert.equal(workflowLabel("old", undefined, registered), "old");
  // A row with no blob.
  assert.equal(workflowLabel(undefined, undefined, registered), "unknown");
});

test("the RunHost wires the binding's tap: each fact gets the run's id and its workflow label (ADR-0087)", async () => {
  const { binding, runId, of } = await heldRun();
  assert.ok(binding.openTurns instanceof Map);
  binding.tap!({ type: "turn-nudged", at: 5, key: "inst-1", labels: CODER });
  assert.deepEqual(of("turn-nudged"), [
    { type: "turn-nudged", at: 5, key: "inst-1", runId, labels: { agent: "coder", workflow: "held" } },
  ]);
});

// --- Usage and Settlements (M2, M3, M4) ------------------------------------------------------

test("a Settlement and its Usage count once, by kind and model, under the Turn's labels (ADR-0087)", async () => {
  const { host, binding, runId, of } = await heldRun();
  host.useConfig({
    harness: { provider: { id: "openai", api: "openai-completions", baseUrl: "http://x", models: { "model-x": {} } } },
  });
  binding.recordAdmission!(KEY, admissionOf("sub-1"));
  const once = settled("sub-1", usageOf(100, 10, 0.5, 7, 3));
  binding.used!(KEY, admissionOf("sub-1"), once, CODER);
  // A replay of the same Settlement adds nothing.
  binding.used!(KEY, admissionOf("sub-1"), once, CODER);
  assert.deepEqual(of("usage"), [
    {
      type: "usage",
      runId,
      input: 100,
      output: 10,
      cacheRead: 7,
      cacheWrite: 3,
      cost: 0.5,
      labels: { agent: "coder", model: MODEL, workflow: "held" },
    },
  ]);
  assert.deepEqual(of("settlement"), [
    { type: "settlement", runId, labels: { agent: "coder", outcome: "completed", error: "none", workflow: "held" } },
  ]);
  // A Settlement with an error, split by model: a model of no config counts under `other`.
  binding.used!(
    "run/b",
    admissionOf("sub-2"),
    settled(
      "sub-2",
      { ...usageOf(3, 1, 0), byModel: { [MODEL]: usageOf(2, 1, 0), "openai/model-y": usageOf(1, 0, 0) } },
      { outcome: "failed", error: { type: "runaway", message: "m" } },
    ),
    CODER,
  );
  assert.deepEqual(
    of("usage")
      .slice(1)
      .map((e) => [e.labels.model, e.input]),
    [
      [MODEL, 2],
      ["other", 1],
    ],
  );
  assert.deepEqual(of("settlement")[1]!.labels, {
    agent: "coder",
    outcome: "failed",
    error: "runaway",
    workflow: "held",
  });
  // After a publish whose config has no such model, the model counts under `other`.
  host.useConfig(undefined);
  binding.used!("run/c", admissionOf("sub-3"), settled("sub-3", usageOf(1, 0, 0)), CODER);
  assert.equal(of("usage").at(-1)!.labels.model, "other");
  // With no labels from the actor, the Agent is not named: the registry counts it as `unknown`.
  binding.used!("run/d", admissionOf("sub-4"), settled("sub-4", usageOf(1, 0, 0)));
  assert.equal(of("usage").at(-1)!.labels.agent, "");
});

test("a Settlement read after its run ended counts once its amend holds, and once only (ADR-0087)", async () => {
  const { host, held, binding, runId, of } = await heldRun();
  binding.recordAdmission!(KEY, admissionOf("sub-1"));
  held.finish();
  await waitFor(() => host.status(runId) === undefined);
  binding.used!(KEY, admissionOf("sub-1"), settled("sub-1", usageOf(7, 1, 0)), CODER);
  await until(() => of("usage").length === 1);
  assert.equal(of("usage")[0]!.labels.workflow, "held");
  assert.equal(of("settlement").length, 1);
  binding.used!(KEY, admissionOf("sub-1"), settled("sub-1", usageOf(7, 1, 0)), CODER);
  await settle();
  assert.equal(of("usage").length, 1, "the saved mark stops the second count");
  assert.equal(of("settlement").length, 1);
});

test("an amend that fails counts nothing (ADR-0087)", async (t) => {
  const { store, host, held, binding, runId, events } = await heldRun();
  binding.recordAdmission!(KEY, admissionOf("sub-1"));
  held.finish();
  await waitFor(() => host.status(runId) === undefined);
  events.length = 0;
  // The change runs, then the write throws and rolls back.
  t.mock.method(store, "amend", async (id: string, fn: (snapshot: unknown) => unknown) => {
    fn((await store.load(id))?.snapshot);
    throw new Error("disk full");
  });
  const said = errors(t);
  binding.used!(KEY, admissionOf("sub-1"), settled("sub-1", usageOf(7, 1, 0)), CODER);
  binding.used!("run/x", admissionOf("sub-2"), "unknown", CODER);
  binding.incident!("k1", { kind: "runaway", at: "2026-12-15T00:00:00.000Z", reroll: false });
  await until(() => said.filter((l) => l.includes("record-failed")).length === 3);
  // Each failed write counts as a failed save of the record, and nothing else.
  assert.deepEqual(
    events.map((e) => [e.type, "labels" in e ? e.labels : undefined]),
    [
      ["save-failed", { kind: "record" }],
      ["save-failed", { kind: "record" }],
      ["save-failed", { kind: "record" }],
    ],
  );
});

// --- Submissions whose Usage is not known (M5) -----------------------------------------------

test("each Submission counted as not known on a live run counts once: unknown, no usage, a sum that is not finite (ADR-0087)", async () => {
  const { binding, of, runId } = await heldRun();
  binding.used!("run/a", admissionOf("sub-1"), "unknown", CODER);
  binding.used!("run/b", admissionOf("sub-2"), settled("sub-2"), CODER);
  const big = usageOf(Number.MAX_VALUE, 0, 0);
  binding.used!("run/c", admissionOf("sub-3"), settled("sub-3", big), CODER);
  binding.used!("run/d", admissionOf("sub-4"), settled("sub-4", big), CODER);
  assert.deepEqual(
    of("usage-unknown").map((e) => [e.runId, e.count, e.labels]),
    [
      [runId, 1, { workflow: "held" }],
      [runId, 1, { workflow: "held" }],
      [runId, 1, { workflow: "held" }],
    ],
  );
  // The Settlements count; only the counted part of the Usage does.
  assert.equal(of("settlement").length, 3);
  assert.equal(of("usage").length, 1);
});

test("a read past the open list's bound counts as not known: on a live run and on an ended one (ADR-0087)", async () => {
  const { host, held, binding, runId, of } = await heldRun();
  for (let i = 0; i < 64; i++) assert.equal(binding.openUsageRead!(`run/k${i}`, `s${i}`), "opened");
  assert.equal(binding.openUsageRead!("run/live", "late"), "unknown");
  assert.deepEqual(
    of("usage-unknown").map((e) => e.count),
    [1],
  );
  held.finish();
  await waitFor(() => host.status(runId) === undefined);
  // The ended run's saved list is at its bound too: the amend counts the read as not known.
  assert.equal(binding.openUsageRead!("run/ended", "later"), "opened");
  await until(() => of("usage-unknown").length === 2);
  assert.equal(of("usage-unknown")[1]!.labels.workflow, "held");
  // Its own read then counts nothing, and says so, so that the Turn's span counts it as not known.
  assert.equal(binding.used!("run/ended", admissionOf("later"), settled("later", usageOf(1, 0, 0)), CODER), false);
  await settle();
  assert.equal(of("usage-unknown").length, 2);
  assert.equal(of("usage").length, 0);
});

test("an open on an ended run whose amend rolls back does not drop the read's own count (ADR-0087)", async (t) => {
  const { store, host, held, binding, runId, of } = await heldRun();
  for (let i = 0; i < 64; i++) assert.equal(binding.openUsageRead!(`run/k${i}`, `s${i}`), "opened");
  held.finish();
  await waitFor(() => host.status(runId) === undefined);
  // The change runs on the list at its bound, then the write throws and rolls back.
  const mocked = t.mock.method(store, "amend", async (id: string, fn: (snapshot: unknown) => unknown) => {
    fn((await store.load(id))?.snapshot);
    throw new Error("disk full");
  });
  const said = errors(t);
  assert.equal(binding.openUsageRead!("run/ended", "later"), "opened");
  await until(() => said.some((l) => l.includes("usage-record-failed")));
  mocked.mock.restore();
  assert.equal(of("usage-unknown").length, 0, "the rolled-back write counted nothing");
  // The read's own count is then the one count of the Submission.
  assert.equal(binding.used!("run/ended", admissionOf("later"), settled("later", usageOf(1, 0, 0)), CODER), true);
  await until(() => of("usage").length === 1);
  assert.equal(of("settlement").length, 1);
});

test("a re-attach counts each open read as not known once; a second restore in the process (a publish) adds nothing (ADR-0087)", async () => {
  const first = await heldRun();
  assert.equal(first.binding.openUsageRead!("run/a", "sub-a"), "opened");
  assert.equal(first.binding.openUsageRead!("run/b", "sub-b"), "opened");
  await until(async () => (await first.store.load(first.runId))?.snapshot !== undefined);
  await first.host.stop(first.runId);

  const t = tapped();
  const held = heldDef();
  const host = new RunHost({ store: first.store, tap: t.tap });
  host.register(held.def);
  assert.deepEqual((await host.restore()).reattached, [first.runId]);
  assert.deepEqual(
    t.of("usage-unknown").map((e) => [e.runId, e.count, e.labels.workflow]),
    [[first.runId, 2, "held"]],
  );
  assert.deepEqual(
    t.of("incident").map((e) => [e.runId, e.labels]),
    [[first.runId, { kind: "orchestrator-restart", workflow: "held" }]],
  );
  // A publish restores again in the same process: the run is hosted, and nothing counts again.
  await host.restore();
  assert.equal(t.of("usage-unknown").length, 1);
  assert.equal(t.of("incident").length, 1);
  await host.stop(first.runId);
});

test("a run that a restore marks lost counts its open reads and its uncounted Turns as not known, after the mark (ADR-0087)", async () => {
  const first = await heldRun();
  first.binding.recordAdmission!(KEY, admissionOf("sub-1"));
  assert.equal(first.binding.openUsageRead!("run/a", "sub-a"), "opened");
  await until(async () => {
    const blob = (await first.store.load(first.runId))?.snapshot as { usage?: { open?: unknown[] } } | undefined;
    return blob?.usage?.open?.length === 1;
  });
  await first.host.stop(first.runId);

  // No Workflow "held" is registered here: the run is lost.
  const t = tapped();
  const host = new RunHost({ store: first.store, tap: t.tap });
  assert.deepEqual((await host.restore()).lost, [first.runId]);
  assert.deepEqual(
    t.of("usage-unknown").map((e) => [e.count, e.labels.workflow]),
    [[2, "held"]],
  );
  // A restore that fails to mark counts nothing.
  const second = await heldRun({ store: first.store });
  assert.equal(second.binding.openUsageRead!("run/a", "sub-a"), "opened");
  await second.host.stop(second.runId);
  const u = tapped();
  const failing = new RunHost({ store: first.store, tap: u.tap });
  const markLost = first.store.markLost.bind(first.store);
  first.store.markLost = async () => {
    throw new Error("disk full");
  };
  try {
    await failing.restore().catch(() => undefined);
  } finally {
    first.store.markLost = markLost;
  }
  assert.equal(u.of("usage-unknown").length, 0);
});

test("the first restore counts the open reads of a run that ended as not known, after the amend (ADR-0087)", async () => {
  const { store, host, held, binding, runId } = await heldRun();
  assert.equal(binding.openUsageRead!(KEY, "sub-1"), "opened");
  held.finish();
  await waitFor(() => host.status(runId) === undefined);
  const t = tapped();
  await new RunHost({ store, tap: t.tap }).restore();
  assert.deepEqual(
    t.of("usage-unknown").map((e) => [e.runId, e.count, e.labels.workflow]),
    [[runId, 1, "held"]],
  );
});

// --- Incidents ---------------------------------------------------------------------------------

test("an Incident counts once, when the record added it: live and after the end (ADR-0087)", async () => {
  const { host, held, binding, runId, of } = await heldRun();
  const runaway = { kind: "runaway" as const, at: "2026-12-15T00:00:00.000Z", reroll: false };
  binding.incident!("k1", runaway);
  binding.incident!("k1", runaway);
  assert.deepEqual(
    of("incident").map((e) => [e.runId, e.labels]),
    [[runId, { kind: "runaway", workflow: "held" }]],
  );
  held.finish();
  await waitFor(() => host.status(runId) === undefined);
  binding.incident!("k2", { kind: "provider-error", at: "2026-12-15T00:00:01.000Z", limit: true });
  await until(() => of("incident").length === 2);
  assert.equal(of("incident")[1]!.labels.kind, "provider-error");
  binding.incident!("k2", { kind: "provider-error", at: "2026-12-15T00:00:01.000Z", limit: true });
  await settle();
  assert.equal(of("incident").length, 2);
});

// --- Refusals and the peak memory (M11) ------------------------------------------------------

const refusals = (boot: string, egress: number, dns = 0, dialGuard = 0): WorkspaceReport => ({
  at: "2026-12-15T00:00:00.000Z",
  refusals: { boot, egress, dns, dialGuard },
});

test("the refusals count as the growth of each boot of proxy, never below 0 (ADR-0087)", async () => {
  const { binding, of, runId } = await heldRun();
  binding.settled!({ workspace: "ws-a", sandboxUid: "uid-1" }, refusals("b1", 2));
  binding.settled!({ workspace: "ws-a", sandboxUid: "uid-1" }, refusals("b1", 5, 1));
  // A report that is lower than the record's gives nothing.
  binding.settled!({ workspace: "ws-a", sandboxUid: "uid-1" }, refusals("b1", 4, 1));
  // A new boot of proxy counts from 0.
  binding.settled!({ workspace: "ws-a", sandboxUid: "uid-1" }, refusals("b2", 1, 0, 2));
  assert.deepEqual(
    of("refusals").map((e) => [e.runId, e.egress, e.dns, e.dialGuard, e.labels.workflow]),
    [
      [runId, 2, 0, 0, "held"],
      [runId, 3, 1, 0, "held"],
      [runId, 1, 0, 2, "held"],
    ],
  );
});

test("the final read of a Sandbox whose reports had no uid adds no second count of their boot (ADR-0087)", async () => {
  let answer: FinalRead = {};
  const { host, binding, of, runId } = await heldRun({ sandbox: finalPort(() => answer) });
  // Reports that came before the restarts watch spoke: no `sandboxUid`.
  binding.settled!({ workspace: "ws-a" }, refusals("b1", 3, 1));
  // The final read always has a uid, so its entry is a second one, with the same boot's totals.
  answer = { report: refusals("b1", 4, 1), sandboxUid: "uid-1" };
  await host.readFinal(runId, "ws-a");
  assert.equal(host.status(runId)!.workspaces!.length, 2, "two entries of one Sandbox");
  assert.deepEqual(
    of("refusals").map((e) => [e.egress, e.dns, e.dialGuard]),
    [
      [3, 1, 0],
      [1, 0, 0],
    ],
  );
  // The same read again adds nothing.
  await host.readFinal(runId, "ws-a");
  assert.equal(of("refusals").length, 2);
});

test("the final read gives the peak memory as a part of the container's limit, when both are known (ADR-0087)", async () => {
  let answer: FinalRead = {};
  const { host, held, binding, of, runId } = await heldRun({ sandbox: finalPort(() => answer) });
  answer = { report: { at: "2026-12-15T00:00:00.000Z", memory: { peakBytes: 50 } }, sandboxUid: "uid-1" };
  await host.readFinal(runId, "ws-a");
  assert.equal(of("workspace-peak").length, 0, "no limit");
  answer = {
    report: { at: "2026-12-15T00:00:00.000Z", memory: { peakBytes: 5, containerLimitBytes: 0 } },
    sandboxUid: "uid-2",
  };
  await host.readFinal(runId, "ws-b");
  assert.equal(of("workspace-peak").length, 0, "a limit of 0");
  // A report folds in before the read: the peak is the largest.
  binding.settled!(
    { workspace: "ws-c", sandboxUid: "uid-3" },
    {
      at: "2026-12-15T00:00:00.000Z",
      memory: { peakBytes: 75, containerLimitBytes: 100 },
    },
  );
  answer = {
    report: { at: "2026-12-15T00:00:01.000Z", memory: { peakBytes: 50, containerLimitBytes: 100 } },
    sandboxUid: "uid-3",
  };
  await host.readFinal(runId, "ws-c");
  assert.deepEqual(
    of("workspace-peak").map((e) => [e.runId, e.ratio, e.labels.workflow]),
    [[runId, 0.75, "held"]],
  );
  // The same Sandbox read again (a delete that a restore redoes) observes nothing more.
  await host.readFinal(runId, "ws-c");
  assert.equal(of("workspace-peak").length, 1, "once for each Sandbox");
  // A read with no report (only kills) gives no ratio; nor does a report that is not final.
  assert.equal(of("workspace-peak").length, 1);
  // After the end, the amend counts it once its write holds.
  held.finish();
  await waitFor(() => host.status(runId) === undefined);
  answer = {
    report: { at: "2026-12-15T00:00:02.000Z", memory: { peakBytes: 10, containerLimitBytes: 40 } },
    sandboxUid: "uid-4",
  };
  await host.readFinal(runId, "ws-d");
  assert.deepEqual(
    of("workspace-peak").map((e) => e.ratio),
    [0.75, 0.25],
  );
});

// --- The models of the `model` label ------------------------------------------------------------

test("the models of the model label: the config's custom provider's models (ADR-0087)", () => {
  const models = usageModelsOf(
    { harness: { provider: { id: "vllm", api: "openai-completions", baseUrl: "http://x", models: { "Qwen/Q": {} } } } },
    [heldDef().def.machine],
  );
  assert.deepEqual([...models], ["vllm/Qwen/Q"]);
  assert.deepEqual([...usageModelsOf(undefined, [])], []);
});

test("the models of the model label: each Agent's model, at any depth, and a guest harness's named models (ADR-0087)", () => {
  const body = jr2Setup({
    events: [],
    actors: {
      coder: agent({
        model: "anthropic/claude-sonnet-5-5",
        instructions: "i",
        guestHarness: { name: "claude-code", extraModels: { haiku: "anthropic/claude-haiku-5-5" } },
      }),
      triage: agent({ model: "openai/gpt-5", instructions: "i", workspace: "none" }),
    },
  }).createMachine({
    on: { "workspace.lost": {}, "agent.fault": {} },
    id: "body",
    initial: "working",
    states: {
      working: { invoke: { id: "coder", src: "coder", input: { prompt: "go", cwd: "/work" } } },
      other: { invoke: { id: "triage", src: "triage", input: { prompt: "go" } } },
    },
  });
  const ws = workspace(body, { repos: { app: "https://example.test/app.git" } });
  const machine = jr2Setup({ events: [], actors: { ws } }).createMachine({
    id: "top",
    initial: "a",
    states: { a: { invoke: { src: "ws" } } },
  });
  assert.deepEqual([...usageModelsOf(undefined, [machine])].sort(), [
    "anthropic/claude-haiku-5-5",
    "anthropic/claude-sonnet-5-5",
    "openai/gpt-5",
  ]);
});

test("the model label: a walk of the Machines that throws keeps the config's models (ADR-0087)", async () => {
  const { host, binding, of } = await heldRun();
  host.useConfig({
    harness: { provider: { id: "vllm", api: "openai-completions", baseUrl: "http://x", models: { "Qwen/Q": {} } } },
  });
  // A Machine whose walk throws: after its registration, its implementations cannot be read.
  const broken = createMachine({ id: "broken" });
  const implementations = broken.implementations;
  let readable = true;
  Object.defineProperty(broken, "implementations", {
    get() {
      if (readable) return implementations;
      throw new Error("no walk");
    },
  });
  host.register({ name: "broken", machine: broken, provide: () => ({}) });
  readable = false;
  binding.used!("run/a", admissionOf("sub-1"), settled("sub-1", usageOf(1, 0, 0)), CODER);
  binding.used!(
    "run/b",
    { ...admissionOf("sub-2"), model: "vllm/Qwen/Q" },
    settled("sub-2", { ...usageOf(1, 0, 0), byModel: { "vllm/Qwen/Q": usageOf(1, 0, 0) } }),
    CODER,
  );
  assert.deepEqual(
    of("usage").map((e) => e.labels.model),
    ["other", "vllm/Qwen/Q"],
  );
});

// --- The pure parts: what `countSubmission`, `unknownAdded`, `refusalsAdded` and `peakRatio` give --

test("countSubmission gives the parts that it counted; a part past the row bound keeps its model; none when not known (ADR-0087)", () => {
  const coder = { agent: "coder", model: MODEL };
  const one = countSubmission(undefined, coder, {
    ...usageOf(3, 1, 0),
    byModel: { [MODEL]: usageOf(2, 1, 0.5), "anthropic/m": usageOf(1, 0, 0) },
  });
  assert.deepEqual(one.counted, [
    { model: MODEL, ...usageOf(2, 1, 0.5) },
    { model: "other", ...usageOf(1, 0, 0) },
  ]);
  let record = one.record;
  for (let i = 0; i < MAX_USAGE_ROWS; i++)
    record = countUsage(record, { agent: `a${i}`, model: MODEL }, usageOf(1, 0, 0));
  const past = countSubmission(record, { agent: "late", model: MODEL }, usageOf(9, 0, 0));
  assert.ok(past.record.rest);
  assert.deepEqual(past.counted, [{ model: MODEL, ...usageOf(9, 0, 0) }]);
  assert.deepEqual(countSubmission(undefined, coder, undefined).counted, []);
  const big = countUsage(undefined, coder, usageOf(Number.MAX_VALUE, 0, 0));
  assert.deepEqual(countSubmission(big, coder, usageOf(Number.MAX_VALUE, 0, 0)).counted, []);
});

test("unknownAdded is the growth of `unknown`, never below 0 (ADR-0087)", () => {
  assert.equal(unknownAdded(undefined, { rows: [], unknown: 2 }), 2);
  assert.equal(unknownAdded({ rows: [], unknown: 2 }, { rows: [], unknown: 3 }), 1);
  assert.equal(unknownAdded({ rows: [], unknown: 3 }, { rows: [], unknown: 1 }), 0);
  assert.equal(unknownAdded({ rows: [], unknown: 1 }, { rows: "x", unknown: -1 }), 0);
});

test("refusalsAdded: the largest count of the boot in any entry of the Workspace; a folded or refused boot gives 0 (ADR-0087)", () => {
  const where = { workspace: "ws", sandboxUid: "u2" };
  const entries = [
    { workspace: "ws", at: "t", boots: [{ boot: "b1", egress: 4, dns: 0, dialGuard: 1 }] },
    { workspace: "other", at: "t", boots: [{ boot: "b1", egress: 9, dns: 9, dialGuard: 9 }] },
  ];
  assert.deepEqual(refusalsAdded(entries, where, refusals("b1", 6, 2, 1)), { egress: 2, dns: 2, dialGuard: 0 });
  assert.deepEqual(refusalsAdded(entries, where, refusals("b1", 1)), { egress: 0, dns: 0, dialGuard: 0 });
  assert.deepEqual(refusalsAdded(entries, where, { at: "t" }), { egress: 0, dns: 0, dialGuard: 0 });
  // A boot that an entry of the Workspace folded was counted in the boot it went into.
  const folded = [{ workspace: "ws", at: "t", boots: [], folded: ["b0"] }];
  assert.deepEqual(refusalsAdded(folded, where, refusals("b0", 5)), { egress: 0, dns: 0, dialGuard: 0 });
  // A new boot that `foldReport` does not count: the entry is full and has folded its most.
  const full = [
    {
      ...where,
      at: "t",
      boots: Array.from({ length: MAX_BOOTS }, (_, i) => ({ boot: `b${i}`, egress: 0, dns: 0, dialGuard: 0 })),
      folded: Array.from({ length: MAX_FOLDED }, (_, i) => `f${i}`),
    },
  ];
  assert.deepEqual(refusalsAdded(full, where, refusals("new", 5)), { egress: 0, dns: 0, dialGuard: 0 });
  assert.equal(foldReport(full, where, refusals("new", 5))[0]!.egressRefusals, undefined);
});

test("refusalsAdded: a Workspace whose entry a full list dropped counts no refusal twice (ADR-0087)", () => {
  let list: ReturnType<typeof foldReport> = [];
  list = foldReport(list, { workspace: "ws0", sandboxUid: "u0" }, refusals("b1", 40));
  for (let i = 1; i <= MAX_WORKSPACES; i++)
    list = foldReport(list, { workspace: `ws${i}`, sandboxUid: `u${i}` }, { at: "t" });
  assert.equal(list.length, MAX_WORKSPACES);
  assert.ok(!list.some((e) => e.workspace === "ws0"), "the first entry was dropped");
  // The same boot reports its running count again: nothing more.
  const where = { workspace: "ws0", sandboxUid: "u0" };
  assert.deepEqual(refusalsAdded(list, where, refusals("b1", 40)), { egress: 0, dns: 0, dialGuard: 0 });
  // Its entry is back; its growth after that counts.
  list = foldReport(list, where, refusals("b1", 40));
  assert.deepEqual(refusalsAdded(list, where, refusals("b1", 43)), { egress: 3, dns: 0, dialGuard: 0 });
});

test("peakRatio needs both figures and a limit above 0 (ADR-0087)", () => {
  const at = { workspace: "ws", at: "t" };
  assert.equal(peakRatio({ ...at, peakBytes: 1, containerLimitBytes: 4 }), 0.25);
  assert.equal(peakRatio({ ...at, peakBytes: 1 }), undefined);
  assert.equal(peakRatio({ ...at, containerLimitBytes: 4 }), undefined);
  assert.equal(peakRatio({ ...at, peakBytes: 1, containerLimitBytes: 0 }), undefined);
  assert.equal(peakRatio(undefined), undefined);
});
