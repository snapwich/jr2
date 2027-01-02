// The Grafana dashboards that the Kit ships (ADR-0087): each file is what its source gives, each has
// the form of the Kit's dashboards, each query names jr2's metrics and spans as they are built, and
// each metric has a reader that a panel or an example alert is.
//
// The tests run over every dashboard of `DASHBOARDS`, so a new dashboard is checked with no change
// here. They read the JSON as Grafana gets it. The checks of a query are regular expressions, not a
// parser of PromQL or TraceQL; the last test holds them to the defects that they must find. They
// cannot see: a label that a function such as `label_replace` makes, a selector that a query writes
// with no metric name (`{__name__=…}`), a matcher of a variable's value (`$x` is not checked against
// a word list), a `by` or `without` clause after its argument (`sum(…) by (…)`; the kit never writes
// it), a label of `on (…)` or `group_left (…)` that only one side of the operator must have (the
// check asks it of each jr2 metric of the query, or of one), whether a query gives a sane number,
// the decimals of a tile (S2), and the Loki queries of a logs panel. A hidden target is checked, but
// it is no panel's reader of a metric. The example alert file is read line by line, not as YAML: an
// `expr` is one line, and a block scalar (`|`, `>`) is refused, not read.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { DASHBOARDS } from "../../src/dashboards/index.ts";
import {
  COUNT_INTERVAL,
  COUNT_POINTS,
  fileName,
  fileText,
  GRID_WIDTH,
  render,
  stepOf,
  TAG,
  type Dashboard,
} from "../../src/dashboards/kit.ts";
import { canonicalNumber, METRICS, type LabelName, type MetricDef } from "../../src/telemetry/metrics.ts";
import { SPANS } from "../../src/telemetry/trace.ts";

const DIR = new URL("../../dashboards/", import.meta.url);
/** The example alerts of the guide "See an Instance in Grafana" (lane G2 writes the file). */
const ALERTS = new URL(
  "../../../../docs/site/examples/guides/see-an-instance-in-grafana/jr2-alerts.yaml",
  import.meta.url,
);

const defs: readonly MetricDef[] = METRICS;
/** Labels that a query can use on each metric: Prometheus adds `namespace` and `job`. `le` is only on a
 * `_bucket` sample. */
const ANY_METRIC_LABELS = ["namespace", "job"];
/** The resource attributes that the exporter sets (`trace-export.ts`). */
const RESOURCE_ATTRIBUTES = ["service.name", "service.namespace", "service.version"];

type JsonObj = Record<string, any>;
type Query = { dashboard: string; panel: string; lang: "promql" | "logql" | "traceql"; text: string; hidden: boolean };

function sampleNames(def: Pick<MetricDef, "name" | "type">): string[] {
  if (def.type === "counter") return [`${def.name}_total`];
  if (def.type === "info") return [`${def.name}_info`];
  if (def.type === "histogram") return [`${def.name}_bucket`, `${def.name}_count`, `${def.name}_sum`];
  return [def.name];
}

const bySample = new Map<string, MetricDef>(defs.flatMap((def) => sampleNames(def).map((s) => [s, def] as const)));

const rendered = DASHBOARDS.map((d) => ({ d, json: render(d) as JsonObj }));

/** The panels of a dashboard's JSON, with no row panels. */
const panelsOf = (json: JsonObj): JsonObj[] => (json.panels as JsonObj[]).filter((p) => p.type !== "row");

function queriesOf(d: Dashboard, panel: JsonObj): Query[] {
  return ((panel.targets ?? []) as JsonObj[]).map((t) => {
    const type = t.datasource?.type as string;
    const hidden = t.hide === true;
    if (type === "tempo")
      return { dashboard: d.name, panel: panel.title, lang: "traceql", text: String(t.query), hidden };
    return {
      dashboard: d.name,
      panel: panel.title,
      lang: type === "loki" ? "logql" : "promql",
      text: String(t.expr),
      hidden,
    };
  });
}

const allQueries = (): Query[] => rendered.flatMap(({ d, json }) => panelsOf(json).flatMap((p) => queriesOf(d, p)));
const where = (q: Query): string => `${q.dashboard}: ${q.panel}: ${q.text}`;

