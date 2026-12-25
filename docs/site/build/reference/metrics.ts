// The Metrics page (ADR-0072, ADR-0087), from `METRICS`: each metric of an Instance in the order of
// the table, with the sample names that a query uses and its `_created` sample, its type, its unit,
// its labels with their fixed words, and its help text. The rules that hold for every metric (counts at a restart, the
// zeros, the label rule) come once, before the metrics.

import {
  canonicalNumber,
  CHART_WORD,
  MAX_SERIES,
  METRICS,
  METRICS_PATH,
  METRICS_PORT,
  NONE_WORD,
  OTHER_WORD,
  UNKNOWN_WORD,
  ZEROED_FOR_WORKFLOW,
  type LabelName,
  type MetricDef,
} from "@jr2/orchestrator/internal";
import { anchor, code, table } from "../markdown.ts";
import { adrLinks, anchorOf, type RefContext } from "./context.ts";

export const METRICS_PAGE = "reference/metrics.md";
const METRICS_FILE = "packages/orchestrator/src/telemetry/metrics.ts";

/** What the value of each name label is. A label that is not here has fixed words on its metric. */
export const NAME_LABEL_TEXT: Readonly<Partial<Record<LabelName, string>>> = {
  workflow: `The name of the registered Workflow. A run of a Chart from a file counts under the Chart's own name, ${code("<wrapper>/<name>")}. A run of a runtime Chart counts under the name of its Chart wrapper.`,
  agent: `The Agent's name in its Machine: the slot key that the Machine starts it by. An Agent that a Chart made counts as ${code(CHART_WORD)}. An Agent whose ${code("agentName")} is not that key (a plain ${code("setup()")} Machine can pass one that the run computes) counts as ${code(OTHER_WORD)}.`,
  gate: `The Gate's name in its Machine. When the Gate's invoke gives ${code("gate")} as a literal string, the label is that name, which ${code("jr2 gates")} prints. Else the label is the Gate's invoke id, which can differ from the name that ${code("jr2 gates")} prints. A Gate in a Chart counts as ${code(CHART_WORD)}. A Gate that the Machine does not invoke by a literal id (for example, a Gate that ${code("spawnChild")} starts) counts as ${code(OTHER_WORD)}.`,
  model: `The model (${code("<provider>/<id>")}), when the current Assembly names it: an Agent of a registered Workflow names it, a guest harness has it in its ${code("extraModels")}, or ${code("harness.provider")} has it. Another model counts as ${code(OTHER_WORD)}.`,
  hook: `The name of a Hook in the config. A delivery to a name that the config does not have counts as ${code(UNKNOWN_WORD)}.`,
  version: "The Kit version of the Orchestrator.",
};

/** The anchor of a metric's entry. */
export const metricAnchor = (def: Pick<MetricDef, "name">): string => anchorOf("metric", def.name);

/** The sample names of a metric, as a query writes them. */
export function sampleNames(def: Pick<MetricDef, "name" | "type">): string[] {
  switch (def.type) {
    case "counter":
      return [`${def.name}_total`];
    case "info":
      return [`${def.name}_info`];
    case "histogram":
      return [`${def.name}_bucket`, `${def.name}_count`, `${def.name}_sum`];
    case "gauge":
      return [def.name];
  }
}

const defs = (): readonly MetricDef[] => METRICS as readonly MetricDef[];

function labelsText(def: MetricDef): string {
  if (!def.labels.length) return "none";
  return def.labels
    .map((name) => {
      const words = def.words?.[name];
      if (!words) return `${code(name)} (a name)`;
      return `${code(name)}: ${words.map(code).join(", ")}`;
    })
    .join("; ");
}

/** The `_created` sample of a metric: a counter and a histogram have one; a gauge and an info do not. */
export function createdSample(def: Pick<MetricDef, "name" | "type">): string | undefined {
  return def.type === "counter" || def.type === "histogram" ? `${def.name}_created` : undefined;
}

/** When the series of a metric have a value of 0 before their first count. */
function zerosText(def: MetricDef): string | undefined {
  if (def.type !== "counter") return undefined;
  if (def.labels.every((name) => def.words?.[name]))
    return def.labels.length ? "each series, from the start of the Orchestrator" : "from the start of the Orchestrator";
  if ((ZEROED_FOR_WORKFLOW as readonly string[]).includes(def.name)) {
    const words = def.labels.filter((name) => def.words?.[name]).map(code);
    return `for each Workflow that is registered now${words.length ? `, with each word of ${words.join(" and ")}` : ""}`;
  }
  return undefined;
}

/** Where a person reads the metric: each panel of a shipped dashboard and each example alert of its `reader`. */
function readerText(def: MetricDef): string {
  return def.reader
    .split("; ")
    .map((part) => {
      const alert = /^alert: (.+)$/.exec(part);
      if (alert) return `the example alert ${code(alert[1]!)}`;
      const panel = /^([^:]+): (.+)$/.exec(part);
      return panel ? `the panel "${panel[2]}" of the ${panel[1]} dashboard` : part;
    })
    .join("; ");
}

