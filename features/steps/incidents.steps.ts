// Steps for the Incidents of a run (ADR-0087), as a person reads them after the fact: the record in
// `jr2 status <run>` (its JSON result on stdout, its `incident:` lines on stderr) and the
// `jr2.incident` lines on the orchestrator's stderr. The host-booted tier has no Sandbox, so its
// one Incident is the Orchestrator's restart under a run that is not ended.

import { Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { traceIdOf } from "@jr2/orchestrator/internal";
import type { E2EWorld } from "./world.ts";

type Incident = { kind: string; at: string; workspace?: string; agent?: string };
type Status = { runId: string; incidents?: Incident[]; incidentsDropped?: unknown; workspaces?: unknown };

/** `jr2 status <run>`: the JSON result and the lines of activity. */
async function statusOf(world: E2EWorld): Promise<{ status: Status; lines: string[] }> {
  assert.ok(world.runId, "a runId was carried from a prior step");
  const r = await world.runCli(["status", world.runId]);
  assert.equal(r.code, 0, `jr2 status failed: ${r.stderr}`);
  return { status: world.resultJson<Status>(), lines: r.stderr.split("\n") };
}

const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

Then("the run has no Incident", async function (this: E2EWorld): Promise<void> {
  const { status, lines } = await statusOf(this);
  assert.equal(status.incidents, undefined, `the record has no Incident: ${JSON.stringify(status.incidents)}`);
  assert.equal(status.incidentsDropped, undefined, "the record dropped no Incident");
  const shown = lines.filter((l) => l.startsWith("incident"));
  assert.deepEqual(shown, [], "jr2 status prints no incident line");
});

Then(
  "the run has {int} {string} Incident(s), and `jr2 status` prints it/them",
  async function (this: E2EWorld, n: number, kind: string): Promise<void> {
    const { status, lines } = await statusOf(this);
    const all = status.incidents ?? [];
    assert.equal(all.length, n, `the record: ${JSON.stringify(all)}`);
    for (const i of all) {
      assert.equal(i.kind, kind, `each Incident is a "${kind}": ${JSON.stringify(i)}`);
      assert.ok(!Number.isNaN(Date.parse(i.at)), `an Incident says when: ${JSON.stringify(i)}`);
    }
    // Each restart is one start of the Orchestrator, so the times are in order.
    const times = all.map((i) => Date.parse(i.at));
    assert.deepEqual(
      times,
      [...times].sort((a, b) => a - b),
      "oldest first",
    );
    // An orchestrator-restart has no facts: the line is its kind alone.
    const shown = lines.filter((l) => l.startsWith("incident"));
    assert.deepEqual(shown, Array<string>(n).fill(`incident: ${kind}`), `jr2 status:\n${lines.join("\n")}`);
  },
);

Then(
  "the orchestrator printed {int} {string} Incident line(s) for the run",
  function (this: E2EWorld, n: number, kind: string): void {
    assert.ok(this.runId, "a runId was carried from a prior step");
    const all = this.serverStderr.split("\n").filter((l) => l.startsWith("jr2.incident "));
    const line = new RegExp(
      `^jr2\\.incident level=warn kind=${escaped(kind)} run=${escaped(this.runId)} trace_id=${traceIdOf(this.runId)} workflow=\\S+ at=\\d{4}-\\d\\d-\\d\\dT\\S+$`,
    );
    const mine = all.filter((l) => l.includes(` run=${this.runId} `));
    assert.equal(mine.length, n, `the orchestrator's incident lines:\n${all.join("\n")}`);
    for (const l of mine) assert.match(l, line);
  },
);
