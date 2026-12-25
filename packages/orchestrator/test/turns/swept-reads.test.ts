// The witnesses of the Usage of a run (ADR-0087): every Settlement is read, and counted once. The
// Agent actor counts each Settlement that it reads; when a sweep ends its Turn, it reads the swept
// Submission's Settlement on, after its stop, with its own client and a bound. The record's open
// list holds that read until it counts; a restore counts a read still open as not known. A
// Workspace's delete waits for the reads of its Sandbox, and a loss verdict ends them at once.

import { test } from "node:test";
import assert from "node:assert/strict";
import { assign, createActor, fromPromise, sendTo, setup } from "xstate";
import { doneEvent, requestReviewEvent } from "../_example-events.ts";
import {
  agentActorWith,
  sweptReadsDone,
  sweptReadsLost,
  sweptReadsOf,
  type AgentAdmission,
  type AgentRunInput,
  type AgentRunOptions,
  type MemoryKill,
} from "../../src/turns/actor.ts";
import { agent } from "../../src/turns/agent-slot.ts";
import {
  bindRun,
  RegistrationTable,
  type FinalRead,
  type RunBinding,
  type UsageReadOpen,
} from "../../src/turns/registration.ts";
import { RunHost, type WorkflowDef } from "../../src/runs/run-host.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { workspace, type Continuity, type SandboxPort } from "../../src/authoring/workspace.ts";
import type { ModelUsage, Settlement } from "@jr2/agent-protocol/wire";
import { coderDefinition, mkStore, MockFlueClient, waitFor, type Ctx } from "../_fixtures.ts";
import { fail } from "../../src/turns/fail.ts";
import type { RunUsage } from "../../src/turns/usage.ts";

type RunUsageOf = RunUsage;

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

const usageOf = (input: number, output: number, cost: number): ModelUsage => ({
  input,
  output,
  cacheRead: 0,
  cacheWrite: 0,
  cost,
});
/** A Settlement as the wire client rejects with it: an `aborted` or `ended` one rides an error. */
const rejectedWith = (settlement: Settlement) =>
  Object.assign(new Error(`submission settled ${settlement.outcome}`), { settlement });

type Used = { key: string; admission: AgentAdmission; settlement: Settlement | "unknown" };

/** One Agent actor under a parent, with a binding that keeps an admission ledger and each call of
 * the Usage methods, in order. */
function rig(
  client: MockFlueClient,
  input: AgentRunInput,
  extra: Partial<RunBinding> = {},
  options: AgentRunOptions = {},
) {
  const ledger = new Map<string, AgentAdmission>();
  const calls: string[] = [];
  const used: Used[] = [];
  let opened: UsageReadOpen = "opened";
  const binding: RunBinding = {
    runId: "run-1",
    workflow: "test",
    table: new RegistrationTable(),
    recordAdmission: (iid, admission) => void ledger.set(iid, admission),
    admissionOf: (iid) => ledger.get(iid),
    used: (key, admission, settlement) => {
      calls.push(`used:${key}:${admission.submissionId}`);
      used.push({ key, admission, settlement });
    },
    openUsageRead: (key, submissionId) => {
      calls.push(`open:${key}:${submissionId}`);
      return opened;
    },
    closeUsageRead: (key, submissionId) => void calls.push(`close:${key}:${submissionId}`),
    ...extra,
  };
  const machine = setup({
    actors: { run: agentActorWith(() => client, { model: "test/model", instructions: "i" }, options) },
  }).createMachine({
    id: "parent",
    initial: "running",
    states: {
      running: {
        invoke: { id: "run", src: "run", input },
        on: { CANCEL_RUN: { actions: sendTo("run", { type: "CANCEL" }) } },
      },
    },
  });
  const actor = createActor(machine);
  bindRun(actor.system, binding);
  actor.start();
  return {
    actor,
    binding,
    ledger,
    calls,
    used,
    refuseOpen: () => {
      opened = "unknown";
    },
  };
}

const inWorkspace: AgentRunInput = {
  agentName: "coder",
  instanceId: "inst-1",
  endpoint: "http://ws-7.harness.test",
  sandbox: "ws-7",
  prompt: "do it",
  tools: [],
};

test("the Usage of a Submission that a sweep ended is counted after the sweep: the read is on the open list first, and its Settlement is counted under the Agent and the Turn's model (ADR-0087)", async () => {
  const mock = new MockFlueClient();
  mock.sweptSettlement = (a) =>
    rejectedWith({ submissionId: a.submissionId, outcome: "aborted", usage: usageOf(100, 10, 0.00045) });
  const h = rig(mock, inWorkspace);
  await waitFor(() => mock.settled.length === 1);
  h.actor.stop();
  await waitFor(() => h.used.length === 1);
  assert.deepEqual(h.calls, ["open:inst-1:sub-1", "used:inst-1:sub-1"]);
  assert.equal(mock.sweptReads.length, 1, "one read, from the admission");
  assert.equal(mock.sweptReads[0]!.offset, "adm-1");
  const [u] = h.used;
  assert.equal(u!.admission.agent, "coder");
  assert.equal(u!.admission.model, "test/model");
  assert.deepEqual((u!.settlement as Settlement).usage, usageOf(100, 10, 0.00045));
  assert.equal(sweptReadsOf(h.binding).open.size, 0, "the read leaves the binding when it ends");
});

