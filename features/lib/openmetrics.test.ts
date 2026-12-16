import { test } from "node:test";
import assert from "node:assert/strict";
import { hasSample, readScrape, sampleSum, valuesNaming } from "./openmetrics.ts";

const TEXT = [
  "# TYPE jr2_runs_started counter",
  "# HELP jr2_runs_started Runs started.",
  'jr2_runs_started_total{workflow="guarded"} 1',
  'jr2_runs_started_total{workflow="ping"} 0',
  "# TYPE jr2_kube_relists counter",
  "jr2_kube_relists_total 0",
  "# TYPE jr2_gate_open_seconds histogram",
  'jr2_gate_open_seconds_bucket{workflow="intake",gate="finish",le="+Inf"} 1',
  'jr2_usage_cost_usd_total{workflow="a\\"b",agent="c\\\\d",model="e\\nf"} 4.5e-04',
  "# EOF",
  "",
].join("\n");

test("reads each sample with its labels and value, and the end mark", () => {
  const scrape = readScrape(TEXT);
  assert.equal(scrape.eof, true);
  assert.equal(scrape.samples.length, 5);
  assert.deepEqual(scrape.samples[0], { name: "jr2_runs_started_total", labels: { workflow: "guarded" }, value: 1 });
  assert.deepEqual(scrape.samples[2], { name: "jr2_kube_relists_total", labels: {}, value: 0 });
  assert.deepEqual(scrape.samples[3]!.labels, { workflow: "intake", gate: "finish", le: "+Inf" });
  assert.deepEqual(scrape.samples[4]!.labels, { workflow: 'a"b', agent: "c\\d", model: "e\nf" });
  assert.equal(scrape.samples[4]!.value, 0.00045);
});

test("a _created sample is a sample of its own, which a sum of the _total samples does not read", () => {
  const scrape = readScrape(
    [
      "# TYPE jr2_runs_started counter",
      'jr2_runs_started_total{workflow="ping"} 2.0',
      'jr2_runs_started_created{workflow="ping"} 1765792800.123',
      "# TYPE jr2_run_duration_seconds histogram",
      'jr2_run_duration_seconds_bucket{workflow="ping",status="done",le="+Inf"} 1',
      'jr2_run_duration_seconds_count{workflow="ping",status="done"} 1',
      'jr2_run_duration_seconds_sum{workflow="ping",status="done"} 3.0',
      'jr2_run_duration_seconds_created{workflow="ping",status="done"} 1765792800.500',
      "# EOF",
      "",
    ].join("\n"),
  );
  assert.equal(sampleSum(scrape, "jr2_runs_started_total", { workflow: "ping" }), 2);
  assert.equal(sampleSum(scrape, "jr2_runs_started_created", { workflow: "ping" }), 1765792800.123);
  assert.equal(sampleSum(scrape, "jr2_run_duration_seconds_count"), 1);
  assert.equal(sampleSum(scrape, "jr2_run_duration_seconds_created"), 1765792800.5);
});

test("a text with no end mark is read as such", () => {
  assert.equal(readScrape("jr2_kube_relists_total 0\n").eof, false);
  assert.equal(readScrape("# EOF").eof, false, "the end mark ends with a newline");
});

test("a line that is not a sample throws", () => {
  assert.throws(() => readScrape('jr2_x{workflow="a" 1\n# EOF\n'), /not a sample line/);
});

test("sums and finds samples by name and labels", () => {
  const scrape = readScrape(TEXT);
  assert.equal(sampleSum(scrape, "jr2_runs_started_total"), 1);
  assert.equal(sampleSum(scrape, "jr2_runs_started_total", { workflow: "ping" }), 0);
  assert.equal(sampleSum(scrape, "jr2_absent_total"), 0);
  assert.equal(hasSample(scrape, "jr2_runs_started_total", { workflow: "ping" }), true);
  assert.equal(hasSample(scrape, "jr2_runs_started_total", { workflow: "other" }), false);
});

test("names each label value that holds an id", () => {
  const scrape = readScrape('jr2_x_total{workflow="w",agent="r-123/root/coder"} 1\n# EOF\n');
  assert.deepEqual(valuesNaming(scrape, ["r-123"]), ['jr2_x_total{agent="r-123/root/coder"}']);
  assert.deepEqual(valuesNaming(scrape, ["r-999", ""]), []);
});

test("reads the exemplar of a bucket line apart from the sample's labels", () => {
  const trace = "0b6e0c8e4f0b4c4e9a7a6a1f2d3c4b5a";
  const run = "0b6e0c8e-4f0b-4c4e-9a7a-6a1f2d3c4b5a";
  const scrape = readScrape(
    [
      `jr2_turn_duration_seconds_bucket{workflow="w",agent="coder",le="5.0"} 3 # {trace_id="${trace}",run_id="${run}"} 2.5 1765792800.123`,
      'jr2_turn_duration_seconds_bucket{workflow="w",agent="coder",le="+Inf"} 4 # {run_id="r-1"} 12.0',
      'jr2_turn_duration_seconds_count{workflow="w",agent="coder"} 4',
      "# EOF",
      "",
    ].join("\n"),
  );
  assert.deepEqual(scrape.samples[0], {
    name: "jr2_turn_duration_seconds_bucket",
    labels: { workflow: "w", agent: "coder", le: "5.0" },
    value: 3,
    exemplar: { labels: { trace_id: trace, run_id: run }, value: 2.5, time: 1765792800.123 },
  });
  assert.deepEqual(scrape.samples[1]!.exemplar, { labels: { run_id: "r-1" }, value: 12 });
  assert.equal(scrape.samples[2]!.exemplar, undefined);
  // The exemplar's run id is not a label value of the sample.
  assert.deepEqual(valuesNaming(scrape, [run, "r-1"]), []);
  assert.throws(() => readScrape('jr2_x_bucket{le="1.0"} 1 # run_id="r" 1\n# EOF\n'), /not an exemplar/);
  assert.throws(() => readScrape('jr2_x_bucket{le="1.0"} 1 # {run_id="r"}\n# EOF\n'), /not an exemplar/);
});