/** The metric names in a PromQL text, with their selector's text and their index. */
function selectors(text: string): { name: string; body: string | undefined; at: number }[] {
  return [...text.matchAll(/\b(jr2_[a-z0-9_]+|up)\b(\{[^}]*\})?/g)].map((m) => ({
    name: m[1]!,
    body: m[2]?.slice(1, -1),
    at: m.index,
  }));
}

/** The matchers of a selector's body. */
function matchers(body: string): { label: string; op: string; value: string }[] {
  return [...body.matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)\s*(=~|!~|!=|=)\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => ({
    label: m[1]!,
    op: m[2]!,
    value: m[3]!,
  }));
}

/** The name of the function whose open parenthesis holds the text at `at`, or undefined. */
function enclosingFunction(text: string, at: number): string | undefined {
  let depth = 0;
  for (let i = at - 1; i >= 0; i--) {
    const c = text[i];
    if (c === ")") depth++;
    else if (c === "(") {
      if (depth === 0) return /([a-zA-Z_]+)\s*$/.exec(text.slice(0, i))?.[1];
      depth--;
    }
  }
  return undefined;
}

/** The text inside the balanced parentheses that open at `open`. */
function balanced(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1);
}

const wordsOf = (def: MetricDef, label: string): readonly string[] | undefined =>
  def.words?.[label as LabelName] as readonly string[] | undefined;

/** Whether a query can name `label` on the sample `sample` of `def`. */
const hasLabel = (def: MetricDef, sample: string, label: string): boolean =>
  (def.labels as readonly string[]).includes(label) ||
  ANY_METRIC_LABELS.includes(label) ||
  (label === "le" && sample.endsWith("_bucket"));

/** The labels of a list such as `by (a, b)`. */
const labelList = (text: string): string[] =>
  text
    .split(",")
    .map((l) => l.trim())
    .filter(Boolean);

/**
 * A query with each exact count of an interval (the kit's `stepOf`: a series' value less its last
 * value before the interval, or its value) written as `increase(<selector>[$__interval])`, so that
 * the checks read it as one reader of the selector. Only the kit's exact shape is read so: a counter
 * in another subtraction stays a counter that nothing reads.
 */
function withoutStepForm(text: string): string {
  const shape = /\(([a-z0-9_]+\{[^{}]*\}) - last_over_time\(\1\[1h\] offset \$__interval\) >= 0\) or \1/g;
  return text.replace(shape, "increase($1[$__interval])");
}

/**
 * The defects of one PromQL text (rules 2 and 3). `instance`: the text is a dashboard's query, so
 * each selector of a jr2 metric selects the Instance (`namespace="$namespace"`) and the Workflows of
 * the variable (`workflow=~"$workflow"`, where the metric has the label). An example alert selects
 * every Instance, so it needs neither.
 */
