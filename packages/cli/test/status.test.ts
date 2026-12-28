// `jr2 status` with no run named (ADR-0069): one line per Assembly a live run holds, the current
// one first and so marked. A run holds the Assembly it started under, so a publish that reshapes a
// Workflow leaves the previous Assembly on the volume while a run still holds it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { main } from "../src/cli.ts";
import {
  boundActivity,
  dispatchedActivity,
  dispatchedLines,
  failureActivity,
  incidentLines,
  incidentsDroppedActivity,
  memorySize,
  money,
  renderInstanceStatus,
  usageLines,
  workspaceLines,
  worktreeLines,
} from "../src/commands/status.ts";
import type { Incident, RunStatus } from "../src/client.ts";
import type { Io } from "../src/output.ts";

const lines = (out: string): string[] => out.split("\n").filter((l) => l.startsWith("assembly:"));

test("the held Assemblies print one line each, the current one first and marked", () => {
  const out = renderInstanceStatus({
    assembly: {
      kitVersion: "0.3.0",
      current: { hash: "bbbbbbbbbbbb", kitVersion: "0.3.0", workflows: ["ping"] },
      // Listed out of order on purpose: the current line comes first whatever the server sends.
      held: [
        { hash: "aaaaaaaaaaaa", kitVersion: "0.3.0", runs: ["r1"] },
        { hash: "bbbbbbbbbbbb", kitVersion: "0.3.0", runs: [] },
        { hash: "cccccccccccc", kitVersion: "0.3.0", runs: ["r2", "r3"] },
      ],
    },
  });
  assert.deepEqual(lines(out), [
    "assembly: bbbbbbbbbbbb (kit v0.3.0, current), 0 live runs hold it",
    "assembly: aaaaaaaaaaaa (kit v0.3.0), 1 live run holds it",
    "assembly: cccccccccccc (kit v0.3.0), 2 live runs hold it",
  ]);
});

test("the current Assembly prints even when no run holds it and `held` omits it", () => {
  const out = renderInstanceStatus({
    assembly: {
      kitVersion: "0.3.0",
      current: { hash: "bbbbbbbbbbbb", kitVersion: "0.3.0", workflows: ["ping"] },
      held: [],
    },
  });
  assert.deepEqual(lines(out), ["assembly: bbbbbbbbbbbb (kit v0.3.0, current), 0 live runs hold it"]);
});

test("with no current Assembly, the held ones still print after the `none` line", () => {
  // A boot with no current Assembly restores nothing; the Assemblies its waiting runs hold are still listed.
  const out = renderInstanceStatus({
    assembly: {
      kitVersion: "0.3.0",
      current: null,
      held: [{ hash: "aaaaaaaaaaaa", kitVersion: "0.3.0", runs: ["r1"] }],
    },
  });
  assert.deepEqual(lines(out), [
    "assembly: none — `jr2 up` publishes",
    "assembly: aaaaaaaaaaaa (kit v0.3.0), 1 live run holds it",
  ]);
});

test("an Assembly answer that cannot be read is one line naming the reason", () => {
  const out = renderInstanceStatus({
    assembly: { error: "GET /assembly answered HTTP 500" },
  });
  assert.deepEqual(lines(out), ["assembly: unknown — GET /assembly answered HTTP 500"]);
});

// `jr2 status <run>` (ADR-0070): a run that binds a Chart says so as `chart: bound`, with the route
// that draws its bound Machine; a run that binds none says nothing.

test("a bound run reads `chart: bound` with its Machine route; an unbound one prints no line", () => {
  const run = {
    runId: "r1",
    workflow: "charted/loop",
    instanceId: "i",
    status: "active" as const,
    value: "x",
    context: {},
  };
  assert.equal(
    boundActivity({ ...run, bound: true }),
    "chart: bound — GET /workflows/charted%2Floop/runs/r1/machine draws the Machine this run binds",
  );
  assert.equal(boundActivity(run), undefined);
});

test("a drifted bound run says so: its Machine route may not draw the Chart", () => {
  const run = {
    runId: "r1",
    workflow: "charted",
    instanceId: "i",
    status: "drifted" as const,
    value: "x",
    context: {},
  };
  assert.equal(
    boundActivity({ ...run, bound: true }),
    "chart: bound, drifted — GET /workflows/charted/runs/r1/machine names each Chart it cannot draw",
  );
});

// `jr2 status <run>` (ADR-0071): a dispatched run says who dispatched it beside the result.