test("a Settlement that the actor read is counted once: the sweep after it reads nothing more (ADR-0087)", async () => {
  const mock = new MockFlueClient();
  const h = rig(mock, inWorkspace);
  await waitFor(() => mock.settled.length === 1);
  // The Submission completed with no pick open: the Turn waits for one, and the Machine leaves.
  mock.complete({ submissionId: "sub-1", outcome: "completed", usage: usageOf(5, 1, 0) });
  await waitFor(() => h.used.length === 1);
  h.actor.stop();
  await tick(5);
  assert.deepEqual(h.calls, ["used:inst-1:sub-1"]);
  assert.equal(mock.sweptReads.length, 0, "no read after the sweep");
});

test("a re-attach after a restore reads the last admission again: a Settlement given again adds nothing when the ledger marks it counted, and counts when it does not (ADR-0087)", async () => {
  const marked = new MockFlueClient();
  const attach: AgentAdmission = {
    streamUrl: "http://mock/agents/coder/inst-1",
    offset: "adm-1",
    submissionId: "sub-1",
    usageCounted: "sub-1",
  };
  const h = rig(marked, { ...inWorkspace, prompt: undefined, attach });
  await waitFor(() => marked.settled.length === 1);
  marked.complete({ submissionId: "sub-1", outcome: "completed", usage: usageOf(5, 1, 0) });
  await tick(5);
  h.actor.stop();
  await tick(5);
  assert.deepEqual(h.calls, [], "counted before the restart: neither counted nor read again");

  const unmarked = new MockFlueClient();
  const h2 = rig(unmarked, { ...inWorkspace, prompt: undefined, attach: { ...attach, usageCounted: undefined } });
  await waitFor(() => unmarked.settled.length === 1);
  unmarked.complete({ submissionId: "sub-1", outcome: "completed", usage: usageOf(5, 1, 0) });
  await waitFor(() => h2.used.length === 1);
  h2.actor.stop();
  await tick(5);
  assert.deepEqual(h2.calls, ["used:inst-1:sub-1"], "the Orchestrator stopped before the count: counted now, once");
});

test("a continued Turn that replaces the ledger entry while the read of the earlier Submission is open: the earlier one is counted by its own id (ADR-0087)", async () => {
  const mock = new MockFlueClient();
  mock.holdSwept = true;
  mock.sweptSettlement = (a) =>
    rejectedWith({ submissionId: a.submissionId, outcome: "ended", usage: usageOf(7, 2, 0.1) });
  const h = rig(mock, inWorkspace);
  await waitFor(() => mock.settled.length === 1);
  h.actor.stop();
  assert.deepEqual(h.calls, ["open:inst-1:sub-1"]);
  // The next Turn of the same conversation is admitted under the same key.
  h.ledger.set("inst-1", { ...h.ledger.get("inst-1")!, submissionId: "sub-9", offset: "adm-9" });
  mock.settleSwept();
  await waitFor(() => h.used.length === 1);
  assert.equal(h.used[0]!.key, "inst-1");
  assert.equal(h.used[0]!.admission.submissionId, "sub-1");
  assert.deepEqual((h.used[0]!.settlement as Settlement).usage, usageOf(7, 2, 0.1));
});

test("a continued Turn that stops before its first admission does not read its predecessor's Submission: that Submission is read and counted once (ADR-0087)", async () => {
  const mock = new MockFlueClient();
  mock.holdAborts = true;
  mock.holdSwept = true;
  mock.sweptSettlement = (a) =>
    rejectedWith({ submissionId: a.submissionId, outcome: "aborted", usage: usageOf(10, 0, 0) });
  const ledger = new Map<string, AgentAdmission>();
  const used: Used[] = [];
  const binding: RunBinding = {
    runId: "run-1",
    workflow: "test",
    table: new RegistrationTable(),
    recordAdmission: (iid, admission) => void ledger.set(iid, admission),
    admissionOf: (iid) => ledger.get(iid),
    used: (key, admission, settlement) => void used.push({ key, admission, settlement }),
    openUsageRead: () => "opened",
    closeUsageRead: () => {},
  };
  // Three Turns of one conversation: each one under the same key, and each Turn after the first
  // waits for the sweep of the Turn before it.
  const turn = { ...inWorkspace, continuation: true };
  const machine = setup({
    actors: { run: agentActorWith(() => mock, { model: "test/model", instructions: "i" }) },
  }).createMachine({
    id: "parent",
    initial: "first",
    states: {
      first: { invoke: { src: "run", input: turn }, after: { 30: "second" } },
      second: { invoke: { src: "run", input: turn }, after: { 30: "third" } },
      third: { invoke: { src: "run", input: turn } },
    },
  });
  const actor = createActor(machine);
  bindRun(actor.system, binding);
  actor.start();
  await waitFor(() => actor.getSnapshot().value === "third");
  mock.releaseAborts();
  await waitFor(() => mock.admits.length >= 2);
  mock.settleSwept();
  await tick(20);
  assert.deepEqual(
    mock.sweptReads.map((a) => a.submissionId),
    ["sub-1"],
    "the second Turn admitted nothing, so its stop reads nothing",
  );
  assert.deepEqual(
    used.map((u) => u.admission.submissionId),
    ["sub-1"],
  );
  actor.stop();
});

