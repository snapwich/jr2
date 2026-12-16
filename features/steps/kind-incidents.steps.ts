// The Incidents and the figures of a run with a Sandbox (ADR-0087), as a person reads them after the fact: the run's
// record in `GET /runs/:id` (the Instance token has `read`), the `incident:` and `workspace` lines of `jr2 status
// <run>`, and the `jr2.incident` line in the Orchestrator's log. The hog and the guard's kill are the steps of the
// memory guard Rule (`kind-kernel.steps.ts`).

import { Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { RunStatus } from "@jr2/cli";
import { traceIdOf } from "@jr2/orchestrator/internal";
import { kubectl, sandboxPodOf } from "./kind.steps.ts";
import type { E2EWorld } from "./world.ts";

type Incident = NonNullable<RunStatus["incidents"]>[number];
type MemoryKill = Extract<Incident, { kind: "memory-kill" }>;
type Figures = NonNullable<RunStatus["workspaces"]>[number];

/** What a step learns of the run's Sandbox while it lives: its name (the pod's name, ADR-0001) and its pod's UID. The
 * pod is gone after the Workspace ends, so the figures' step reads these. */
const sandboxOf = new WeakMap<E2EWorld, { name: string; uid: string }>();

/** The container's limit of the `hogged` workflow: its Size, 2Gi, with no other seat. */
const HOGGED_LIMIT_BYTES = 2 * 2 ** 30;

/** How long the record may take to show what a witness saw: the stream gives a guard kill at once, and the pod list
 * at the next admission or step boundary. */
const RECORD_MS = 60_000;
/** How long the figures may take to become final after the run ends: the read before the delete is bounded at 2 s
 * (`FINAL_READ_MS`), and the delete comes after the run's end. */
const FINAL_MS = 120_000;

const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function record(world: E2EWorld): Promise<RunStatus> {
  assert.ok(world.runId, "a runId was carried from a prior step");
  const s = await world.readRun(world.runId);
  assert.ok(s, `the Orchestrator knows run ${world.runId}`);
  return s;
}

/** `jr2 status <run>`'s lines of activity (stderr). */
async function statusLines(world: E2EWorld): Promise<string[]> {
  assert.ok(world.runId, "a runId was carried from a prior step");
  const r = await world.runCli(["status", world.runId]);
  assert.equal(r.code, 0, `jr2 status failed: ${r.stderr}`);
  return r.stderr.split("\n");
}

const memoryKills = (s: RunStatus): MemoryKill[] =>
  (s.incidents ?? []).filter((i): i is MemoryKill => i.kind === "memory-kill");

Then(
  "the run's record keeps one memory-kill Incident, of the {string}, whose largest process is the hog's {string}",
  { timeout: RECORD_MS + 60_000 },
  async function (this: E2EWorld, agent: string, process: string): Promise<void> {
    const name = await sandboxPodOf(this);
    const uid = (await kubectl(this, ["get", "pod", name, "-o", "jsonpath={.metadata.uid}"])).trim();
    assert.ok(uid, `the Sandbox pod ${name} has a UID`);
    sandboxOf.set(this, { name, uid });
    let last: RunStatus | undefined;
    for (const deadline = Date.now() + RECORD_MS; Date.now() < deadline; await sleep(1000)) {
      last = await record(this);
      // The kill on the stream names no Agent; the pod's list, at the next admission or the read
      // before the delete, adds the Agent that its `told` names.
      if (memoryKills(last).some((k) => k.agent !== undefined)) break;
    }
    // Past the time in which a second witness of the same kill (the pod list at a step boundary) can come: it adds
    // nothing, because the key is the same.
    await sleep(5_000);
    last = await record(this);
    const kills = memoryKills(last);
    console.log(`incidents: ${JSON.stringify(last.incidents)}`);
    assert.equal(kills.length, 1, `the guard's one kill is one Incident: ${JSON.stringify(last.incidents)}`);
    const kill = kills[0]!;
    assert.equal(kill.workspace, name, "the Incident names the run's Sandbox");
    assert.equal(kill.agent, agent, "the Incident names the Agent whose call got the guard's verdict");
    assert.ok(!Number.isNaN(Date.parse(kill.at)), `the Incident says when: ${kill.at}`);
    assert.match(String(kill.peak), /^\d+(\.\d+)?(Mi|Gi)$/, "a kill of the guard has its peak");
    assert.equal(kill.limit, "2Gi");
    const top = kill.top ?? [];
    assert.ok(top.length >= 1 && top.length <= 5, `the guard names 1 to 5 processes: ${JSON.stringify(top)}`);
    for (let i = 1; i < top.length; i++) {
      assert.ok(top[i - 1]!.bytes >= top[i]!.bytes, `the processes come largest first: ${JSON.stringify(top)}`);
    }
    // The name is the program's file name, and the process's `comm` after a `:` when the two differ.
    assert.ok(
      top[0]!.name === process || top[0]!.name.startsWith(`${process}:`),
      `the largest process is the hog: ${JSON.stringify(top)}`,
    );
    assert.ok(
      top[0]!.bytes > 0 && top[0]!.bytes <= HOGGED_LIMIT_BYTES,
      `the hog's size is above 0 and at most the container's limit: ${top[0]!.bytes}`,
    );
  },
);

Then(
  "`jr2 status` prints the memory-kill Incident with the hog's process {string}",
  { timeout: 60_000 },
  async function (this: E2EWorld, process: string): Promise<void> {
    const sandbox = sandboxOf.get(this);
    assert.ok(sandbox, "the record's step read the Sandbox first");
    const lines = await statusLines(this);
    const shown = lines.filter((l) => l.startsWith("incident: memory-kill"));
    assert.equal(shown.length, 1, `jr2 status:\n${lines.join("\n")}`);
    assert.match(
      shown[0]!,
      new RegExp(
        `^incident: memory-kill in ${escaped(sandbox.name)} \\(coder\\): peak \\d+(\\.\\d+)?(Mi|Gi) of 2Gi; ` +
          `top ${escaped(process)}(:\\S+)? \\d+(\\.\\d+)?(Mi|Gi)(, .+)?$`,
      ),
    );
  },
);

Then(
  "the orchestrator printed one memory-kill Incident line for the run, with the hog's process {string}",
  { timeout: 60_000 },
  async function (this: E2EWorld, process: string): Promise<void> {
    const sandbox = sandboxOf.get(this);
    assert.ok(sandbox, "the record's step read the Sandbox first");
    const log = await kubectl(this, ["logs", "--tail=-1", "deployment/jr2-orchestrator"]);
    const mine = log
      .split("\n")
      .filter((l) => l.startsWith(`jr2.incident level=warn kind=memory-kill run=${this.runId} `));
    assert.equal(
      mine.length,
      1,
      `the Orchestrator's incident lines:\n${log
        .split("\n")
        .filter((l) => l.startsWith("jr2.incident "))
        .join("\n")}`,
    );
    // The line is the first witness's: the stream names no Agent, and the pod's list names the coder.
    assert.match(
      mine[0]!,
      new RegExp(
        `^jr2\\.incident level=warn kind=memory-kill run=${escaped(this.runId!)} trace_id=${traceIdOf(this.runId!)} workflow=hogged at=\\S+ ` +
          `workspace=${escaped(sandbox.name)}( agent=coder)? peak=\\S+ limit=2Gi top1=${escaped(process)}(:[^ :]+)?:\\d+( |$)`,
      ),
    );
  },
);

Then(
  "the run's record keeps the Workspace's figures, final, with a peak above zero and at most the container's limit, and no refusal",
  { timeout: FINAL_MS + 60_000 },
  async function (this: E2EWorld): Promise<void> {
    const sandbox = sandboxOf.get(this);
    assert.ok(sandbox, "the record's step read the Sandbox first");
    let figures: Figures[] = [];
    for (const deadline = Date.now() + FINAL_MS; Date.now() < deadline; await sleep(1000)) {
      figures = (await record(this)).workspaces ?? [];
      if (figures.length > 0 && figures.every((f) => f.final === true)) break;
    }
    console.log(`workspaces: ${JSON.stringify(figures)}`);
    assert.equal(figures.length, 1, `the run's one Sandbox has one entry: ${JSON.stringify(figures)}`);
    const f = figures[0]!;
    assert.equal(f.final, true, `the read before the delete made the figures final: ${JSON.stringify(f)}`);
    assert.equal(f.workspace, sandbox.name, "the figures name the run's Sandbox");
    assert.equal(f.sandboxUid, sandbox.uid, "the figures name the Sandbox pod's UID");
    assert.equal(f.containerLimitBytes, HOGGED_LIMIT_BYTES, "the limit of the container of the Sandbox Image");
    assert.ok(
      f.peakBytes !== undefined && f.peakBytes > 0 && f.peakBytes <= HOGGED_LIMIT_BYTES,
      `the peak is above 0 and at most the container's limit: ${f.peakBytes}`,
    );
    // The Agent asked for no name and opened no connection, and the guest's own services ask for none (ADR-0085).
    assert.deepEqual(
      { egress: f.egressRefusals, dns: f.dnsRefusals, dialGuard: f.dialGuardRefusals },
      { egress: 0, dns: 0, dialGuard: 0 },
      `a Sandbox whose Agent asked for nothing outside has no refusal: ${JSON.stringify(f)}`,
    );
  },
);

Then("`jr2 status` prints the Workspace's final figures", { timeout: 60_000 }, async function (this: E2EWorld) {
  const sandbox = sandboxOf.get(this);
  assert.ok(sandbox, "the record's step read the Sandbox first");
  const lines = await statusLines(this);
  const shown = lines.filter((l) => l.startsWith("workspace "));
  assert.equal(shown.length, 1, `jr2 status:\n${lines.join("\n")}`);
  assert.match(
    shown[0]!,
    new RegExp(`^workspace ${escaped(sandbox.name)}: peak \\d+(\\.\\d+)?(Mi|Gi) of 2Gi \\(sandbox container\\), `),
  );
  assert.ok(!shown[0]!.endsWith(", not final"), `the figures are final: ${shown[0]}`);
});