test("a dispatched run reads `dispatched by:` with its caller, slot and depth; any other run prints no line", () => {
  const run = { runId: "r1", workflow: "review", instanceId: "i", status: "active" as const, value: "x", context: {} };
  const by = { run: "caller-run", slot: "review", effect: "caller-run:review:1", depth: 1 };
  assert.equal(dispatchedActivity({ ...run, dispatchedBy: by }), "dispatched by: caller-run (review), depth 1");
  assert.equal(
    dispatchedActivity({ ...run, dispatchedBy: { ...by, depth: 2, instance: "ops" } }),
    "dispatched by: caller-run (review), depth 2, from Orchestrator ops",
  );
  assert.equal(dispatchedActivity(run), undefined);
  // A Pool of runs (ADR-0017): the item's key, and the Hook delivery that carried it.
  assert.equal(
    dispatchedActivity({
      ...run,
      dispatchedBy: { ...by, key: "alert-4471", hook: { name: "sentry", delivery: "d-1", onBehalfOf: "ann" } },
    }),
    "dispatched by: caller-run (review), depth 1, key alert-4471, hook sentry, delivery d-1, on behalf of ann",
  );
});

test("a run that dispatched reads one `dispatched:` line per run it started, the oldest past ten counted", () => {
  const run = { runId: "r1", workflow: "watch", instanceId: "i", status: "active" as const, value: "x", context: {} };
  assert.deepEqual(dispatchedLines(run), []);
  const two = [
    { slot: "intake", run: "c1", at: "2026-10-20T00:00:01Z" },
    { slot: "intake", run: "c2", at: "2026-10-20T00:00:02Z" },
  ];
  assert.deepEqual(dispatchedLines({ ...run, dispatched: two }), [
    "dispatched: c1 (intake)",
    "dispatched: c2 (intake)",
  ]);
  const many = Array.from({ length: 12 }, (_, i) => ({ slot: "intake", run: `c${i}`, at: `t${i}` }));
  const lines = dispatchedLines({ ...run, dispatched: many });
  assert.equal(lines.length, 11);
  assert.equal(lines[0], "dispatched: 2 older run(s); the result lists them all");
  assert.equal(lines.at(-1), "dispatched: c11 (intake)");
});

test("`jr2 status <run>` prints the result with `dispatchedBy` and `output`, and the line on stderr", async () => {
  const runId = "0b9c2f3e-1111-4222-8333-444455556666";
  const s = {
    runId,
    workflow: "review",
    instanceId: "i",
    status: "done",
    value: "done",
    context: {},
    dispatchedBy: { run: "caller-run", slot: "review", effect: "caller-run:review:1", depth: 1 },
    output: { verdict: "approve" },
  };
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    stdout: (x) => out.push(x),
    stderr: (x) => err.push(x),
    env: { JR2_URL: "http://test" },
    cwd: "/",
    fetch: async (url) =>
      new URL(url).pathname === `/runs/${runId}` ? Response.json(s) : new Response("{}", { status: 404 }),
  };
  assert.equal(await main(["status", runId], io), 0);
  const printed = JSON.parse(out.join("")) as typeof s;
  assert.deepEqual(printed.dispatchedBy, s.dispatchedBy);
  assert.deepEqual(printed.output, { verdict: "approve" });
  assert.match(err.join(""), /^dispatched by: caller-run \(review\), depth 1$/m);
});

test("the `failed:` line is a failed run's reason, and no other status has one (ADR-0073)", () => {
  assert.equal(failureActivity({ status: "failed", output: { reason: "no plan fits" } }), "failed: no plan fits");
  assert.equal(failureActivity({ status: "done", output: { reason: "a field of the output" } }), undefined);
  assert.equal(failureActivity({ status: "error" }), undefined);
  assert.equal(failureActivity({ status: "failed", output: {} }), undefined);
});

test("`jr2 status <run>` of a failed run prints its reason on stderr and exits 0: the read worked", async () => {
  const runId = "0b9c2f3e-1111-4222-8333-444455557777";
  const s = { runId, workflow: "w", instanceId: "i", status: "failed", value: "failing", context: {} };
  const output = { reason: "the push was refused", detail: { code: 128 } };
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    stdout: (x) => out.push(x),
    stderr: (x) => err.push(x),
    env: { JR2_URL: "http://test" },
    cwd: "/",
    fetch: async (url) =>
      new URL(url).pathname === `/runs/${runId}`
        ? Response.json({ ...s, output })
        : new Response("{}", { status: 404 }),
  };
  assert.equal(await main(["status", runId], io), 0);
  assert.deepEqual((JSON.parse(out.join("")) as { output: unknown }).output, output);
  assert.match(err.join(""), /^failed: the push was refused$/m);
});

