// The run's record of what went wrong under it (ADR-0087): the Incidents and the Workspace figures
// on the RunBlob, the binding's `incident`, `settled` and `final`, `store.amend` for a run that
// ended, the two kinds the host witnesses itself, and the line each new Incident prints.

import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { fromCallback, setup } from "xstate";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { boundRun, type FinalRead, type RunBinding } from "../../src/turns/registration.ts";
import { FINAL_READ_MS, observe, RunHost, type RunStatus, type WorkflowDef } from "../../src/runs/run-host.ts";
import {
  addIncident,
  foldReport,
  INCIDENT_KINDS,
  MAX_BOOTS,
  MAX_DROPPED_KEYS,
  MAX_FOLDED,
  MAX_INCIDENTS,
  MAX_INCIDENT_TEXT,
  MAX_RESTART_MARKS,
  MAX_WORKSPACES,
  type Incident,
  type IncidentRecord,
  type WorkspaceEntry,
} from "../../src/turns/incidents.ts";
import { parseRunListQuery } from "../../src/runs/run-list.ts";
import { SqliteSnapshotStore, type SnapshotStore } from "../../src/runs/snapshot-store.ts";
import { workspace, type Continuity, type SandboxPort } from "../../src/authoring/workspace.ts";
import type { HarnessRestarts } from "../../src/turns/actor.ts";
import type { PodMemoryKill, WorkspaceReport } from "@jr2/agent-protocol/wire";
import { approveDef, mkStore, waitFor } from "../_fixtures.ts";
import { traceIdOf } from "../../src/turns/trace-id.ts";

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

/** The `jr2.incident` lines that `console.error` got. */
function incidentLines(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const m = mock.method(console, "error", (...args: unknown[]) => {
    const line = String(args[0]);
    if (line.startsWith("jr2.incident ")) lines.push(line);
  });
  return { lines, restore: () => m.mock.restore() };
}

type Blob = { incidents?: IncidentRecord; workspaces?: WorkspaceEntry[]; [k: string]: unknown };
const blobOf = async (store: SnapshotStore, runId: string): Promise<Blob> =>
  ((await store.load(runId))?.snapshot ?? {}) as Blob;

const AT = "2026-12-14T10:00:00.000Z";

/** One Incident of each kind, with its facts. */
const ONE_OF_EACH: Incident[] = [
  {
    kind: "memory-kill",
    at: AT,
    workspace: "ws-1",
    agent: "coder",
    peak: "1.2Gi",
    limit: "1.5Gi",
    top: [{ name: "node", bytes: 1_288_490_188 }],
  },
  { kind: "kernel-kill", at: AT, workspace: "ws-1", processes: 2, cause: "sandbox" },
  { kind: "sandbox-lost", at: AT, workspace: "ws-1", reason: "Evicted", message: "the node was low on memory" },
  { kind: "sandbox-replaced", at: AT, workspace: "ws-1", message: "its first pod did not start" },
  { kind: "harness-restart", at: AT, workspace: "ws-1", reason: "Error", exitCode: 1 },
  { kind: "runaway", at: AT, agent: "coder", reroll: true, message: "too many turns" },
  { kind: "provider-error", at: AT, agent: "coder", limit: true, message: "429 rate limited" },
  { kind: "orchestrator-restart", at: AT },
];

test("each kind is kept once, saved at the write, and prints one line through the real print path (ADR-0087)", async (t) => {
  const out = incidentLines();
  t.after(out.restore);
  const store = await mkStore();
  const host = new RunHost({ store });
  const held = heldDef();
  host.register(held.def);
  const { runId } = await host.start("held");
  await waitFor(() => held.binding() !== undefined);

  assert.deepEqual(
    ONE_OF_EACH.map((i) => i.kind),
    [...INCIDENT_KINDS],
  );
  for (const [n, incident] of ONE_OF_EACH.entries()) held.binding().incident!(`k${n}`, incident);
  // A second witness of each adds nothing, and prints nothing.
  for (const [n, incident] of ONE_OF_EACH.entries()) held.binding().incident!(`k${n}`, incident);

  assert.equal(out.lines.length, INCIDENT_KINDS.length, out.lines.join("\n"));
  for (const [n, kind] of INCIDENT_KINDS.entries()) {
    assert.ok(
      out.lines[n]!.startsWith(
        `jr2.incident level=warn kind=${kind} run=${runId} trace_id=${traceIdOf(runId)} workflow=held at=${AT}`,
      ),
      out.lines[n]!,
    );
  }
  assert.match(out.lines[0]!, / workspace=ws-1 agent=coder peak=1\.2Gi limit=1\.5Gi top1=node:1288490188$/);
  assert.match(out.lines[5]!, / reroll=1 msg="too many turns"$/);

  // Saved at the write: the row holds each, with its key.
  const saved = await blobOf(store, runId);
  assert.deepEqual(
    saved.incidents?.kept.map((i) => i.key),
    ONE_OF_EACH.map((_, n) => `k${n}`),
  );
  // The status shows them without their keys.
  const status = host.status(runId)!;
  assert.deepEqual(status.incidents, ONE_OF_EACH);
  assert.equal(status.incidentsDropped, undefined);
  held.finish();
  await waitFor(() => host.status(runId) === undefined);
  assert.deepEqual((await host.read(runId))?.incidents, ONE_OF_EACH, "an ended run reads them off its row");
});

