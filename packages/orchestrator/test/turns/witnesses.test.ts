// The witnesses of the Incidents of a run (ADR-0087): what records each kind, by which key. The
// Agent actor reads the stream, the pod's list, the Sandbox container's end and each Settlement; the
// Workspace wrapper's watch hears the pods for the Workspace's life, records a loss, and asks for the
// read before the delete. The keys have the pods' UIDs, so a Workspace made again under the same
// name records its second loss and its second restart. Nothing here changes what an Agent is told.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createActor, sendTo, setup } from "xstate";
import { z } from "zod";
import { defineEvent, eventMap } from "../../src/turns/define-event.ts";
import {
  agentActorWith,
  type AgentRunInput,
  type AgentRunOptions,
  type HarnessRestarts,
  type MemoryKill,
} from "../../src/turns/actor.ts";
import type { AgentDeclaration } from "../../src/turns/agent.ts";
import { bindRun, RegistrationTable, type FinalRead, type RunBinding } from "../../src/turns/registration.ts";
import { attachVocabulary } from "../../src/turns/vocabulary.ts";
import { RunHost } from "../../src/runs/run-host.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import type { Incident } from "../../src/turns/incidents.ts";
import {
  workspace,
  workspaceName,
  type Continuity,
  type SandboxLoss,
  type SandboxPort,
} from "../../src/authoring/workspace.ts";
import type { PodMemoryKill, Settlement, WorkspaceReport } from "@jr2/agent-protocol/wire";
import { approveDef, mkStore, MockFlueClient, waitFor } from "../_fixtures.ts";

const T = "2026-12-14T10:00:00.000Z";
const pingEvent = defineEvent({ name: "ping", input: z.object({}) });
const tick = () => new Promise((r) => setTimeout(r, 0));

type Seen = { key: string; incident: Incident };

/** A Sandbox port that plays the watch on one Workspace's pods: `set` tells each listener. */
function watchPort(first: HarnessRestarts, fault?: MemoryKill) {
  const listeners = new Set<(seen: HarnessRestarts) => void>();
  let seen = first;
  const port = {
    harnessRestarts: (_name: string, listener: (s: HarnessRestarts) => void) => {
      listeners.add(listener);
      queueMicrotask(() => listeners.has(listener) && listener(seen));
      return () => listeners.delete(listener);
    },
    memoryFault: async () => fault,
    lossVerdict: async () => undefined,
  } as unknown as RunBinding["sandbox"];
  return {
    port,
    set(next: HarnessRestarts) {
      seen = next;
      for (const l of listeners) l(seen);
    },
  };
}

/** One Agent actor under a parent that keeps what it sends up, with a binding that keeps each
 * Incident, each report and each notice. */
function rig(
  client: MockFlueClient,
  input: AgentRunInput,
  extra: Partial<RunBinding> = {},
  definition: AgentDeclaration = { model: "test/model", instructions: "i" },
  options: AgentRunOptions = {},
) {
  const incidents: Seen[] = [];
  const reports: Array<{ where: unknown; report: WorkspaceReport }> = [];
  const notices: unknown[] = [];
  const received: Array<{ type: string }> = [];
  const machine = setup({ actors: { run: agentActorWith(() => client, definition, options) } }).createMachine({
    id: "parent",
    initial: "running",
    states: {
      running: {
        invoke: { id: "run", src: "run", input },
        on: {
          CANCEL_RUN: { actions: sendTo("run", { type: "CANCEL" }) },
          "*": { actions: ({ event }) => received.push(event) },
        },
      },
    },
  });
  attachVocabulary(machine, eventMap("test", [pingEvent]));
  const actor = createActor(machine);
  bindRun(actor.system, {
    runId: "run-1",
    workflow: "test",
    table: new RegistrationTable(),
    incident: (key, incident) => incidents.push({ key, incident }),
    settled: (where, report) => reports.push({ where, report }),
    raiseNotice: (notice) => notices.push(notice),
    ...extra,
  });
  actor.start();
  return { actor, incidents, reports, notices, received };
}