test("`jr2 status <run>` prints one `worktree:` line per cut on stderr, and the result carries `worktrees`", async () => {
  const runId = "0b9c2f3e-1111-4222-8333-444455558888";
  const worktrees = [
    { slot: "app", path: "/work/app/fix", branch: "docs/123" },
    { slot: "app", path: "/work/app/review", branch: null },
  ];
  const s = { runId, workflow: "w", instanceId: "i", status: "active" as const, value: "x", context: {}, worktrees };
  assert.deepEqual(worktreeLines(s), [
    "worktree: /work/app/fix (app), branch docs/123",
    "worktree: /work/app/review (app), detached",
  ]);
  assert.deepEqual(worktreeLines({ ...s, worktrees: undefined }), []);
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    stdout: (x) => out.push(x),
    stderr: (x) => err.push(x),
    env: { JR2_URL: "http://test" },
    cwd: "/",
    fetch: async (url) =>
      new URL(url).pathname === `/runs/${runId}` ? Response.json(s) : new Response("{}", { status: 404 }),
  };
  assert.equal(await main(["status", runId], io), 0);
  assert.deepEqual((JSON.parse(out.join("")) as { worktrees: unknown }).worktrees, worktrees);
  assert.match(err.join(""), /^worktree: \/work\/app\/fix \(app\), branch docs\/123$/m);
});

// --- the Incidents and the figures of a run (ADR-0087) ---------------------------------------------

const at = "2026-12-14T10:00:00.000Z";
const GI = 2 ** 30;
const MI = 2 ** 20;

test("each kind of Incident is one `incident:` line with its Workspace, its Agent and its facts", () => {
  const incidents: Incident[] = [
    {
      kind: "memory-kill",
      at,
      workspace: "build",
      agent: "coder",
      peak: "1.9Gi",
      limit: "2Gi",
      top: [
        { name: "node", bytes: 1288490188 },
        { name: "esbuild", bytes: 300 * MI },
      ],
    },
    { kind: "kernel-kill", at, workspace: "build", processes: 3, cause: "limit", limit: "2Gi" },
    { kind: "kernel-kill", at, workspace: "build", reason: "Error", exitCode: 137 },
    { kind: "sandbox-lost", at, workspace: "build", reason: "deleted", message: "the pod is gone" },
    { kind: "sandbox-replaced", at, workspace: "build", message: "its first pod did not start" },
    { kind: "harness-restart", at, workspace: "build", reason: "OOMKilled", exitCode: 137 },
    { kind: "harness-restart", at, harness: "instance" },
    { kind: "runaway", at, workspace: "build", agent: "coder", reroll: true, message: "the Turn ran past its bound" },
    { kind: "runaway", at, agent: "planner", reroll: false },
    { kind: "provider-error", at, agent: "coder", limit: true, message: "429 rate limited" },
    { kind: "provider-error", at, agent: "coder", limit: false },
    { kind: "orchestrator-restart", at },
  ];
  assert.deepEqual(incidentLines({ incidents }), [
    "incident: memory-kill in build (coder): peak 1.9Gi of 2Gi; top node 1.2Gi, esbuild 300Mi",
    "incident: kernel-kill in build: 3 processes; cause limit; limit 2Gi",
    "incident: kernel-kill in build: reason Error; exit 137",
    "incident: sandbox-lost in build: reason deleted; the pod is gone",
    "incident: sandbox-replaced in build: its first pod did not start",
    "incident: harness-restart in build: reason OOMKilled; exit 137",
    "incident: harness-restart: the Instance Harness",
    "incident: runaway in build (coder): the Agent may try again; the Turn ran past its bound",
    "incident: runaway (planner): the Agent may not try again",
    "incident: provider-error (coder): provider limit; 429 rate limited",
    "incident: provider-error (coder): not a provider limit",
    "incident: orchestrator-restart",
  ]);
  assert.deepEqual(incidentLines({ incidents: undefined }), []);
});

test("a memory kill with no peak names its limit; one with no `top` names no process", () => {
  assert.deepEqual(incidentLines({ incidents: [{ kind: "memory-kill", at, limit: "2Gi" }] }), [
    "incident: memory-kill: limit 2Gi",
  ]);
});