test("GET /runs counts a run's Incidents, live and ended, with the dropped ones (ADR-0009, ADR-0087)", async () => {
  const store = await mkStore();
  const host = new RunHost({ store });
  const held = heldDef();
  host.register(held.def);
  const listed = async () => {
    const query = parseRunListQuery({ status: "all" }, Date.now());
    assert.ok(!("error" in query));
    return (await host.history(query, "all")).runs.map((r) => r.incidents);
  };
  const { runId } = await host.start("held");
  await waitFor(() => held.binding() !== undefined);
  assert.deepEqual(await listed(), [undefined], "a run with none says none");
  for (let n = 0; n <= MAX_INCIDENTS; n++) held.binding().incident!(`k${n}`, { kind: "orchestrator-restart", at: AT });
  assert.deepEqual(await listed(), [MAX_INCIDENTS + 1]);
  held.finish();
  await waitFor(() => host.status(runId) === undefined);
  assert.deepEqual(await listed(), [MAX_INCIDENTS + 1]);
});

test("observe() carries no Incident and no figure: they are behind the token (ADR-0014, ADR-0087)", () => {
  const status = {
    runId: "r",
    workflow: "w",
    instanceId: "i",
    startedAt: AT,
    status: "active",
    value: "x",
    context: {},
    children: [],
    waiting: [],
    held: [],
    incidents: ONE_OF_EACH,
    incidentsDropped: { "memory-kill": 3 },
    workspaces: [{ workspace: "ws-1", at: AT, peakBytes: 1 }],
  } as RunStatus;
  const seen = observe(status) as Record<string, unknown>;
  for (const field of ["incidents", "incidentsDropped", "workspaces"]) assert.equal(field in seen, false, field);
});

test("a Settlement's report folds into its Sandbox's figures, saved at the write (ADR-0087)", async () => {
  const store = await mkStore();
  const host = new RunHost({ store });
  const held = heldDef();
  host.register(held.def);
  const { runId } = await host.start("held");
  await waitFor(() => held.binding() !== undefined);
  const where = { workspace: "ws-1", sandboxUid: "uid-1" };
  const report = (at: string, peak: number, egress: number): WorkspaceReport => ({
    at,
    memory: { peakBytes: peak, containerLimitBytes: 2048 },
    refusals: { boot: "b1", egress, dns: 1, dialGuard: 0 },
  });
  held.binding().settled!(where, report("2026-12-14T10:00:01.000Z", 900, 2));
  held.binding().settled!(where, report("2026-12-14T10:00:02.000Z", 700, 5));
  const figures = {
    workspace: "ws-1",
    sandboxUid: "uid-1",
    at: "2026-12-14T10:00:02.000Z",
    peakBytes: 900,
    containerLimitBytes: 2048,
    egressRefusals: 5,
    dnsRefusals: 1,
    dialGuardRefusals: 0,
  };
  assert.deepEqual(host.status(runId)?.workspaces, [figures]);
  const saved = await blobOf(store, runId);
  assert.deepEqual(saved.workspaces?.[0]?.boots, [{ boot: "b1", egress: 5, dns: 1, dialGuard: 0 }]);
  held.finish();
  await waitFor(() => host.status(runId) === undefined);
  assert.deepEqual((await host.read(runId))?.workspaces, [figures]);
});

