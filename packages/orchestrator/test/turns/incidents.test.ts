// The Incidents of a run and the figures of its Workspaces (ADR-0087): the keys, the bounds, the
// fold of the reports, the view, and the line of each kind.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addIncident,
  foldReport,
  incidentKey,
  incidentLine,
  INCIDENT_KINDS,
  MAX_BOOTS,
  MAX_DROPPED_KEYS,
  MAX_FOLDED,
  MAX_INCIDENT_TEXT,
  MAX_INCIDENTS,
  MAX_WORKSPACES,
  printIncident,
  restartIncidents,
  runView,
  type Incident,
  type IncidentRecord,
  type WorkspaceEntry,
} from "../../src/turns/incidents.ts";
import type { WorkspaceReport } from "@jr2/agent-protocol/wire";
import { traceIdOf } from "../../src/turns/trace-id.ts";

/** The id of the trace of the run `run-1`, as its `jr2.incident` line names it. */
const TRACE = traceIdOf("run-1");

const at = "2026-12-14T10:00:00.000Z";
const run = { runId: "run-1", workflow: "ticket" };
const runaway = (n: number): Incident => ({ kind: "runaway", at, reroll: false, message: `turn ${n}` });

/** The value as it comes back from the run's saved blob. */
const roundTrip = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

test("each key names its witness", () => {
  assert.equal(incidentKey.memoryKill("uid-s", "k1"), "guard:uid-s:k1");
  assert.equal(incidentKey.kernelKill("uid-s", at), `kernel:uid-s:${at}`);
  assert.equal(incidentKey.sandboxLost("uid-s"), "lost:uid-s");
  assert.equal(incidentKey.harnessRestart("uid-c", 2), "restart:uid-c:2");
  assert.equal(incidentKey.instanceRestart("boot-1"), "restart:instance:boot-1");
  assert.equal(incidentKey.runaway("sub-1"), "runaway:sub-1");
  assert.equal(incidentKey.providerError("sub-1"), "provider:sub-1");
  assert.equal(incidentKey.orchestratorRestart("o-1"), "restart:orchestrator:o-1");
});

test("a key is added once: a second witness, a replay or a restore adds nothing", () => {
  const first = addIncident(undefined, "runaway:s1", runaway(1));
  assert.equal(first.added, true);
  assert.deepEqual(first.record.kept, [{ ...runaway(1), key: "runaway:s1" }]);
  const again = addIncident(first.record, "runaway:s1", runaway(1));
  assert.equal(again.added, false);
  assert.equal(again.record, first.record);
  const restored = addIncident(roundTrip(first.record), "runaway:s1", runaway(1));
  assert.equal(restored.added, false);
});

test("a later witness fills a fact that the kept Incident lacks, and changes none that it has; no line is new", () => {
  const stream: Incident = { kind: "memory-kill", at, workspace: "ws", peak: "1.4Gi", limit: "1.5Gi" };
  const first = addIncident(undefined, "guard:u:k-1", stream);
  const list: Incident = {
    kind: "memory-kill",
    at: "2026-12-15T00:00:00.000Z",
    workspace: "ws",
    agent: "coder",
    peak: "9Gi",
    limit: "9Gi",
  };
  const filled = addIncident(first.record, "guard:u:k-1", list);
  assert.equal(filled.added, false);
  assert.equal(filled.filled, true);
  assert.deepEqual(filled.record.kept, [{ ...stream, agent: "coder", key: "guard:u:k-1" }]);
  assert.deepEqual(first.record.kept, [{ ...stream, key: "guard:u:k-1" }], "the input is not changed");
  const again = addIncident(filled.record, "guard:u:k-1", list);
  assert.equal(again.filled, false);
  assert.equal(again.record, filled.record);
});