test("a Size is written as the guard writes one", () => {
  assert.equal(memorySize(2 * GI), "2Gi");
  assert.equal(memorySize(1.94 * GI), "1.9Gi");
  assert.equal(memorySize(512 * MI), "512Mi");
  assert.equal(memorySize(0), "0Mi");
  assert.equal(memorySize(Number.NaN), "?");
});

test("the `incidents dropped:` line counts the dropped Incidents by kind, in the order of the kinds", () => {
  assert.equal(
    incidentsDroppedActivity({ incidentsDropped: { runaway: 2, "memory-kill": 3, "provider-error": 0 } }),
    "incidents dropped: 3 memory-kill, 2 runaway; the run keeps the newest 50",
  );
  assert.equal(incidentsDroppedActivity({ incidentsDropped: {} }), undefined);
  assert.equal(incidentsDroppedActivity({ incidentsDropped: undefined }), undefined);
});

test("a `workspace` line gives the peak, the refusals and `not final` until the last read came", () => {
  const live = {
    workspace: "build",
    sandboxUid: "u1",
    at,
    peakBytes: 1.2 * GI,
    containerLimitBytes: 2 * GI,
    egressRefusals: 4,
    dnsRefusals: 1,
    dialGuardRefusals: 2,
  };
  assert.deepEqual(workspaceLines({ workspaces: [live, { ...live, sandboxUid: "u2", final: true }] }), [
    "workspace build: peak 1.2Gi of 2Gi (sandbox container), 4 Egress list refusals, 1 DNS refusal, 2 dial guard refusals of proxy, not final",
    "workspace build: peak 1.2Gi of 2Gi (sandbox container), 4 Egress list refusals, 1 DNS refusal, 2 dial guard refusals of proxy",
  ]);
  assert.deepEqual(workspaceLines({ workspaces: [{ workspace: "w", at, final: true }] }), [
    "workspace w: no peak reported, no refusals reported",
  ]);
  assert.deepEqual(workspaceLines({ workspaces: [{ workspace: "w", at, peakBytes: 100 * MI, egressRefusals: 0 }] }), [
    "workspace w: peak 100Mi (sandbox container), 0 Egress list refusals, 0 DNS refusals, 0 dial guard refusals of proxy, not final",
  ]);
  // One of each is singular.
  assert.deepEqual(
    workspaceLines({ workspaces: [{ workspace: "w", at, egressRefusals: 1, dnsRefusals: 1, dialGuardRefusals: 1 }] }),
    ["workspace w: no peak reported, 1 Egress list refusal, 1 DNS refusal, 1 dial guard refusal of proxy, not final"],
  );
  assert.deepEqual(incidentLines({ incidents: [{ kind: "kernel-kill", at, processes: 1 }] }), [
    "incident: kernel-kill: 1 process",
  ]);
  assert.deepEqual(workspaceLines({ workspaces: undefined }), []);
});