const inWorkspace: AgentRunInput = {
  agentName: "coder",
  instanceId: "inst-1",
  endpoint: "http://ws-7.harness.test",
  sandbox: "ws-7",
  prompt: "do it",
  tools: ["ping"],
};

const POD = { restartCount: 0, custodianUid: "uid-c", sandboxUid: "uid-s" };
type Pending = { pending: Array<{ resolve: (s?: unknown) => void; reject: (e: unknown) => void }> };
const pendingOf = (m: MockFlueClient) => (m as unknown as Pending).pending;
const settledWith = (settlement: Settlement) =>
  Object.assign(new Error(`submission settled ${settlement.outcome}`), { settlement });
/** The Incident with `at` checked to be a time and left out. */
const withoutAt = ({ key, incident }: Seen) => {
  assert.ok(Number.isFinite(Date.parse(incident.at)), `${key}: at is a time`);
  const { at: _at, ...rest } = incident;
  return { key, ...rest };
};

test("a guard kill on the stream is a memory-kill keyed by the Sandbox pod's UID, at the kill's time, with its top processes and no Agent; the notice is as before (ADR-0087)", async () => {
  const mock = new MockFlueClient();
  const { port } = watchPort(POD);
  const h = rig(mock, inWorkspace, { sandbox: port });
  await waitFor(() => mock.settled.length === 1);
  const top = [{ name: "node", bytes: 1_288_490_188 }];
  // The kill is older than the read of its event: the time is the kill's, not the read's.
  mock.guardKill({ id: "k-1", at: T, peak: "1.4Gi", limit: "1.5Gi", top });
  assert.deepEqual(h.incidents, [
    {
      key: "guard:uid-s:k-1",
      incident: { kind: "memory-kill", at: T, workspace: "ws-7", peak: "1.4Gi", limit: "1.5Gi", top },
    },
  ]);
  // The Notice is the same with or without `top`: no Agent reads the processes.
  assert.deepEqual(h.notices, [
    { kind: "memory-limit", scope: "workspace", agent: "coder", limit: "1.5Gi", peak: "1.4Gi" },
  ]);
  h.actor.stop();
});

test("a guard kill on the stream with no time (an older Harness) is not recorded from the stream: the pod's list records it (ADR-0087)", async () => {
  const mock = new MockFlueClient();
  const h = rig(mock, inWorkspace, { sandbox: watchPort(POD).port });
  await waitFor(() => mock.settled.length === 1);
  mock.guardKill({ id: "k-1", peak: "1.4Gi", limit: "1.5Gi" });
  assert.deepEqual(h.incidents, []);
  assert.equal(h.notices.length, 1, "the Notice is as before");
  h.actor.stop();
});

test("the pod's list is a witness: a guard kill names the Agent that `told` names, a counted kernel kill is a kernel-kill (ADR-0087)", async () => {
  const mock = new MockFlueClient();
  const guard: PodMemoryKill = {
    id: "k-2",
    at: T,
    peak: "1.4Gi",
    limit: "1.5Gi",
    told: [{ agent: "reviewer", instanceId: "i/reviewer" }],
  };
  const counted: PodMemoryKill = { id: "k-3", at: "2026-12-14T10:00:01.000Z", processes: 2, cause: "limit", told: [] };
  mock.podKills = [guard, counted];
  const { port } = watchPort(POD);
  const h = rig(mock, inWorkspace, { sandbox: port });
  await waitFor(() => mock.settled.length === 1);
  assert.deepEqual(h.incidents, [
    {
      key: "guard:uid-s:k-2",
      incident: { kind: "memory-kill", at: T, workspace: "ws-7", agent: "reviewer", peak: "1.4Gi", limit: "1.5Gi" },
    },
    {
      key: "kernel:uid-s:2026-12-14T10:00:01.000Z",
      incident: { kind: "kernel-kill", at: counted.at, workspace: "ws-7", processes: 2, cause: "limit" },
    },
  ]);
  h.actor.stop();
});