test("a restore adds nothing that the run has, and adds one orchestrator-restart for each boot (ADR-0087)", async (t) => {
  const out = incidentLines();
  t.after(out.restore);
  const store = await mkStore();
  const heldA = heldDef();
  const hostA = new RunHost({ store });
  hostA.register(heldA.def);
  const { runId } = await hostA.start("held");
  await waitFor(() => heldA.binding() !== undefined);
  heldA.binding().incident!("guard:uid-1:k1", ONE_OF_EACH[0]!);
  heldA.binding().settled!({ workspace: "ws-1", sandboxUid: "uid-1" }, { at: AT, memory: { peakBytes: 10 } });
  await hostA.stop(runId);
  assert.equal(out.lines.length, 1);

  const heldB = heldDef();
  const hostB = new RunHost({ store });
  hostB.register(heldB.def);
  assert.deepEqual((await hostB.restore()).reattached, [runId]);
  await waitFor(() => heldB.binding() !== undefined);
  // The same kill, witnessed again after the restore (a replay of the pod's list): nothing.
  heldB.binding().incident!("guard:uid-1:k1", ONE_OF_EACH[0]!);
  const status = hostB.status(runId)!;
  assert.deepEqual(
    status.incidents?.map((i) => i.kind),
    ["memory-kill", "orchestrator-restart"],
  );
  assert.deepEqual(status.workspaces, [{ workspace: "ws-1", sandboxUid: "uid-1", at: AT, peakBytes: 10 }]);
  assert.equal(out.lines.length, 2, out.lines.join("\n"));
  assert.match(
    out.lines[1]!,
    new RegExp(
      `^jr2\\.incident level=warn kind=orchestrator-restart run=${runId} trace_id=${traceIdOf(runId)} workflow=held at=\\S+$`,
    ),
  );

  // A second restore of the run by the same Orchestrator is the same boot: nothing more.
  await hostB.stop(runId);
  const heldC = heldDef();
  hostB.register(heldC.def);
  assert.deepEqual((await hostB.restore()).reattached, [runId]);
  await waitFor(() => heldC.binding() !== undefined);
  assert.deepEqual(
    hostB.status(runId)?.incidents?.map((i) => i.kind),
    ["memory-kill", "orchestrator-restart"],
  );
  assert.equal(out.lines.length, 2);
  // It is saved: the next save carries it.
  heldC.finish();
  await waitFor(() => hostB.status(runId) === undefined);
  assert.deepEqual(
    (await blobOf(store, runId)).incidents?.kept.map((i) => i.kind),
    ["memory-kill", "orchestrator-restart"],
  );
});

test("a run that a restore marks lost gets its sandbox-lost Incident in the same write (ADR-0087, R2)", async (t) => {
  const out = incidentLines();
  t.after(out.restore);
  const store = await mkStore();
  const heldA = heldDef();
  const hostA = new RunHost({ store });
  hostA.register(heldA.def);
  const { runId } = await hostA.start("held");
  await waitFor(() => heldA.binding() !== undefined);
  await hostA.stop(runId);

  const hostB = new RunHost({ store, reconcile: () => false });
  hostB.register(heldDef().def);
  assert.deepEqual((await hostB.restore()).lost, [runId]);
  const row = await store.load(runId);
  assert.equal(row?.status, "lost");
  assert.equal(row?.reason, "reconcile: live world absent");
  const kept = (row?.snapshot as Blob).incidents?.kept ?? [];
  assert.deepEqual(
    kept.map((i) => ({ key: i.key, kind: i.kind, reason: (i as { reason?: string }).reason })),
    [{ key: "lost:gone-at-restore", kind: "sandbox-lost", reason: "gone-at-restore" }],
  );
  assert.equal(out.lines.length, 1);
  assert.match(
    out.lines[0]!,
    new RegExp(
      `^jr2\\.incident level=warn kind=sandbox-lost run=${runId} trace_id=${traceIdOf(runId)} workflow=held at=\\S+ reason=gone-at-restore msg="reconcile: live world absent"$`,
    ),
  );
  const read = await hostB.read(runId);
  assert.equal(read?.status, "lost");
  assert.deepEqual(
    read?.incidents?.map((i) => i.kind),
    ["sandbox-lost"],
  );
});

