// The Reliability dashboard (ADR-0087): what went wrong under the runs, and how long their parts take.
// It starts with what went wrong (the Incidents, the memory kills, the peak memory of the Workspaces,
// the Turns that ended by a fault) and leads to the run: a heatmap's exemplar and the `trace_id=` of an
// Incident line open the run's trace. Then the slower signs: the time to ready, the Turns, the
// Settlements, the Custodian's refusals and the Effects. Each panel's title is the name that a
// metric's `reader` gives.

import { canonicalNumber, RATIO_BUCKETS } from "../telemetry/metrics.ts";
import {
  bars,
  COUNT_INTERVAL,
  heatmap,
  INCIDENT_COLORS,
  legendOf,
  lines,
  logs,
  counted,
  perInterval,
  sel,
  stat,
  total,
  type Dashboard,
  type Json,
  type JsonObject,
  type Panel,
} from "./kit.ts";

/** The words of the two Incident kinds that a memory limit causes: a kill of jr2's guard and a kill of
 * the kernel. */
const MEMORY_KILLS = ["memory-kill", "kernel-kill"] as const;

/** The upper bound of the bucket of `jr2_workspace_peak_memory_ratio` under which a Workspace is not
 * near its limit, as the writer writes `le`. It is a bound of `RATIO_BUCKETS`, or the module throws. */
const NEAR_LIMIT = ((bound: number): string => {
  if (!(RATIO_BUCKETS as readonly number[]).includes(bound))
    throw new Error(`dashboards: ${bound} is not a bound of RATIO_BUCKETS (${RATIO_BUCKETS.join(", ")})`);
  return canonicalNumber(bound);
})(0.9);

/**
 * The Workspaces in the time range whose peak memory was above 90% of their limit: all the
 * observations of the histogram, less the ones in the bucket `le="0.9"`. The kit's `sel` takes no
 * `le` matcher, so the bucket's selector adds it here.
 */
const aboveNearLimit = (): string => {
  const all = `sum(increase(${sel("jr2_workspace_peak_memory_ratio_count")}[$__range]))`;
  const bucket = sel("jr2_workspace_peak_memory_ratio_bucket").replace(/}$/, `,le="${NEAR_LIMIT}"}`);
  const under = `sum(increase(${bucket}[$__range]))`;
  return `(${all} - ${under}) or vector(0)`;
};

/** The 95% duration of an Effect in each interval, by kind of Effect. */
const effect95 = `histogram_quantile(0.95, sum by (le, kind) (increase(${sel("jr2_effect_duration_seconds_bucket")}[$__rate_interval])))`;

/** A lines panel that draws a point for each value when the values are far apart: an Effect is rare,
 * and a line with no points does not show one value alone. Its least interval is `COUNT_INTERVAL`, so
 * that each window of `$__rate_interval` holds some scrapes. */
function withPoints(p: Panel): Panel {
  const fieldConfig = p.body.fieldConfig as { defaults: { custom: JsonObject } & JsonObject; overrides: Json };
  return {
    ...p,
    body: {
      ...p.body,
      interval: COUNT_INTERVAL,
      fieldConfig: {
        ...fieldConfig,
        defaults: { ...fieldConfig.defaults, custom: { ...fieldConfig.defaults.custom, showPoints: "auto" } },
      },
    },
  };
}

const SIZE_GUIDE = 'the guide "Size a Workspace"';

