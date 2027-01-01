// Steps for the spans of the Orchestrator (ADR-0087), as a trace store reads them: an OTLP collector
// in the test process (`lib/otlp-collector.ts`) that the instance's `traces.endpoint` names. The
// host-booted tier writes the collector's URL into the scenario's `jr2.config.ts` before the
// publish; the @kind tier has one collector for each scenario (`World.setupKind`). A run is one
// trace, and its trace id is the run id with no dashes.

import { Given, Then, When, type DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { traceIdOf } from "@jr2/orchestrator/internal";
import { readScrape, type Sample } from "../lib/openmetrics.ts";
import { startCollector, type CollectedSpan, type Collector } from "../lib/otlp-collector.ts";
import type { E2EWorld } from "./world.ts";

/**
 * How long a step waits for a span. A Turn's span waits for its Usage for at most 30 s after the
 * Turn's end, and a root span for at most 30 s after the run's end; then the exporter sends on its
 * 2 s timer. So each wait is longer than those bounds.
 */
const SPAN_WAIT_MS = 60_000;

/**
 * How long a step waits to see that a run sends no span. A run with no Turn sends its root at the
 * next tick after its end, and the exporter sends it at most 2 s later: a wait of 10 s covers both.
 */
const NO_SPAN_WAIT_MS = 10_000;

/** The line of the config that names the endpoint, as this file writes it. */
const TRACES_LINE = /\n {2}traces: \{ endpoint: "[^"]*" \},/;

/** What a scenario carries between the steps of this file. */
type Carried = { timed?: { ms: number; status: string } };
const carried = new WeakMap<E2EWorld, Carried>();
const carry = (world: E2EWorld): Carried => {
  let c = carried.get(world);
  if (!c) carried.set(world, (c = {}));
  return c;
};

function collectorOf(world: E2EWorld): Collector {
  assert.ok(world.traces, "the scenario has a trace collector");
  return world.traces;
}

function runOf(world: E2EWorld): string {
  assert.ok(world.runId, "a runId was carried from a prior step");
  return world.runId;
}

/** The spans of one run's trace that the collector has now. */
function spansOfRun(world: E2EWorld, runId: string): CollectedSpan[] {
  const trace = traceIdOf(runId);
  return collectorOf(world)
    .spans()
    .filter((s) => s.traceId === trace);
}

/** What the collector holds, for a failure message. */
function shown(spans: readonly CollectedSpan[]): string {
  return JSON.stringify(
    spans.map((s) => ({ name: s.name, spanId: s.spanId, parent: s.parentSpanId, attributes: s.attributes })),
    (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v),
    1,
  );
}

/** Wait until the collector has a span of `runId`'s trace that `holds`, and give it. */
async function waitForSpan(
  world: E2EWorld,
  runId: string,
  what: string,
  holds: (span: CollectedSpan, all: readonly CollectedSpan[]) => boolean,
): Promise<CollectedSpan> {
  for (const deadline = Date.now() + SPAN_WAIT_MS; ; ) {
    const all = spansOfRun(world, runId);
    const found = all.find((s) => holds(s, all));
    if (found) return found;
    if (Date.now() >= deadline) {
      throw new Error(`the collector got no ${what} of run ${runId} in ${SPAN_WAIT_MS} ms; it has:\n${shown(all)}`);
    }
    await sleep(200);
  }
}

/** The root span of `runId`: the span of its trace with no parent. */
async function rootOf(world: E2EWorld, runId: string): Promise<CollectedSpan> {
  return waitForSpan(world, runId, "root span", (s) => s.parentSpanId === undefined);
}

/** A table of `| attribute | value |` rows, each value typed as the span's own value is. */
function assertAttributes(span: CollectedSpan, table: DataTable): void {
  for (const { attribute, value } of table.hashes() as Array<{ attribute: string; value: string }>) {
    const got = span.attributes[attribute!];
    assert.notEqual(got, undefined, `the span "${span.name}" has ${attribute}: ${JSON.stringify(span.attributes)}`);
    assert.equal(String(got), value, `${attribute} of the span "${span.name}"`);
  }
}

/** Write the collector's URL into the instance's config as `traces.endpoint`, as an author does. */
async function writeEndpoint(world: E2EWorld, url: string): Promise<void> {
  const config = join(world.dir, "jr2.config.ts");
  const text = (await readFile(config, "utf8")).replace(TRACES_LINE, "");
  const set = text.replace(
    "export default defineConfig({",
    `export default defineConfig({\n  traces: { endpoint: ${JSON.stringify(url)} },`,
  );
  assert.notEqual(set, text, "the scaffolded config has a defineConfig call to set traces in");
  await writeFile(config, set);
}

async function giveCollector(world: E2EWorld, hang: boolean): Promise<void> {
  const collector = await startCollector({ hang });
  world.traces = collector;
  world.closers.push(() => collector.close());
  await writeEndpoint(world, collector.url);
}

// --- given ---------------------------------------------------------------------------------------

Given("the instance sends its traces to a collector of this scenario", async function (this: E2EWorld) {
  await giveCollector(this, false);
});

Given(
  "the instance sends its traces to a collector of this scenario that never answers",
  async function (this: E2EWorld): Promise<void> {
    await giveCollector(this, true);
  },
);

// --- when ----------------------------------------------------------------------------------------

When("I publish the instance's config with no traces endpoint", async function (this: E2EWorld): Promise<void> {
  const config = join(this.dir, "jr2.config.ts");
  const text = await readFile(config, "utf8");
  const removed = text.replace(TRACES_LINE, "");
  assert.notEqual(removed, text, "the config named a traces endpoint");
  await writeFile(config, removed);
  await this.publish();
});

When(
  "I run {string} with message {string} and time it",
  async function (this: E2EWorld, wf: string, message: string): Promise<void> {
    const started = performance.now();
    const r = await this.runCli(["run", wf, "--input", JSON.stringify({ message })]);
    const ms = performance.now() - started;
    assert.equal(r.code, 0, r.stderr);
    const s = this.resultJson<{ runId: string; status: string }>();
    this.runId = s.runId;
    carry(this).timed = { ms, status: s.status };
  },
);

// --- then ----------------------------------------------------------------------------------------

Then(
  "the collector gets the root span {string} of the run, with the attributes:",
  async function (this: E2EWorld, name: string, table: DataTable): Promise<void> {
    const runId = runOf(this);
    const root = await rootOf(this, runId);
    assert.equal(root.name, name);
    assert.equal(root.kind, 1, "every span is INTERNAL");
    assert.equal(root.attributes["jr2.run.id"], runId);
    assert.ok(root.end >= root.start, "the root ends after it starts");
    assertAttributes(root, table);
  },
);

Then("the run's trace id is the run id with no dashes", function (this: E2EWorld): void {
  const runId = runOf(this);
  assert.match(runId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "a run id is a UUID");
  const spans = spansOfRun(this, runId);
  assert.ok(spans.length > 0, "the collector has spans of the run");
  for (const s of spans) assert.equal(s.traceId, runId.replaceAll("-", ""), `the trace id of "${s.name}"`);
});

Then(
  "the collector gets the span {string} under the run's root span, with the attributes:",
  async function (this: E2EWorld, name: string, table: DataTable): Promise<void> {
    const runId = runOf(this);
    const root = await rootOf(this, runId);
    const span = await waitForSpan(this, runId, `span "${name}"`, (s) => s.name === name);
    assert.equal(span.parentSpanId, root.spanId, `the parent of "${name}" is the root`);
    assert.equal(span.kind, 1, "every span is INTERNAL");
    assertAttributes(span, table);
  },
);

Then(
  "the collector gets the span {string} under the span {string} of the run",
  async function (this: E2EWorld, name: string, parent: string): Promise<void> {
    const runId = runOf(this);
    // A run can have more than one of each name: a look reads again, and each read is an Effect.
    const isUnder = (s: CollectedSpan, above: CollectedSpan): boolean =>
      above.name === parent && above.spanId === s.parentSpanId;
    const span = await waitForSpan(
      this,
      runId,
      `span "${name}" under a span "${parent}"`,
      (s, all) => s.name === name && all.some((above) => isUnder(s, above)),
    );
    const above = spansOfRun(this, runId).find((s) => isUnder(span, s))!;
    assert.ok(span.start >= above.start && span.end <= above.end, `"${name}" is inside "${parent}"`);
    if (name.startsWith("tool ")) assert.equal(span.attributes["jr2.tool.name"], name.slice("tool ".length));
  },
);

// T1: a span holds ids, names of the Machine, outcome words and Usage, never a text of a
// conversation, a tool's arguments or a Caller's name.
Then("no span of the run holds the text {string}", function (this: E2EWorld, text: string): void {
  const spans = spansOfRun(this, runOf(this));
  assert.ok(spans.length > 0, "the collector has spans of the run");
  for (const s of spans) {
    const values = [
      s.name,
      ...Object.values(s.attributes),
      ...s.events.flatMap((e) => [e.name, ...Object.values(e.attributes)]),
    ].map(String);
    for (const v of values) assert.ok(!v.includes(text), `the span "${s.name}" holds "${text}": ${v}`);
  }
});

Then(
  "the collector gets the span {string} of the dispatcher, under its root span",
  async function (this: E2EWorld, name: string): Promise<void> {
    const runId = runOf(this);
    const root = await rootOf(this, runId);
    const span = await waitForSpan(this, runId, `span "${name}"`, (s) => s.name === name);
    assert.equal(span.parentSpanId, root.spanId);
    assert.equal(span.attributes["jr2.effect.outcome"], "settled");
    assert.equal(span.status, undefined, "a settled Effect is not an error");
  },
);

Then(
  "the root span of the dispatched run links to the dispatcher's span {string}",
  async function (this: E2EWorld, name: string): Promise<void> {
    const caller = runOf(this);
    const effect = await waitForSpan(this, caller, `span "${name}"`, (s) => s.name === name);
    const callerTrace = traceIdOf(caller);
    // The dispatched run is a trace of its own: its root names the caller in its link and in
    // `jr2.starter.run`.
    let found: CollectedSpan | undefined;
    for (const deadline = Date.now() + SPAN_WAIT_MS; !found && Date.now() < deadline; ) {
      found = collectorOf(this)
        .spans()
        .find((s) => s.parentSpanId === undefined && s.attributes["jr2.starter.run"] === caller);
      if (!found) await sleep(200);
    }
    assert.ok(found, `no root span names ${caller} as its starter run: ${shown(collectorOf(this).spans())}`);
    assert.notEqual(found.traceId, callerTrace, "the dispatched run is a trace of its own");
    assert.equal(found.traceId, traceIdOf(String(found.attributes["jr2.run.id"])));
    assert.equal(found.name, "run intake");
    assert.equal(found.attributes["jr2.run.starter"], "run");
    assert.deepEqual(found.links, [{ traceId: callerTrace, spanId: effect.spanId }]);
  },
);

Then(
  "a scrape of the metrics port has a {string} bucket line of {string} whose exemplar names the run's trace",
  async function (this: E2EWorld, metric: string, workflow: string): Promise<void> {
    const runId = runOf(this);
    const url = this.announced?.metrics;
    assert.ok(url, `the boot announces the metrics URL: ${JSON.stringify(this.announced)}`);
    const mine = (s: Sample): boolean =>
      s.name === `${metric}_bucket` && s.labels.workflow === workflow && s.exemplar?.labels.run_id === runId;
    let found: Sample | undefined;
    let text = "";
    for (const deadline = Date.now() + 20_000; !found && Date.now() < deadline; ) {
      text = await (await fetch(url)).text();
      found = readScrape(text).samples.find(mine);
      if (!found) await sleep(200);
    }
    assert.ok(found, `no bucket line of ${metric} names the run ${runId}:\n${text}`);
    assert.deepEqual(found.exemplar?.labels, { trace_id: traceIdOf(runId), run_id: runId });
    assert.ok(found.exemplar?.time !== undefined, "the exemplar has its time");
  },
);

Then("the collector holds a send that it does not answer", async function (this: E2EWorld): Promise<void> {
  const collector = collectorOf(this);
  for (const deadline = Date.now() + SPAN_WAIT_MS; collector.posts() === 0 && Date.now() < deadline; ) {
    await sleep(200);
  }
  assert.ok(collector.posts() > 0, "the Orchestrator sent to the collector");
});

Then(
  "the timed run ended {string} in less than {int} seconds",
  function (this: E2EWorld, status: string, seconds: number): void {
    const timed = carry(this).timed;
    assert.ok(timed, "a prior step timed a run");
    assert.equal(timed.status, status);
    assert.ok(timed.ms < seconds * 1000, `the run took ${Math.round(timed.ms)} ms`);
  },
);

Then("the collector gets no span of the run", async function (this: E2EWorld): Promise<void> {
  const runId = runOf(this);
  await sleep(NO_SPAN_WAIT_MS);
  assert.deepEqual(spansOfRun(this, runId), [], "a run after the endpoint was removed sends nothing");
});