test("a read after a sweep that its bound ends counts the Usage as not known (ADR-0087)", async () => {
  const mock = new MockFlueClient();
  mock.holdSwept = true;
  const h = rig(mock, inWorkspace, {}, { sweptReadMs: 20 });
  await waitFor(() => mock.settled.length === 1);
  h.actor.stop();
  await waitFor(() => h.used.length === 1);
  assert.equal(h.used[0]!.settlement, "unknown");
  assert.deepEqual(h.calls, ["open:inst-1:sub-1", "used:inst-1:sub-1"]);
});

test("a read after a sweep that ends with no Settlement (a 404) counts as not known; one that resolves with none counts nothing and leaves the open list (ADR-0087)", async () => {
  const lost = new MockFlueClient();
  lost.sweptSettlement = () => new Error("conversation lost: the harness answered 404");
  const h = rig(lost, inWorkspace);
  await waitFor(() => lost.settled.length === 1);
  h.actor.stop();
  await waitFor(() => h.used.length === 1);
  assert.equal(h.used[0]!.settlement, "unknown");

  const none = new MockFlueClient();
  const h2 = rig(none, inWorkspace);
  await waitFor(() => none.settled.length === 1);
  h2.actor.stop();
  await waitFor(() => h2.calls.length === 2);
  assert.deepEqual(h2.calls, ["open:inst-1:sub-1", "close:inst-1:sub-1"]);
});

test("a read past the open list's bound is not made: it counts as not known already (ADR-0087)", async () => {
  const mock = new MockFlueClient();
  const h = rig(mock, inWorkspace);
  h.refuseOpen();
  await waitFor(() => mock.settled.length === 1);
  h.actor.stop();
  await tick(5);
  assert.deepEqual(h.calls, ["open:inst-1:sub-1"]);
  assert.equal(mock.sweptReads.length, 0);
});

test("a host that stops a run for a restart starts no read: the restore re-attaches the Submission (ADR-0087, ADR-0024)", async () => {
  const mock = new MockFlueClient();
  const h = rig(mock, inWorkspace);
  await waitFor(() => mock.settled.length === 1);
  h.binding.hostStopping = true;
  h.actor.stop();
  await tick(5);
  assert.deepEqual(h.calls, []);
  assert.equal(mock.sweptReads.length, 0);
});

test("a read with no binding method to count with is not made (ADR-0087)", async () => {
  const mock = new MockFlueClient();
  const h = rig(mock, inWorkspace, { used: undefined });
  await waitFor(() => mock.settled.length === 1);
  h.actor.stop();
  await tick(5);
  assert.equal(mock.sweptReads.length, 0);
});

test("a loss verdict ends the open reads of its Sandbox at once, and a read that would start after it is not made: each counts as not known (ADR-0087)", async () => {
  const open = new MockFlueClient();
  open.holdSwept = true;
  const h = rig(open, inWorkspace);
  await waitFor(() => open.settled.length === 1);
  h.actor.stop();
  assert.deepEqual(h.calls, ["open:inst-1:sub-1"]);
  sweptReadsLost(h.binding, "ws-7");
  await waitFor(() => h.used.length === 1);
  assert.equal(h.used[0]!.settlement, "unknown");

  const later = new MockFlueClient();
  const h2 = rig(later, inWorkspace);
  sweptReadsLost(h2.binding, "ws-7");
  await waitFor(() => later.settled.length === 1);
  h2.actor.stop();
  assert.deepEqual(h2.calls, ["used:inst-1:sub-1"]);
  assert.equal(h2.used[0]!.settlement, "unknown");
  assert.equal(later.sweptReads.length, 0);
});