function renderMetric(def: MetricDef): string {
  const rows: [string, string][] = [
    ["Type", def.type],
    ["Samples", sampleNames(def).map(code).join(", ")],
  ];
  const created = createdSample(def);
  if (created) rows.push(["Created", `${code(created)}, the time that each series was made`]);
  if (def.unit) rows.push(["Unit", def.unit]);
  rows.push(["Labels", labelsText(def)]);
  if (def.buckets)
    rows.push(["Buckets", [...def.buckets.map(canonicalNumber), "+Inf"].map((b) => code(`le="${b}"`)).join(", ")]);
  const zeros = zerosText(def);
  if (zeros) rows.push(["Starts at 0", zeros]);
  rows.push(["Shown on", readerText(def)]);
  return `${anchor(metricAnchor(def))}\n\n### ${code(def.name)}\n\n${def.help}\n\n${rows.map(([k, v]) => `- ${k}: ${v}`).join("\n")}`;
}

export function renderMetrics(ctx: RefContext): string {
  const all = defs();
  const used = new Set(all.flatMap((d) => d.labels.filter((l) => !d.words?.[l])));
  const nameLabels = [
    ...Object.keys(NAME_LABEL_TEXT).filter((l) => used.has(l as LabelName)),
    ...[...used].filter((l) => !NAME_LABEL_TEXT[l]),
  ] as LabelName[];
  for (const name of nameLabels)
    if (!NAME_LABEL_TEXT[name])
      ctx.errors.push({
        file: "docs/site/build/reference/metrics.ts",
        line: 1,
        message: `docs:build does not say what the name label ${name} holds: add it to NAME_LABEL_TEXT`,
      });
  const intro = [
    `The metrics of an Instance (${adrLinks(ctx, ["0087"], METRICS_PAGE, METRICS_FILE)}). The Orchestrator serves them at ${code(`GET ${METRICS_PATH}`)} on its port ${METRICS_PORT}, which the Service ${code("jr2-orchestrator")} names ${code("metrics")}. The text is OpenMetrics 1.0. The port asks for no token, and the Orchestrator's NetworkPolicy admits it from each source. ${code("jr2 up")} writes a ServiceMonitor for the Prometheus Operator only when the config sets ${code("metrics.serviceMonitor")}.`,
    `A query names a sample, not the family. A counter's sample is the family name and ${code("_total")}. A histogram's samples are ${code("_bucket")}, ${code("_count")} and ${code("_sum")}. The info metric's sample is ${code("_info")}, with the value 1.`,
    `The ${code("_bucket")} line of a histogram carries an exemplar of the last value that fell in that bucket: ${code('# {trace_id="…",run_id="…"} <value> <time>')}, with the time in seconds. ${code("run_id")} is the id of the run that gave the value. ${code("trace_id")} is the [trace id](spans.md) of that run, only while ${code("traces.endpoint")} is set and the run is not a standing run. An exemplar whose names and values have more than 128 characters is left out. A ${code("_count")} or ${code("_sum")} line has no exemplar. A Prometheus keeps exemplars only when its feature ${code("exemplar-storage")} is on.`,
    `The Kit ships three Grafana dashboards that read these metrics, and each metric below names its panel or its example alert in "Shown on". [See an Instance in Grafana](../guides/see-an-instance-in-grafana.md) tells how to scrape the metrics, load the dashboards and add the alerts.`,
  ];
  const counts = [
    "## Counts",
    [
      "- A count is kept in the memory of the Orchestrator, and it starts at 0 each time that the Orchestrator starts. Thus a total is the total since that start. Use `rate()` or `increase()` across a restart.",
      "- A level (a gauge) is read from what the Orchestrator holds at each scrape. It is not kept.",
      `- Each series of a counter and of a histogram has a ${code("_created")} sample: the time, in seconds, that the series was made. A series is made at its first count, so a Prometheus that reads ${code("_created")} counts the first value of a new series in ${code("increase()")}. Prometheus reads it only with its feature ${code("created-timestamp-zero-ingestion")}. Without the feature, Prometheus keeps each ${code("_created")} sample as one more series, and ${code("increase()")} does not see the first count of a new series. The series that start at 0 have the line "Starts at 0" below. Such a series with no count yet has the start of the Orchestrator as its ${code("_created")}.`,
      `- A metric keeps at most ${MAX_SERIES} series. A count of a new series past that is lost, and the Orchestrator prints ${code("jr2.orchestrator action=metrics-series-bound metric=<name>")} one time for that metric.`,
    ].join("\n"),
  ].join("\n\n");
  const labels = [
    "## Labels",
    `The value of a label is a name that an author wrote in code or in the config, or a fixed word of jr2. It is never an id, a host, a Caller's name or a path. A label is a name label or it has fixed words.`,
    nameLabels.map((name) => `- ${code(name)}: ${NAME_LABEL_TEXT[name] ?? ""}`).join("\n"),
    `A name label with no name counts as ${code(UNKNOWN_WORD)}. A label with fixed words lists them on its metric. A value that is not one of them counts as ${code(OTHER_WORD)}. The ${code("error")} word ${code(NONE_WORD)} is a Settlement with no error.`,
    `The fixed words are plain words: ${[CHART_WORD, OTHER_WORD, UNKNOWN_WORD].map(code).join(", ")}. jr2 refuses no name. Thus an Agent, a Gate, a Workflow or a Hook that an author names with one of these words counts in the same series as the word.`,
  ].join("\n\n");
  const index = [
    "## The metrics",
    table(
      ["Metric", "Type", "Labels"],
      all.map((d) => [
        `[${code(d.name)}](#${metricAnchor(d)})`,
        d.type,
        d.labels.length ? d.labels.map(code).join(", ") : "none",
      ]),
    ),
    ...all.map(renderMetric),
  ].join("\n\n");
  return [...intro, counts, labels, index].join("\n\n") + "\n";
}