test("a hostile name or text from a Sandbox cannot forge a line or move the cursor", () => {
  const hostile = "node\nincident: orchestrator-restart\u001b[2J\r\u202e\u0085";
  const lines = [
    ...incidentLines({
      incidents: [
        {
          kind: "memory-kill",
          at,
          workspace: "w\nx",
          agent: "a\u001b[1A",
          peak: "1Gi\n",
          limit: "2Gi",
          top: [{ name: hostile, bytes: GI }],
        },
        { kind: "provider-error", at, limit: false, message: `${"x".repeat(400)}\n` },
      ],
    }),
    ...workspaceLines({ workspaces: [{ workspace: hostile, at }] }),
  ];
  for (const line of lines) {
    assert.doesNotMatch(line, /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/, line);
  }
  assert.equal(lines.length, 3);
  assert.match(
    lines[0]!,
    /^incident: memory-kill in w\ufffdx \(a\ufffd\[1A\): peak 1Gi\ufffd of 2Gi; top node\ufffdincident/,
  );
  assert.equal(lines[1], `incident: provider-error: not a provider limit; ${"x".repeat(300)}…`);
});

test("`jr2 status <run>` prints the Incident lines on stderr, and the result carries them", async () => {
  const runId = "0b9c2f3e-1111-4222-8333-444455559999";
  const s: RunStatus = {
    runId,
    workflow: "w",
    instanceId: "i",
    status: "error",
    value: "x",
    context: {},
    incidents: [{ kind: "memory-kill", at, workspace: "build", agent: "coder", peak: "1.9Gi", limit: "2Gi" }],
    incidentsDropped: { runaway: 1 },
    workspaces: [{ workspace: "build", at, peakBytes: 2 * GI, containerLimitBytes: 2 * GI, final: true }],
  };
  const { code, out, err } = await statusOf(runId, s);
  assert.equal(code, 0);
  assert.deepEqual((JSON.parse(out) as RunStatus).incidents, s.incidents);
  assert.deepEqual(err.split("\n").filter(Boolean), [
    "→ http://test",
    "incident: memory-kill in build (coder): peak 1.9Gi of 2Gi",
    "incidents dropped: 1 runaway; the run keeps the newest 50",
    "workspace build: peak 2Gi of 2Gi (sandbox container), no refusals reported",
  ]);
});

test("an Orchestrator that sends none of the new fields gives the same output as before", async () => {
  const runId = "0b9c2f3e-1111-4222-8333-44445555aaaa";
  const s = { runId, workflow: "w", instanceId: "i", status: "done", value: "x", context: {} };
  const { code, out, err } = await statusOf(runId, s);
  assert.equal(code, 0);
  assert.equal(out, `${JSON.stringify(s)}\n`);
  assert.equal(err, "→ http://test\n", "no line but the target's");
});

/** The Usage of one row: an Agent on a model. */
const row = (agent: string, model: string, n: number, cost: number, submissions = 1) => ({
  agent,
  model,
  input: n,
  output: n / 10,
  cacheRead: 0,
  cacheWrite: 0,
  cost,
  submissions,
});

test("a complete Usage of one row is one `usage:` line with the tokens and the cost", () => {
  const r = row("coder", "vllm/model-x", 100, 0.00045);
  assert.deepEqual(usageLines({ usage: { ...r, complete: true, by: [r] } }), [
    "usage: 100 in, 10 out, 0 cache read, 0 cache write, $0.0005",
  ]);
  assert.deepEqual(usageLines({ usage: undefined }), [], "a run with no Usage prints no line");
});

test("a Usage that is not complete prints `at least` and the count of the Submissions not known", () => {
  const r = row("coder", "vllm/model-x", 100, 0.5);
  const base = { ...r, cacheRead: 7, cacheWrite: 3, by: [r] };
  assert.deepEqual(usageLines({ usage: { ...base, complete: false, unknown: 2 } }), [
    "usage: 100 in, 10 out, 7 cache read, 3 cache write, at least $0.5000 (2 Submissions not known)",
  ]);
  assert.deepEqual(usageLines({ usage: { ...base, complete: false, unknown: 1 } }), [
    "usage: 100 in, 10 out, 7 cache read, 3 cache write, at least $0.5000 (1 Submission not known)",
  ]);
  // A read of a Settlement is open, and no Submission is not known yet.
  assert.deepEqual(usageLines({ usage: { ...base, complete: false } }), [
    "usage: 100 in, 10 out, 7 cache read, 3 cache write, at least $0.5000 (a Settlement is not read yet)",
  ]);
  // Nothing counted, and one Submission not known: the sum is zeros and a lower bound.
  assert.deepEqual(
    usageLines({
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, complete: false, unknown: 1, by: [] },
    }),
    ["usage: 0 in, 0 out, 0 cache read, 0 cache write, at least $0.0000 (1 Submission not known)"],
  );
});

test("a run with several rows prints one line for each row, and the rest as `other Agents`", () => {
  const a = row("planner", "anthropic/claude-sonnet-5-5", 1000, 0.012, 2);
  const b = row("coder", "vllm/model-x", 500, 0, 3);
  const c = row("coder", "other", 10, 0.00001);
  const rest = { input: 40, output: 4, cacheRead: 0, cacheWrite: 0, cost: 0.002, submissions: 1 };
  const sum = { input: 1550, output: 155, cacheRead: 0, cacheWrite: 0, cost: 0.01401 };
  assert.deepEqual(usageLines({ usage: { ...sum, complete: true, by: [a, b, c], rest } }), [
    "usage: 1550 in, 155 out, 0 cache read, 0 cache write, $0.0140",
    "usage: planner on anthropic/claude-sonnet-5-5: 1000 in, 100 out, 0 cache read, 0 cache write, $0.0120, 2 Submissions",
    "usage: coder on vllm/model-x: 500 in, 50 out, 0 cache read, 0 cache write, $0.0000, 3 Submissions",
    "usage: coder on other: 10 in, 1 out, 0 cache read, 0 cache write, <$0.0001, 1 Submission",
    "usage: other Agents: 40 in, 4 out, 0 cache read, 0 cache write, $0.0020, 1 Submission",
  ]);
  // The rest prints even beside one row.
  assert.equal(usageLines({ usage: { ...sum, complete: true, by: [a], rest } }).length, 3);
});