test("an old blob, with no record, reads as empty and restores with only the restart (ADR-0087)", async () => {
  const store = await mkStore();
  const heldA = heldDef();
  const hostA = new RunHost({ store });
  hostA.register(heldA.def);
  const { runId } = await hostA.start("held");
  await waitFor(() => heldA.binding() !== undefined);
  await hostA.stop(runId);
  const old = await blobOf(store, runId);
  assert.equal("incidents" in old || "workspaces" in old, false, "a run with none saves none");
  await store.save(runId, old, "done");
  const read = (await hostA.read(runId)) as Record<string, unknown>;
  for (const field of ["incidents", "incidentsDropped", "workspaces"]) assert.equal(field in read, false, field);

  await store.save(runId, old, "live");
  const heldB = heldDef();
  const hostB = new RunHost({ store });
  hostB.register(heldB.def);
  assert.deepEqual((await hostB.restore()).reattached, [runId]);
  const status = hostB.status(runId)!;
  assert.deepEqual(
    status.incidents?.map((i) => i.kind),
    ["orchestrator-restart"],
  );
  assert.equal(status.workspaces, undefined);
  await hostB.stop(runId);
});

test("store.amend: one read-modify-write of the blob that keeps the row's status, reason and times", async () => {
  const store = new SqliteSnapshotStore(":memory:");
  await store.init();
  await store.save("r1", { workflow: "w", startedAt: AT, n: 1 }, "done");
  const before = (await store.ended({ limit: 10 }))[0]!;
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(await store.amend("r1", (b) => ({ ...(b as object), n: 2 })), true);
  assert.deepEqual((await store.load("r1"))?.snapshot, { workflow: "w", startedAt: AT, n: 2 });
  const after = (await store.ended({ limit: 10 }))[0]!;
  assert.deepEqual(after, before, "the listing, its end time included, does not move");
  assert.equal(await store.amend("r1", () => undefined), false, "undefined writes nothing");
  assert.equal(await store.amend("nope", () => ({})), false, "no row");
  await store.markLost("bare", "no row before");
  assert.equal(await store.amend("bare", () => ({})), false, "no blob");
  // A throw in `fn` writes nothing, and leaves the store usable.
  await assert.rejects(
    store.amend("r1", () => {
      throw new Error("no");
    }),
  );
  await store.save("r1", { workflow: "w", startedAt: AT, n: 3 }, "done");
  assert.equal(((await store.load("r1"))?.snapshot as { n: number }).n, 3);
});

/** A Sandbox port for one Workspace, with the read before a delete. `calls` names each read and
 * delete in order. */
function finalPort(answer: () => Promise<FinalRead>, seen?: HarnessRestarts & { sandboxUid?: string }) {
  const calls: string[] = [];
  const port = {
    leaseIntervalMs: 60_000,
    async place() {},
    async provision() {
      return { endpoint: "http://sandbox.test" };
    },
    async attach(req: { repos: Array<{ slot: string }> }) {
      return { repos: Object.fromEntries(req.repos.map((r) => [r.slot, `/work/${r.slot}`])) };
    },
    async renew() {},
    async releaseHold() {},
    continuity(_name: string, listener: (seen: Continuity) => void) {
      queueMicrotask(() => listener({ present: true }));
      return () => {};
    },
    harnessRestarts(_name: string, listener: (s: HarnessRestarts) => void) {
      if (seen) queueMicrotask(() => listener(seen));
      return () => {};
    },
    async memoryFault() {
      return undefined;
    },
    async finalRead(name: string, opts: { signal: AbortSignal }) {
      calls.push(`final:${name}`);
      assert.ok(opts.signal instanceof AbortSignal);
      return answer();
    },
    async destroy(name: string) {
      calls.push(`destroy:${name}`);
    },
  };
  return { port: port as unknown as SandboxPort, calls };
}

const gateBody = jr2Setup({ events: [approveDef] }).createMachine({
  id: "body",
  on: { "workspace.lost": ".done" },
  initial: "working",
  states: {
    working: { invoke: { src: "gate", input: { gate: "hold", accepts: ["approve"] } }, on: { approve: "done" } },
    done: { type: "final" },
  },
});

const KILL: PodMemoryKill = {
  id: "k1",
  at: "2026-12-14T10:00:05.000Z",
  peak: "1.4Gi",
  limit: "1.5Gi",
  top: [{ name: "node", bytes: 1_400_000_000 }],
  told: [{ agent: "coder", instanceId: "i/coder" }],
};