test("the wait before a delete waits for the open reads of that Sandbox, at most its bound, and a lost Sandbox does not wait (ADR-0087)", async () => {
  const mock = new MockFlueClient();
  mock.holdSwept = true;
  mock.sweptSettlement = (a) => ({ submissionId: a.submissionId, outcome: "completed", usage: usageOf(1, 1, 0) });
  const h = rig(mock, inWorkspace);
  await waitFor(() => mock.settled.length === 1);
  h.actor.stop();
  let waited = false;
  const done = sweptReadsDone(h.binding, "ws-7").then(() => (waited = true));
  await sweptReadsDone(h.binding, "other-ws");
  await tick(10);
  assert.equal(waited, false, "the read of ws-7 is open");
  mock.settleSwept();
  await done;
  assert.equal(h.used.length, 1, "the Usage is counted before the wait ends");

  // A read that never ends holds the wait only to its bound.
  const stuck = new MockFlueClient();
  stuck.holdSwept = true;
  const h2 = rig(stuck, inWorkspace);
  await waitFor(() => stuck.settled.length === 1);
  h2.actor.stop();
  const start = Date.now();
  await sweptReadsDone(h2.binding, "ws-7", 30);
  assert.ok(Date.now() - start < 1_000);

  // A loss verdict: the wait ends the reads at once.
  sweptReadsLost(h2.binding, "ws-7");
  await sweptReadsDone(h2.binding, "ws-7");
  await waitFor(() => h2.used.length === 1);
  assert.equal(h2.used[0]!.settlement, "unknown");
  assert.equal(sweptReadsOf(h2.binding).lost.has("ws-7"), false, "the verdict is forgotten at the delete");
});

// ---- Under a RunHost: the record, a restore, the delete of a Sandbox. ---------------------------

/** A Machine of two Agents: the coder's pick moves to the tester, so the run stays live after the
 * coder's Turn is swept. Each Agent's Turns go to its own MockFlueClient. */
function twoAgentsDef(clients: MockFlueClient[], options: AgentRunOptions = {}): WorkflowDef {
  const machine = jr2Setup({
    types: {} as { context: Ctx; input: Record<string, never> },
    events: [doneEvent, requestReviewEvent],
    actors: { coder: agent(coderDefinition), tester: agent(coderDefinition) },
  }).createMachine({
    on: { "agent.fault": {} },
    id: "two",
    initial: "code",
    states: {
      code: {
        invoke: { src: "coder", input: { endpoint: "http://harness.invalid", prompt: "write it" } },
        on: { request_review: "test" },
      },
      test: {
        invoke: { src: "tester", input: { endpoint: "http://harness.invalid", prompt: "test it" } },
        on: { done: "#two.done" },
      },
      done: { type: "final" },
    },
  });
  return {
    name: "two",
    machine,
    provide: () => {
      const coder = new MockFlueClient();
      const tester = new MockFlueClient();
      clients.push(coder, tester);
      return {
        actors: {
          coder: agentActorWith(() => coder, coderDefinition, options),
          tester: agentActorWith(() => tester, coderDefinition, options),
        },
      };
    },
  };
}

test("a late Usage of a run that ended reaches its stored record and the `cost` of its row: the run ends with the read open, `complete: false` (ADR-0087)", async () => {
  const host = new RunHost({ store: await mkStore() });
  const clients: MockFlueClient[] = [];
  host.register(twoAgentsDef(clients));
  const { runId } = await host.start("two", {});
  const [coder, tester] = clients as [MockFlueClient, MockFlueClient];
  for (const m of [coder, tester]) {
    m.holdSwept = true;
    m.sweptSettlement = (a) =>
      rejectedWith({ submissionId: a.submissionId, outcome: "ended", usage: usageOf(100, 10, 0.00045) });
  }
  await waitFor(() => coder.settled.length === 1);
  host.sendToAgent(coder.admits[0]!.instanceId, { type: "request_review", summary: "up" });
  await waitFor(() => tester.settled.length === 1);
  coder.settleSwept();
  await waitFor(() => host.status(runId)?.usage?.complete === true);
  host.sendToAgent(tester.admits[0]!.instanceId, { type: "done", summary: "ok" });
  await waitFor(() => host.status(runId) === undefined);
  let usage = (await host.read(runId))?.usage;
  assert.equal(usage?.complete, false, "the tester's read is open as the run ends");
  assert.equal(usage?.input, 100);
  let row = (await host.history({ live: false, ended: ["done"], limit: 10 }, "all")).runs.find(
    (r) => r.runId === runId,
  )!;
  assert.equal(row.costComplete, false);

  tester.settleSwept();
  await waitFor(() => {
    void host.read(runId).then((s) => (usage = s?.usage));
    return usage?.complete === true;
  });
  assert.equal(usage!.input, 200);
  assert.equal(usage!.output, 20);
  assert.ok(Math.abs(usage!.cost - 0.0009) < 1e-12);
  assert.deepEqual(
    usage!.by.map((r) => [r.agent, r.model, r.submissions]),
    [
      ["coder", "test/model", 1],
      ["tester", "test/model", 1],
    ],
  );
  row = (await host.history({ live: false, ended: ["done"], limit: 10 }, "all")).runs.find((r) => r.runId === runId)!;
  assert.ok(Math.abs(row.cost! - 0.0009) < 1e-12);
  assert.equal("costComplete" in row, false, "the summary column is written again");
});