function promDefects(query: string, instance: boolean): string[] {
  const out: string[] = [];
  const text = withoutStepForm(query);
  const found = selectors(text);
  for (const s of found) {
    if (s.name === "up") continue;
    const def = bySample.get(s.name);
    if (!def) {
      out.push(`${s.name} is not a sample that METRICS exposes for its type`);
      continue;
    }
    const body = s.body ?? "";
    if (/['`]/.test(body)) out.push(`${s.name}: a matcher's value is not in double quotes: {${body}}`);
    const ms = matchers(body);
    if (instance && !ms.some((m) => m.label === "namespace" && m.op === "=" && m.value === "$namespace"))
      out.push(`${s.name} has no namespace="$namespace"`);
    if (instance && def.labels.includes("workflow"))
      if (!ms.some((m) => m.label === "workflow" && m.op === "=~" && m.value === "$workflow"))
        out.push(`${s.name} has no workflow=~"$workflow"`);
    if (def.type === "counter" || def.type === "histogram") {
      const fn = enclosingFunction(text, s.at);
      if (fn !== "increase" && fn !== "rate")
        out.push(`${s.name} is read through ${fn ?? "nothing"}, not increase( or rate(`);
    }
    for (const m of ms) {
      if (!hasLabel(def, s.name, m.label)) {
        out.push(`${s.name} has no label ${m.label}`);
        continue;
      }
      if (m.label === "le") {
        const bounds = [...(def.buckets ?? []).map(canonicalNumber), "+Inf"];
        if (m.op !== "=" || !bounds.includes(m.value))
          out.push(`${s.name}: le${m.op}"${m.value}" is not a bucket (${bounds.join(" ")})`);
        continue;
      }
      const words = wordsOf(def, m.label);
      if (!words || m.value.includes("$")) continue;
      const values = m.op === "=~" || m.op === "!~" ? m.value.split("|") : [m.value];
      for (const v of values)
        if (!words.includes(v)) out.push(`${v} is not a word of ${m.label} on ${def.name} (${words.join(" ")})`);
    }
  }
  // by (…) and without (…): each label is a label of each jr2 metric that the clause aggregates.
  for (const m of text.matchAll(/\b(by|without)\s*\(([^)]*)\)\s*\(/g)) {
    const arg = balanced(text, m.index + m[0].length - 1);
    for (const s of selectors(arg)) {
      const def = bySample.get(s.name);
      if (!def) continue;
      for (const label of labelList(m[2]!))
        if (!hasLabel(def, s.name, label)) out.push(`${m[1]} (${label}): ${s.name} has no label ${label}`);
    }
  }
  // on (…) and ignoring (…): each label is a label of each jr2 metric of the query; group_left (…)
  // and group_right (…): of one of them at least.
  const jr2 = found.flatMap((s) => {
    const def = bySample.get(s.name);
    return def ? [{ s, def }] : [];
  });
  for (const m of text.matchAll(/\b(on|ignoring|group_left|group_right)\s*\(([^)]*)\)/g))
    for (const label of labelList(m[2]!)) {
      const has = jr2.map(({ s, def }) => hasLabel(def, s.name, label));
      const ok = m[1]!.startsWith("group_") ? has.some(Boolean) : has.every(Boolean);
      if (!ok) out.push(`${m[1]} (${label}): no jr2 metric of the query has the label ${label}`);
    }
  return out;
}

/** The resource attributes and the span attributes that jr2 sets. */
const SPAN_ATTRIBUTES = new Set(SPANS.flatMap((s) => s.attributes.map((a) => a.name)));

/** The defects of one TraceQL text (rule 5): an attribute that jr2 does not set, in any scope or in no
 * scope, and a query that does not select the Instance. */
function traceDefects(text: string): string[] {
  const out: string[] = [];
  if (!/\bresource\.service\.namespace\s*=\s*"\$namespace"/.test(text))
    out.push('no resource.service.namespace = "$namespace"');
  const code = text.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  for (const m of code.matchAll(/\b(span|resource|event|link|instrumentation)\.([a-zA-Z0-9_.]+)/g)) {
    const ok =
      m[1] === "span" ? SPAN_ATTRIBUTES.has(m[2]!) : m[1] === "resource" && RESOURCE_ATTRIBUTES.includes(m[2]!);
    if (!ok) out.push(`${m[0]} is not an attribute that jr2 sets`);
  }
  for (const m of code.matchAll(/(?<![\w.])\.([a-zA-Z0-9_][a-zA-Z0-9_.]*)/g))
    if (!SPAN_ATTRIBUTES.has(m[1]!) && !RESOURCE_ATTRIBUTES.includes(m[1]!))
      out.push(`${m[0]} is not an attribute that jr2 sets`);
  return out;
}

// --- Rule 1: the files and the form ------------------------------------------------------------------

test("rule 1: each dashboard's file is what its source gives (run `pnpm --filter @jr2/orchestrator dashboards`)", () => {
  for (const d of DASHBOARDS) {
    const path = new URL(fileName(d), DIR);
    assert.ok(existsSync(path), `${fileName(d)} is missing: run \`pnpm --filter @jr2/orchestrator dashboards\``);
    assert.equal(
      readFileSync(path, "utf8"),
      fileText(d),
      `${fileName(d)} is not what its source gives: run \`pnpm --filter @jr2/orchestrator dashboards\``,
    );
  }
  const files = readdirSync(DIR).filter((f) => f.endsWith(".json"));
  assert.deepEqual(
    files.sort(),
    DASHBOARDS.map(fileName).sort(),
    "each JSON file in dashboards/ is a dashboard of DASHBOARDS",
  );
});

test("rule 1: each dashboard has the form of the Kit's dashboards (P2)", () => {
  const uids = new Set<string>();
  const names = new Set<string>();
  for (const { d, json } of rendered) {
    assert.ok(!uids.has(d.uid), `two dashboards have the uid ${d.uid}`);
    assert.ok(!names.has(d.name), `two dashboards have the name ${d.name}`);
    uids.add(d.uid);
    names.add(d.name);
    const at = `${d.name}: `;
    assert.equal(json.schemaVersion, 41, `${at}schemaVersion`);
    assert.equal(json.id, null, `${at}id is null`);
    assert.equal(json.uid, fileName(d).replace(/\.json$/, ""), `${at}the uid is the file's name`);
    assert.deepEqual(json.tags, [TAG], `${at}tags`);
    assert.equal(json.timezone, "browser", `${at}timezone`);
    assert.deepEqual(json.time, { from: "now-24h", to: "now" }, `${at}time`);
    assert.equal(json.refresh, "1m", `${at}refresh`);
    assert.equal(json.graphTooltip, 1, `${at}a shared crosshair`);
    assert.equal(json.__inputs, undefined, `${at}no __inputs: a provisioned dashboard cannot resolve them`);
    assert.ok(
      (json.links as JsonObj[]).some(
        (l) => l.type === "dashboards" && l.tags?.includes(TAG) && l.keepTime && l.includeVars,
      ),
      `${at}a link by the tag ${TAG} that keeps the time and the variables`,
    );
    const vars = new Map((json.templating.list as JsonObj[]).map((v) => [v.name as string, v]));
    assert.equal(vars.get("prometheus")?.type, "datasource", `${at}the variable prometheus`);
    assert.equal(vars.get("prometheus")?.query, "prometheus", `${at}the variable prometheus is of type prometheus`);
    for (const kind of d.datasources)
      assert.equal(vars.get(kind)?.query, kind, `${at}the data source variable ${kind}`);
    assert.equal(vars.get("namespace")?.definition, "label_values(jr2_kit_info, namespace)", `${at}namespace`);
    assert.equal(vars.get("namespace")?.multi, false, `${at}namespace has one value`);
    const workflow = vars.get("workflow");
    assert.equal(
      workflow?.definition,
      'label_values(jr2_runs_started_total{namespace="$namespace"}, workflow)',
      `${at}workflow`,
    );
    assert.ok(workflow?.multi && workflow.includeAll && workflow.allValue === ".*", `${at}workflow: multi, All is .*`);
  }
});

test("rule 1: panel ids are unique, no panel overlaps another, and each panel has a title, a description and a data source variable", () => {
  for (const { d, json } of rendered) {
    const panels = json.panels as JsonObj[];
    const vars = new Set((json.templating.list as JsonObj[]).filter((v) => v.type === "datasource").map((v) => v.name));
    const ids = panels.map((p) => p.id);
    assert.equal(new Set(ids).size, ids.length, `${d.name}: two panels have one id`);
    const titles = panelsOf(json).map((p) => p.title);
    assert.equal(new Set(titles).size, titles.length, `${d.name}: two panels have one title`);
    for (const [i, a] of panels.entries()) {
      const g = a.gridPos;
      assert.ok(g.x >= 0 && g.w >= 1 && g.x + g.w <= GRID_WIDTH && g.h >= 1, `${d.name}: ${a.title}: gridPos`);
      for (const b of panels.slice(i + 1)) {
        const h = b.gridPos;
        const apart = g.x + g.w <= h.x || h.x + h.w <= g.x || g.y + g.h <= h.y || h.y + h.h <= g.y;
        assert.ok(apart, `${d.name}: ${a.title} overlaps ${b.title}`);
      }
    }
    for (const p of panels) {
      assert.ok(typeof p.title === "string" && p.title.trim(), `${d.name}: panel ${p.id} has no title`);
      if (p.type === "row") continue;
      assert.ok(typeof p.description === "string" && p.description.trim(), `${d.name}: ${p.title}: no description`);
      const m = /^\$\{(\w+)\}$/.exec(p.datasource?.uid ?? "");
      assert.ok(m && vars.has(m[1]!), `${d.name}: ${p.title}: the data source is not a variable of the dashboard`);
      assert.equal(p.datasource.type, m![1], `${d.name}: ${p.title}: the data source's type is its variable's`);
      for (const t of p.targets as JsonObj[])
        assert.deepEqual(t.datasource, p.datasource, `${d.name}: ${p.title}: target ${t.refId}: data source`);
    }
  }
});

// --- Rules 2 and 3: the PromQL queries ---------------------------------------------------------------

test("rule 2: each jr2_* name of a variable is a sample of METRICS for its type", () => {
  for (const { d, json } of rendered)
    for (const v of (json.templating.list as JsonObj[]).filter((v) => v.type === "query"))
      for (const s of selectors(String(v.definition)))
        assert.ok(
          bySample.has(s.name),
          `${d.name}: variable ${v.name}: ${s.name} is not a sample that METRICS exposes for its type`,
        );
});

test("rules 2 and 3: each PromQL query names jr2's metrics, labels and words as built, reads a counter or a histogram through increase(, rate( or the exact count of an interval, and selects the Instance and the Workflows", () => {
  for (const q of allQueries().filter((q) => q.lang === "promql"))
    assert.deepEqual(promDefects(q.text, true), [], where(q));
});

test("rules 2 and 3: a bar and a heatmap count each interval exactly, with no window of increase(", () => {
  for (const { d, json } of rendered)
    for (const p of panelsOf(json)) {
      const counts = p.type === "heatmap" || p.fieldConfig?.defaults?.custom?.drawStyle === "bars";
      if (!counts) continue;
      const at = `${d.name}: ${p.title}`;
      assert.equal(p.interval, COUNT_INTERVAL, `${at}: interval`);
      assert.equal(p.maxDataPoints, COUNT_POINTS, `${at}: maxDataPoints`);
      for (const t of p.targets as JsonObj[]) {
        const text = String(t.expr);
        // increase( and rate( extend a window's change to its edges: a bar would be an estimate.
        assert.ok(!/\b(rate|increase)\s*\(/.test(text), `${at}: a count of an interval is the kit's stepOf: ${text}`);
        assert.ok(withoutStepForm(text) !== text, `${at}: no exact count of an interval in: ${text}`);
      }
    }
});

// --- Rule 4: no metric without a reader ---------------------------------------------------------------

type Reader = { kind: "panel"; dashboard: string; title: string } | { kind: "alert"; name: string };

function readersOf(def: MetricDef): Reader[] {
  return def.reader.split("; ").map((part) => {
    const alert = /^alert: (.+)$/.exec(part);
    if (alert) return { kind: "alert", name: alert[1]! };
    const panel = /^([^:]+): (.+)$/.exec(part);
    assert.ok(panel, `${def.name}: the reader "${part}" is not "<Dashboard>: <panel title>" or "alert: <name>"`);
    return { kind: "panel", dashboard: panel[1]!, title: panel[2]! };
  });
}

/** Whether a query's text names a sample of the metric. */
const uses = (text: string, def: MetricDef): boolean =>
  sampleNames(def).some((s) => new RegExp(`\\b${s}\\b`).test(text));

/** Checks that a panel reader names a panel that exists and that one of its queries uses the metric. */
function checkPanelReader(def: MetricDef, r: Extract<Reader, { kind: "panel" }>): void {
  const found = rendered.find(({ d }) => d.name === r.dashboard);
  assert.ok(found, `${def.name}: the reader names the dashboard "${r.dashboard}", which DASHBOARDS does not have`);
  const panel = panelsOf(found.json).find((p) => p.title === r.title);
  assert.ok(panel, `${def.name}: the reader names "${r.dashboard}: ${r.title}", which is not a panel`);
  assert.ok(
    queriesOf(found.d, panel).some((q) => !q.hidden && uses(q.text, def)),
    `${def.name}: the panel "${r.dashboard}: ${r.title}" has no query that uses it`,
  );
}

test("rule 4: each reader names a panel that exists and that uses the metric", () => {
  for (const def of defs) for (const r of readersOf(def)) if (r.kind === "panel") checkPanelReader(def, r);
});

test("rule 4: each jr2 metric is on a panel", () => {
  const texts = allQueries()
    .filter((q) => !q.hidden)
    .map((q) => q.text);
  for (const def of defs)
    assert.ok(
      texts.some((t) => uses(t, def)),
      `${def.name} is on no panel: each metric has a reader (ADR-0087)`,
    );
});

/**
 * The alerts of the example file, by name, with their `expr`. The file is read by lines, not as YAML:
 * an `expr` belongs to the last `- alert:` line before it, a new list item (`- record:`, `- name:`)
 * ends an alert, a trailing `# …` comment is not part of the expr, and an expr that is a block scalar
 * is a defect.
 */
function alertsOf(text: string): { alerts: Map<string, string>; defects: string[] } {
  const alerts = new Map<string, string>();
  const defects: string[] = [];
  let name: string | undefined;
  for (const line of text.split("\n")) {
    const alert = /^\s*-?\s*alert:\s*["']?(.+?)["']?\s*$/.exec(line);
    if (alert) {
      name = alert[1]!;
      alerts.set(name, "");
      continue;
    }
    if (/^\s*-\s/.test(line)) {
      name = undefined;
      continue;
    }
    const expr = /^\s*expr:\s*(.+?)\s*$/.exec(line);
    if (!expr || name === undefined) continue;
    const value = expr[1]!.replace(/\s+#.*$/, "");
    if (/^[|>][-+]?\d*$/.test(value)) defects.push(`${name}: the expr is a block scalar: write it on one line`);
    else alerts.set(name, value);
  }
  return { alerts, defects };
}

test("rule 4: each alert that a reader names is in the example alert file, and its expr uses the metric", () => {
  const { alerts } = alertsOf(readFileSync(ALERTS, "utf8"));
  for (const def of defs)
    for (const r of readersOf(def)) {
      if (r.kind !== "alert") continue;
      const expr = alerts.get(r.name);
      assert.ok(
        expr !== undefined,
        `${def.name}: the reader names the alert "${r.name}", which ${ALERTS.pathname} does not have (${[...alerts.keys()].join(", ")})`,
      );
      assert.ok(uses(expr, def), `${def.name}: the expr of the alert "${r.name}" does not use it: ${expr}`);
    }
});

test("rules 2 and 3: each expr of the example alert file names jr2's metrics, labels and words as built", () => {
  const { alerts, defects } = alertsOf(readFileSync(ALERTS, "utf8"));
  assert.deepEqual(defects, []);
  assert.ok(alerts.size > 0, `${ALERTS.pathname} has no alert`);
  for (const [name, expr] of alerts) {
    assert.ok(expr, `${name}: no expr`);
    assert.deepEqual(promDefects(expr, false), [], `${name}: ${expr}`);
  }
});

// --- Rule 5: the TraceQL queries -------------------------------------------------------------------

test("rule 5: each attribute in a TraceQL query is one that jr2 sets, and each query selects the Instance", () => {
  for (const q of allQueries().filter((q) => q.lang === "traceql"))
    assert.deepEqual(traceDefects(q.text), [], where(q));
});

test("a table of spans keeps the field traceIdHidden, which the link of a span id reads", () => {
  const tables = DASHBOARDS.flatMap((d) => d.rows.flatMap((r) => r.panels)).filter(
    (p) => p.datasource === "tempo" && p.body.type === "table",
  );
  assert.ok(tables.length > 0);
  for (const p of tables)
    for (const t of p.body.transformations as { options: { excludeByName: Record<string, boolean> } }[])
      assert.ok(!("traceIdHidden" in t.options.excludeByName), `${p.title}: the link opens an empty query`);
});

// --- The checks themselves ---------------------------------------------------------------------------

test("the kit's exact count of an interval is a reader of a counter, and the checks still read its selector", () => {
  const good = stepOf('jr2_runs_ended_total{namespace="$namespace",workflow=~"$workflow"}');
  assert.deepEqual(promDefects(`sum by (status) (${good})`, true), []);
  // The selector inside the form is still checked: its namespace, its labels, its words.
  const noNamespace = stepOf('jr2_runs_ended_total{workflow=~"$workflow"}');
  assert.match(promDefects(`sum(${noNamespace})`, true).join("\n"), /has no namespace/);
  const noLabel = stepOf('jr2_runs_ended_total{namespace="$namespace",workflow=~"$workflow",agent="x"}');
  assert.match(promDefects(`sum(${noLabel})`, true).join("\n"), /has no label agent/);
  // Each bar and each heatmap of the shipped dashboards reads this form.
  const stepped = allQueries().filter((q) => q.lang === "promql" && q.text.includes("offset $__interval"));
  assert.ok(stepped.length >= 10, `${stepped.length} queries count in each interval`);
});

test("the checks find the defects that a review put in a query", () => {
  const ns = 'namespace="$namespace"';
  const wf = 'workflow=~"$workflow"';
  const bad: [string, string][] = [
    // A histogram's samples are counters too.
    [`sum by (le) (jr2_workspace_peak_memory_ratio_bucket{${ns},${wf}})`, "read through"],
    [`sum(jr2_workspace_peak_memory_ratio_count{${ns},${wf}})`, "read through"],
    [`sum(jr2_run_cost_usd_sum{${ns},${wf}})`, "read through"],
    // A subtraction that is not the kit's exact count of an interval reads the counter through nothing.
    [`sum(jr2_runs_ended_total{${ns},${wf}} - jr2_runs_ended_total{${ns},${wf}} offset $__interval)`, "read through"],
    [
      `sum((jr2_runs_ended_total{${ns},${wf}} - last_over_time(jr2_runs_ended_total{${ns}}[1h] offset $__interval) >= 0) or jr2_runs_ended_total{${ns},${wf}})`,
      "read through",
    ],
    // le is a bound of the metric's buckets, on a _bucket sample only.
    [`sum(increase(jr2_workspace_peak_memory_ratio_bucket{${ns},${wf},le="0.95"}[$__range]))`, "is not a bucket"],
    [`sum(jr2_runs_live{${ns},${wf},le="1"})`, "has no label le"],
    // A label list of without, on, ignoring.
    [`sum without (agentx) (increase(jr2_turns_ended_total{${ns},${wf}}[$__range]))`, "has no label agentx"],
    [
      `sum(jr2_runs_live{${ns},${wf}}) / on (agentx) sum(jr2_turns_open{${ns},${wf}})`,
      "no jr2 metric of the query has the label agentx",
    ],
    [
      `sum(jr2_runs_live{${ns},${wf}}) / ignoring (agentx) sum(jr2_turns_open{${ns},${wf}})`,
      "no jr2 metric of the query has the label agentx",
    ],
    // A matcher's value in other quotes.
    [`sum(increase(jr2_runs_ended_total{${ns},${wf},status='finished'}[$__range]))`, "not in double quotes"],
    [`sum(increase(jr2_runs_ended_total{${ns},${wf},status=\`finished\`}[$__range]))`, "not in double quotes"],
  ];
  for (const [text, want] of bad)
    assert.ok(
      promDefects(text, true).some((d) => d.includes(want)),
      `no defect "${want}" in ${text}: ${promDefects(text, true).join("; ")}`,
    );
  // An alert selects every Instance, but its labels and its samples are checked.
  assert.ok(promDefects('jr2_gate_oldest_open_seconds{agent="x"} > 86400', false).some((d) => d.includes("no label")));
  assert.ok(promDefects("jr2_gate_oldest_open_seconds_total > 86400", false).some((d) => d.includes("not a sample")));
  assert.deepEqual(promDefects("jr2_gate_oldest_open_seconds > 86400", false), []);

  const traceBad: [string, string][] = [
    ['{ resource.service.namespace = "$namespace" && .jr2.run.idx != nil }', ".jr2.run.idx"],
    ['{ resource.service.namespace = "$namespace" && event.jr2.nope != nil }', "event.jr2.nope"],
    ['{ resource.service.namespace = "$namespace" && link.x != nil }', "link.x"],
    ['{ resource.service.namespace = "$namespace" && instrumentation.name = "x" }', "instrumentation.name"],
    ['{ resource.service.name = "jr2" && span.jr2.run.id != nil }', "no resource.service.namespace"],
  ];
  for (const [text, want] of traceBad)
    assert.ok(
      traceDefects(text).some((d) => d.includes(want)),
      `no defect "${want}" in ${text}: ${traceDefects(text).join("; ")}`,
    );
  assert.deepEqual(
    traceDefects('{ resource.service.namespace = "$namespace" && .jr2.run.id != nil && span.jr2.workflow =~ "a.b" }'),
    [],
  );

  const file = (rules: string) => `spec:\n  groups:\n    - name: jr2\n      rules:\n${rules}`;
  // A comment is not part of the expr.
  const commented = alertsOf(
    file("        - alert: A\n          expr: jr2_gate_oldest_open_seconds_total > 1 # jr2_gate_oldest_open_seconds\n"),
  );
  assert.equal(commented.alerts.get("A"), "jr2_gate_oldest_open_seconds_total > 1");
  // A record rule's expr is not the alert's before it.
  const recorded = alertsOf(
    file(
      "        - alert: A\n          expr: up > 1\n        - record: r\n          expr: jr2_gate_oldest_open_seconds\n",
    ),
  );
  assert.equal(recorded.alerts.get("A"), "up > 1");
  // A block scalar is a defect, not an empty expr.
  const block = alertsOf(file("        - alert: A\n          expr: >-\n            up > 1\n"));
  assert.equal(block.defects.length, 1);
});

// --- The kit -----------------------------------------------------------------------------------------

test("the kit: a selector writes namespace and workflow, and refuses a label or a word that the metric does not have", async () => {
  const { sel } = await import("../../src/dashboards/kit.ts");
  assert.equal(
    sel("jr2_runs_ended_total", { status: "done" }),
    'jr2_runs_ended_total{namespace="$namespace",workflow=~"$workflow",status="done"}',
  );
  assert.equal(sel("jr2_kube_relists_total"), 'jr2_kube_relists_total{namespace="$namespace"}');
  assert.throws(() => sel("jr2_runs_ended_total", { status: "finished" }), /finished is not a word of status/);
  assert.throws(() => sel("jr2_runs_live", { agent: "coder" }), /has no label agent/);
  assert.throws(() => sel("jr2_incidents_total", { kind: [] }), /is empty/);
  // A value matches only itself.
  assert.equal(
    sel("jr2_usage_cost_usd_total", { model: ["a.b", 'c"d'] }),
    'jr2_usage_cost_usd_total{namespace="$namespace",workflow=~"$workflow",model=~"a\\\\.b|c\\"d"}',
  );
  assert.equal(
    sel("jr2_usage_cost_usd_total", { model: 'c"d' }),
    'jr2_usage_cost_usd_total{namespace="$namespace",workflow=~"$workflow",model="c\\"d"}',
  );
});

test("the kit: a table of one column renames the field Value, which Grafana gives one query", async () => {
  const { table, total } = await import("../../src/dashboards/kit.ts");
  const one = table({
    title: "t",
    description: "d",
    w: 24,
    h: 8,
    by: { workflow: "Workflow" },
    columns: [{ name: "Runs ended", expr: total("jr2_runs_ended", {}, ["workflow"]), unit: "short" }],
  });
  const organize = (one.body.transformations as JsonObj[]).find((t) => t.id === "organize")!;
  assert.equal(organize.options.renameByName.Value, "Runs ended");
  assert.equal(organize.options.renameByName["Value #A"], undefined);
});

test("the kit: a part whose divisor is 0 shows words, not NaN", async () => {
  const { stat } = await import("../../src/dashboards/kit.ts");
  const p = stat({ title: "t", description: "d", w: 4, h: 4, expr: "x", unit: "percentunit", noNumber: "none" });
  const defaults = (p.body.fieldConfig as JsonObj).defaults;
  assert.equal(defaults.noValue, "none");
  assert.deepEqual(defaults.mappings, [
    { type: "special", options: { match: "null+nan", result: { text: "none", color: "text" } } },
  ]);
});