test("final after a cancel: the read comes before the delete, and lands in the ended run's record (ADR-0087)", async (t) => {
  const out = incidentLines();
  t.after(out.restore);
  const store = await mkStore();
  const { port, calls } = finalPort(
    async () => ({
      report: {
        at: "2026-12-14T10:00:06.000Z",
        memory: { peakBytes: 1_500_000_000, containerLimitBytes: 1_610_612_736 },
      },
      kills: [KILL],
      sandboxUid: "uid-9",
    }),
    {
      restartCount: 0,
      sandboxUid: "uid-9",
      sandboxLastTerminated: { reason: "OOMKilled", exitCode: 137, finishedAt: AT },
    },
  );
  const host = new RunHost({ store, sandbox: port });
  host.register({
    name: "ws",
    machine: workspace(gateBody, { repos: { app: { url: "https://example.test/app.git", ref: "main" } } }),
    provide: () => ({}),
  });
  const { runId } = await host.start("ws");
  await waitFor(() => host.gates(runId).length === 1);
  await host.cancel(runId);

  const name = calls[0]!.slice("final:".length);
  assert.deepEqual(calls, [`final:${name}`, `destroy:${name}`], "read, then delete");
  const read = (await host.read(runId))!;
  assert.equal(read.status, "cancelled");
  assert.deepEqual(read.workspaces, [
    {
      workspace: name,
      sandboxUid: "uid-9",
      at: "2026-12-14T10:00:06.000Z",
      peakBytes: 1_500_000_000,
      containerLimitBytes: 1_610_612_736,
      final: true,
    },
  ]);
  // The Workspace's watch recorded the container's end while the run lived; the final read finds
  // the same end, which adds nothing, and the kill, which it adds.
  assert.deepEqual(read.incidents, [
    { kind: "kernel-kill", at: AT, workspace: name, cause: "limit", reason: "OOMKilled", exitCode: 137 },
    { kind: "memory-kill", at: KILL.at, workspace: name, agent: "coder", peak: "1.4Gi", limit: "1.5Gi", top: KILL.top },
  ]);
  const kept = (await blobOf(store, runId)).incidents?.kept.map((i) => i.key);
  assert.deepEqual(kept, [`kernel:uid-9:${AT}`, "guard:uid-9:k1"]);
  assert.equal(out.lines.length, 2);
  assert.match(out.lines[1]!, /^jr2\.incident level=warn kind=memory-kill .* top1=node:1400000000$/);

  // The same read again (a restore redoes the delete) adds no Incident and prints nothing.
  await host.readFinal(runId, name);
  assert.equal((await host.read(runId))?.incidents?.length, 2);
  assert.equal(out.lines.length, 2);
});

test("final after an end: a run that ended gets the figures with store.amend; a live run in its record (ADR-0087)", async () => {
  const store = await mkStore();
  let report: WorkspaceReport = { at: AT, memory: { peakBytes: 5 } };
  const { port } = finalPort(async () => ({ report, sandboxUid: "uid-2" }));
  const host = new RunHost({ store, sandbox: port });
  const held = heldDef();
  host.register(held.def);
  const { runId } = await host.start("held");
  await waitFor(() => held.binding() !== undefined);

  // Live: through the binding, into the run, saved at the write.
  await held.binding().final!("ws-a");
  assert.deepEqual(host.status(runId)?.workspaces, [
    { workspace: "ws-a", sandboxUid: "uid-2", at: AT, peakBytes: 5, final: true },
  ]);
  assert.equal((await blobOf(store, runId)).workspaces?.length, 1);

  held.finish();
  await waitFor(() => host.status(runId) === undefined);
  const ended = (await store.load(runId))!;
  report = { at: "2026-12-14T10:00:09.000Z", memory: { peakBytes: 9 } };
  await host.readFinal(runId, "ws-b");
  const row = (await store.load(runId))!;
  assert.equal(row.status, "done", "the amend does not move the status");
  const read = (await host.read(runId))!;
  assert.deepEqual(
    read.workspaces?.map((w) => [w.workspace, w.peakBytes, w.final]),
    [
      ["ws-a", 5, true],
      ["ws-b", 9, true],
    ],
  );
  // Everything else in the row is as the terminal save wrote it.
  const { workspaces: _a, ...rest } = row.snapshot as Blob;
  const { workspaces: _b, ...was } = ended.snapshot as Blob;
  assert.deepEqual(rest, was);
});