test("a restore with a read still open counts it as not known: no reader holds it (ADR-0087)", async () => {
  const store = await mkStore();
  const hostA = new RunHost({ store });
  const clientsA: MockFlueClient[] = [];
  hostA.register(twoAgentsDef(clientsA));
  const { runId } = await hostA.start("two", {});
  const [coder, tester] = clientsA as [MockFlueClient, MockFlueClient];
  coder.holdSwept = true;
  await waitFor(() => coder.settled.length === 1);
  {
    hostA.sendToAgent(coder.admits[0]!.instanceId, { type: "request_review", summary: "up" });
  }
  await waitFor(() => tester.settled.length === 1);
  assert.equal(hostA.status(runId)?.usage?.complete, false, "the coder's read is open");
  await hostA.stop(runId);

  const hostB = new RunHost({ store });
  hostB.register(twoAgentsDef([]));
  assert.deepEqual((await hostB.restore()).reattached, [runId]);
  const usage = hostB.status(runId)?.usage;
  assert.equal(usage?.complete, false);
  assert.equal(usage?.unknown, 1);
  // The read of the last process ends later: it counts nothing more.
  coder.sweptSettlement = (a) => ({ submissionId: a.submissionId, outcome: "completed", usage: usageOf(1, 1, 0) });
  coder.settleSwept();
  await tick(10);
  assert.equal(hostB.status(runId)?.usage?.unknown, 1);
  await hostB.stop(runId);
});

test("a restore in the same process (a publish) keeps a read that this process still holds open: it counts when it ends (ADR-0087)", async () => {
  const host = new RunHost({ store: await mkStore() });
  const clients: MockFlueClient[] = [];
  host.register(twoAgentsDef(clients));
  const { runId } = await host.start("two", {});
  const [coder, tester] = clients as [MockFlueClient, MockFlueClient];
  coder.holdSwept = true;
  coder.sweptSettlement = (a) =>
    rejectedWith({ submissionId: a.submissionId, outcome: "ended", usage: usageOf(9, 1, 0) });
  await waitFor(() => coder.settled.length === 1);
  host.sendToAgent(coder.admits[0]!.instanceId, { type: "request_review", summary: "up" });
  await waitFor(() => tester.settled.length === 1);
  await host.stop(runId);
  assert.deepEqual((await host.restore()).reattached, [runId]);
  let usage = host.status(runId)?.usage;
  assert.equal(usage?.complete, false);
  assert.equal(usage?.unknown, undefined, "the read is held, not cut");
  coder.settleSwept();
  await waitFor(() => host.status(runId)?.usage?.complete === true);
  usage = host.status(runId)!.usage!;
  assert.equal(usage.input, 9);
  await host.stop(runId);
});

test("a Settlement given again after a restore is counted once: the ledger's mark is saved with the count (ADR-0087)", async () => {
  const store = await mkStore();
  // The Agent's state has no pick open: after its Submission completes, the Turn waits for one,
  // on the same admission.
  const machine = jr2Setup({
    types: {} as { context: { open: boolean }; input: Record<string, never> },
    events: [doneEvent],
    actors: { coder: agent(coderDefinition) },
  }).createMachine({
    on: { "agent.fault": {} },
    id: "wake",
    context: { open: false },
    initial: "code",
    states: {
      code: {
        invoke: { src: "coder", input: { endpoint: "http://harness.invalid", prompt: "write it" } },
        on: { done: { target: "end", guard: ({ context }) => context.open } },
      },
      end: { type: "final" },
    },
  });
  const def = (clients: MockFlueClient[]): WorkflowDef => ({
    name: "wake",
    machine,
    provide: () => {
      const client = new MockFlueClient();
      clients.push(client);
      return { actors: { coder: agentActorWith(() => client, coderDefinition) } };
    },
  });
  const given: Settlement = { submissionId: "sub-1", outcome: "completed", usage: usageOf(5, 1, 0.25) };
  const clientsA: MockFlueClient[] = [];
  const hostA = new RunHost({ store });
  hostA.register(def(clientsA));
  const { runId } = await hostA.start("wake", {});
  await waitFor(() => clientsA[0]?.settled.length === 1);
  clientsA[0]!.complete(given);
  await waitFor(() => hostA.status(runId)?.usage?.input === 5);
  await hostA.stop(runId);

  const clientsB: MockFlueClient[] = [];
  const hostB = new RunHost({ store });
  hostB.register(def(clientsB));
  assert.deepEqual((await hostB.restore()).reattached, [runId]);
  await waitFor(() => clientsB[0]?.settled.length === 1);
  assert.equal(clientsB[0]!.settled[0]!.submissionId, "sub-1", "the re-attach reads the same Submission");
  clientsB[0]!.complete(given);
  await tick(20);
  const usage = hostB.status(runId)?.usage;
  assert.equal(usage?.input, 5, "not counted twice");
  assert.equal(usage?.by[0]?.submissions, 1);
  assert.equal(usage?.complete, true);
  await hostB.stop(runId);
});