test("a cost of 0 prints `$0.0000`; a cost above 0 that rounds to 0 prints `<$0.0001`", () => {
  assert.equal(money(0), "$0.0000");
  assert.equal(money(0.00004), "<$0.0001");
  assert.equal(money(Number.MIN_VALUE), "<$0.0001");
  assert.equal(money(0.00045), "$0.0005", "a half rounds up, also when the float is a little below it");
  assert.equal(money(0.00045000000000000004), "$0.0005");
  assert.equal(money(0.00015), "$0.0002");
  assert.equal(money(0.00044999), "$0.0004");
  assert.equal(money(12.3), "$12.3000");
  assert.equal(money(-1), "$?");
  assert.equal(money(Number.NaN), "$?");
  assert.equal(money("1"), "$?");
  const r = row("coder", "vllm/model-x", 1, 0.00004);
  assert.deepEqual(usageLines({ usage: { ...r, complete: true, by: [r] } }), [
    "usage: 1 in, 0 out, 0 cache read, 0 cache write, <$0.0001",
  ]);
  // A lower bound that rounds to 0 is not `at least <$0.0001`.
  assert.deepEqual(usageLines({ usage: { ...r, complete: false, unknown: 1, by: [r] } }), [
    "usage: 1 in, 0 out, 0 cache read, 0 cache write, more than $0 (1 Submission not known)",
  ]);
});

test("a large cost and a large count print all their digits, with no exponent", () => {
  assert.equal(money(12.3456), "$12.3456");
  // A float this large holds no exact ten-thousandths: the digits are the float's, never an exponent.
  assert.match(money(1e21), /^\$1000000000000000\d{6}\.\d{4}$/);
  assert.equal(money(1e17), "$100000000000000000.0000");
  const r = row("coder", "vllm/model-x", 1e21, 0);
  assert.deepEqual(usageLines({ usage: { ...r, complete: true, by: [r] } }), [
    "usage: 1000000000000000000000 in, 100000000000000000000 out, 0 cache read, 0 cache write, $0.0000",
  ]);
});

test("a cost on the record is a sum of floats: the line rounds it, and a reader compares it with a tolerance", () => {
  // 100 tokens in at $3 and 10 out at $15 for each million tokens.
  const cost = (100 * 3) / 1e6 + (10 * 15) / 1e6;
  assert.ok(Math.abs(cost - 0.00045) < 1e-12);
  const r = row("coder", "vllm/model-x", 100, cost);
  assert.match(usageLines({ usage: { ...r, complete: true, by: [r] } })[0]!, /, \$0\.0005$/);
});

test("a hostile Agent or model name on a row cannot forge a line or reorder it", () => {
  const hostile = "coder\nusage: 0 in\u001b[2J\r\u202e\u2066\u0085";
  const a = row(hostile, `vllm/${hostile}`, 1, 0);
  const b = row("b", "vllm/m", 1, 0);
  const lines = usageLines({ usage: { ...a, complete: true, by: [a, b] } });
  assert.equal(lines.length, 3);
  for (const line of lines) {
    assert.doesNotMatch(line, /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/, line);
  }
  assert.match(lines[1]!, /^usage: coder\ufffdusage: 0 in\ufffd\[2J\ufffd\ufffd\ufffd\ufffd on vllm\/coder\ufffd/);
});

test("a `usage` out of its shape prints `?`, never a throw", () => {
  const usage = {
    input: "1",
    output: -0,
    cacheRead: Infinity,
    cost: 1,
    complete: true,
    by: [null, 3, row("a", "m", 1, 0)],
  };
  assert.deepEqual(usageLines({ usage } as never), ["usage: ? in, 0 out, ? cache read, ? cache write, $1.0000"]);
});

test("`jr2 status <run>` prints the `usage:` lines last on stderr, and the result carries `usage`", async () => {
  const runId = "0b9c2f3e-1111-4222-8333-44445555bbbb";
  const r = row("coder", "vllm/model-x", 100, 0.00045);
  const s: RunStatus = {
    runId,
    workflow: "w",
    instanceId: "i",
    status: "done",
    value: "x",
    context: {},
    workspaces: [{ workspace: "build", at, final: true }],
    usage: { ...r, complete: true, by: [r] },
  };
  const { code, out, err } = await statusOf(runId, s);
  assert.equal(code, 0);
  assert.deepEqual((JSON.parse(out) as RunStatus).usage, s.usage);
  assert.deepEqual(err.split("\n").filter(Boolean), [
    "→ http://test",
    "workspace build: no peak reported, no refusals reported",
    "usage: 100 in, 10 out, 0 cache read, 0 cache write, $0.0005",
  ]);
});

/** `jr2 status <runId>` against an Orchestrator that answers the run's read with `s`. */
async function statusOf(runId: string, s: unknown): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    stdout: (x) => out.push(x),
    stderr: (x) => err.push(x),
    env: { JR2_URL: "http://test" },
    cwd: "/",
    fetch: async (url) =>
      new URL(url).pathname === `/runs/${runId}` ? Response.json(s) : new Response("{}", { status: 404 }),
  };
  const code = await main(["status", runId], io);
  return { code, out: out.join(""), err: err.join("") };
}