test("the Sandbox container's end is a kernel-kill: OOMKilled names the cause and the limit; Error with exit 137 names neither (ADR-0087)", async () => {
  const oom = new MockFlueClient();
  const end = { reason: "OOMKilled", exitCode: 137, finishedAt: T };
  const a = rig(oom, inWorkspace, {
    sandbox: watchPort(
      { ...POD, sandboxLastTerminated: end },
      { reason: "memory limit (OOMKilled, limit 2Gi)", limit: "2Gi", at: T },
    ).port,
  });
  await waitFor(() => oom.settled.length === 1);
  assert.deepEqual(a.incidents, [
    {
      key: `kernel:uid-s:${T}`,
      incident: {
        at: T,
        workspace: "ws-7",
        kind: "kernel-kill",
        cause: "limit",
        limit: "2Gi",
        reason: "OOMKilled",
        exitCode: 137,
      },
    },
  ]);
  a.actor.stop();

  // On Kata a SIGKILL of the guest agent ends the container `Error`, 137: it can be the
  // Workspace's own code, so no cause and no limit.
  const kata = new MockFlueClient();
  const b = rig(kata, inWorkspace, {
    sandbox: watchPort({ ...POD, sandboxLastTerminated: { reason: "Error", exitCode: 137, finishedAt: T } }).port,
  });
  await waitFor(() => kata.settled.length === 1);
  assert.deepEqual(b.incidents, [
    {
      key: `kernel:uid-s:${T}`,
      incident: { at: T, workspace: "ws-7", kind: "kernel-kill", reason: "Error", exitCode: 137 },
    },
  ]);
  b.actor.stop();
});

test("a completed Settlement's report goes to the record with the Sandbox's name and its pod's UID (ADR-0087)", async () => {
  const mock = new MockFlueClient();
  const h = rig(mock, inWorkspace, { sandbox: watchPort(POD).port });
  await waitFor(() => mock.settled.length === 1);
  const report: WorkspaceReport = { at: T, memory: { peakBytes: 900, containerLimitBytes: 1000 } };
  pendingOf(mock).pop()!.resolve({ submissionId: "sub-1", outcome: "completed", report });
  await waitFor(() => h.reports.length === 1);
  assert.deepEqual(h.reports, [{ where: { workspace: "ws-7", sandboxUid: "uid-s" }, report }]);
  h.actor.stop();
});

test("a Settlement's provider error is a provider-error keyed by its Submission; a failed one's report is kept too (ADR-0087)", async () => {
  const mock = new MockFlueClient();
  const h = rig(mock, inWorkspace, { sandbox: watchPort(POD).port });
  await waitFor(() => mock.settled.length === 1);
  const report: WorkspaceReport = { at: T, refusals: { boot: "b-1", egress: 2, dns: 1, dialGuard: 0 } };
  pendingOf(mock)
    .pop()!
    .reject(
      settledWith({
        submissionId: "sub-1",
        outcome: "failed",
        error: {
          type: "submission_failed",
          message: "provider limit: 429 Too Many Requests",
          provider: { limit: true },
        },
        report,
      }),
    );
  await waitFor(() => h.received.some((e) => e.type === "agent.fault"));
  assert.deepEqual(h.incidents.map(withoutAt), [
    {
      key: "provider:sub-1",
      kind: "provider-error",
      workspace: "ws-7",
      agent: "coder",
      instanceId: "inst-1",
      limit: true,
      message: "provider limit: 429 Too Many Requests",
    },
  ]);
  assert.deepEqual(h.reports, [{ where: { workspace: "ws-7", sandboxUid: "uid-s" }, report }]);
  h.actor.stop();
});

