// The metrics (ADR-0087): the table, the label rule of the registry, the zeros at the start, the
// bound on series, the levels, the `_created` samples, and the OpenMetrics text.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  canonicalNumber,
  createMetrics,
  escapeText,
  HOOK_RESULTS,
  HTTP_CLASSES,
  LABEL_NAMES,
  MAX_SERIES,
  METRICS,
  NAME_LABELS,
  RUN_DURATION_BUCKETS,
  writeOpenMetrics,
  ZEROED_FOR_WORKFLOW,
  type MetricDef,
} from "../../src/telemetry/metrics.ts";
import { RESTORE_OUTCOMES, SAVE_KINDS } from "../../src/turns/tap.ts";
import { ENDED_STATUSES } from "../../src/runs/run-list.ts";
import { INCIDENT_KINDS } from "../../src/turns/incidents.ts";

const table: readonly MetricDef[] = METRICS;
const RESERVED = ["_total", "_count", "_sum", "_bucket", "_info", "_created", "_gcount", "_gsum"];

/** The sample names of a family, as a query uses them. */
function sampleNames(def: MetricDef): string[] {
  if (def.type === "counter") return [`${def.name}_total`];
  if (def.type === "info") return [`${def.name}_info`];
  if (def.type === "histogram") return [`${def.name}_bucket`, `${def.name}_count`, `${def.name}_sum`];
  return [def.name];
}

/** The lines of `text` that are samples of the family `name` (not its metadata), with no `_created`
 * line. */
function samples(text: string, name: string): string[] {
  return text
    .split("\n")
    .filter((line) => !line.startsWith("#") && line.startsWith(name) && !line.startsWith(`${name}_created`));
}

/** The `_created` lines of the family `name`. */
function created(text: string, name: string): string[] {
  return text.split("\n").filter((line) => line.startsWith(`${name}_created`));
}

test("the table: unique names with the prefix, no reserved suffix, and no name that is another family's sample", () => {
  const names = table.map((d) => d.name);
  assert.equal(new Set(names).size, names.length);
  const sampled = new Set(table.flatMap(sampleNames));
  for (const def of table) {
    assert.match(def.name, /^jr2_[a-z][a-z0-9_]*[a-z0-9]$/, def.name);
    for (const suffix of RESERVED) assert.ok(!def.name.endsWith(suffix), `${def.name} ends in ${suffix}`);
    assert.ok(!sampled.has(def.name) || sampleNames(def).includes(def.name), `${def.name} is a sample name`);
  }
});

test("the table: a unit is the end of the name, and an info family has no unit", () => {
  for (const def of table) {
    if (def.unit) assert.ok(def.name.endsWith(`_${def.unit}`), `${def.name} has the unit ${def.unit}`);
    if (def.type === "info") assert.equal(def.unit, undefined);
  }
  assert.equal(table.find((d) => d.name === "jr2_usage_cost_usd")?.type, "counter");
  assert.equal(table.find((d) => d.name === "jr2_kit")?.type, "info");
});

test("the table: each label is in the union, and is a name label or has words; words only for its labels", () => {
  const union = new Set<string>(LABEL_NAMES);
  for (const def of table) {
    assert.equal(new Set(def.labels).size, def.labels.length, def.name);
    for (const label of def.labels) {
      assert.ok(union.has(label), `${def.name}: ${label}`);
      const words = def.words?.[label];
      if (NAME_LABELS.includes(label)) assert.equal(words, undefined, `${def.name}: ${label} is a name label`);
      else assert.ok(words && words.length > 0, `${def.name}: ${label} has no words`);
      if (words) assert.equal(new Set(words).size, words.length, `${def.name}: ${label} repeats a word`);
    }
    for (const label of Object.keys(def.words ?? {})) assert.ok(def.labels.includes(label as never), def.name);
  }
});

test("the table: buckets on each histogram and on nothing else, ascending; each metric has help and a reader", () => {
  for (const def of table) {
    if (def.type === "histogram") {
      assert.ok(def.buckets && def.buckets.length > 0, def.name);
      for (let i = 1; i < def.buckets.length; i++) assert.ok(def.buckets[i]! > def.buckets[i - 1]!, def.name);
    } else assert.equal(def.buckets, undefined, def.name);
    assert.match(def.help, /^[A-Z].*\.$/, def.name);
    assert.ok(!def.help.includes("\n"), def.name);
    assert.ok(def.reader.trim().length > 0, def.name);
  }
});