/** hostA runs "two" until the coder's Submission is counted (input 100) and the tester's Turn is in
 * flight, then stops it for a restart. */
async function stoppedWithTurnInFlight() {
  const store = await mkStore();
  const hostA = new RunHost({ store });
  const clients: MockFlueClient[] = [];
  hostA.register(twoAgentsDef(clients));
  const { runId } = await hostA.start("two", {});
  const [coder, tester] = clients as [MockFlueClient, MockFlueClient];
  coder.sweptSettlement = (a) =>
    rejectedWith({ submissionId: a.submissionId, outcome: "ended", usage: usageOf(100, 10, 0.1) });
  await waitFor(() => coder.settled.length === 1);
  hostA.sendToAgent(coder.admits[0]!.instanceId, { type: "request_review", summary: "up" });
  await waitFor(() => tester.settled.length === 1);
  await waitFor(() => hostA.status(runId)?.usage?.complete === true);
  await hostA.stop(runId);
  return { store, runId };
}

test("a restore that marks a run drifted counts the Turn in flight at the stop as not known: no read will count it (ADR-0087)", async () => {
  const { store, runId } = await stoppedWithTurnInFlight();
  const hostB = new RunHost({ store });
  // A Machine of the same name and another shape.
  const other = setup({}).createMachine({ id: "two", initial: "a", states: { a: {}, b: {} } });
  hostB.register({ name: "two", machine: other, provide: () => ({}) });
  assert.deepEqual((await hostB.restore()).drifted, [runId]);
  const read = (await hostB.read(runId))!;
  assert.equal(read.status, "drifted");
  assert.deepEqual(
    { input: read.usage?.input, unknown: read.usage?.unknown, complete: read.usage?.complete },
    { input: 100, unknown: 1, complete: false },
  );
  const row = (await hostB.history({ live: false, ended: ["drifted"], limit: 10 }, "all")).runs.find(
    (r) => r.runId === runId,
  )!;
  assert.equal(row.costComplete, false);
});

test("a restore that marks a run lost counts the Turn in flight at the stop as not known: no read will count it (ADR-0087)", async () => {
  const { store, runId } = await stoppedWithTurnInFlight();
  const hostB = new RunHost({ store, reconcile: () => false });
  hostB.register(twoAgentsDef([]));
  assert.deepEqual((await hostB.restore()).lost, [runId]);
  const read = (await hostB.read(runId))!;
  assert.equal(read.status, "lost");
  assert.deepEqual(
    { input: read.usage?.input, unknown: read.usage?.unknown, complete: read.usage?.complete },
    { input: 100, unknown: 1, complete: false },
  );
});

test("a run that a Failure ends while an Agent is in its Turn reads that Turn's Settlement on its saved record (ADR-0087, ADR-0073)", async () => {
  const client = new MockFlueClient();
  client.holdSwept = true;
  client.sweptSettlement = (a) =>
    rejectedWith({ submissionId: a.submissionId, outcome: "aborted", usage: usageOf(10, 1, 0) });
  const machine = jr2Setup({
    types: {} as { context: Ctx; input: Record<string, never> },
    events: [doneEvent],
    actors: { coder: agent(coderDefinition), fail: fail() },
  }).createMachine({
    on: { "agent.fault": {} },
    id: "failing",
    type: "parallel",
    states: {
      work: {
        invoke: { src: "coder", input: { endpoint: "http://harness.invalid", prompt: "write it" } },
        on: { done: {} },
      },
      clock: {
        initial: "wait",
        states: { wait: { after: { 50: "boom" } }, boom: { invoke: { src: "fail", input: { reason: "late" } } } },
      },
    },
  });
  const host = new RunHost({ store: await mkStore() });
  host.register({
    name: "failing",
    machine,
    provide: () => ({ actors: { coder: agentActorWith(() => client, coderDefinition) } }),
  });
  const { runId } = await host.start("failing", {});
  await waitFor(() => host.status(runId) === undefined);
  assert.equal((await host.read(runId))?.status, "failed");
  assert.equal(client.sweptReads.length, 1, "the read is made after the terminal save");
  client.settleSwept();
  let usage: RunUsageOf | undefined;
  await waitFor(() => {
    void host.read(runId).then((r) => (usage = r?.usage));
    return usage?.complete === true;
  });
  assert.deepEqual({ input: usage!.input, unknown: usage!.unknown }, { input: 10, unknown: undefined });
});