test("a Runaway is an Incident of its Submission: the first says the reroll, the last says none (ADR-0087)", async () => {
  const mock = new MockFlueClient();
  const h = rig(mock, inWorkspace, { sandbox: watchPort(POD).port });
  await waitFor(() => mock.settled.length === 1);
  mock.faultSettled("runaway", "the turn would not conclude");
  await waitFor(() => mock.settled.length === 2);
  mock.faultSettled("runaway", "the turn would not conclude");
  await waitFor(() => h.received.some((e) => e.type === "agent.fault"));
  assert.deepEqual(h.incidents.map(withoutAt), [
    {
      key: "runaway:sub-1",
      kind: "runaway",
      workspace: "ws-7",
      agent: "coder",
      instanceId: "inst-1",
      reroll: true,
      message: "the turn would not conclude",
    },
    {
      key: "runaway:sub-2",
      kind: "runaway",
      workspace: "ws-7",
      agent: "coder",
      instanceId: "inst-1-r1",
      reroll: false,
      message: "the turn would not conclude",
    },
  ]);
  h.actor.stop();
});

test("a restart of the Instance Harness is keyed by the new Harness's boot, or by the Submission it cut (ADR-0087, R7)", async () => {
  const onInstance: AgentRunInput = { agentName: "advisor", instanceId: "inst-9", prompt: "advise", tools: ["ping"] };
  const none: AgentDeclaration = { model: "test/model", instructions: "i", workspace: "none" };
  for (const [boot, key] of [
    ["b-2", "restart:instance:b-2"],
    [undefined, "restart:instance:sub-1"],
  ] as const) {
    const mock = new MockFlueClient();
    const h = rig(mock, onInstance, { instanceHarness: "http://instance.test" }, none);
    await waitFor(() => mock.settled.length === 1);
    pendingOf(mock)
      .pop()!
      .reject(
        settledWith({
          submissionId: "sub-1",
          outcome: "failed",
          error: { type: "harness_restarted", message: "the Harness restarted", ...(boot ? { boot } : {}) },
        }),
      );
    await waitFor(() => h.received.some((e) => e.type === "agent.fault"));
    assert.deepEqual(h.incidents.map(withoutAt), [
      { key, kind: "harness-restart", agent: "advisor", instanceId: "inst-9", harness: "instance" },
    ]);
    h.actor.stop();
  }
});

test("a Settlement that says its Sandbox's Harness restarted, before the watch's count: the actor reads the pod and records the restart (ADR-0087)", async () => {
  const mock = new MockFlueClient();
  const watch = watchPort(POD);
  const h = rig(mock, inWorkspace, { sandbox: watch.port });
  await waitFor(() => mock.settled.length === 1);
  mock.faultSettled("harness_restarted", "the Harness restarted");
  await tick();
  assert.deepEqual(h.incidents, [], "the watch has not counted it yet");
  watch.set({ ...POD, restartCount: 1, lastTerminated: { reason: "Error", exitCode: 1, finishedAt: T } });
  await waitFor(() => h.incidents.length === 1);
  assert.deepEqual(h.incidents, [
    {
      key: "restart:uid-c:1",
      incident: { at: T, workspace: "ws-7", kind: "harness-restart", reason: "Error", exitCode: 1 },
    },
  ]);
  h.actor.stop();
});

// ---- The Workspace wrapper, under a RunHost: the record dedupes the witnesses by key. ----------