test("the table: the renamed families and the words of the rulings", () => {
  const names = new Set(table.map((d) => d.name));
  assert.ok(names.has("jr2_custodian_refusals") && !names.has("jr2_sandbox_refusals"));
  assert.ok(!names.has("jr2_info") && !names.has("jr2_metrics_dropped_series"));
  const def = (name: string) => table.find((d) => d.name === name)!;
  assert.deepEqual(def("jr2_turns_ended").words?.cause, ["pick", "aborted", "fault"]);
  assert.deepEqual(def("jr2_usage_unknown_submissions").labels, ["workflow"]);
  assert.deepEqual(def("jr2_settlements").words?.error, [
    "none",
    "submission_aborted",
    "runaway",
    "harness_restarted",
    "submission_failed",
    "other",
  ]);
  assert.match(def("jr2_workspace_peak_memory_ratio").help, /Sandbox Image's container/);
  assert.match(def("jr2_dial_retries").help, /exec is not counted/);
  assert.match(def("jr2_pool_held_items").help, /live runs of the standing Workflows/);
});

test("canonicalNumber writes Prometheus's canonical form", () => {
  const cases: Array<[number, string]> = [
    [0, "0.0"],
    [1, "1.0"],
    [-1, "-1.0"],
    [0.5, "0.5"],
    [2.5, "2.5"],
    [0.001, "0.001"],
    [0.0001, "0.0001"],
    [0.00001, "1e-05"],
    [1000, "1000.0"],
    [14400, "14400.0"],
    [250000, "250000.0"],
    [604800, "604800.0"],
    [1e6, "1e+06"],
    [5e6, "5e+06"],
    [2.5e7, "2.5e+07"],
    [1234567, "1.234567e+06"],
    [1e21, "1e+21"],
    [Number.POSITIVE_INFINITY, "+Inf"],
    [Number.NEGATIVE_INFINITY, "-Inf"],
    [Number.NaN, "NaN"],
  ];
  for (const [n, text] of cases) assert.equal(canonicalNumber(n), text, String(n));
});

test("escapeText escapes a backslash, a quote and a newline", () => {
  assert.equal(escapeText('a\\b"c\nd'), 'a\\\\b\\"c\\nd');
});

test("the writer gives the OpenMetrics text of each kind of family", () => {
  const defs: MetricDef[] = [
    { name: "jr2_things", type: "counter", help: 'Things with "quotes".', labels: ["workflow"], reader: "r" },
    { name: "jr2_spent_usd", type: "counter", help: "Money.", unit: "usd", labels: [], reader: "r" },
    { name: "jr2_level", type: "gauge", help: "A level.", labels: ["state"], words: { state: ["a"] }, reader: "r" },
    {
      name: "jr2_wait_seconds",
      type: "histogram",
      help: "A wait.",
      unit: "seconds",
      labels: ["workflow"],
      buckets: [0.5, 1, 1e6],
      reader: "r",
    },
    { name: "jr2_kit", type: "info", help: "The version.", labels: ["version"], reader: "r" },
    { name: "jr2_empty", type: "gauge", help: "None now.", labels: [], reader: "r" },
  ];
  const text = writeOpenMetrics(defs, {
    counter: (name) =>
      name === "jr2_things"
        ? [
            { values: ['b"\\\n'], value: 2, created: 1_765_792_800_500 },
            { values: ["a"], value: 0, created: 1_765_792_800_000 },
          ]
        : [{ values: [], value: 0.25 }],
    gauge: (name) => (name === "jr2_level" ? [{ values: ["a"], value: 3 }] : []),
    histogram: () => [{ values: ["w"], counts: [1, 0, 2, 1], sum: 12.5, created: 1_765_792_801_234 }],
    info: () => [{ values: ["0.11.0"], value: 1 }],
  });
  const expected = [
    "# TYPE jr2_things counter",
    '# HELP jr2_things Things with \\"quotes\\".',
    'jr2_things_total{workflow="a"} 0.0',
    'jr2_things_created{workflow="a"} 1765792800.000',
    'jr2_things_total{workflow="b\\"\\\\\\n"} 2.0',
    'jr2_things_created{workflow="b\\"\\\\\\n"} 1765792800.500',
    "# TYPE jr2_spent_usd counter",
    "# UNIT jr2_spent_usd usd",
    "# HELP jr2_spent_usd Money.",
    "jr2_spent_usd_total 0.25",
    "# TYPE jr2_level gauge",
    "# HELP jr2_level A level.",
    'jr2_level{state="a"} 3.0',
    "# TYPE jr2_wait_seconds histogram",
    "# UNIT jr2_wait_seconds seconds",
    "# HELP jr2_wait_seconds A wait.",
    'jr2_wait_seconds_bucket{workflow="w",le="0.5"} 1',
    'jr2_wait_seconds_bucket{workflow="w",le="1.0"} 1',
    'jr2_wait_seconds_bucket{workflow="w",le="1e+06"} 3',
    'jr2_wait_seconds_bucket{workflow="w",le="+Inf"} 4',
    'jr2_wait_seconds_count{workflow="w"} 4',
    'jr2_wait_seconds_sum{workflow="w"} 12.5',
    'jr2_wait_seconds_created{workflow="w"} 1765792801.234',
    "# TYPE jr2_kit info",
    "# HELP jr2_kit The version.",
    'jr2_kit_info{version="0.11.0"} 1',
    "# TYPE jr2_empty gauge",
    "# HELP jr2_empty None now.",
    "# EOF",
    "",
  ].join("\n");
  assert.equal(text, expected);
});

test("the registry starts at 0 each counter with no label and each label set of fixed words only", () => {
  const text = createMetrics({ version: "0.11.0" }).text();
  assert.deepEqual(samples(text, "jr2_kube_relists"), ["jr2_kube_relists_total 0.0"]);
  assert.deepEqual(samples(text, "jr2_dial_retries"), ["jr2_dial_retries_total 0.0"]);
  assert.deepEqual(
    samples(text, "jr2_http_responses"),
    HTTP_CLASSES.map((c) => `jr2_http_responses_total{class="${c}"} 0.0`),
  );
  assert.equal(samples(text, "jr2_save_failures").length, SAVE_KINDS.length);
  assert.equal(samples(text, "jr2_restored_runs").length, RESTORE_OUTCOMES.length);
  // A label set with a name in it starts at its first event.
  assert.deepEqual(samples(text, "jr2_runs_started"), []);
  assert.deepEqual(samples(text, "jr2_hook_deliveries"), []);
  assert.deepEqual(samples(text, "jr2_kit"), ['jr2_kit_info{version="0.11.0"} 1']);
  assert.ok(text.endsWith("# EOF\n"));
  // Each family is written, in the table's order.
  const families = text
    .split("\n")
    .filter((l) => l.startsWith("# TYPE "))
    .map((l) => l.split(" ")[2]);
  assert.deepEqual(
    families,
    table.map((d) => d.name),
  );
});

test("the zeros of a Workflow: each counter whose labels are workflow and at most one label of fixed words", () => {
  const qualifies = (def: MetricDef): boolean => {
    const others = def.labels.filter((label) => label !== "workflow");
    return (
      def.type === "counter" &&
      def.labels.includes("workflow") &&
      others.length <= 1 &&
      others.every((label) => def.words?.[label])
    );
  };
  // Most Workflows have no Pool and no Script.
  const parts = ["jr2_script_programs_ended", "jr2_pools_ended"];
  assert.deepEqual(
    [...ZEROED_FOR_WORKFLOW, ...parts].sort(),
    table
      .filter(qualifies)
      .map((d) => d.name)
      .sort(),
  );
  // jr2_effects_ended has two labels of fixed words, and most of their pairs never happen.
  const effects = table.find((d) => d.name === "jr2_effects_ended")!;
  assert.ok(!ZEROED_FOR_WORKFLOW.includes("jr2_effects_ended") && effects.labels.length === 3);
  // The series of one Workflow: 1 + 6 statuses + 1 + 8 Incident kinds + 3 refusal reasons = 19.
  const metrics = createMetrics({ version: "v" });
  metrics.workflows(() => ["ticket"]);
  const text = metrics.text();
  const zeros = ZEROED_FOR_WORKFLOW.flatMap((name) => samples(text, name));
  assert.equal(zeros.length, 19);
  assert.ok(zeros.every((l) => l.includes('workflow="ticket"') && l.endsWith(" 0.0")));
});

test("a Workflow registered now has its counts at 0, once", () => {
  const metrics = createMetrics({ version: "v" });
  metrics.counter("jr2_runs_started").add({ workflow: "ticket" });
  metrics.workflows(() => ["ticket", "ticket"]);
  const text = metrics.text();
  assert.deepEqual(samples(text, "jr2_runs_started"), ['jr2_runs_started_total{workflow="ticket"} 1.0']);
  assert.equal(samples(text, "jr2_runs_ended").length, ENDED_STATUSES.length);
  assert.ok(samples(text, "jr2_runs_ended").every((l) => l.endsWith(" 0.0")));
  assert.equal(samples(text, "jr2_incidents").length, INCIDENT_KINDS.length);
  assert.deepEqual(samples(text, "jr2_usage_unknown_submissions"), [
    'jr2_usage_unknown_submissions_total{workflow="ticket"} 0.0',
  ]);
  assert.deepEqual(samples(text, "jr2_custodian_refusals"), [
    'jr2_custodian_refusals_total{workflow="ticket",reason="dial_guard"} 0.0',
    'jr2_custodian_refusals_total{workflow="ticket",reason="dns"} 0.0',
    'jr2_custodian_refusals_total{workflow="ticket",reason="egress"} 0.0',
  ]);
});

test("the zeros of many Workflows never meet the bound, and a Workflow that is dropped loses them", () => {
  const lines: string[] = [];
  const metrics = createMetrics({ version: "v", log: (line) => lines.push(line) });
  let registered = Array.from({ length: 200 }, (_, i) => `w${i}`);
  metrics.workflows(() => registered);
  metrics.counter("jr2_incidents").add({ workflow: "w199", kind: "memory-kill" });
  let text = metrics.text();
  assert.ok(text.includes('jr2_incidents_total{workflow="w199",kind="memory-kill"} 1.0\n'));
  assert.equal(samples(text, "jr2_incidents").length, 200 * INCIDENT_KINDS.length);
  assert.deepEqual(lines, [], "no bound was met");
  registered = ["w199"];
  text = metrics.text();
  assert.equal(samples(text, "jr2_runs_started").length, 1);
  assert.ok(!text.includes('workflow="w0"'));
});

test("a Workflow source that throws loses its zeros, and says so once", () => {
  const lines: string[] = [];
  const metrics = createMetrics({ version: "v", log: (line) => lines.push(line) });
  metrics.workflows(() => {
    throw new Error("broken");
  });
  assert.equal(samples(metrics.text(), "jr2_runs_started").length, 0);
  metrics.text();
  assert.equal(lines.filter((l) => l.includes("metrics-level-failed")).length, 1);
});

test("the label rule: a word not in the list counts as other, an absent or empty name as unknown", () => {
  const metrics = createMetrics({ version: "v" });
  metrics.counter("jr2_runs_ended").add({ workflow: "", status: "exploded" });
  metrics.counter("jr2_runs_ended").add({ status: "done" });
  metrics.counter("jr2_hook_deliveries").add({ hook: "github", result: "delivered" });
  metrics.counter("jr2_hook_deliveries").add({ hook: "unknown", result: "made-up" });
  metrics.counter("jr2_settlements").add({ workflow: "w", agent: "chart", outcome: "ended", error: "boom" });
  // A label that the metric does not have is not written.
  metrics.counter("jr2_turn_nudges").add({ workflow: "w", agent: "coder", model: "m" } as never);
  const text = metrics.text();
  assert.deepEqual(samples(text, "jr2_runs_ended"), [
    'jr2_runs_ended_total{workflow="unknown",status="done"} 1.0',
    'jr2_runs_ended_total{workflow="unknown",status="other"} 1.0',
  ]);
  assert.deepEqual(samples(text, "jr2_hook_deliveries"), [
    'jr2_hook_deliveries_total{hook="github",result="delivered"} 1.0',
    'jr2_hook_deliveries_total{hook="unknown",result="other"} 1.0',
  ]);
  assert.deepEqual(samples(text, "jr2_settlements"), [
    'jr2_settlements_total{workflow="w",agent="chart",outcome="ended",error="other"} 1.0',
  ]);
  assert.deepEqual(samples(text, "jr2_turn_nudges"), ['jr2_turn_nudges_total{workflow="w",agent="coder"} 1.0']);
  assert.ok(HOOK_RESULTS.includes("not-declared"));
});

test("a count or an observation that is not a finite number of 0 or more counts nothing", () => {
  const metrics = createMetrics({ version: "v" });
  const c = metrics.counter("jr2_usage_unknown_submissions");
  c.add({ workflow: "w" }, -1);
  c.add({ workflow: "w" }, Number.NaN);
  c.add({ workflow: "w" }, Number.POSITIVE_INFINITY);
  metrics.histogram("jr2_turn_duration_seconds").observe({ workflow: "w", agent: "a" }, Number.NaN);
  metrics.histogram("jr2_turn_duration_seconds").observe({ workflow: "w", agent: "a" }, -5);
  const text = metrics.text();
  assert.deepEqual(samples(text, "jr2_usage_unknown_submissions"), []);
  assert.deepEqual(samples(text, "jr2_turn_duration_seconds"), []);
});

test("a histogram writes cumulative buckets, and each bucket's line ends with the exemplar of its last observation", () => {
  const metrics = createMetrics({ version: "v", now: () => 1_765_792_800_000 });
  const h = metrics.histogram("jr2_workspace_peak_memory_ratio");
  const trace = "0b6e0c8e4f0b4c4e9a7a6a1f2d3c4b5a";
  h.observe({ workflow: "w" }, 0.2, { runId: "run-0", at: 1_765_792_700_000 });
  h.observe({ workflow: "w" }, 0.3, { runId: "run-1", traceId: trace, at: 1_765_792_800_123 });
  h.observe({ workflow: "w" }, 1.2, { runId: "run-2" });
  h.observe({ workflow: "w" }, 0.05);
  const text = metrics.text();
  assert.deepEqual(samples(text, "jr2_workspace_peak_memory_ratio"), [
    'jr2_workspace_peak_memory_ratio_bucket{workflow="w",le="0.1"} 1',
    'jr2_workspace_peak_memory_ratio_bucket{workflow="w",le="0.25"} 2 # {run_id="run-0"} 0.2 1765792700.000',
    `jr2_workspace_peak_memory_ratio_bucket{workflow="w",le="0.5"} 3 # {trace_id="${trace}",run_id="run-1"} 0.3 1765792800.123`,
    'jr2_workspace_peak_memory_ratio_bucket{workflow="w",le="0.75"} 3',
    'jr2_workspace_peak_memory_ratio_bucket{workflow="w",le="0.9"} 3',
    'jr2_workspace_peak_memory_ratio_bucket{workflow="w",le="1.0"} 3',
    'jr2_workspace_peak_memory_ratio_bucket{workflow="w",le="+Inf"} 4 # {run_id="run-2"} 1.2 1765792800.000',
    'jr2_workspace_peak_memory_ratio_count{workflow="w"} 4',
    'jr2_workspace_peak_memory_ratio_sum{workflow="w"} 1.75',
  ]);
  // No `_count` or `_sum` line and no other family carries an exemplar.
  for (const line of text.split("\n")) if (line.includes(" # {")) assert.match(line, /_bucket\{/);
});

test("an exemplar is the OpenMetrics form; the last of a bucket wins; one over 128 code points is not kept", () => {
  const metrics = createMetrics({ version: "v" });
  const h = metrics.histogram("jr2_workspace_peak_memory_ratio");
  h.observe({ workflow: "w" }, 0.3, { runId: "run-a", at: 1_000 });
  h.observe({ workflow: "w" }, 0.4, { runId: "run-b", at: 2_000 });
  // `trace_id` + 32 + `run_id` + 88 = 134 code points: over the bound, so run-b's stays.
  h.observe({ workflow: "w" }, 0.45, { runId: "r".repeat(88), traceId: "a".repeat(32), at: 3_000 });
  // 120 code points with no trace id: kept.
  h.observe({ workflow: "x" }, 0.3, { runId: "é".repeat(122), at: 4_000 });
  const lines = metrics.text().split("\n");
  const bucket = lines.find((l) => l.startsWith('jr2_workspace_peak_memory_ratio_bucket{workflow="w",le="0.5"}'));
  assert.equal(bucket, 'jr2_workspace_peak_memory_ratio_bucket{workflow="w",le="0.5"} 3 # {run_id="run-b"} 0.4 2.000');
  assert.ok(lines.some((l) => l.includes(`run_id="${"é".repeat(122)}"`)));
  // A strict parse of each exemplar: labels, a number, a time in seconds with 3 decimals.
  const form = /^\S+\{[^}]*\} \d+ # \{(?:trace_id="[0-9a-f]{32}",)?run_id="(?:[^"\\]|\\.)*"\} \S+ \d+\.\d{3}$/u;
  for (const line of lines) if (line.includes(" # {")) assert.match(line, form);
});

test("a metric keeps at most MAX_SERIES series, and its first drop prints one line", () => {
  const lines: string[] = [];
  const metrics = createMetrics({ version: "v", log: (line) => lines.push(line) });
  const c = metrics.counter("jr2_runs_started");
  for (let i = 0; i < MAX_SERIES + 5; i++) c.add({ workflow: `w${i}` });
  c.add({ workflow: "w0" });
  const text = metrics.text();
  assert.equal(samples(text, "jr2_runs_started").length, MAX_SERIES);
  assert.ok(samples(text, "jr2_runs_started").includes('jr2_runs_started_total{workflow="w0"} 2.0'));
  assert.deepEqual(lines, ["jr2.orchestrator action=metrics-series-bound metric=jr2_runs_started"]);
});

test("levels are read at each scrape, add up by series, and a source that throws prints one line", () => {
  const lines: string[] = [];
  const metrics = createMetrics({ version: "v", log: (line) => lines.push(line) });
  let live = 1;
  metrics.levels(() => [
    { metric: "jr2_runs_live", labels: { workflow: "w" }, value: live },
    { metric: "jr2_runs_live", labels: { workflow: "w" }, value: 1 },
    { metric: "jr2_standing_workflows", labels: { state: "asleep" }, value: 1 },
    { metric: "jr2_kube_relists", value: 3 },
  ]);
  metrics.levels(() => {
    throw new Error("broken");
  });
  assert.deepEqual(samples(metrics.text(), "jr2_runs_live"), ['jr2_runs_live{workflow="w"} 2.0']);
  live = 5;
  const text = metrics.text();
  assert.deepEqual(samples(text, "jr2_runs_live"), ['jr2_runs_live{workflow="w"} 6.0']);
  assert.deepEqual(samples(text, "jr2_standing_workflows"), ['jr2_standing_workflows{state="other"} 1.0']);
  // A count that a module keeps itself is read at the scrape, beside its 0.
  assert.deepEqual(samples(text, "jr2_kube_relists"), ["jr2_kube_relists_total 3.0"]);
  assert.deepEqual(lines, ["jr2.orchestrator action=metrics-level-failed error=broken"]);
});

test("a series' _created is the time of its first count, and a later count does not change it", () => {
  let clock = 1_765_792_800_000;
  const metrics = createMetrics({ version: "v", now: () => clock });
  const runs = metrics.counter("jr2_runs_started");
  const turns = metrics.histogram("jr2_turn_duration_seconds");
  clock = 1_765_792_860_250;
  runs.add({ workflow: "ticket" });
  turns.observe({ workflow: "ticket", agent: "coder" }, 12);
  clock = 1_765_792_900_000;
  runs.add({ workflow: "ticket" });
  turns.observe({ workflow: "ticket", agent: "coder" }, 30);
  const text = metrics.text();
  assert.deepEqual(created(text, "jr2_runs_started"), ['jr2_runs_started_created{workflow="ticket"} 1765792860.250']);
  assert.deepEqual(created(text, "jr2_turn_duration_seconds"), [
    'jr2_turn_duration_seconds_created{workflow="ticket",agent="coder"} 1765792860.250',
  ]);
});

test("two series of one metric have their own _created", () => {
  let clock = 1_000_000;
  const metrics = createMetrics({ version: "v", now: () => clock });
  const runs = metrics.counter("jr2_runs_started");
  clock = 2_000_000;
  runs.add({ workflow: "b" });
  clock = 3_500_000;
  runs.add({ workflow: "a" });
  const h = metrics.histogram("jr2_run_duration_seconds");
  clock = 4_000_000;
  h.observe({ workflow: "a", status: "done" }, 1);
  clock = 5_000_000;
  h.observe({ workflow: "a", status: "failed" }, 1);
  const text = metrics.text();
  assert.deepEqual(created(text, "jr2_runs_started"), [
    'jr2_runs_started_created{workflow="a"} 3500.000',
    'jr2_runs_started_created{workflow="b"} 2000.000',
  ]);
  assert.deepEqual(created(text, "jr2_run_duration_seconds"), [
    'jr2_run_duration_seconds_created{workflow="a",status="done"} 4000.000',
    'jr2_run_duration_seconds_created{workflow="a",status="failed"} 5000.000',
  ]);
});

test("a series that is not kept has the registry's _created; a kept series has its own", () => {
  let clock = 1_000_000;
  const metrics = createMetrics({ version: "v", now: () => clock });
  clock = 9_000_000;
  metrics.workflows(() => ["ticket"]);
  metrics.levels(() => [{ metric: "jr2_dial_retries", value: 2 }]);
  metrics.counter("jr2_incidents").add({ workflow: "ticket", kind: "runaway" });
  const text = metrics.text();
  // A zero of a registered Workflow: the registry's time.
  assert.ok(created(text, "jr2_runs_started").includes('jr2_runs_started_created{workflow="ticket"} 1000.000'));
  assert.ok(
    created(text, "jr2_incidents").includes('jr2_incidents_created{workflow="ticket",kind="memory-kill"} 1000.000'),
  );
  // The zero that a count made a kept series: the time of the count.
  assert.ok(
    created(text, "jr2_incidents").includes('jr2_incidents_created{workflow="ticket",kind="runaway"} 9000.000'),
  );
  // A counter with no label and a label set of fixed words: kept from the start, at the registry's time.
  assert.deepEqual(created(text, "jr2_dial_retries"), ["jr2_dial_retries_created 1000.000"]);
  assert.equal(created(text, "jr2_http_responses").length, HTTP_CLASSES.length);
  assert.ok(created(text, "jr2_http_responses").every((l) => l.endsWith(" 1000.000")));
  // A gauge and the info metric have no _created.
  assert.deepEqual(created(text, "jr2_runs_live"), []);
  assert.deepEqual(created(text, "jr2_kit"), []);
});

test("a family's lines: each counter series' _total then its _created; a histogram's _created after its _sum", () => {
  const metrics = createMetrics({ version: "v", now: () => 1_000 });
  metrics.counter("jr2_runs_started").add({ workflow: "a" });
  metrics.counter("jr2_runs_started").add({ workflow: "b" });
  metrics.histogram("jr2_run_duration_seconds").observe({ workflow: "a", status: "done" }, 3);
  const lines = metrics.text().split("\n");
  const of = (name: string) => lines.filter((l) => l.startsWith(name));
  assert.deepEqual(of("jr2_runs_started"), [
    'jr2_runs_started_total{workflow="a"} 1.0',
    'jr2_runs_started_created{workflow="a"} 1.000',
    'jr2_runs_started_total{workflow="b"} 1.0',
    'jr2_runs_started_created{workflow="b"} 1.000',
  ]);
  const run = of("jr2_run_duration_seconds");
  assert.deepEqual(run.slice(-3), [
    'jr2_run_duration_seconds_count{workflow="a",status="done"} 1',
    'jr2_run_duration_seconds_sum{workflow="a",status="done"} 3.0',
    'jr2_run_duration_seconds_created{workflow="a",status="done"} 1.000',
  ]);
  assert.equal(run.filter((l) => l.includes("_created")).length, 1, "one _created a series, not one a bucket");
  // The strict form of a _created line: a sample name, labels, and seconds with 3 decimals.
  for (const line of lines)
    if (line.includes("_created")) assert.match(line, /^jr2_[a-z0-9_]+_created(\{[^}]*\})? \d+\.\d{3}$/);
});

test("a run's duration has buckets up to 1 week; a Turn's stop at 4 hours", () => {
  assert.deepEqual(RUN_DURATION_BUCKETS, [1, 5, 15, 60, 300, 900, 3600, 14400, 86400, 604800]);
  const def = (name: string) => table.find((d) => d.name === name)!;
  assert.deepEqual(def("jr2_run_duration_seconds").buckets, RUN_DURATION_BUCKETS);
  assert.equal(def("jr2_turn_duration_seconds").buckets?.at(-1), 14400);
  const metrics = createMetrics({ version: "v" });
  metrics.histogram("jr2_run_duration_seconds").observe({ workflow: "w", status: "done" }, 2 * 86400);
  const text = metrics.text();
  assert.ok(text.includes('jr2_run_duration_seconds_bucket{workflow="w",status="done",le="86400.0"} 0\n'));
  assert.ok(text.includes('jr2_run_duration_seconds_bucket{workflow="w",status="done",le="604800.0"} 1'));
});

test("importing the module does nothing: no listener and no timer", async () => {
  const before = process.getActiveResourcesInfo().length;
  await import(`../../src/telemetry/metrics.ts?fresh=${Date.now()}`);
  assert.equal(process.getActiveResourcesInfo().length, before);
});