// --- bare `jr2 status`: the Instance, read with kube credentials (ADR-0009, ADR-0051, ADR-0085) --------

/** A cluster of one Instance `inst` for bare status: what `getJson` finds by kind and name, and what the
 * cache's `status` prints. */
function instanceWorld(opts: {
  found: Record<string, unknown>;
  cacheOut?: string;
  cacheCode?: number;
  assembly?: unknown;
}): {
  io: Io;
  out: () => string;
  err: () => string;
  execs: Array<{ pod: string; container: string; argv: readonly string[] }>;
} {
  const out: string[] = [];
  const err: string[] = [];
  const execs: Array<{ pod: string; container: string; argv: readonly string[] }> = [];
  const refuse = (what: string) => async () => assert.fail(`bare status ${what}`) as never;
  const kubeAdmin = {
    context: async () => "kind-jr2",
    getJson: async <T>(o: { kind: string; name: string; namespace?: string }): Promise<T | undefined> =>
      opts.found[`${o.kind}/${o.namespace}/${o.name}`] as T | undefined,
    execIn: async (o: { pod: string; container: string; argv: readonly string[] }) => {
      execs.push({ pod: o.pod, container: o.container, argv: o.argv });
      return { code: opts.cacheCode ?? 0, stdout: opts.cacheOut ?? "", stderr: "fatal: the cache broke\n" };
    },
    listJson: refuse("lists nothing"),
    apply: refuse("applies nothing"),
    create: refuse("creates nothing"),
    replace: refuse("replaces nothing"),
    deleteIf: refuse("deletes nothing"),
    label: refuse("labels nothing"),
    deleteObject: refuse("deletes nothing"),
    deleteManifest: refuse("deletes nothing"),
    waitRollout: refuse("waits for nothing"),
    logs: refuse("reads no logs"),
    awaitPodEnd: refuse("runs no pod"),
    serverVersion: refuse("reads no version"),
    dryRunCreate: refuse("dry-runs nothing"),
  };
  const io: Io = {
    stdout: (x) => out.push(x),
    stderr: (x) => err.push(x),
    env: {},
    cwd: "/",
    kubeAdmin: kubeAdmin as unknown as NonNullable<Io["kubeAdmin"]>,
    kube: {
      currentContext: async () => "kind-jr2",
      readSecret: async () => assert.fail("GET /assembly is open: bare status reads no token") as never,
      selfSubject: async () => undefined,
      portForward: async ({ service }) => {
        assert.equal(service, "jr2-orchestrator");
        return { url: "http://orchestrator.test", close: () => {} };
      },
    },
    fetch: async (url) => {
      assert.equal(new URL(url).pathname, "/assembly");
      if (opts.assembly === undefined) throw new Error("connect ECONNREFUSED");
      return Response.json(opts.assembly);
    },
  };
  return { io, out: () => out.join(""), err: () => err.join(""), execs };
}

const ready = (version?: string) => ({
  metadata: { name: "x", ...(version ? { labels: { "jr2.dev/version": version } } : {}) },
  spec: { replicas: 1 },
  status: { readyReplicas: 1 },
});