test("a Custodian's restarts told again from 1 add nothing, also after more Incidents than the bounds pushed their keys out", () => {
  let record: IncidentRecord | undefined;
  const watch = (count: number) => {
    const added: string[] = [];
    for (const { key, incident } of restartIncidents("cu", { restartCount: count }, at, "ws")) {
      const r = addIncident(record, key, incident);
      record = r.record;
      if (r.added) added.push(key);
    }
    return added;
  };
  assert.deepEqual(watch(3), ["restart:cu:1", "restart:cu:2", "restart:cu:3"]);
  // More than the kept and the dropped keys hold: the keys of the three restarts are forgotten.
  for (let n = 0; n < MAX_INCIDENTS + MAX_DROPPED_KEYS + 10; n++) {
    record = addIncident(record, `runaway:${n}`, runaway(n)).record;
  }
  assert.ok(!record!.keys!.includes("restart:cu:1"), "the key is gone");
  // A new subscription of the watch (a restore, a state change) tells the count again.
  assert.deepEqual(watch(3), [], "nothing again");
  assert.deepEqual(watch(4), ["restart:cu:4"], "a new restart is new");
  // Another Custodian pod counts from 1 again.
  const other = restartIncidents("cv", { restartCount: 1 }, at, "ws")[0]!;
  assert.equal(addIncident(record, other.key, other.incident).added, true);
});

test("an input record is not changed", () => {
  const record: IncidentRecord = { kept: [] };
  addIncident(record, "a", runaway(1));
  assert.deepEqual(record, { kept: [] });
});

test("past 50 Incidents the newest are kept, the dropped are counted by kind, and their keys stay", () => {
  let record: IncidentRecord | undefined;
  for (let n = 0; n < MAX_INCIDENTS; n++) record = addIncident(record, `runaway:${n}`, runaway(n)).record;
  record = addIncident(record, "lost:u", { kind: "sandbox-lost", at, reason: "deleted" }).record;
  assert.equal(record.kept.length, MAX_INCIDENTS);
  assert.equal(record.kept[0]!.key, "runaway:1");
  assert.equal(record.kept.at(-1)!.key, "lost:u");
  assert.deepEqual(record.dropped, { runaway: 1 });
  assert.deepEqual(record.keys, ["runaway:0"]);
  assert.equal(addIncident(roundTrip(record), "runaway:0", runaway(0)).added, false, "a dropped key adds nothing");
});

test("the keys of dropped Incidents are bounded at 200, the newest kept", () => {
  let record: IncidentRecord | undefined;
  const total = MAX_INCIDENTS + MAX_DROPPED_KEYS + 10;
  for (let n = 0; n < total; n++) record = addIncident(record, `runaway:${n}`, runaway(n)).record;
  assert.equal(record!.keys!.length, MAX_DROPPED_KEYS);
  assert.equal(record!.keys![0], "runaway:10");
  assert.deepEqual(record!.dropped, { runaway: MAX_DROPPED_KEYS + 10 });
});

test("a text fact is kept to 1024 bytes, at a code point", () => {
  const long = "é".repeat(MAX_INCIDENT_TEXT);
  const { record } = addIncident(undefined, "provider:s", { kind: "provider-error", at, limit: true, message: long });
  const kept = record.kept[0] as Incident & { message: string };
  assert.equal(Buffer.byteLength(kept.message), MAX_INCIDENT_TEXT);
  assert.ok(long.startsWith(kept.message));
  const lost = addIncident(undefined, "lost:u", { kind: "sandbox-lost", at, reason: "x".repeat(2000) }).record;
  assert.equal((lost.kept[0] as { reason: string }).reason.length, MAX_INCIDENT_TEXT);
});

const report = (r: Partial<WorkspaceReport> & { boot?: string; egress?: number }): WorkspaceReport => ({
  at: r.at ?? at,
  ...(r.memory ? { memory: r.memory } : {}),
  ...(r.boot ? { refusals: { boot: r.boot, egress: r.egress ?? 0, dns: 0, dialGuard: 0 } } : {}),
});
const ws = { workspace: "main", sandboxUid: "uid-1" };

test("the peak is the largest reported, and the last limit is kept", () => {
  let list = foldReport(undefined, ws, report({ memory: { peakBytes: 500, containerLimitBytes: 1000 } }));
  list = foldReport(list, ws, report({ memory: { peakBytes: 300 } }));
  list = foldReport(list, ws, report({}));
  assert.deepEqual(list, [{ workspace: "main", sandboxUid: "uid-1", at, peakBytes: 500, containerLimitBytes: 1000 }]);
});