/** A Sandbox port that plays one name's pods: each `destroy` makes the next pair, with new UIDs. */
class PodsPort implements SandboxPort {
  calls: string[] = [];
  leaseIntervalMs = 60_000;
  pair = 1;
  restarts: HarnessRestarts = { restartCount: 0 };
  loss: SandboxLoss | undefined;
  final: (name: string) => Promise<FinalRead> = async () => ({});
  private readonly heard = new Set<(s: HarnessRestarts) => void>();
  private readonly judged = new Set<(c: Continuity) => void>();
  private ids() {
    return { custodianUid: `c${this.pair}`, sandboxUid: `s${this.pair}` };
  }
  private continuityNow(): Continuity {
    const uid = { uid: this.ids().sandboxUid };
    return this.loss ? { present: true, lost: this.loss, ...uid } : { present: true, ...uid };
  }
  /** The Custodian's `harness` container restarted once more. */
  restart(): void {
    this.restarts = {
      restartCount: this.restarts.restartCount + 1,
      lastTerminated: { reason: "Error", exitCode: 1, finishedAt: T },
    };
    for (const l of this.heard) l({ ...this.restarts, ...this.ids() });
  }
  /** The pair is Lost. */
  lose(reason: string): void {
    this.loss = { reason, message: `the sandbox pod: ${reason}` };
    for (const l of this.judged) l(this.continuityNow());
  }
  async place(): Promise<void> {}
  async provision(): Promise<{ endpoint: string }> {
    return { endpoint: "http://sandbox.test" };
  }
  async attach(): Promise<{ repos: Record<string, string> }> {
    return { repos: {} };
  }
  async renew(): Promise<void> {}
  async releaseHold(): Promise<void> {}
  continuity(_name: string, listener: (c: Continuity) => void): () => void {
    this.judged.add(listener);
    queueMicrotask(() => this.judged.has(listener) && listener(this.continuityNow()));
    return () => this.judged.delete(listener);
  }
  harnessRestarts(_name: string, listener: (s: HarnessRestarts) => void): () => void {
    this.heard.add(listener);
    queueMicrotask(() => this.heard.has(listener) && listener({ ...this.restarts, ...this.ids() }));
    return () => this.heard.delete(listener);
  }
  async memoryFault(): Promise<MemoryKill | undefined> {
    return undefined;
  }
  async lossVerdict(): Promise<SandboxLoss | undefined> {
    return undefined;
  }
  async finalRead(name: string): Promise<FinalRead> {
    this.calls.push(`final:${name}`);
    return this.final(name);
  }
  async destroy(name: string): Promise<void> {
    this.calls.push(`destroy:${name}`);
    // The next Workspace of this name is a new pair.
    this.pair++;
    this.restarts = { restartCount: 0 };
    this.loss = undefined;
  }
}

/** A body that holds on a gate; a loss or an approve ends it. */
const gateBody = jr2Setup({ events: [approveDef] }).createMachine({
  id: "body",
  on: { "workspace.lost": ".done" },
  initial: "working",
  states: {
    working: { invoke: { src: "gate", input: { gate: "hold", accepts: ["approve"] } }, on: { approve: "done" } },
    done: { type: "final" },
  },
});

const keysOf = (host: RunHost, runId: string): string[] =>
  (host.status(runId)?.incidents ?? []).map((i) => `${i.kind}@${i.at}`);

test("a Workspace made again under the same name records its second restart and its second loss: the keys have the pods' UIDs (ADR-0087)", async () => {
  const twice = jr2Setup({ events: [approveDef], actors: { ws: workspace(gateBody, {}) } }).createMachine({
    id: "twice",
    initial: "first",
    states: {
      first: { invoke: { id: "W", src: "ws", onDone: "second" } },
      second: { invoke: { id: "W", src: "ws", onDone: "rest" } },
      rest: { invoke: { src: "gate", input: { gate: "end", accepts: ["approve"] } }, on: { approve: "over" } },
      over: { type: "final" },
    },
  });
  const sandbox = new PodsPort();
  const store = await mkStore();
  const host = new RunHost({ store, sandbox });
  host.register({ name: "twice", machine: twice, provide: () => ({}) });
  const { runId } = await host.start("twice");
  const name = workspaceName(runId, "W");
  for (const pair of [1, 2]) {
    await waitFor(() => host.gates(runId).some((g) => g.gate === "hold") && sandbox.pair === pair);
    sandbox.restart();
    await waitFor(
      () => (host.status(runId)?.incidents ?? []).filter((i) => i.kind === "harness-restart").length === pair,
    );
    sandbox.lose("Evicted");
    await waitFor(() => sandbox.calls.includes(`destroy:${name}`) && sandbox.pair === pair + 1);
  }
  await waitFor(() => host.gates(runId).some((g) => g.gate === "end"));
  const incidents = host.status(runId)!.incidents!;
  assert.deepEqual(
    incidents.map((i) => [i.kind, i.workspace, i.kind === "sandbox-lost" ? i.reason : undefined]),
    [
      ["harness-restart", name, undefined],
      ["sandbox-lost", name, "Evicted"],
      ["harness-restart", name, undefined],
      ["sandbox-lost", name, "Evicted"],
    ],
    `two of each: ${keysOf(host, runId).join(", ")}`,
  );
  // Each Workspace's delete waited for its read.
  assert.deepEqual(sandbox.calls, [`final:${name}`, `destroy:${name}`, `final:${name}`, `destroy:${name}`]);
  await host.stop(runId);
});

