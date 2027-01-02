// The kit of the Grafana dashboards that the Kit ships (ADR-0087): the source form of a dashboard,
// one helper for each form of panel, the helpers that write a selector of a jr2 metric, and the
// writer of the dashboard JSON.
//
// A dashboard is data: rows of panels, each panel with a width and a height. The kit gives each panel
// its `id` and its `gridPos`, so that no panel overlaps another. A query names a jr2 metric only
// through `sel()` or a helper that calls it, so each selector has `namespace="$namespace"`, and
// `workflow=~"$workflow"` when the metric has that label. The JSON is for Grafana 11 and later, at
// `schemaVersion` 41. This module does nothing when it is imported.

import { METRICS, type CounterName, type GaugeName, type HistogramName, type LabelName } from "../telemetry/metrics.ts";

// --- The source form -------------------------------------------------------------------------------

/** The data sources that a dashboard can use. Each is a template variable of type `datasource`. */
export type DatasourceKind = "prometheus" | "tempo" | "loki";

/** A Grafana JSON value. */
export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
/** A Grafana JSON object. */
export type JsonObject = { readonly [key: string]: Json };

/** One panel as a dashboard's source states it. The kit adds `id` and `gridPos`. */
export type Panel = {
  readonly title: string;
  /** One or two sentences: what the panel shows, and what to do when it is bad. */
  readonly description: string;
  /** The width in grid columns, 1 to 24. */
  readonly w: number;
  /** The height in grid rows. */
  readonly h: number;
  readonly datasource: DatasourceKind;
  /** The rest of the panel's JSON: `type`, `targets`, `options`, `fieldConfig`, `transformations`. */
  readonly body: JsonObject;
};

/** A row of panels under a title. The kit puts the panels left to right, and starts a new line when
 * the next panel does not fit in the 24 columns. */
export type Row = { readonly title: string; readonly panels: readonly Panel[] };

/** One dashboard as its source states it. */
export type Dashboard = {
  /** The uid, which is also the name of the JSON file. */
  readonly uid: `jr2-${string}`;
  /** The name that a metric's `reader` gives: `<name>: <panel title>`. */
  readonly name: string;
  readonly title: string;
  readonly description: string;
  /** The data sources of the dashboard, other than Prometheus, which each dashboard has. */
  readonly datasources: readonly Exclude<DatasourceKind, "prometheus">[];
  readonly rows: readonly Row[];
};

/** The width of the grid. */
export const GRID_WIDTH = 24;

/** The tag of the three dashboards. A dashboard link by this tag joins them. */
export const TAG = "jr2";

/** The data source of a panel or a target, by its template variable. */
export const datasource = (kind: DatasourceKind): JsonObject => ({ type: kind, uid: `\${${kind}}` });

// --- Colors and units ------------------------------------------------------------------------------

/** The color of each Run status, the same on each dashboard. */
export const STATUS_COLORS: Readonly<Record<string, string>> = {
  done: "green",
  failed: "red",
  error: "dark-red",
  cancelled: "#8e8e8e",
  lost: "orange",
  drifted: "dark-orange",
};

/** The color of each Incident kind, the same on each dashboard. */
export const INCIDENT_COLORS: Readonly<Record<string, string>> = {
  "memory-kill": "red",
  "kernel-kill": "dark-red",
  "sandbox-lost": "orange",
  "sandbox-replaced": "dark-yellow",
  "harness-restart": "yellow",
  runaway: "purple",
  "provider-error": "blue",
  "orchestrator-restart": "#8e8e8e",
  other: "#c8c8c8",
};

/** The color of each outcome of a restore: the colors of the Run status that it gives a run. */
export const RESTORE_COLORS: Readonly<Record<string, string>> = {
  reattached: "green",
  lost: STATUS_COLORS.lost!,
  drifted: STATUS_COLORS.drifted!,
  failed: STATUS_COLORS.failed!,
};

/** The color of each class of HTTP status. */
export const CLASS_COLORS: Readonly<Record<string, string>> = {
  "2xx": "green",
  "3xx": "blue",
  "4xx": "orange",
  "5xx": "red",
};