export const reliability: Dashboard = {
  uid: "jr2-reliability",
  name: "Reliability",
  title: "jr2 Reliability",
  description: "What went wrong under the runs of one jr2 Instance, and how long their parts take.",
  datasources: ["loki"],
  rows: [
    {
      title: "What went wrong",
      panels: [
        stat({
          title: "Incidents",
          description:
            "The Incidents of the runs in the time range: a memory kill, a lost Sandbox, a Runaway, a provider error, a restart. Read the panels below to find their kinds and their runs.",
          w: 6,
          h: 4,
          expr: counted("jr2_incidents"),
          decimals: 0,
          unit: "short",
          color: "green",
          steps: [{ value: 1, color: "orange" }],
        }),
        stat({
          title: "Memory kills",
          description: `The memory kills in the time range: jr2's guard (memory-kill) or the kernel (kernel-kill) killed processes because a Sandbox used all its memory. The Incident line below names the run (run= and trace_id=) and, for a memory-kill, the processes that held the most memory (top1= to top5=); a kernel-kill names no process. With no log store, find the run in the trace store with { span.jr2.incident.kind = "memory-kill" }, and \`jr2 status <run>\` prints the processes. Then give the Workspace a larger Size or fix the process, as ${SIZE_GUIDE} tells.`,
          w: 6,
          h: 4,
          expr: counted("jr2_incidents", { kind: MEMORY_KILLS }),
          decimals: 0,
          unit: "short",
          color: "green",
          steps: [{ value: 1, color: "red" }],
        }),
        stat({
          title: "Workspaces above 90% of their limit",
          description: `The Workspaces that ended in the time range with a peak memory above 90% of the memory limit of their sandbox container. Such a Workspace is near a memory kill: give it a larger Size, as ${SIZE_GUIDE} tells.`,
          w: 6,
          h: 4,
          expr: aboveNearLimit(),
          unit: "short",
          decimals: 0,
          color: "green",
          steps: [{ value: 1, color: "orange" }],
        }),
        stat({
          title: "Turns ended by a fault",
          description:
            "The Turns that ended in the time range by a fault: not by their own pick, and not because something else ended them. Read the Incidents of their runs with `jr2 status <run>`.",
          w: 6,
          h: 4,
          expr: counted("jr2_turns_ended", { cause: "fault" }),
          decimals: 0,
          unit: "short",
          color: "green",
          steps: [{ value: 1, color: "red" }],
        }),
      ],
    },
    {
      title: "Incidents and memory",
      panels: [
        bars({
          title: "Incidents by kind",
          description:
            "The Incidents in each interval, by kind. Many Incidents of one kind tell you where to look: a memory kill at the Size, a lost Sandbox at the cluster, a provider error at the model's provider. The Incident lines below name the run of each one.",
          w: 12,
          h: 8,
          unit: "short",
          series: [{ expr: perInterval("jr2_incidents", ["kind"]), legend: legendOf("kind") }],
          colors: INCIDENT_COLORS,
        }),
        heatmap({
          title: "Peak memory",
          description: `The peak memory of each Workspace's Sandbox when it ended, as a part of the memory limit of its sandbox container. A point is an exemplar with the run id; when the Orchestrator sends spans, it also opens the trace of its run. Cells near 100% show Workspaces that need a larger Size, as ${SIZE_GUIDE} tells.`,
          w: 12,
          h: 8,
          histogram: "jr2_workspace_peak_memory_ratio",
          unit: "percentunit",
        }),
        logs({
          title: "Incident lines",
          description: `The jr2.incident line of each Incident, from the log store. A memory kill names the processes that held the most memory (top1= to top5=), and trace_id= is the trace id of its run. To fix a memory kill, give the Workspace a larger Size or fix the process, as ${SIZE_GUIDE} tells. A line names the Workflow as the run names it, so a Chart made at run time shows as <wrapper>/<name>. The panel needs the labels of the guide "Send the logs to a log store".`,
          w: 24,
          h: 10,
          expr: '{namespace="$namespace", app="jr2-orchestrator"} |= "jr2.incident" | logfmt | workflow=~"${workflow:regex}(/.*)?"',
        }),
      ],
    },
    {
      title: "Workspaces",
      panels: [
        heatmap({
          title: "Time to ready",
          description:
            "The time from the start of a Workspace's placement to when its Sandbox is ready. A point is an exemplar with the run id; when the Orchestrator sends spans, it also opens the trace of its run. Long times tell you that the cluster has too little capacity for the Sizes, or that the images are slow to pull.",
          w: 12,
          h: 8,
          histogram: "jr2_workspace_ready_seconds",
          unit: "s",
        }),
        bars({
          title: "Custodian refusals",
          description:
            "The connections and DNS names that the Custodians of the Sandboxes refused, by reason. egress: the Egress list does not name the host; add it to the Egress list, or find why the code in the Sandbox calls it. dns: the Egress list does not name the name that the code looked up; do the same. dial_guard: the name has a private address or an address of the cluster, which a `*.` entry never reaches; write the exact name on the Egress list if the host is yours. A loopback, link-local or metadata address is always refused. `jr2 status <run>` counts the refusals of each Workspace.",
          w: 12,
          h: 8,
          unit: "short",
          series: [{ expr: perInterval("jr2_custodian_refusals", ["reason"]), legend: legendOf("reason") }],
        }),
      ],
    },
    {
      title: "Turns",
      panels: [
        heatmap({
          title: "Turn duration",
          description:
            "The time from the start of a Turn to its end. A point is an exemplar with the run id; when the Orchestrator sends spans, it also opens the trace of its run, where the Turn shows its tool calls. Turns that become longer tell you that an Agent does more steps, or that the model is slower.",
          w: 12,
          h: 8,
          histogram: "jr2_turn_duration_seconds",
          unit: "s",
        }),
        bars({
          title: "Turns ended by cause",
          description:
            "The Turns that ended in each interval: by their own pick, because something else ended them (aborted), or by a fault. Many faults tell you to read the Incidents of those runs.",
          w: 12,
          h: 8,
          unit: "short",
          series: [{ expr: perInterval("jr2_turns_ended", ["cause"]), legend: legendOf("cause") }],
          colors: { pick: "green", aborted: "#8e8e8e", fault: "red" },
        }),
        bars({
          title: "Settlements",
          description:
            "The Settlements of the Submissions in each interval, by outcome and the type of their error. A failed Settlement is a provider error, a Runaway or a restart of the Harness: read the run's Incidents and its conversation.",
          w: 12,
          h: 8,
          unit: "short",
          series: [
            { expr: perInterval("jr2_settlements", ["outcome", "error"]), legend: legendOf("outcome", "error") },
          ],
        }),
        bars({
          title: "Runaway rerolls",
          description:
            "The Runaway Turns that jr2 tried again on a new conversation, by Workflow and Agent. Many rerolls of one Agent tell you to read its conversations: its model can need a different prompt or a different model.",
          w: 12,
          h: 8,
          unit: "short",
          series: [
            { expr: perInterval("jr2_runaway_rerolls", ["workflow", "agent"]), legend: legendOf("workflow", "agent") },
          ],
        }),
      ],
    },
    {
      title: "Effects",
      panels: [
        bars({
          title: "Effects ended",
          description:
            "The Effects that ended in each interval, by kind and outcome. Many outcomes such as timeout, refused, rejected, unreachable or aborted tell you to read the Effects of those runs in their traces.",
          w: 12,
          h: 8,
          unit: "short",
          series: [
            { expr: perInterval("jr2_effects_ended", ["kind", "outcome"]), legend: legendOf("kind", "outcome") },
          ],
        }),
        withPoints(
          lines({
            title: "Effect duration",
            description:
              "The time in which 95% of the Effects of each kind ended, from intent to end, in each interval. A time above 15 minutes shows as 15 minutes. When one kind becomes slow, read the Effects of that kind in the traces of their runs.",
            w: 12,
            h: 8,
            unit: "s",
            series: [{ expr: effect95, legend: legendOf("kind") }],
          }),
        ),
      ],
    },
  ],
};
