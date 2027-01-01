// Steps for the metrics port (ADR-0087), as a Prometheus reads it: `GET /metrics` on the port that
// the boot announces (`metrics` on the announce line), with no token. The host-booted tier scrapes
// the URL of the announce line. The @kind steps apply the ServiceMonitor CRD, read the two
// ServiceMonitors that `jr2 up` writes, and scrape the Orchestrator's Service over a port-forward.

import { Given, Then, When, type DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { kubectlKube } from "@jr2/cli";
import {
  KIT_VERSION,
  METRICS_PATH,
  METRICS_PORT,
  OPENMETRICS_CONTENT_TYPE,
  ORCHESTRATOR_SERVICE,
} from "@jr2/orchestrator/internal";
import { hasSample, readScrape, sampleSum, valuesNaming, type Scrape } from "../lib/openmetrics.ts";
import { kubectl } from "./kind.steps.ts";
import type { E2EWorld } from "./world.ts";

const exec = promisify(execFile);

/** The last scrape of each scenario: its HTTP status, its content type and its text, read. */
type Scraped = { status: number; type: string | null; text: string; read: Scrape };
const scraped = new WeakMap<E2EWorld, Scraped>();

/** A cost is a sum of floats: compare it as a number, with a tolerance. */
const TOLERANCE = 1e-12;

async function scrapeAt(url: string): Promise<Scraped> {
  const res = await fetch(url);
  const text = await res.text();
  return { status: res.status, type: res.headers.get("content-type"), text, read: readScrape(text) };
}

function metricsUrl(world: E2EWorld): string {
  const url = world.announced?.metrics;
  assert.ok(url, `the boot announces the metrics URL: ${JSON.stringify(world.announced)}`);
  return url;
}

function lastScrape(world: E2EWorld): Scraped {
  const last = scraped.get(world);
  assert.ok(last, "a step scraped the metrics port first");
  return last;
}

/**
 * Scrape until `holds` is true of the scrape, and keep the last one. A count of a fact of the run's
 * record comes after the write, and a Settlement can be read after the run ended (ADR-0087), so a
 * step waits a bounded time. The step asserts on the last scrape after the wait.
 */
async function scrapeUntil(world: E2EWorld, holds: (s: Scrape) => boolean, ms = 20_000): Promise<Scraped> {
  let last = await scrapeAt(metricsUrl(world));
  for (const deadline = Date.now() + ms; !holds(last.read) && Date.now() < deadline; ) {
    await sleep(100);
    last = await scrapeAt(metricsUrl(world));
  }
  scraped.set(world, last);
  return last;
}

/** The text of the samples of one family, for a failure message. */
function family(s: Scraped, prefix: string): string {
  return s.text
    .split("\n")
    .filter((l) => l.startsWith(prefix))
    .join("\n");
}

// --- the host-booted tier ------------------------------------------------------------------------

/** A boot that publishes nothing: the Orchestrator has no Assembly and no Workflow (ADR-0069). */
Given("the orchestrator boots with no Assembly published", async function (this: E2EWorld): Promise<void> {
  await this.bootServer();
  assert.equal(this.announced?.assembly, null, `nothing is published: ${JSON.stringify(this.announced)}`);
});

When("I scrape the metrics port", async function (this: E2EWorld): Promise<void> {
  scraped.set(this, await scrapeAt(metricsUrl(this)));
});

Then("the scrape is OpenMetrics text that ends with # EOF", function (this: E2EWorld): void {
  const s = lastScrape(this);
  assert.equal(s.status, 200, `GET /metrics answered HTTP ${s.status}: ${s.text}`);
  assert.equal(s.type, OPENMETRICS_CONTENT_TYPE);
  assert.ok(s.read.eof, `the text ends with "# EOF" and a newline: ${JSON.stringify(s.text.slice(-40))}`);
});

Then("the scrape gives the Kit's version", function (this: E2EWorld): void {
  const s = lastScrape(this);
  assert.equal(
    sampleSum(s.read, "jr2_kit_info", { version: KIT_VERSION }),
    1,
    `jr2_kit_info{version="${KIT_VERSION}"} 1:\n${family(s, "jr2_kit")}`,
  );
});

Then("the scrape has no count of a Workflow", function (this: E2EWorld): void {
  const s = lastScrape(this);
  const named = s.read.samples.filter((x) => x.labels.workflow !== undefined);
  assert.deepEqual(named, [], "no Workflow is registered before a publish, so no series names one");
  assert.ok(hasSample(s.read, "jr2_kube_relists_total"), "a count with no label is 0 from the start (ADR-0087)");
});

Then(
  "the scrape counts {int} run(s) of {string} started and {int} ended {string}",
  async function (this: E2EWorld, started: number, wf: string, ended: number, status: string): Promise<void> {
    const want = (r: Scrape): boolean =>
      sampleSum(r, "jr2_runs_started_total", { workflow: wf }) === started &&
      sampleSum(r, "jr2_runs_ended_total", { workflow: wf, status }) === ended;
    const s = await scrapeUntil(this, want);
    assert.ok(want(s.read), `the run counts:\n${family(s, "jr2_runs_")}`);
    assert.equal(
      sampleSum(s.read, "jr2_runs_ended_total", { workflow: wf }),
      ended,
      `the run ended once, with one status:\n${family(s, "jr2_runs_ended")}`,
    );
  },
);

Then("the scrape gives 0 runs of {string}, a Workflow that has not run", function (this: E2EWorld, wf: string): void {
  const s = lastScrape(this);
  assert.ok(
    hasSample(s.read, "jr2_runs_started_total", { workflow: wf }) &&
      hasSample(s.read, "jr2_runs_ended_total", { workflow: wf, status: "done" }),
    `a registered Workflow has its zeros from the start (ADR-0087):\n${family(s, "jr2_runs_")}`,
  );
  assert.equal(sampleSum(s.read, "jr2_runs_started_total", { workflow: wf }), 0);
  assert.equal(sampleSum(s.read, "jr2_runs_ended_total", { workflow: wf }), 0);
});

Then(
  "the scrape counts the Usage of {string} on {string} in {string}: {int} input, {int} output and a cost of {float}",
  async function (
    this: E2EWorld,
    agent: string,
    model: string,
    wf: string,
    input: number,
    output: number,
    cost: number,
  ): Promise<void> {
    const labels = { workflow: wf, agent, model };
    const tokens = (r: Scrape, kind: string): number => sampleSum(r, "jr2_usage_tokens_total", { ...labels, kind });
    const want = (r: Scrape): boolean =>
      tokens(r, "input") === input &&
      tokens(r, "output") === output &&
      Math.abs(sampleSum(r, "jr2_usage_cost_usd_total", labels) - cost) < TOLERANCE;
    const s = await scrapeUntil(this, want);
    assert.ok(want(s.read), `the Usage counts:\n${family(s, "jr2_usage_")}`);
    assert.equal(sampleSum(s.read, "jr2_usage_tokens_total", { ...labels, kind: "cache_read" }), 0);
    assert.equal(sampleSum(s.read, "jr2_usage_tokens_total", { ...labels, kind: "cache_write" }), 0);
    // A Settlement counts with its Usage, once (ADR-0087).
    assert.equal(
      sampleSum(s.read, "jr2_settlements_total", { workflow: wf, agent }),
      1,
      `one Settlement:\n${family(s, "jr2_settlements")}`,
    );
    assert.equal(sampleSum(s.read, "jr2_usage_unknown_submissions_total"), 0, "no Submission is not known");
  },
);

Then(
  "the scrape has {int} open Gate(s) {string} of {string}",
  async function (this: E2EWorld, n: number, gate: string, wf: string): Promise<void> {
    const want = (r: Scrape): boolean => sampleSum(r, "jr2_gates_open", { workflow: wf, gate }) === n;
    const s = await scrapeUntil(this, want);
    assert.ok(want(s.read), `the open Gates:\n${family(s, "jr2_gate")}`);
    assert.equal(sampleSum(s.read, "jr2_gates_open"), n, `no other open Gate:\n${family(s, "jr2_gates_open")}`);
    if (n > 0) {
      const oldest = sampleSum(s.read, "jr2_gate_oldest_open_seconds");
      assert.ok(oldest >= 0, `the oldest open Gate's age: ${oldest}`);
    }
  },
);

Then(
  "the scrape counts {int} answer(s) of the Gate {string} of {string}",
  async function (this: E2EWorld, n: number, gate: string, wf: string): Promise<void> {
    const labels = { workflow: wf, gate };
    const want = (r: Scrape): boolean =>
      sampleSum(r, "jr2_gates_answered_total", labels) === n &&
      sampleSum(r, "jr2_gate_open_seconds_count", labels) === n;
    const s = await scrapeUntil(this, want);
    assert.ok(want(s.read), `the Gate answers and their times:\n${family(s, "jr2_gate")}`);
  },
);

Then(
  "the scrape counts {int} deliver(y)(ies) to the Hook {string} with the result {string}",
  async function (this: E2EWorld, n: number, hook: string, result: string): Promise<void> {
    const want = (r: Scrape): boolean => sampleSum(r, "jr2_hook_deliveries_total", { hook, result }) === n;
    const s = await scrapeUntil(this, want);
    assert.ok(want(s.read), `the Hook deliveries:\n${family(s, "jr2_hook_deliveries")}`);
  },
);

Then("no label value of the scrape is {string}", function (this: E2EWorld, value: string): void {
  assert.deepEqual(valuesNaming(lastScrape(this).read, [value]), [], `a label value names ${JSON.stringify(value)}`);
});

Then("no label value of the scrape names the run", function (this: E2EWorld): void {
  const s = lastScrape(this);
  assert.ok(this.runId, "a runId was carried from a prior step");
  // The run's id and each Instance ID of its Agents (`<runId>/root/<agent>`, ADR-0057): an
  // Instance ID has the run's id in it, so one check of the run's id covers each.
  const ids = [this.runId, ...this.stubAdmissions().map((a) => a.instanceId)];
  assert.deepEqual(valuesNaming(s.read, ids), [], "a label value is a name that an author wrote, or a word of jr2's");
});

Then("the API port answers 404 for \\/metrics", async function (this: E2EWorld): Promise<void> {
  assert.ok(this.server, "the orchestrator is serving");
  const api = `${this.server.url.replace(/\/+$/, "")}${METRICS_PATH}`;
  assert.notEqual(api, metricsUrl(this), "the metrics port is not the API port");
  const res = await fetch(api);
  const text = await res.text();
  assert.equal(res.status, 404, `GET ${METRICS_PATH} on the API port answered HTTP ${res.status}: ${text}`);
  assert.doesNotMatch(text, /# EOF/, "the API port serves no metrics");
});

When(
  "I answer the Gate {string} with {string} and input {string}",
  async function (this: E2EWorld, gate: string, event: string, input: string): Promise<void> {
    assert.ok(this.runId, "a runId was carried from a prior step");
    const r = await this.runCli(["send", this.runId, "--gate", gate, "--event", event, "--input", input]);
    assert.equal(r.code, 0, `jr2 send failed: ${r.stderr}`);
  },
);

// --- @kind: the ServiceMonitors on request -------------------------------------------------------

/** The real ServiceMonitor CRD of one pinned prometheus-operator release (its first line names it).
 * Under its schema, the API server refuses a field that a ServiceMonitor does not have. */
const SERVICE_MONITOR_CRD_FILE = fileURLToPath(new URL("../fixtures/servicemonitor-crd.yaml", import.meta.url));
const SERVICE_MONITOR_CRD = "servicemonitors.monitoring.coreos.com";

/** The CRD is cluster-scoped and stays on the tier's cluster: a second apply changes nothing, and a
 * converge that does not ask for ServiceMonitors reads none of it. Client-side apply: the CRD, as
 * JSON, is about 44 KB, under the 256 KiB bound of its annotation. */
Given(
  "the cluster has the ServiceMonitor CRD of the Prometheus Operator",
  { timeout: 120_000 },
  async function (this: E2EWorld): Promise<void> {
    await exec("kubectl", ["apply", "-f", SERVICE_MONITOR_CRD_FILE], { maxBuffer: 8 * 1024 * 1024 });
    await exec("kubectl", ["wait", "--for=condition=Established", `crd/${SERVICE_MONITOR_CRD}`, "--timeout=90s"]);
  },
);

Given("the kind instance asks for ServiceMonitors", function (this: E2EWorld): void {
  this.setCliEnv("JR2_E2E_SERVICE_MONITOR", "1");
});

type ServiceMonitor = {
  metadata: { name: string; namespace: string; labels?: Record<string, string> };
  spec: {
    selector?: { matchLabels?: Record<string, string> };
    endpoints?: Array<{ port?: string; path?: string; scheme?: string }>;
  };
};

async function serviceMonitor(namespace: string, name: string): Promise<ServiceMonitor> {
  const { stdout } = await exec("kubectl", ["--namespace", namespace, "get", SERVICE_MONITOR_CRD, name, "-o", "json"], {
    maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(stdout) as ServiceMonitor;
}

Then(
  "the Orchestrator's ServiceMonitor selects its Service and scrapes the port {string} at \\/metrics",
  async function (this: E2EWorld, port: string): Promise<void> {
    assert.ok(this.namespace, "a @kind scenario has its namespace");
    const sm = await serviceMonitor(this.namespace, "jr2-orchestrator");
    const service = JSON.parse(await kubectl(this, ["get", "service", ORCHESTRATOR_SERVICE, "-o", "json"])) as {
      metadata: { labels?: Record<string, string> };
      spec: { ports: Array<{ name?: string; port: number }> };
    };
    const selector = sm.spec.selector?.matchLabels ?? {};
    assert.deepEqual(
      selector,
      { app: ORCHESTRATOR_SERVICE, "jr2.dev/instance": service.metadata.labels?.["jr2.dev/instance"] },
      `the ServiceMonitor selects the Orchestrator's Service by its own label and the Instance's: ${JSON.stringify(sm)}`,
    );
    for (const [k, v] of Object.entries(selector)) {
      assert.equal(service.metadata.labels?.[k], v, `the Service has the label ${k}=${v}: ${JSON.stringify(service)}`);
    }
    assert.deepEqual(sm.spec.endpoints, [{ port, path: METRICS_PATH, scheme: "http" }]);
    assert.ok(
      service.spec.ports.some((p) => p.name === port && p.port === METRICS_PORT),
      `the Service has the port ${port} ${METRICS_PORT}: ${JSON.stringify(service.spec.ports)}`,
    );
  },
);

Then("the operator's ServiceMonitor is in jr2-system, with no label of the Instance", async function (): Promise<void> {
  const sm = await serviceMonitor("jr2-system", "jr2-operator");
  assert.equal(sm.metadata.labels?.["app.kubernetes.io/managed-by"], "jr2", JSON.stringify(sm.metadata));
  assert.equal(sm.metadata.labels?.["jr2.dev/instance"], undefined, "the operator is one for each cluster");
  assert.equal(sm.spec.endpoints?.[0]?.port, "https", JSON.stringify(sm.spec));
});

/** Scrape the Orchestrator of the scenario's namespace through a port-forward, until `holds` or for `ms`. */
async function scrapeCluster(world: E2EWorld, holds: (s: Scrape) => boolean = () => true, ms = 0): Promise<Scraped> {
  assert.ok(world.namespace, "a @kind scenario has its namespace");
  const fwd = await kubectlKube.portForward({
    namespace: world.namespace,
    service: ORCHESTRATOR_SERVICE,
    port: METRICS_PORT,
  });
  try {
    for (const deadline = Date.now() + ms; ; await sleep(250)) {
      const s = await scrapeAt(`${fwd.url}${METRICS_PATH}`);
      scraped.set(world, s);
      if (holds(s.read) || Date.now() >= deadline) return s;
    }
  } finally {
    fwd.close();
  }
}

Then(
  "a scrape through a port-forward of the Orchestrator Service's metrics port gives the Kit's version",
  async function (this: E2EWorld): Promise<void> {
    const s = await scrapeCluster(this);
    assert.equal(s.status, 200, `GET /metrics answered HTTP ${s.status}: ${s.text}`);
    assert.equal(s.type, OPENMETRICS_CONTENT_TYPE);
    assert.ok(s.read.eof, "the text ends with # EOF");
    assert.equal(sampleSum(s.read, "jr2_kit_info", { version: KIT_VERSION }), 1, family(s, "jr2_kit"));
  },
);

// The scenarios of one worker share an Instance, so a step reads a counter two times and holds the difference.

/** The scrape that a scenario noted before its run. */
const noted = new WeakMap<E2EWorld, Scrape>();

When("I note the counts of the Orchestrator", async function (this: E2EWorld): Promise<void> {
  noted.set(this, (await scrapeCluster(this)).read);
});

/** A table of `| sample | labels | value |`: the labels as `name=value` with a space between, and the value as a whole
 * number, or with `at least` before it. */
type Row = { sample: string; labels: string; value: string };
async function assertSamples(world: E2EWorld, table: DataTable, before?: Scrape): Promise<void> {
  const rows = table.hashes() as Row[];
  const wrong = (now: Scrape): string[] =>
    rows.flatMap(({ sample, labels, value }) => {
      const where = Object.fromEntries(labels.split(" ").map((pair) => pair.split("=") as [string, string]));
      const [, least, want] = /^(at least )?(\d+)$/.exec(value)!;
      const got = sampleSum(now, sample, where) - (before ? sampleSum(before, sample, where) : 0);
      // A gauge has no sample for a level of 0 (ADR-0087). A counter with no sample is a wrong name or label.
      const there = hasSample(now, sample, where) || (before === undefined && value === "0");
      const right = there && (least ? got >= Number(want) : got === Number(want));
      return right ? [] : [`${sample}{${labels}} is ${got}, and not ${value}`];
    });
  const last = await scrapeCluster(world, (now) => wrong(now).length === 0, 30_000);
  const names = new Set(rows.map((r) => r.sample.replace(/_(total|count)$/, "")));
  const faults = wrong(last.read);
  assert.ok(faults.length === 0, [...faults, ...[...names].map((name) => family(last, name))].join("\n"));
}

Then("the Orchestrator counted since then:", { timeout: 90_000 }, async function (this: E2EWorld, table: DataTable) {
  const before = noted.get(this);
  assert.ok(before, "a step noted the counts first");
  await assertSamples(this, table, before);
});

Then("the Orchestrator says now:", { timeout: 90_000 }, async function (this: E2EWorld, table: DataTable) {
  await assertSamples(this, table);
});