/** The units that a panel can have. `percentunit` is a part from 0 to 1. */
export type Unit = "currencyUSD" | "s" | "bytes" | "percentunit" | "short" | "none";

/** One step of a panel's thresholds: from `value` up, the color. */
export type Step = { readonly value: number; readonly color: string };

function thresholds(base: string, steps: readonly Step[] = []): JsonObject {
  return {
    mode: "absolute",
    steps: [{ color: base, value: null }, ...steps.map((s) => ({ color: s.color, value: s.value }))],
  };
}

function colorOverrides(colors: Readonly<Record<string, string>> = {}): Json[] {
  return Object.entries(colors).map(([name, color]) => ({
    matcher: { id: "byName", options: name },
    properties: [{ id: "color", value: { mode: "fixed", fixedColor: color } }],
  }));
}

// --- Selectors and query idioms --------------------------------------------------------------------

type Def = (typeof METRICS)[number];
type SampleOf<D> = D extends { type: "counter"; name: infer N extends string }
  ? `${N}_total`
  : D extends { type: "histogram"; name: infer N extends string }
    ? `${N}_bucket` | `${N}_count` | `${N}_sum`
    : D extends { type: "info"; name: infer N extends string }
      ? `${N}_info`
      : D extends { name: infer N extends string }
        ? N
        : never;
/** A sample name of a jr2 metric, as a query writes it. */
export type SampleName = SampleOf<Def>;

/** The matchers of a selector, other than `namespace` and `workflow`, which the kit writes. A string
 * is an exact match; a list matches any of its words. */
export type Matchers = Partial<Record<Exclude<LabelName, "workflow">, string | readonly string[]>>;

/** The sample names of each metric, by sample name. */
function defOfSample(sample: string): { readonly name: string; readonly labels: readonly LabelName[]; words?: object } {
  for (const def of METRICS) {
    const samples =
      def.type === "counter"
        ? [`${def.name}_total`]
        : def.type === "histogram"
          ? [`${def.name}_bucket`, `${def.name}_count`, `${def.name}_sum`]
          : def.type === "info"
            ? [`${def.name}_info`]
            : [def.name];
    if (samples.includes(sample)) return def;
  }
  throw new Error(`dashboards: ${sample} is not a sample of a metric in METRICS`);
}