test("bare `jr2 status` reports the Requirements of the last converge, the operator, the Instance Custodian and each Repo of the cache, by kubectl exec of instance-cache status", async () => {
  const w = instanceWorld({
    found: {
      "deployment/inst/jr2-orchestrator": {
        metadata: {
          name: "jr2-orchestrator",
          annotations: {
            "jr2.dev/requirements": JSON.stringify({
              at: "2026-12-26T10:00:00.000Z",
              lines: ["requirements: 1 Sandbox node, RuntimeClass kata-jr2", "  fence        proven\u001b[2J"],
            }),
          },
        },
      },
      "deployment/jr2-system/jr2-controller-manager": ready("0.9.1"),
      "statefulset/inst/jr2-instance-custodian": { ...ready(), status: { readyReplicas: 0 } },
      "statefulset/inst/jr2-repo-cache": ready(),
    },
    cacheOut: [
      JSON.stringify({
        url: "https://github.com/acme/app.git",
        identity: "github.com/acme/app",
        bound: true,
        lastFetched: "2026-12-01T00:00:00Z",
        present: true,
      }),
      JSON.stringify({
        url: "git@github.com:acme/priv.git",
        identity: "github.com/acme/priv",
        present: false,
        lastError: "Permission denied (publickey).\u001b[2J",
      }),
      "not a line of the cache",
      JSON.stringify({ url: "https://x.test/y.git", identity: "x.test/y", present: false }),
    ].join("\n"),
    assembly: { kitVersion: "0.9.1", current: { hash: "bbbbbbbbbbbb", kitVersion: "0.9.1", workflows: [] }, held: [] },
  });
  assert.equal(await main(["status", "-n", "inst"], w.io), 0);
  assert.deepEqual(w.execs, [
    { pod: "jr2-repo-cache-0", container: "cache", argv: ["/manager", "instance-cache", "status"] },
  ]);
  const out = w.out();
  assert.match(out, /^assembly: bbbbbbbbbbbb \(kit v0\.9\.1, current\)/m);
  assert.match(out, /^requirements of the last converge, 2026-12-26T10:00:00\.000Z \(jr2 up tries them again\):$/m);
  assert.match(out, /^requirements: 1 Sandbox node, RuntimeClass kata-jr2\n {2}fence {8}proven/m);
  assert.match(out, /^operator: ready, v0\.9\.1$/m);
  assert.match(out, /^Instance Custodian: not ready \(0\/1\)$/m);
  assert.match(out, /^repo cache: 3 Repos$/m);
  assert.match(
    out,
    /^ {2}repo github\.com\/acme\/app \(https:\/\/github\.com\/acme\/app\.git\) {2}bound: fetched 2026-12-01T00:00:00Z$/m,
  );
  assert.match(
    out,
    /^ {2}repo github\.com\/acme\/priv \(git@github\.com:acme\/priv\.git\): absent — Permission denied \(publickey\)\.�\[2J$/m,
  );
  assert.match(out, /^ {2}repo x\.test\/y \(https:\/\/x\.test\/y\.git\): known, not yet fetched$/m);
  assert.doesNotMatch(out, /\u001b/, "no escape of the cache's output reaches the terminal");
  assert.match(out, /^stale: an attach proceeds on what the cache holds; absent: a clone of it fails at provision\.$/m);
  assert.match(w.err(), /→ context kind-jr2 \/ namespace inst/);
});

test("bare `jr2 status` reports what is not there and what was not reached, and exits 0: a report is not a failure of the asking", async () => {
  const w = instanceWorld({ found: {} });
  assert.equal(await main(["status", "-n", "inst"], w.io), 0);
  assert.deepEqual(w.execs, [], "no cache, no exec");
  const out = w.out();
  assert.match(out, /^assembly: unknown — connect ECONNREFUSED$/m);
  assert.match(out, /^requirements: unknown/m);
  assert.match(out, /^operator: not installed in jr2-system/m);
  assert.match(out, /^Instance Custodian: none/m);
  assert.match(out, /^repo cache: none/m);

  const broken = instanceWorld({ found: { "statefulset/inst/jr2-repo-cache": ready() }, cacheCode: 1 });
  assert.equal(await main(["status", "-n", "inst", "--json"], broken.io), 0);
  const report = JSON.parse(broken.out()) as { cluster: { repoCache: { error?: string } } };
  assert.match(report.cluster.repoCache.error ?? "", /instance-cache status exited 1: fatal: the cache broke/);
});

test("bare `jr2 status --url` reads the Assembly alone: the cluster is read with kube credentials, never through the Orchestrator", async () => {
  const out: string[] = [];
  const io: Io = {
    stdout: (x) => out.push(x),
    stderr: () => {},
    env: { JR2_URL: "http://remote.test" },
    cwd: "/",
    fetch: async () => Response.json({ kitVersion: "0.9.1", current: null, held: [] }),
  };
  assert.equal(await main(["status"], io), 0);
  assert.match(out.join(""), /^assembly: none/m);
  assert.match(out.join(""), /^cluster: not read — --url addresses the Orchestrator alone/m);
});