test("a count is the largest of each boot and the sum over the boots", () => {
  let list = foldReport(undefined, ws, { at, refusals: { boot: "a", egress: 2, dns: 1, dialGuard: 0 } });
  list = foldReport(list, ws, { at, refusals: { boot: "a", egress: 5, dns: 1, dialGuard: 1 } });
  list = foldReport(list, ws, { at, refusals: { boot: "a", egress: 3, dns: 0, dialGuard: 0 } });
  list = foldReport(list, ws, { at, refusals: { boot: "b", egress: 1, dns: 2, dialGuard: 0 } });
  const [e] = list;
  assert.equal(e!.egressRefusals, 6);
  assert.equal(e!.dnsRefusals, 3);
  assert.equal(e!.dialGuardRefusals, 1);
});

test("past 8 boots the oldest folds into the next, and a report of a folded boot is not counted", () => {
  let list: WorkspaceEntry[] | undefined;
  for (let n = 0; n <= MAX_BOOTS; n++) list = foldReport(list, ws, report({ boot: `b${n}`, egress: 1 }));
  const [e] = list!;
  assert.equal(e!.boots!.length, MAX_BOOTS);
  assert.deepEqual(e!.folded, ["b0"]);
  assert.deepEqual(e!.boots![0], { boot: "b1", egress: 2, dns: 0, dialGuard: 0 });
  assert.equal(e!.egressRefusals, MAX_BOOTS + 1);
  const late = foldReport(roundTrip(list), ws, report({ boot: "b0", egress: 50 }));
  assert.equal(late[0]!.egressRefusals, MAX_BOOTS + 1, "a folded boot is not counted twice");
});

test("a new boot that would fold one past 64 is not counted", () => {
  let list: WorkspaceEntry[] | undefined;
  const total = MAX_BOOTS + MAX_FOLDED;
  for (let n = 0; n < total; n++) list = foldReport(list, ws, report({ boot: `b${n}`, egress: 1 }));
  assert.equal(list![0]!.folded!.length, MAX_FOLDED);
  assert.equal(list![0]!.egressRefusals, total);
  const past = foldReport(list, ws, report({ boot: "new", egress: 1 }));
  assert.equal(past[0]!.egressRefusals, total);
  const known = foldReport(list, ws, report({ boot: `b${total - 1}`, egress: 3 }));
  assert.equal(known[0]!.egressRefusals, total + 2, "a kept boot still counts");
});

test("each Sandbox has its own entry, and past 50 the newest are kept", () => {
  let list = foldReport(undefined, ws, report({ memory: { peakBytes: 1 } }));
  list = foldReport(list, { workspace: "main", sandboxUid: "uid-2" }, report({ memory: { peakBytes: 2 } }));
  assert.equal(list.length, 2, "a Workspace made again under its name");
  for (let n = 0; n < MAX_WORKSPACES; n++) list = foldReport(list, { workspace: `w${n}` }, report({}));
  assert.equal(list.length, MAX_WORKSPACES);
  assert.equal(list[0]!.workspace, "w0");
  assert.equal(list.at(-1)!.workspace, `w${MAX_WORKSPACES - 1}`);
});

test("final marks the figures of the read before the delete", () => {
  let list = foldReport(undefined, ws, report({ memory: { peakBytes: 1 } }));
  assert.equal(list[0]!.final, undefined);
  list = foldReport(list, ws, report({ memory: { peakBytes: 2 } }), { final: true });
  assert.equal(list[0]!.final, true);
});

test("the view has no keys and no boots, and no field for what the run has none of", () => {
  assert.deepEqual(runView(undefined, undefined), {});
  assert.deepEqual(runView({ kept: [] }, []), {});
  const { record } = addIncident(undefined, "runaway:s", runaway(1));
  const list = foldReport(undefined, ws, report({ boot: "a", egress: 2 }));
  const view = runView(roundTrip(record), roundTrip(list));
  assert.deepEqual(view, {
    incidents: [runaway(1)],
    workspaces: [
      { workspace: "main", sandboxUid: "uid-1", at, egressRefusals: 2, dnsRefusals: 0, dialGuardRefusals: 0 },
    ],
  });
  const dropped = runView({ kept: [], dropped: { runaway: 3 } }, undefined);
  assert.deepEqual(dropped, { incidentsDropped: { runaway: 3 } });
});