test("a run that ends with two Agents in their Turns reads each Turn's Settlement (ADR-0087)", async () => {
  const clients: MockFlueClient[] = [];
  const machine = jr2Setup({
    types: {} as { context: Ctx; input: Record<string, never> },
    events: [doneEvent],
    actors: { coder: agent(coderDefinition), tester: agent(coderDefinition) },
  }).createMachine({
    on: { "agent.fault": {} },
    id: "pair",
    initial: "both",
    states: {
      both: {
        type: "parallel",
        after: { 50: "end" },
        on: { done: {} },
        states: {
          a: { invoke: { src: "coder", input: { endpoint: "http://harness.invalid", prompt: "a" } } },
          b: { invoke: { src: "tester", input: { endpoint: "http://harness.invalid", prompt: "b" } } },
        },
      },
      end: { type: "final" },
    },
  });
  const host = new RunHost({ store: await mkStore() });
  host.register({
    name: "pair",
    machine,
    provide: () => {
      const coder = new MockFlueClient();
      const tester = new MockFlueClient();
      for (const m of [coder, tester]) {
        m.holdSwept = true;
        m.sweptSettlement = (a) =>
          rejectedWith({ submissionId: a.submissionId, outcome: "aborted", usage: usageOf(5, 1, 0) });
      }
      clients.push(coder, tester);
      return {
        actors: {
          coder: agentActorWith(() => coder, coderDefinition),
          tester: agentActorWith(() => tester, coderDefinition),
        },
      };
    },
  });
  const { runId } = await host.start("pair", {});
  await waitFor(() => host.status(runId) === undefined);
  assert.equal((await host.read(runId))?.status, "done");
  assert.deepEqual(
    clients.map((c) => c.sweptReads.length),
    [1, 1],
    "a read for each Agent",
  );
  for (const c of clients) c.settleSwept();
  let usage: RunUsageOf | undefined;
  await waitFor(() => {
    void host.read(runId).then((r) => (usage = r?.usage));
    return usage?.complete === true;
  });
  assert.deepEqual({ input: usage!.input, unknown: usage!.unknown }, { input: 10, unknown: undefined });
});

/** A Sandbox port that records the read before the delete and the delete, and can lose its pod. */
class OrderPort implements SandboxPort {
  calls: string[] = [];
  leaseIntervalMs = 60_000;
  loss: Continuity | undefined;
  /** What the read before the delete answers. */
  final: FinalRead = {};
  private readonly judged = new Set<(c: Continuity) => void>();
  lose(): void {
    this.loss = { present: false };
    for (const l of this.judged) l(this.loss);
  }
  async place(): Promise<void> {}
  async provision(name: string): Promise<{ endpoint: string }> {
    return { endpoint: `http://${name}.test` };
  }
  async attach(): Promise<{ repos: Record<string, string> }> {
    return { repos: {} };
  }
  async renew(): Promise<void> {}
  async releaseHold(): Promise<void> {}
  continuity(_name: string, listener: (c: Continuity) => void): () => void {
    this.judged.add(listener);
    queueMicrotask(() => this.judged.has(listener) && listener(this.loss ?? { present: true }));
    return () => this.judged.delete(listener);
  }
  harnessRestarts(): () => void {
    return () => {};
  }
  async memoryFault(): Promise<MemoryKill | undefined> {
    return undefined;
  }
  async lossVerdict(): Promise<undefined> {
    return undefined;
  }
  async finalRead(name: string): Promise<FinalRead> {
    this.calls.push(`final:${name}`);
    return this.final;
  }
  async destroy(name: string): Promise<void> {
    this.calls.push(`destroy:${name}`);
  }
}

/** A Workspace whose body runs one coder Turn over `client`; its `done` pick ends the body. */
function workspaceDef(client: MockFlueClient): WorkflowDef {
  const body = jr2Setup({
    types: {} as { context: Record<string, never>; input: Record<string, never> },
    events: [doneEvent],
    actors: { coder: agentActorWith(() => client, coderDefinition) },
  }).createMachine({
    on: { "workspace.lost": ".gone", "agent.fault": {} },
    id: "body",
    context: {},
    initial: "code",
    states: {
      code: { invoke: { src: "coder", input: { prompt: "code it" } }, on: { done: "finished" } },
      gone: { type: "final" },
      finished: { type: "final" },
    },
  });
  return { name: "ws", machine: workspace(body, {}), provide: () => ({}) };
}

test("a Workspace's delete waits for the read of its last Turn's Settlement, then reads before the delete: the Usage is on the record (ADR-0087)", async () => {
  const client = new MockFlueClient();
  client.holdSwept = true;
  client.sweptSettlement = (a) =>
    rejectedWith({ submissionId: a.submissionId, outcome: "ended", usage: usageOf(100, 10, 0.00045) });
  const port = new OrderPort();
  // The read before the delete writes the Sandbox's figures after the count: that write keeps the Usage.
  port.final = { sandboxUid: "uid-1", report: { at: "2026-12-15T10:00:00.000Z", memory: { peakBytes: 5 } } };
  const host = new RunHost({ store: await mkStore(), sandbox: port });
  host.register(workspaceDef(client));
  const { runId } = await host.start("ws", {});
  await waitFor(() => client.settled.length === 1);
  host.sendToAgent(client.admits[0]!.instanceId, { type: "done" });
  await waitFor(() => client.sweptReads.length === 1);
  await tick(20);
  assert.deepEqual(port.calls, [], "the delete waits for the read");
  client.settleSwept();
  await waitFor(() => host.status(runId) === undefined);
  const calls: string[] = [...port.calls];
  const name = calls[0]!.slice("final:".length);
  assert.deepEqual(calls, [`final:${name}`, `destroy:${name}`]);
  const read = await host.read(runId);
  const usage = read?.usage;
  assert.equal(usage?.complete, true);
  assert.equal(usage?.input, 100);
  assert.equal(read?.workspaces?.[0]?.peakBytes, 5, "the figures of the read before the delete");
  assert.equal(read?.workspaces?.[0]?.final, true);
});