test("a loss whose Sandbox no watch of this start saw has no UID: its key is the name with the Orchestrator's boot, not the name alone (ADR-0087)", async () => {
  // The Sandbox went away while the Orchestrator was down: the first verdict after the restore has
  // no UID. A later Workspace of the same name is seen, so it has its UID.
  class GonePort extends PodsPort {
    gone = false;
    private readonly listeners = new Set<(c: Continuity) => void>();
    override continuity(_name: string, listener: (c: Continuity) => void): () => void {
      this.listeners.add(listener);
      queueMicrotask(
        () => this.listeners.has(listener) && listener(this.gone ? { present: false } : { present: true }),
      );
      return () => this.listeners.delete(listener);
    }
    vanish(): void {
      this.gone = true;
      for (const l of this.listeners) l({ present: false });
    }
  }
  const sandbox = new GonePort();
  const store = await mkStore();
  const host = new RunHost({ store, sandbox });
  host.register({ name: "ws", machine: workspace(gateBody, {}), provide: () => ({}) });
  const { runId } = await host.start("ws");
  await waitFor(() => host.gates(runId).length === 1);
  sandbox.vanish();
  // The body ends on the loss, and the run with it.
  await waitFor(() => host.status(runId) === undefined);
  const blob = (await store.load(runId))!.snapshot as { incidents: { kept: Array<{ key: string; kind: string }> } };
  const keys = blob.incidents.kept.filter((i) => i.kind === "sandbox-lost").map((i) => i.key);
  assert.equal(keys.length, 1, keys.join(", "));
  assert.match(keys[0]!, /^lost:ws-[^@]+@[0-9a-f-]{36}$/, "the name with the id of the Orchestrator's start");
});

/** A Workspace whose body runs one Turn of `coder` on `mock`, and on its fault holds on a gate, so
 * the Workspace lives on and its watch with it. */
function coderWorkspace(mock: MockFlueClient) {
  const body = jr2Setup({
    events: [approveDef],
    actors: { coder: agentActorWith(() => mock, { model: "test/model", instructions: "i" }, { lossVerdictMs: 10 }) },
  }).createMachine({
    id: "body",
    initial: "code",
    on: { "agent.fault": ".held", "workspace.lost": ".done" },
    states: {
      code: { invoke: { src: "coder", input: () => ({ prompt: "p" }) } },
      held: { invoke: { src: "gate", input: { gate: "hold", accepts: ["approve"] } }, on: { approve: "done" } },
      done: { type: "final" },
    },
  });
  return { name: "coding", machine: workspace(body, {}), provide: () => ({}) };
}