/** A text as the body of a PromQL string in double quotes. */
const quoted = (text: string): string => text.replace(/[\\"]/g, (c) => `\\${c}`);
/** A value as a regular expression that matches only that value. */
const literal = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The selector of a jr2 metric: `namespace="$namespace"`, then `workflow=~"$workflow"` when the
 * metric has the label `workflow`, then `matchers` in their order. A label that the metric does not
 * have, a word that is not in its label's word list, or an empty list throws. A value matches only
 * itself: the kit escapes the characters of a regular expression and of a string.
 *
 * @example sel("jr2_runs_ended_total", { status: "done" })
 * // jr2_runs_ended_total{namespace="$namespace",workflow=~"$workflow",status="done"}
 */
export function sel(sample: SampleName, matchers: Matchers = {}): string {
  const def = defOfSample(sample);
  const parts = ['namespace="$namespace"'];
  if (def.labels.includes("workflow")) parts.push('workflow=~"$workflow"');
  for (const [label, value] of Object.entries(matchers) as [LabelName, string | readonly string[]][]) {
    if (!def.labels.includes(label)) throw new Error(`dashboards: ${def.name} has no label ${label}`);
    const words = (def.words as Partial<Record<LabelName, readonly string[]>> | undefined)?.[label];
    const values = typeof value === "string" ? [value] : value;
    if (values.length === 0) throw new Error(`dashboards: the list of ${label} on ${def.name} is empty`);
    for (const v of values)
      if (words && !words.includes(v)) throw new Error(`dashboards: ${v} is not a word of ${label} on ${def.name}`);
    parts.push(
      typeof value === "string"
        ? `${label}="${quoted(value)}"`
        : `${label}=~"${quoted(values.map(literal).join("|"))}"`,
    );
  }
  return `${sample}{${parts.join(",")}}`;
}

/** The labels to aggregate by. `namespace`, `le` and `job` are allowed as well as a metric's own. */
export type By = readonly (LabelName | "le")[];

const agg = (by: By | undefined, inner: string): string =>
  by && by.length ? `sum by (${by.join(", ")}) (${inner})` : `sum(${inner})`;

/**
 * The level of a gauge on a stat tile. A gauge has no sample when nothing is live, so the query gives
 * 0 then.
 *
 * @example level("jr2_runs_live") // sum(jr2_runs_live{namespace="$namespace",workflow=~"$workflow"}) or vector(0)
 */
export const level = (gauge: GaugeName, matchers?: Matchers): string => `sum(${sel(gauge, matchers)}) or vector(0)`;

/**
 * A gauge summed by labels, for a time series or a column of a table.
 *
 * @example now("jr2_turns_open", ["workflow"]) // sum by (workflow) (jr2_turns_open{…})
 */
export const now = (gauge: GaugeName, by?: By, matchers?: Matchers): string => agg(by, sel(gauge, matchers));

/**
 * The count of a counter in the dashboard's time range.
 *
 * @example total("jr2_runs_ended", { status: "done" }) // sum(increase(jr2_runs_ended_total{…,status="done"}[$__range]))
 */
export const total = (counter: CounterName, matchers?: Matchers, by?: By): string =>
  agg(by, `increase(${sel(`${counter}_total` as SampleName, matchers)}[$__range])`);

/**
 * The least interval of a panel that counts in each interval (bars, a heatmap): a bar that a person
 * can see. The count of a point is exact at each interval (`stepOf`), so the interval does not
 * depend on the scrape interval.
 */
export const COUNT_INTERVAL = "2m";

/** The most points of such a panel: a bar that a person can see at each time range. */
export const COUNT_POINTS = 150;

/** How far back a point looks for the sample of a series before its interval. A time with no scrape
 * that is longer (Prometheus was down) shows the series' whole count in the first point after it. */
export const COUNT_LOOKBACK = "1h";

/**
 * The change of each series of a selector in each interval, exactly: its value now less its last
 * value before the interval. The points of a time range add up to the change in the range, and a
 * point of a count of events is a whole number. `increase()` cannot give this: it reads only the
 * samples in its window and extends their change to the window's edges, so a step between two
 * windows is in no point and a step in a window is multiplied (ADR-0087).
 *
 * A series that is new has no value before the interval, and a series whose value fell (the
 * Orchestrator's container started again) has a larger one: both count from 0, so the point is the
 * value now. That is why a restore's counts, which come before the first scrape, are in a point.
 *
 * @example stepOf('jr2_runs_ended_total{namespace="$namespace"}')
 * // (S - last_over_time(S[1h] offset $__interval) >= 0) or S
 */
export const stepOf = (selector: string): string =>
  `(${selector} - last_over_time(${selector}[${COUNT_LOOKBACK}] offset $__interval) >= 0) or ${selector}`;

/**
 * The count of a counter in the time range on a stat tile. A counter has no series before its first
 * event, so the query gives 0 then. Show a count of events with `decimals: 0`: `increase()` estimates
 * the ends of its window, so its result is not a whole number. A count of tokens keeps the automatic
 * decimals of the unit `short`: it is large, `short` shows it as K or Mil, and `decimals: 0` would
 * show 1,450,000 as "1 Mil".
 *
 * @example counted("jr2_incidents") // sum(increase(jr2_incidents_total{…}[$__range])) or vector(0)
 */
export const counted = (counter: CounterName, matchers?: Matchers): string =>
  `${total(counter, matchers)} or vector(0)`;

/**
 * The count of a counter in each interval of a time series, drawn as stacked bars.
 *
 * @example perInterval("jr2_runs_ended", ["status"]) // sum by (status) (stepOf(jr2_runs_ended_total{…}))
 */
export const perInterval = (counter: CounterName, by?: By, matchers?: Matchers): string =>
  agg(by, stepOf(sel(`${counter}_total` as SampleName, matchers)));

/**
 * A part, from 0 to 1, of a counter's count in the time range: the count with `matchers` divided by
 * the count with `of` (none: all).
 *
 * @example part("jr2_runs_ended", { status: "done" }) // total(…, {status:"done"}) / total(…)
 */
export const part = (counter: CounterName, matchers: Matchers, by?: By, of?: Matchers): string =>
  `${total(counter, matchers, by)} / ${total(counter, of, by)}`;

/**
 * The buckets of a histogram in each interval, for a heatmap.
 *
 * @example buckets("jr2_gate_open_seconds") // sum by (le) (stepOf(jr2_gate_open_seconds_bucket{…}))
 */
export const buckets = (histogram: HistogramName, matchers?: Matchers): string =>
  agg(["le"], stepOf(sel(`${histogram}_bucket` as SampleName, matchers)));

/**
 * A quantile of a histogram in the time range, by labels, for a column of a table.
 *
 * @example quantile(0.95, "jr2_run_duration_seconds", ["workflow"])
 * // histogram_quantile(0.95, sum by (le, workflow) (increase(jr2_run_duration_seconds_bucket{…}[$__range])))
 */
export const quantile = (q: number, histogram: HistogramName, by: By = [], matchers?: Matchers): string =>
  `histogram_quantile(${q}, ${agg(["le", ...by], `increase(${sel(`${histogram}_bucket` as SampleName, matchers)}[$__range])`)})`;

/** The legend of a series that names its labels: `{{workflow}}`, `{{workflow}}: {{gate}}`. */
export const legendOf = (...labels: readonly string[]): string => labels.map((l) => `{{${l}}}`).join(": ");

// --- The panels ------------------------------------------------------------------------------------

/** What each panel helper takes. */
type Base = { readonly title: string; readonly description: string; readonly w: number; readonly h: number };

/** One query of a time series: its PromQL and its legend. */
export type Series = { readonly expr: string; readonly legend: string };

const refId = (i: number): string => String.fromCharCode(65 + i);

function promTarget(i: number, expr: string, extra: JsonObject): JsonObject {
  return { refId: refId(i), datasource: datasource("prometheus"), expr, editorMode: "code", ...extra };
}

/**
 * A stat tile of one instant query.
 *
 * @example stat({ title: "Live runs", description: "…", w: 4, h: 4, expr: level("jr2_runs_live"), unit: "short" })
 */
export function stat(
  o: Base & {
    readonly expr: string;
    readonly unit: Unit;
    /** The color below the first step. Default `text`. */
    readonly color?: string;
    readonly steps?: readonly Step[];
    /** Words for values, such as `0` → `DOWN`. */
    readonly mappings?: Readonly<Record<string, { readonly text: string; readonly color: string }>>;
    /** The words for a value that is not a number (0 / 0) and for no value: for a part whose
     * divisor can be 0. They have the color `text`. */
    readonly noNumber?: string;
    /** Show the series name (the legend), not the value: for an info metric. */
    readonly showName?: boolean;
    readonly legend?: string;
    readonly noValue?: string;
    readonly decimals?: number;
    /** A color for each series by its name, when the query gives more than one. */
    readonly colors?: Readonly<Record<string, string>>;
  },
): Panel {
  const defaults: Record<string, Json> = {
    unit: o.unit,
    color: { mode: "thresholds" },
    thresholds: thresholds(o.color ?? "text", o.steps),
    mappings: [
      ...(o.mappings ? [{ type: "value", options: o.mappings }] : []),
      ...(o.noNumber !== undefined
        ? [{ type: "special", options: { match: "null+nan", result: { text: o.noNumber, color: "text" } } }]
        : []),
    ],
  };
  if (o.noNumber !== undefined && o.noValue !== undefined)
    throw new Error(`dashboards: ${o.title}: give noNumber or noValue, not both`);
  if (o.noNumber !== undefined) defaults.noValue = o.noNumber;
  if (o.noValue !== undefined) defaults.noValue = o.noValue;
  if (o.decimals !== undefined) defaults.decimals = o.decimals;
  return {
    title: o.title,
    description: o.description,
    w: o.w,
    h: o.h,
    datasource: "prometheus",
    body: {
      type: "stat",
      targets: [promTarget(0, o.expr, { instant: true, range: false, legendFormat: o.legend ?? "__auto" })],
      options: {
        reduceOptions: { calcs: ["lastNotNull"], fields: "", values: false },
        colorMode: "value",
        graphMode: "none",
        textMode: o.showName ? "name" : o.colors ? "value_and_name" : "value",
        justifyMode: "auto",
        orientation: "auto",
        wideLayout: true,
        showPercentChange: false,
      },
      fieldConfig: { defaults, overrides: colorOverrides(o.colors) },
    },
  };
}

function timeseries(
  o: Base & {
    readonly series: readonly Series[];
    readonly unit: Unit;
    readonly colors?: Readonly<Record<string, string>>;
  },
  bars: boolean,
): Panel {
  return {
    title: o.title,
    description: o.description,
    w: o.w,
    h: o.h,
    datasource: "prometheus",
    body: {
      type: "timeseries",
      ...(bars ? { interval: COUNT_INTERVAL, maxDataPoints: COUNT_POINTS } : {}),
      targets: o.series.map((s, i) => promTarget(i, s.expr, { range: true, instant: false, legendFormat: s.legend })),
      options: {
        legend: { showLegend: true, displayMode: "list", placement: "bottom", calcs: [] },
        tooltip: { mode: "multi", sort: "desc" },
      },
      fieldConfig: {
        defaults: {
          unit: o.unit,
          min: 0,
          color: { mode: "palette-classic" },
          custom: bars
            ? {
                drawStyle: "bars",
                lineWidth: 1,
                fillOpacity: 80,
                barAlignment: 0,
                showPoints: "never",
                gradientMode: "none",
                axisSoftMin: 0,
                stacking: { mode: "normal", group: "A" },
              }
            : {
                drawStyle: "line",
                lineWidth: 2,
                fillOpacity: 0,
                lineInterpolation: "linear",
                showPoints: "never",
                spanNulls: false,
                gradientMode: "none",
                axisSoftMin: 0,
                stacking: { mode: "none", group: "A" },
              },
        },
        overrides: colorOverrides(o.colors),
      },
    },
  };
}

/**
 * A time series of counts, as stacked bars: one series for each label value of the query.
 *
 * @example bars({ title: "Runs ended by status", description: "…", w: 12, h: 8, unit: "short",
 *   series: [{ expr: perInterval("jr2_runs_ended", ["status"]), legend: legendOf("status") }], colors: STATUS_COLORS })
 */
export const bars = (
  o: Base & {
    readonly series: readonly Series[];
    readonly unit: Unit;
    readonly colors?: Readonly<Record<string, string>>;
  },
): Panel => timeseries(o, true);

/**
 * A time series of levels, as lines.
 *
 * @example lines({ title: "Event-loop lag", description: "…", w: 6, h: 8, unit: "s",
 *   series: [{ expr: now("jr2_event_loop_lag_seconds"), legend: "lag" }] })
 */
export const lines = (
  o: Base & {
    readonly series: readonly Series[];
    readonly unit: Unit;
    readonly colors?: Readonly<Record<string, string>>;
  },
): Panel => timeseries(o, false);

/**
 * A heatmap of a histogram's buckets over time, with its exemplars. An exemplar links to the run's
 * trace by its label `trace_id`. The heatmap has one hue.
 *
 * @example heatmap({ title: "Time to answer", description: "…", w: 12, h: 8, histogram: "jr2_gate_open_seconds", unit: "s" })
 */
export function heatmap(
  o: Base & { readonly histogram: HistogramName; readonly unit: Unit; readonly matchers?: Matchers },
): Panel {
  return {
    title: o.title,
    description: o.description,
    w: o.w,
    h: o.h,
    datasource: "prometheus",
    body: {
      type: "heatmap",
      interval: COUNT_INTERVAL,
      maxDataPoints: COUNT_POINTS,
      targets: [
        promTarget(0, buckets(o.histogram, o.matchers), {
          range: true,
          instant: false,
          format: "heatmap",
          legendFormat: "{{le}}",
          exemplar: true,
        }),
      ],
      options: {
        calculate: false,
        cellGap: 1,
        color: {
          mode: "scheme",
          scheme: "Blues",
          fill: "dark-blue",
          scale: "exponential",
          exponent: 0.5,
          steps: 64,
          reverse: false,
        },
        exemplars: { color: "rgba(255,0,255,0.7)" },
        filterValues: { le: 1e-9 },
        legend: { show: true },
        rowsFrame: { layout: "auto" },
        showValue: "never",
        tooltip: { mode: "single", yHistogram: false, showColorScale: false },
        yAxis: { axisPlacement: "left", reverse: false, unit: o.unit },
      },
      fieldConfig: { defaults: {}, overrides: [] },
    },
  };
}

/** One column of a table: its name, its instant query and its unit. */
export type Column = {
  readonly name: string;
  readonly expr: string;
  readonly unit: Unit;
  /** The decimals of the column: 0 for a count of events. */
  readonly decimals?: number;
};

/**
 * A table of instant queries joined by their labels. Each query aggregates by the same labels
 * (`by`); the kit writes the transformations that merge the queries into one row for each label
 * value, hide the time, and name each column.
 *
 * @example table({ title: "By Workflow", description: "…", w: 24, h: 8, by: { workflow: "Workflow" },
 *   columns: [{ name: "Runs ended", expr: total("jr2_runs_ended", {}, ["workflow"]), unit: "short" }] })
 */
export function table(
  o: Base & {
    /** The labels of the rows, with the name of each one's column. */
    readonly by: Readonly<Record<string, string>>;
    readonly columns: readonly Column[];
  },
): Panel {
  const rename: Record<string, string> = { ...o.by };
  const index: Record<string, number> = {};
  // The order is by each field's name as the query gives it: Grafana orders before it renames.
  Object.keys(o.by).forEach((label, i) => (index[label] = i));
  const first = Object.keys(o.by).length;
  o.columns.forEach((c, i) => {
    // Grafana names the value of one query `Value`, and the value of each of two or more `Value #<refId>`.
    const field = o.columns.length === 1 ? "Value" : `Value #${refId(i)}`;
    rename[field] = c.name;
    index[field] = first + i;
  });
  return {
    title: o.title,
    description: o.description,
    w: o.w,
    h: o.h,
    datasource: "prometheus",
    body: {
      type: "table",
      targets: o.columns.map((c, i) =>
        promTarget(i, c.expr, { instant: true, range: false, format: "table", legendFormat: "__auto" }),
      ),
      transformations: [
        { id: "merge", options: {} },
        {
          id: "organize",
          options: { excludeByName: { Time: true }, renameByName: rename, indexByName: index },
        },
        ...(o.columns[0] ? [{ id: "sortBy", options: { sort: [{ field: o.columns[0].name, desc: true }] } }] : []),
      ],
      options: { showHeader: true, cellHeight: "sm", footer: { show: false } },
      fieldConfig: {
        defaults: {
          custom: { align: "auto", filterable: true, cellOptions: { type: "auto" } },
          noValue: "-",
          // A part whose divisor is 0 (a Workflow with no run in the time range) is not a number: show it as no value.
          mappings: [{ type: "special", options: { match: "nan", result: { text: "-" } } }],
        },
        overrides: o.columns.map((c) => ({
          matcher: { id: "byName", options: c.name },
          properties: [
            { id: "unit", value: c.unit },
            ...(c.decimals !== undefined ? [{ id: "decimals", value: c.decimals }] : []),
          ],
        })),
      },
    },
  };
}

/**
 * A panel of log lines from the log store.
 *
 * @example logs({ title: "Incident lines", description: "…", w: 24, h: 10,
 *   expr: '{namespace="$namespace"} |= "jr2.incident"' })
 */
export function logs(o: Base & { readonly expr: string }): Panel {
  return {
    title: o.title,
    description: o.description,
    w: o.w,
    h: o.h,
    datasource: "loki",
    body: {
      type: "logs",
      targets: [{ refId: "A", datasource: datasource("loki"), expr: o.expr, editorMode: "code", queryType: "range" }],
      options: {
        showTime: true,
        showLabels: false,
        showCommonLabels: false,
        wrapLogMessage: true,
        prettifyLogMessage: false,
        enableLogDetails: true,
        dedupStrategy: "none",
        sortOrder: "Descending",
      },
    },
  };
}

/**
 * A table of spans from the trace store, by a TraceQL query: one row for each span that the query
 * finds, with the columns that `columns` names, in its order. The span id of each row links to the
 * trace. `units` sets the unit of a column by the column's title, and `steps` colors its numbers.
 *
 * @example traces({ title: "Recent runs", description: "…", w: 24, h: 10,
 *   query: `{ ${JR2_SPANS} && span.jr2.run.id != nil } | select(span.jr2.workflow)`,
 *   columns: { time: "Start time", "jr2.workflow": "Workflow", spanID: "Span ID" } })
 */
export function traces(
  o: Base & {
    readonly query: string;
    readonly limit?: number;
    /** The columns in their order: the field that the trace store gives (`time`, `duration`, `spanID`,
     * an attribute's name with no scope) and the column's title. Each other field is hidden. A field
     * of the span itself keeps Grafana's title (`TEMPO_TITLES`). */
    readonly columns: Readonly<Record<string, string>>;
    /** The unit of a column, by its title. */
    readonly units?: Readonly<Record<string, Unit>>;
    /** The colors of a column's numbers, by its title: a number below the first step has no color. */
    readonly steps?: Readonly<Record<string, readonly Step[]>>;
  },
): Panel {
  const shown = Object.keys(o.columns);
  const hidden = TEMPO_SPAN_FIELDS.filter((f) => !shown.includes(f));
  // Grafana gives some fields a title of its own, and orders and hides a field by that title.
  const both = (field: string): string[] => (TEMPO_TITLES[field] ? [field, TEMPO_TITLES[field]] : [field]);
  for (const [field, title] of Object.entries(o.columns)) {
    if (TEMPO_TITLES[field] && TEMPO_TITLES[field] !== title) {
      throw new Error(`the column ${field} has Grafana's title ${TEMPO_TITLES[field]}, not ${title}`);
    }
  }
  return {
    title: o.title,
    description: o.description,
    w: o.w,
    h: o.h,
    datasource: "tempo",
    body: {
      type: "table",
      targets: [
        {
          refId: "A",
          datasource: datasource("tempo"),
          queryType: "traceql",
          query: o.query,
          limit: o.limit ?? 20,
          tableType: "spans",
          filters: [],
        },
      ],
      transformations: [
        {
          id: "organize",
          options: {
            excludeByName: Object.fromEntries(hidden.flatMap((f) => both(f).map((name) => [name, true]))),
            renameByName: Object.fromEntries(Object.entries(o.columns).filter(([f]) => !TEMPO_TITLES[f])),
            indexByName: Object.fromEntries(shown.flatMap((f, i) => both(f).map((name) => [name, i]))),
          },
        },
      ],
      options: { showHeader: true, cellHeight: "sm", footer: { show: false } },
      fieldConfig: {
        defaults: { custom: { align: "auto", filterable: true, cellOptions: { type: "auto" } } },
        overrides: [
          ...Object.entries(o.units ?? {}).map(([name, unit]) => ({
            matcher: { id: "byName", options: name },
            properties: [{ id: "unit", value: unit }],
          })),
          ...Object.entries(o.steps ?? {}).map(([name, steps]) => ({
            matcher: { id: "byName", options: name },
            properties: [
              { id: "thresholds", value: thresholds("text", steps) },
              { id: "custom.cellOptions", value: { type: "color-text" } },
            ],
          })),
        ],
      },
    },
  };
}

/** The fields that Grafana's Tempo data source gives for each span of a TraceQL table (Grafana 13),
 * with the resource attributes of `JR2_SPANS`, apart from the attributes that the query selects. A panel hides the ones that it does not name.
 * `traceIdHidden` is not in the list: the link of a span id reads it, and Grafana never shows it. A
 * panel that removes it gives a link with an empty query. */
const TEMPO_SPAN_FIELDS = [
  "traceService",
  "traceName",
  "spanID",
  "time",
  "name",
  "duration",
  "service.name",
  "service.namespace",
];

/** The titles that Grafana gives to the fields of a span itself. A panel cannot rename them. */
const TEMPO_TITLES: Readonly<Record<string, string>> = {
  traceService: "Trace Service",
  traceName: "Trace Name",
  spanID: "Span ID",
  time: "Start time",
  duration: "Duration",
};

/** The TraceQL selector of jr2's spans in the Instance's namespace. A query adds its own conditions. */
export const JR2_SPANS = 'resource.service.name = "jr2" && resource.service.namespace = "$namespace"';

// --- The writer ------------------------------------------------------------------------------------

function variables(d: Dashboard): Json[] {
  const kinds: DatasourceKind[] = ["prometheus", ...d.datasources];
  const label: Record<DatasourceKind, string> = { prometheus: "Prometheus", tempo: "Tempo", loki: "Loki" };
  const ds: Json[] = kinds.map((kind) => ({
    type: "datasource",
    name: kind,
    label: label[kind],
    query: kind,
    regex: "",
    current: {},
    options: [],
    hide: 0,
    refresh: 1,
    multi: false,
    includeAll: false,
  }));
  const query = (name: string, label: string, definition: string, multi: boolean): Json => ({
    type: "query",
    name,
    label,
    datasource: datasource("prometheus"),
    query: { query: definition, refId: "PrometheusVariableQueryEditor-VariableQuery" },
    definition,
    regex: "",
    sort: 1,
    refresh: 2,
    hide: 0,
    multi,
    includeAll: multi,
    ...(multi ? { allValue: ".*", current: { text: ["All"], value: ["$__all"] } } : { current: {} }),
    options: [],
  });
  return [
    ...ds,
    query("namespace", "Instance", "label_values(jr2_kit_info, namespace)", false),
    query("workflow", "Workflow", 'label_values(jr2_runs_started_total{namespace="$namespace"}, workflow)', true),
  ];
}

/** The panels of a dashboard with their `id` and `gridPos`: a row panel for each row, then its
 * panels left to right, a new line when the next one does not fit. */
function layout(d: Dashboard): Json[] {
  const out: Json[] = [];
  let id = 1;
  let y = 0;
  for (const row of d.rows) {
    out.push({
      type: "row",
      title: row.title,
      collapsed: false,
      panels: [],
      id: id++,
      gridPos: { x: 0, y, w: GRID_WIDTH, h: 1 },
    });
    y += 1;
    let x = 0;
    let lineH = 0;
    for (const p of row.panels) {
      if (!Number.isInteger(p.w) || p.w < 1 || p.w > GRID_WIDTH || !Number.isInteger(p.h) || p.h < 1)
        throw new Error(`dashboards: ${d.name}: ${p.title}: a width is 1 to ${GRID_WIDTH} and a height is 1 or more`);
      if (x + p.w > GRID_WIDTH) {
        y += lineH;
        x = 0;
        lineH = 0;
      }
      out.push({
        ...p.body,
        title: p.title,
        description: p.description,
        datasource: datasource(p.datasource),
        id: id++,
        gridPos: { x, y, w: p.w, h: p.h },
      });
      x += p.w;
      lineH = Math.max(lineH, p.h);
    }
    y += lineH;
  }
  return out;
}

/** The Grafana JSON of a dashboard. */
export function render(d: Dashboard): JsonObject {
  return {
    uid: d.uid,
    id: null,
    title: d.title,
    description: d.description,
    tags: [TAG],
    editable: true,
    graphTooltip: 1,
    refresh: "1m",
    schemaVersion: 41,
    version: 1,
    time: { from: "now-24h", to: "now" },
    timepicker: {},
    timezone: "browser",
    links: [
      {
        type: "dashboards",
        title: "jr2",
        tags: [TAG],
        asDropdown: false,
        includeVars: true,
        keepTime: true,
        targetBlank: false,
      },
    ],
    annotations: { list: [] },
    templating: { list: variables(d) },
    panels: layout(d),
  };
}

function sortKeys(value: Json): Json {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const obj = value as JsonObject;
    const out: Record<string, Json> = {};
    for (const key of Object.keys(obj).sort()) out[key] = sortKeys(obj[key]!);
    return out;
  }
  return value;
}

/** The text of a dashboard's file: its JSON with the keys in order and two spaces of indent. */
export const fileText = (d: Dashboard): string => `${JSON.stringify(sortKeys(render(d)), null, 2)}\n`;

/** The name of a dashboard's file in `packages/orchestrator/dashboards/`. */
export const fileName = (d: Dashboard): string => `${d.uid}.json`;
