// The Overview dashboard (ADR-0087): what runs now, what waits for a person, how runs end, and
// whether jr2 itself is well. Each panel's title is the name that a metric's `reader` gives.

import {
  bars,
  CLASS_COLORS,
  heatmap,
  JR2_SPANS,
  legendOf,
  level,
  lines,
  now,
  part,
  counted,
  perInterval,
  quantile,
  RESTORE_COLORS,
  sel,
  stat,
  STATUS_COLORS,
  table,
  total,
  traces,
  type Dashboard,
} from "./kit.ts";

export const overview: Dashboard = {
  uid: "jr2-overview",
  name: "Overview",
  title: "jr2 Overview",
  description:
    "The runs of one jr2 Instance: what runs now, what waits for a person, how runs end, and whether jr2 itself is well.",
  datasources: ["tempo"],
  rows: [
    {
      title: "Now",
      panels: [
        stat({
          title: "Live runs",
          description: "The runs that the Orchestrator hosts now. Use `jr2 runs` to see each one.",
          w: 3,
          h: 4,
          expr: level("jr2_runs_live"),
          unit: "short",
        }),
        stat({
          title: "Open Gates",
          description:
            "The Gates that wait for an answer now. A run does not continue until its Gate gets an answer: use `jr2 gates` to see them.",
          w: 3,
          h: 4,
          expr: level("jr2_gates_open"),
          unit: "short",
          steps: [{ value: 1, color: "orange" }],
        }),
        stat({
          title: "Oldest open Gate",
          description:
            "The time since the oldest open Gate of the Instance opened, for all Workflows. When it is long, a person must answer the Gate: use `jr2 gates`.",
          w: 4,
          h: 4,
          expr: `max(${sel("jr2_gate_oldest_open_seconds")})`,
          unit: "s",
          steps: [
            { value: 3600, color: "orange" },
            { value: 86400, color: "red" },
          ],
        }),
        stat({
          title: "Workspaces waiting",
          description:
            "The Workspaces that wait for capacity in the cluster now. When this stays above 0, the cluster has too few nodes or too little memory for the Sizes that the runs ask for.",
          w: 4,
          h: 4,
          expr: level("jr2_workspaces_waiting"),
          unit: "short",
          steps: [{ value: 1, color: "orange" }],
        }),
        stat({
          title: "Cost",
          description:
            "The cost of the Usage that the runs' records counted in the time range, in US dollars, from the rates of each model. A model with no rates costs 0. See the Usage dashboard for each Workflow, Agent and model.",
          w: 3,
          h: 4,
          expr: counted("jr2_usage_cost_usd"),
          unit: "currencyUSD",
          decimals: 2,
        }),
        stat({
          title: "Part done",
          description:
            "The part of the runs that ended in the time range with the status done. When it is low, look at the runs that ended failed or error, and at the Reliability dashboard.",
          w: 4,
          h: 4,
          expr: part("jr2_runs_ended", { status: "done" }),
          unit: "percentunit",
          noNumber: "no runs ended",
          color: "red",
          steps: [
            { value: 0.8, color: "orange" },
            { value: 0.95, color: "green" },
          ],
        }),
        stat({
          title: "Incidents",
          description:
            "The Incidents of the runs in the time range: a memory kill, a lost Sandbox, a Runaway, a provider error, a restart. A run can have Incidents and end done, because its Machine recovered from the fault or went on without the work. 'Recent runs' below shows the count of each run, and the Reliability dashboard shows the kinds.",
          w: 3,
          h: 4,
          expr: counted("jr2_incidents"),
          decimals: 0,
          unit: "short",
          color: "green",
          steps: [{ value: 1, color: "orange" }],
        }),
      ],
    },
    {
      title: "Runs",
      panels: [
        bars({
          title: "Runs started",
          description: "The runs that started in each interval, by Workflow. A restore does not start a run.",
          w: 12,
          h: 8,
          unit: "short",
          series: [{ expr: perInterval("jr2_runs_started", ["workflow"]), legend: legendOf("workflow") }],
        }),
        bars({
          title: "Runs ended by status",
          description:
            "The runs that ended in each interval, by Run status. Many failed, error, lost or drifted runs tell you to read those runs with `jr2 status <run>`. `jr2 runs --status lost,drifted` lists the runs that a restore ended as lost or drifted; a run that it ended with a fault has the status `error`.",
          w: 12,
          h: 8,
          unit: "short",
          series: [{ expr: perInterval("jr2_runs_ended", ["status"]), legend: legendOf("status") }],
          colors: STATUS_COLORS,
        }),
      ],
    },
    {
      title: "Workflows",
      panels: [
        table({
          title: "By Workflow",
          description:
            "For each Workflow: its runs that ended in the time range, the part done, the median and 95% duration of a run, and what its runs hold now. A long duration or a low part done shows the Workflow to look at first. A duration above 1 week shows as 1 week.",
          w: 24,
          h: 8,
          by: { workflow: "Workflow" },
          columns: [
            { name: "Runs ended", expr: total("jr2_runs_ended", {}, ["workflow"]), unit: "short", decimals: 0 },
            { name: "Part done", expr: part("jr2_runs_ended", { status: "done" }, ["workflow"]), unit: "percentunit" },
            {
              name: "Median duration",
              expr: quantile(0.5, "jr2_run_duration_seconds", ["workflow"]),
              unit: "s",
            },
            { name: "95% duration", expr: quantile(0.95, "jr2_run_duration_seconds", ["workflow"]), unit: "s" },
            { name: "Live runs", expr: now("jr2_runs_live", ["workflow"]), unit: "short" },
            { name: "Open Turns", expr: now("jr2_turns_open", ["workflow"]), unit: "short" },
            { name: "Live Workspaces", expr: now("jr2_workspaces_live", ["workflow"]), unit: "short" },
            { name: "Held Pool items", expr: now("jr2_pool_held_items", ["workflow"]), unit: "short" },
          ],
        }),
      ],
    },
    {
      title: "Scripts and Queries",
      panels: [
        lines({
          title: "Functions waiting",
          description:
            "The Scripts and the Queries that wait now, for all Workflows: for a pod or for a bound, or one of their programs, files, calls or answers waits for room. `jr2 status <run>` says for what each one waits. When this stays above 0, the cluster has too little capacity, or a bound is too low: those of Queries are in the config key functions.",
          w: 12,
          h: 8,
          unit: "short",
          series: [{ expr: now("jr2_functions_waiting", ["kind"]), legend: legendOf("kind") }],
        }),
        lines({
          title: "Pods of functions",
          description:
            "The script pods and the query pods of the Instance now, for all Workflows. ready: a script pod of the pool that no Workspace has. serving: a script pod of a Workspace, or a pod of a Query. With no ready pod, the next Script of a new Workspace waits for one: see 'Script pods taken' on the Reliability dashboard.",
          w: 12,
          h: 8,
          unit: "short",
          series: [{ expr: now("jr2_function_pods", ["kind", "state"]), legend: legendOf("kind", "state") }],
        }),
      ],
    },
    {
      title: "Gates",
      panels: [
        bars({
          title: "Gates answered",
          description: "The Gates that got an answer in each interval, by Workflow and Gate.",
          w: 12,
          h: 8,
          unit: "short",
          series: [
            { expr: perInterval("jr2_gates_answered", ["workflow", "gate"]), legend: legendOf("workflow", "gate") },
          ],
        }),
        heatmap({
          title: "Time to answer",
          description:
            "The time from when a Gate opened to its answer. A point on the heatmap is an exemplar with the run id; when the Orchestrator sends spans, it also links to the trace of its run. When the times are long, the people who answer the Gate are slow to see it.",
          w: 12,
          h: 8,
          histogram: "jr2_gate_open_seconds",
          unit: "s",
        }),
      ],
    },
    {
      title: "Hooks and standing Workflows",
      panels: [
        bars({
          title: "Hook deliveries",
          description:
            "The deliveries that the Hook door answered in each interval, by result. delivered, seen and handshake are normal. hold-full and no-live-run are states of the standing Workflow that hears the Hook: see 'Standing Workflows' and `jr2 status`. Each other result (payload-refused, unreadable, too-large, not-declared, unauthorized, unavailable, no-assembly) is a refusal: check the Hook's config and the service that sends to it.",
          w: 12,
          h: 8,
          unit: "short",
          series: [{ expr: perInterval("jr2_hook_deliveries", ["result"]), legend: legendOf("result") }],
          colors: { delivered: "green", seen: "blue", handshake: "#8e8e8e" },
        }),
        lines({
          title: "Standing Workflows",
          description:
            "The standing Workflows by state. A standing Workflow that stays paused or waiting does not take its Hook's deliveries: use `jr2 status` to see why.",
          w: 12,
          h: 8,
          unit: "short",
          series: [{ expr: now("jr2_standing_workflows", ["state"]), legend: legendOf("state") }],
          colors: { live: "green", paused: "#8e8e8e", waiting: "orange" },
        }),
      ],
    },
    {
      title: "Traces",
      panels: [
        traces({
          title: "Recent runs",
          description:
            "The runs that ended most recently, from the trace store, with their Workflow, status, Incidents and cost. A run with Incidents had a fault, also when its status is done: read it with `jr2 status <run>`. The table lists only ended runs, and only when the config sets traces.endpoint and the trace store has the spans. Click a span id to read the run's trace.",
          w: 24,
          h: 10,
          query: `{ ${JR2_SPANS} && span.jr2.run.id != nil && span.jr2.workflow =~ "\${workflow:regex}" } | select(span.jr2.workflow, span.jr2.run.status, span.jr2.run.incidents, span.jr2.usage.cost_usd)`,
          columns: {
            time: "Start time",
            "jr2.workflow": "Workflow",
            "jr2.run.status": "Status",
            "jr2.run.incidents": "Incidents",
            duration: "Duration",
            "jr2.usage.cost_usd": "Cost",
            "jr2.run.id": "Run",
            spanID: "Span ID",
          },
          units: { Cost: "currencyUSD" },
          steps: { Incidents: [{ value: 1, color: "orange" }] },
        }),
      ],
    },
    {
      title: "jr2 itself",
      panels: [
        stat({
          title: "Orchestrator up",
          description:
            "Whether Prometheus can read the Orchestrator's metrics now. When it is DOWN, read the Orchestrator's pod with kubectl; when it shows no target, Prometheus does not scrape the Instance.",
          w: 4,
          h: 4,
          expr: 'max(up{job="jr2-orchestrator",namespace="$namespace"})',
          unit: "none",
          color: "red",
          steps: [{ value: 1, color: "green" }],
          mappings: { "0": { text: "DOWN", color: "red" }, "1": { text: "UP", color: "green" } },
          noValue: "no target",
        }),
        stat({
          title: "Version",
          description:
            "The Kit version of the Orchestrator. After a change of the Kit version, compare the panels before and after it.",
          w: 4,
          h: 4,
          expr: sel("jr2_kit_info"),
          unit: "none",
          showName: true,
          legend: "{{version}}",
        }),
        stat({
          title: "State volume",
          description:
            "The part of the state volume that jr2's files use. Above 80%, jr2 deletes the kept conversations of ended runs, the oldest first, so `jr2 logs` of those runs has nothing. Make the volume larger or set a shorter runs.retain: a full volume stops the saves of runs.",
          w: 4,
          h: 4,
          expr: `sum(${sel("jr2_state_volume_used_bytes")}) / sum(${sel("jr2_state_volume_size_bytes")})`,
          unit: "percentunit",
          color: "green",
          steps: [
            { value: 0.7, color: "orange" },
            { value: 0.8, color: "red" },
          ],
        }),
        stat({
          title: "Failed saves",
          description:
            "The saves of a run or of its record that failed in the time range. A failed save can lose a run at a restart: read the Orchestrator's log and check the state volume.",
          w: 4,
          h: 4,
          expr: counted("jr2_save_failures"),
          decimals: 0,
          unit: "short",
          color: "green",
          steps: [{ value: 1, color: "red" }],
        }),
        stat({
          title: "Dropped spans",
          description:
            "The spans that the Orchestrator made and did not send to the trace store in the time range. When it is above 0, check that the trace store at traces.endpoint is up and takes OTLP over HTTP.",
          w: 4,
          h: 4,
          expr: counted("jr2_dropped_spans"),
          decimals: 0,
          unit: "short",
          color: "green",
          steps: [{ value: 1, color: "orange" }],
        }),
        stat({
          title: "Dial retries",
          description:
            "The dials to a Harness that the Orchestrator tried again in the time range. Many retries tell you that Harnesses are slow to start or that the network to them is not stable.",
          w: 4,
          h: 4,
          expr: counted("jr2_dial_retries"),
          decimals: 0,
          unit: "short",
        }),
        bars({
          title: "Restored runs",
          description:
            "The runs that a restore found at a start of the Orchestrator, by what it did with them. A lost, drifted, failed or faulted run did not continue: read it with `jr2 status <run>`. A restore just after a new pod of the Orchestrator started (a rollout, an eviction, a drain) is usually not in a bar: its count is in the first sample of a new series, which `increase()` does not count. `jr2 runs --status lost,drifted` lists the runs that it ended.",
          w: 6,
          h: 8,
          unit: "short",
          series: [{ expr: perInterval("jr2_restored_runs", ["outcome"]), legend: legendOf("outcome") }],
          colors: RESTORE_COLORS,
        }),
        bars({
          title: "Watch re-lists",
          description:
            "The watches of the Kubernetes API that had to list again. Many re-lists tell you that the API server is under load or that the network to it is not stable.",
          w: 6,
          h: 8,
          unit: "short",
          series: [{ expr: perInterval("jr2_kube_relists"), legend: "re-lists" }],
        }),
        bars({
          title: "API answers",
          description:
            "The answers of the Orchestrator's HTTP API, by the class of their status. Many 5xx answers are a defect or a full state volume: read the Orchestrator's log.",
          w: 6,
          h: 8,
          unit: "short",
          series: [{ expr: perInterval("jr2_http_responses", ["class"]), legend: legendOf("class") }],
          colors: CLASS_COLORS,
        }),
        lines({
          title: "Event-loop lag",
          description:
            "The mean lag of the Orchestrator's event loop. A lag above a fraction of a second makes the API and the runs slow: give the Orchestrator more CPU or fewer runs at once.",
          w: 6,
          h: 8,
          unit: "s",
          series: [{ expr: `max(${sel("jr2_event_loop_lag_seconds")})`, legend: "lag" }],
        }),
      ],
    },
  ],
};