test("the line of each kind", () => {
  const where = { at, workspace: "main", agent: "coder" };
  const lines: [Incident, string][] = [
    [
      {
        kind: "memory-kill",
        ...where,
        peak: "1.9Gi",
        limit: "2Gi",
        top: [
          { name: "node", bytes: 1288490188 },
          { name: "my proc", bytes: 1024 },
        ],
      },
      `jr2.incident level=warn kind=memory-kill run=run-1 trace_id=${TRACE} workflow=ticket at=${at} workspace=main agent=coder peak=1.9Gi limit=2Gi top1=node:1288490188 top2="my proc:1024"`,
    ],
    [
      { kind: "kernel-kill", at, workspace: "main", processes: 3, cause: "sandbox" },
      `jr2.incident level=warn kind=kernel-kill run=run-1 trace_id=${TRACE} workflow=ticket at=${at} workspace=main processes=3 cause=sandbox`,
    ],
    [
      { kind: "kernel-kill", at, workspace: "main", reason: "Error", exitCode: 137 },
      `jr2.incident level=warn kind=kernel-kill run=run-1 trace_id=${TRACE} workflow=ticket at=${at} workspace=main reason=Error exit=137`,
    ],
    [
      { kind: "sandbox-lost", at, workspace: "main", reason: "gone-at-restore", message: "pod not found" },
      `jr2.incident level=warn kind=sandbox-lost run=run-1 trace_id=${TRACE} workflow=ticket at=${at} workspace=main reason=gone-at-restore msg="pod not found"`,
    ],
    [
      { kind: "sandbox-replaced", at, workspace: "main", message: "its first pod did not start" },
      `jr2.incident level=warn kind=sandbox-replaced run=run-1 trace_id=${TRACE} workflow=ticket at=${at} workspace=main msg="its first pod did not start"`,
    ],
    [
      { kind: "harness-restart", at, workspace: "main", reason: "OOMKilled", exitCode: 137 },
      `jr2.incident level=warn kind=harness-restart run=run-1 trace_id=${TRACE} workflow=ticket at=${at} workspace=main reason=OOMKilled exit=137`,
    ],
    [
      { kind: "harness-restart", at, agent: "planner", harness: "instance" },
      `jr2.incident level=warn kind=harness-restart run=run-1 trace_id=${TRACE} workflow=ticket at=${at} agent=planner harness=instance`,
    ],
    [
      { kind: "runaway", at, agent: "coder", reroll: true, message: "no pick" },
      `jr2.incident level=warn kind=runaway run=run-1 trace_id=${TRACE} workflow=ticket at=${at} agent=coder reroll=1 msg="no pick"`,
    ],
    [
      { kind: "provider-error", at, agent: "coder", limit: false },
      `jr2.incident level=warn kind=provider-error run=run-1 trace_id=${TRACE} workflow=ticket at=${at} agent=coder limit=0`,
    ],
    [
      { kind: "orchestrator-restart", at },
      `jr2.incident level=warn kind=orchestrator-restart run=run-1 trace_id=${TRACE} workflow=ticket at=${at}`,
    ],
  ];
  assert.deepEqual(new Set(lines.map(([i]) => i.kind)), new Set(INCIDENT_KINDS), "each kind has a line");
  for (const [incident, line] of lines) assert.equal(incidentLine(incident, run), line);
});

test("a name from a Sandbox cannot add a pair or a line, and a long message is cut", () => {
  const line = incidentLine(
    {
      kind: "memory-kill",
      at,
      top: [{ name: 'x" kind=fake\nnext', bytes: 1 }],
    },
    run,
  );
  assert.equal(
    line,
    `jr2.incident level=warn kind=memory-kill run=run-1 trace_id=${TRACE} workflow=ticket at=${at} top1="x\\" kind=fake\\nnext:1"`,
  );
  const cut = incidentLine({ kind: "provider-error", at, limit: true, message: "m".repeat(400) }, run);
  assert.match(cut, / limit=1 cut=msg msg=m{300}$/);
});

test("printIncident writes the line once", () => {
  const printed: string[] = [];
  printIncident({ kind: "orchestrator-restart", at }, run, (l) => printed.push(l));
  assert.deepEqual(printed, [
    `jr2.incident level=warn kind=orchestrator-restart run=run-1 trace_id=${TRACE} workflow=ticket at=${at}`,
  ]);
});
