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
  renderInstanceStatus,
  worktreeLines,
} from "../src/commands/status.ts";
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
    dryRunPatchStatus: refuse("dry-runs nothing"),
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

test("bare `jr2 status` reports the Isolation case, the operator, the Instance Custodian and each Repo of the cache, by kubectl exec of instance-cache status", async () => {
  const w = instanceWorld({
    found: {
      "deployment/inst/jr2-orchestrator": {
        metadata: {
          name: "jr2-orchestrator",
          annotations: { "jr2.dev/isolation": JSON.stringify({ case: "kata", runtimeClass: "jr2-kata" }) },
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
  assert.match(out, /^isolation: a kernel of its own, on RuntimeClass jr2-kata/m);
  assert.match(out, /^operator: ready, v0\.9\.1$/m);
  assert.match(out, /^instance custodian: not ready \(0\/1\)$/m);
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
  assert.match(out, /^isolation: unknown/m);
  assert.match(out, /^operator: not installed in jr2-system/m);
  assert.match(out, /^instance custodian: none/m);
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