test("the final read is bounded: a read that never answers ends at FINAL_READ_MS, and the delete goes on (ADR-0087)", async () => {
  const store = await mkStore();
  let aborted = false;
  const { port } = finalPort(() => new Promise<FinalRead>(() => {}));
  const slow = port as unknown as { finalRead: (n: string, o: { signal: AbortSignal }) => Promise<FinalRead> };
  const inner = slow.finalRead;
  slow.finalRead = (n, o) => {
    o.signal.addEventListener("abort", () => (aborted = true));
    return inner(n, o);
  };
  const host = new RunHost({ store, sandbox: port });
  const t0 = Date.now();
  await host.readFinal("no-run", "ws-x");
  const took = Date.now() - t0;
  assert.ok(took >= FINAL_READ_MS - 50 && took < FINAL_READ_MS + 1000, `${took} ms`);
  assert.equal(aborted, true, "the read's signal aborts");
});

test("one save at the bounds, measured (ADR-0087)", async (t) => {
  const store = await mkStore();
  const host = new RunHost({ store });
  const held = heldDef();
  host.register(held.def);
  const { runId } = await host.start("held");
  await waitFor(() => held.binding() !== undefined);
  held.finish();
  await waitFor(() => host.status(runId) === undefined);
  const base = JSON.stringify((await store.load(runId))!.snapshot).length;

  // The record at every bound, made by the record's own functions: pod UIDs, and boots of 16 hex
  // digits as `proxy` makes them. `text` is the longest text that the record keeps; the worst case
  // is a text of control characters, each six bytes in JSON.
  const atBounds = (text: string) => {
    let incidents: IncidentRecord | undefined;
    const uid = "0b3c2f1e-5d6a-4b7c-8d9e-0f1a2b3c4d5e";
    for (let n = 0; n < MAX_INCIDENTS + MAX_DROPPED_KEYS; n++) {
      const incident: Incident = { kind: "sandbox-lost", at: AT, workspace: `ws-${n}`, reason: text, message: text };
      incidents = addIncident(incidents, `lost:${uid}-${String(n).padStart(4, "0")}`, incident).record;
    }
    // The highest restart of each of the most Custodian pods that the record keeps.
    const restarts = Object.fromEntries(
      Array.from({ length: MAX_RESTART_MARKS }, (_, c) => [`${uid.slice(0, -4)}${2000 + c}`, 2 ** 31]),
    );
    incidents = { ...incidents!, restarts };
    let workspaces: WorkspaceEntry[] | undefined;
    for (let w = 0; w < MAX_WORKSPACES; w++) {
      const where = { workspace: `ws-${"x".repeat(40)}-${w}`, sandboxUid: `${uid.slice(0, -4)}${1000 + w}` };
      for (let b = 0; b < MAX_BOOTS + MAX_FOLDED; b++) {
        const report: WorkspaceReport = {
          at: AT,
          memory: { peakBytes: 2 ** 40, containerLimitBytes: 2 ** 40 },
          refusals: {
            boot: (0xb000 + b).toString(16).padStart(16, "0"),
            egress: 2 ** 40,
            dns: 2 ** 40,
            dialGuard: 2 ** 40,
          },
        };
        workspaces = foldReport(workspaces, where, report);
      }
    }
    return { incidents: incidents!, workspaces: workspaces! };
  };
  const measure = async (text: string) => {
    const parts = atBounds(text);
    assert.equal(parts.incidents.kept.length, MAX_INCIDENTS);
    assert.equal(parts.incidents.keys?.length, MAX_DROPPED_KEYS);
    assert.equal(parts.workspaces.length, MAX_WORKSPACES);
    assert.equal(parts.workspaces[0]!.folded?.length, MAX_FOLDED);
    assert.ok(await store.amend(runId, (b) => ({ ...(b as object), ...parts })));
    const bytes = Buffer.byteLength(JSON.stringify((await store.load(runId))!.snapshot));
    const read = (await host.read(runId))!;
    assert.equal(read.incidents?.length, MAX_INCIDENTS);
    assert.deepEqual(read.incidentsDropped, { "sandbox-lost": MAX_DROPPED_KEYS });
    assert.equal(read.workspaces?.length, MAX_WORKSPACES);
    return bytes - base;
  };
  const plain = await measure("e".repeat(MAX_INCIDENT_TEXT));
  const worst = await measure("\u0001".repeat(MAX_INCIDENT_TEXT));
  t.diagnostic(`the record at its bounds: ${plain} bytes of plain text, ${worst} bytes at the worst escape`);
  assert.ok(plain < 512 * 1024, `${plain}`);
  assert.ok(worst < 1024 * 1024, `${worst}`);
});