test("a restart that the Settlement tells first and the watch tells after is one Incident, and so is one that the watch tells first (ADR-0087)", async () => {
  // The Settlement first: the actor reads the pod, the Workspace's watch hears it too.
  {
    const mock = new MockFlueClient();
    const sandbox = new PodsPort();
    const host = new RunHost({ store: await mkStore(), sandbox });
    host.register(coderWorkspace(mock));
    const { runId } = await host.start("coding");
    await waitFor(() => mock.settled.length === 1);
    mock.faultSettled("harness_restarted", "the Harness restarted");
    await waitFor(() => host.gates(runId).length === 1);
    sandbox.restart();
    await waitFor(() => (host.status(runId)?.incidents ?? []).length > 0);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(
      host.status(runId)!.incidents!.map((i) => i.kind),
      ["harness-restart"],
      "the Settlement before the watch: one",
    );
    await host.stop(runId);
  }
  // The watch first: the Turn faults on it, and its Workspace's watch records it.
  {
    const mock = new MockFlueClient();
    const sandbox = new PodsPort();
    const host = new RunHost({ store: await mkStore(), sandbox });
    host.register(coderWorkspace(mock));
    const { runId } = await host.start("coding");
    await waitFor(() => mock.settled.length === 1);
    sandbox.restart();
    await waitFor(() => host.gates(runId).length === 1);
    mock.faultSettled("harness_restarted", "the Harness restarted");
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(
      host.status(runId)!.incidents!.map((i) => i.kind),
      ["harness-restart"],
      "the watch first: one",
    );
    await host.stop(runId);
  }
});

test("a kill after the last Settlement: the read before the delete finds it, and a read that fails does not hold the delete (ADR-0087)", async () => {
  const kill: PodMemoryKill = {
    id: "k-9",
    at: T,
    peak: "1.4Gi",
    limit: "1.5Gi",
    top: [{ name: "cc1plus", bytes: 1_400_000_000 }],
    told: [],
  };
  const sandbox = new PodsPort();
  sandbox.final = async () => ({ kills: [kill], sandboxUid: "s1" });
  const store = await mkStore();
  const host = new RunHost({ store, sandbox });
  host.register({ name: "ws", machine: workspace(gateBody, {}), provide: () => ({}) });
  const { runId } = await host.start("ws");
  await waitFor(() => host.gates(runId).length === 1);
  host.sendToGate(runId, "hold", { type: "approve" });
  await waitFor(() => host.status(runId) === undefined);
  const name = sandbox.calls[0]!.slice("final:".length);
  assert.deepEqual(sandbox.calls.slice(0, 2), [`final:${name}`, `destroy:${name}`], "the read comes before the delete");
  const done = (await host.read(runId))!;
  assert.equal(done.status, "done");
  assert.deepEqual(done.incidents, [
    { kind: "memory-kill", at: T, workspace: name, peak: "1.4Gi", limit: "1.5Gi", top: kill.top },
  ]);

  // A read that fails: the delete goes on, and the run ends.
  const failing = new PodsPort();
  failing.final = async () => {
    throw new Error("the Harness is gone");
  };
  const other = new RunHost({ store: await mkStore(), sandbox: failing });
  other.register({ name: "ws", machine: workspace(gateBody, {}), provide: () => ({}) });
  const second = await other.start("ws");
  await waitFor(() => other.gates(second.runId).length === 1);
  other.sendToGate(second.runId, "hold", { type: "approve" });
  await waitFor(() => other.status(second.runId) === undefined);
  assert.ok(
    failing.calls.some((c) => c.startsWith("destroy:")),
    "deleted",
  );
  assert.equal((await other.read(second.runId))?.status, "done");
});

test("the wrapper's delete waits for the binding's final read, and goes on when it rejects (ADR-0087)", async () => {
  const order: string[] = [];
  const sandbox = new PodsPort();
  const machine = workspace(gateBody, {});
  const host = new RunHost({ store: await mkStore(), sandbox });
  host.register({ name: "ws", machine, provide: () => ({}) });
  const { runId } = await host.start("ws");
  await waitFor(() => host.gates(runId).length === 1);
  sandbox.final = async () => {
    order.push("final");
    await new Promise((r) => setTimeout(r, 30));
    order.push("final done");
    throw new Error("no answer");
  };
  const destroy = sandbox.destroy.bind(sandbox);
  sandbox.destroy = async (name) => (order.push("destroy"), destroy(name));
  host.sendToGate(runId, "hold", { type: "approve" });
  await waitFor(() => host.status(runId) === undefined);
  assert.deepEqual(order.slice(0, 3), ["final", "final done", "destroy"]);
});