test("a cancel waits for the reads of each Sandbox that it deletes (ADR-0087)", async () => {
  const client = new MockFlueClient();
  client.holdSwept = true;
  client.sweptSettlement = (a) =>
    rejectedWith({ submissionId: a.submissionId, outcome: "aborted", usage: usageOf(3, 0, 0) });
  const port = new OrderPort();
  const host = new RunHost({ store: await mkStore(), sandbox: port });
  host.register(workspaceDef(client));
  const { runId } = await host.start("ws", {});
  await waitFor(() => client.settled.length === 1);
  let answered = false;
  const cancelled = host.cancel(runId).then(() => (answered = true));
  await waitFor(() => client.sweptReads.length === 1);
  await tick(20);
  assert.equal(answered, false);
  assert.deepEqual(port.calls, []);
  client.settleSwept();
  await cancelled;
  assert.equal(port.calls.length, 2);
  await waitFor(() => port.calls.length === 2);
  let usage: Awaited<ReturnType<RunHost["read"]>> | undefined;
  await waitFor(() => {
    void host.read(runId).then((s) => (usage = s));
    return usage?.usage?.input === 3;
  });
  assert.equal(usage?.status, "cancelled");
});

test("a Workspace with a loss verdict does not wait: the read of its Agent's Submission counts as not known at once (ADR-0087)", async () => {
  const client = new MockFlueClient();
  client.holdSwept = true;
  const port = new OrderPort();
  const host = new RunHost({ store: await mkStore(), sandbox: port });
  host.register(workspaceDef(client));
  const { runId } = await host.start("ws", {});
  await waitFor(() => client.settled.length === 1);
  port.lose();
  await waitFor(() => host.status(runId) === undefined);
  assert.equal(port.calls.filter((c) => c.startsWith("destroy:")).length, 1);
  const usage = (await host.read(runId))?.usage;
  assert.equal(usage?.complete, false);
  assert.equal(usage?.unknown, 1);
  assert.equal(client.sweptReads.length, 0, "no read of a Sandbox that is gone");
});

test("a Workspace placed again under the name of a lost one, which no delete forgot, reads its Agents' Settlements: the old verdict is not its own (ADR-0087)", async () => {
  const client = new MockFlueClient();
  client.sweptSettlement = (a) =>
    rejectedWith({ submissionId: a.submissionId, outcome: "ended", usage: usageOf(4, 1, 0) });
  const port = new OrderPort();
  // The body ends in a defect when its Sandbox is lost, and the parent invokes the same Machine
  // again: the new Workspace has the same Sandbox name and holds it, so the stop deletes nothing.
  const body = jr2Setup({
    types: {} as { context: Record<string, never>; input: Record<string, never> },
    events: [doneEvent],
    actors: {
      coder: agentActorWith(() => client, coderDefinition),
      defect: fromPromise(async () => {
        throw new Error("a defect");
      }),
    },
  }).createMachine({
    on: { "workspace.lost": ".broken", "agent.fault": {} },
    id: "body",
    context: {},
    initial: "code",
    states: {
      code: { invoke: { src: "coder", input: { prompt: "code it" } }, on: { done: "finished" } },
      broken: { invoke: { src: "defect" } },
      finished: { type: "final" },
    },
  });
  const ws = workspace(body, {});
  const machine = setup({ actors: { ws } }).createMachine({
    id: "again",
    context: { tries: 0 },
    initial: "work",
    states: {
      work: {
        invoke: {
          id: "w",
          src: "ws",
          input: {},
          onDone: "end",
          onError: { target: "work", reenter: true, actions: assign({ tries: ({ context }) => context.tries + 1 }) },
        },
      },
      end: { type: "final" },
    },
  });
  const host = new RunHost({ store: await mkStore(), sandbox: port });
  host.register({ name: "again", machine, provide: () => ({}) });
  const { runId } = await host.start("again", {});
  await waitFor(() => client.settled.length === 1);
  port.lose();
  port.loss = undefined;
  await waitFor(() => client.settled.length === 2);
  host.sendToAgent(client.admits[1]!.instanceId, { type: "done" });
  await waitFor(() => host.status(runId) === undefined);
  let usage: RunUsageOf | undefined;
  await waitFor(() => {
    void host.read(runId).then((r) => (usage = r?.usage));
    return usage?.input === 4;
  });
  assert.equal(client.sweptReads.length, 1, "the second Workspace's Turn is read");
});
