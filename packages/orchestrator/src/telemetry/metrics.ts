// The metrics of an Instance (ADR-0087): the table, the registry and the OpenMetrics writer.
//
// `METRICS` is the only source of each metric's name, type, unit, labels, fixed words, buckets, help
// text and reader. The registry, the writer and the generated Reference page read it. A label's value
// is a name that an author wrote in code or config, or one of jr2's fixed words (the label rule):
// the registry writes a value that is not in its label's word list as `other`, and an absent or empty
// name as `unknown`.
//
// A count is kept in memory and starts at 0 in each process. Each series of a counter and of a
// histogram keeps the time that it was made, which the writer gives as its `_created` sample. A level
// has no stored value: a function gives it at each scrape, and a scrape never awaits. jr2 writes the text itself; it uses no metrics
// library. This module does nothing when it is imported.

import type { StandingView, RestoreOutcome } from "../runs/run-host.ts";
import type { HookLogLine } from "../runs/snapshot-store.ts";
import {
  EFFECT_KINDS,
  type ParsedCommandOutput,
  type DispatchOutput,
  type LaterOutcome,
  type ScriptProgram,
} from "../effects/effect.ts";
import type { HttpOutput, McpOutput } from "../effects/effector-wire.ts";
import type { PushOutput } from "../effects/sandbox-effect.ts";
import { INCIDENT_KINDS, MAX_WORKSPACES } from "../turns/incidents.ts";
import { errorOf, orchestratorLine } from "../lib/log.ts";
import { ENDED_STATUSES } from "../runs/run-list.ts";
import {
  SETTLEMENT_OUTCOMES,
  SUBMISSION_ABORTED,
  SUBMISSION_FAILED,
  SUBMISSION_HARNESS_RESTARTED,
  SUBMISSION_RUNAWAY,
} from "@jr2/agent-protocol/wire";
import {
  FUNCTION_REFUSAL_REASONS,
  OTHER_WORD,
  READ_CAUSES,
  READ_KINDS,
  READ_OUTCOMES,
  RESTORE_OUTCOMES,
  SAVE_KINDS,
  SCRIPT_POD_RESULTS,
  TURN_END_CAUSES,
} from "../turns/tap.ts";
import type { PoolEnd } from "../authoring/pool.ts";
import type { FunctionPodCount, ScriptPodFrom } from "../effects/function-pods.ts";
import type { FunctionReport } from "../effects/function-run.ts";
import { FUNCTION_KINDS } from "../effects/function-wire.ts";
import type { HttpWireOutput, McpWireOutput } from "../effects/effector-wire.ts";
import type { InstanceKind } from "../effects/http-effect.ts";
import type { ScriptOutput } from "../effects/script-effect.ts";

/** The names a label can have. `workflow`, `agent`, `gate`, `model`, `hook` and `version` are name
 * labels ({@link NAME_LABELS}); each other label has a list of fixed words on its metric. */
export const LABEL_NAMES = [
  "workflow",
  "agent",
  "model",
  "gate",
  "hook",
  "kind",
  "status",
  "outcome",
  "reason",
  "cause",
  "error",
  "state",
  "class",
  "result",
  "version",
] as const;
/** A name of {@link LABEL_NAMES}. */
export type LabelName = (typeof LABEL_NAMES)[number];

/** The labels whose value is a name that an author wrote, or a fixed word of the label rule. */
export const NAME_LABELS: readonly LabelName[] = ["workflow", "agent", "gate", "model", "hook", "version"];
/** The fixed word for a name that is absent or empty, and for a Hook that the config does not have. */
export const UNKNOWN_WORD = "unknown";
/** The fixed word for a Settlement with no error. */
export const NONE_WORD = "none";

/** The kinds of metric. A counter's sample is `<name>_total`, an info's `<name>_info`. */
export type MetricType = "counter" | "gauge" | "histogram" | "info";
/** The units. A metric with a unit has a name that ends in `_<unit>`. */
export type MetricUnit = "seconds" | "bytes" | "usd" | "tokens" | "ratio";

/** One metric of the table. */
export type MetricDef = {
  /** The family name: `jr2_` and words, with no `_total` or `_info` (the writer adds it). */
  readonly name: string;
  readonly type: MetricType;
  /** One sentence. */
  readonly help: string;
  readonly unit?: MetricUnit;
  readonly labels: readonly LabelName[];
  /** The fixed words of each label that is not a name label. */
  readonly words?: Partial<Record<LabelName, readonly string[]>>;
  /** The upper bounds of a histogram's buckets, ascending, with no `+Inf`. */
  readonly buckets?: readonly number[];
  /** The dashboard panel or the alert that reads the metric. */
  readonly reader: string;
};

// --- The fixed words that no other module has -------------------------------------------------------

/** The `error` words of a Settlement. */
export const SETTLEMENT_ERRORS = [
  NONE_WORD,
  SUBMISSION_ABORTED,
  SUBMISSION_RUNAWAY,
  SUBMISSION_HARNESS_RESTARTED,
  SUBMISSION_FAILED,
  OTHER_WORD,
] as const;
/** The kinds of token of Usage. */
export const TOKEN_KINDS = ["input", "output", "cache_read", "cache_write"] as const;
/** The refusals that a Custodian counts: the Egress list's, DNS's, and the dial guard's. */
export const REFUSAL_REASONS = ["egress", "dns", "dial_guard"] as const;
/** The `outcome` words of an Effect's output, and `aborted` for an abort. A later outcome of an
 * output type that this list does not name fails the compile (`sameWords`). */
export const EFFECT_OUTCOMES = [
  "exited",
  "invalid",
  "timeout",
  "killed",
  "refused",
  "pushed",
  "rejected",
  "diverged",
  "started",
  "settled",
  "unreachable",
  "returned",
  "input-required",
  "response",
  "threw",
  "unknown",
  "aborted",
] as const;
/** The `outcome` words of a program that a Script started, and `aborted`: jr2 ended it with its Script. */
export const PROGRAM_OUTCOMES = ["exited", "timeout", "killed", "not-started", "unknown", "aborted"] as const;
/** The kinds of the calls of a Query. */
export const CALL_KINDS = ["http", "mcp"] as const;
/** The `outcome` words of a call of a Query, as the Effector gives them, and `aborted`: the function ended while the call was
 * on its way. The pod checks a body against the `output` schema, so `invalid` is no word here. */
export const CALL_OUTCOMES = [
  "response",
  "returned",
  "input-required",
  "refused",
  "unreachable",
  "unknown",
  "aborted",
] as const;
/** How a Pool ends (`PoolEnd`). */
export const POOL_ENDS = ["drained", "deadlocked", "unread"] as const;
/** The states of a pod of a function. */
export const FUNCTION_POD_STATES = ["ready", "serving"] as const;
/** The result of a delivery at the Hook door: the kind of its hook log line, or a refusal that
 * writes no line (`no-assembly`: no current Assembly; `not-declared`: the config has no Hook of the
 * name; `unauthorized`: the check of the delivery refused it; `unavailable`: the check could not
 * run). */
export const HOOK_RESULTS = [
  "delivered",
  "seen",
  "hold-full",
  "no-live-run",
  "handshake",
  "payload-refused",
  "unreadable",
  "too-large",
  "no-assembly",
  "not-declared",
  "unauthorized",
  "unavailable",
] as const;
/** The states of a standing Workflow (`StandingView.state`). */
export const STANDING_STATES = ["live", "paused", "waiting"] as const;
/** The classes of an HTTP status. */
export const HTTP_CLASSES = ["2xx", "3xx", "4xx", "5xx"] as const;

// Each list above that names the words of a type has exactly the words of that type.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const sameWords: [
  Same<(typeof STANDING_STATES)[number], StandingView["state"]>,
  Same<(typeof RESTORE_OUTCOMES)[number], keyof RestoreOutcome>,
  Same<
    Exclude<(typeof HOOK_RESULTS)[number], "no-assembly" | "not-declared" | "unauthorized" | "unavailable">,
    Exclude<HookLogLine["kind"], "pending" | "follow-up">
  >,
  Same<
    Exclude<(typeof EFFECT_OUTCOMES)[number], "aborted">,
    Exclude<
      (
        | ParsedCommandOutput<unknown>
        | DispatchOutput
        | HttpOutput<unknown>
        | McpOutput<unknown>
        | PushOutput
        | ScriptOutput<unknown>
      )["outcome"],
      LaterOutcome["outcome"]
    >
  >,
  Same<Exclude<(typeof PROGRAM_OUTCOMES)[number], "aborted">, NonNullable<ScriptProgram["outcome"]>>,
  Same<Exclude<(typeof CALL_OUTCOMES)[number], "aborted">, (HttpWireOutput | McpWireOutput)["outcome"]>,
  Same<(typeof CALL_KINDS)[number], InstanceKind["kind"]>,
  Same<(typeof POOL_ENDS)[number], PoolEnd>,
  Same<(typeof FUNCTION_POD_STATES)[number], FunctionPodCount["state"]>,
  Same<(typeof SCRIPT_POD_RESULTS)[number], Exclude<ScriptPodFrom, "held">>,
  Same<(typeof FUNCTION_REFUSAL_REASONS)[number], Extract<FunctionReport, { event: "refusal" }>["reason"]>,
] = [true, true, true, true, true, true, true, true, true, true, true];
void sameWords;

// --- Buckets ----------------------------------------------------------------------------------------

/** The duration of a Turn, in seconds. */
export const LONG_DURATION_BUCKETS = [1, 5, 15, 60, 300, 900, 3600, 14400] as const;
/** The duration of a run, in seconds: up to 1 week, because a run that waits at a Gate can last days. */
export const RUN_DURATION_BUCKETS = [1, 5, 15, 60, 300, 900, 3600, 14400, 86400, 604800] as const;
/** The duration of an Effect and of a Workspace to ready, in seconds. */
export const SHORT_DURATION_BUCKETS = [0.5, 1, 2.5, 5, 10, 30, 60, 300, 900] as const;
/** The time that a Gate is open, in seconds. */
export const GATE_BUCKETS = [60, 300, 900, 3600, 14400, 86400, 604800] as const;
/** A cost, in US dollars. */
export const COST_BUCKETS = [0.001, 0.01, 0.05, 0.25, 1, 5, 25, 100] as const;
/** A count of tokens. */
export const TOKEN_BUCKETS = [1e3, 1e4, 5e4, 2.5e5, 1e6, 5e6, 2.5e7] as const;
/** Peak memory as a part of a limit. */
export const RATIO_BUCKETS = [0.1, 0.25, 0.5, 0.75, 0.9, 1] as const;

// --- The table -----------------------------------------------------------------------------------------

const BY_WORKFLOW = "Overview: By Workflow";
const BY_AGENT = "Usage: By Workflow and Agent";

/** Every metric of an Instance, in the order that the writer writes them. */
export const METRICS = [
  // Runs
  {
    name: "jr2_runs_started",
    type: "counter",
    help: "Runs that started. A restore does not start a run.",
    labels: ["workflow"],
    reader: "Overview: Runs started",
  },
  {
    name: "jr2_runs_ended",
    type: "counter",
    help: "Runs that ended, by status. A run that a restore marks lost or drifted is counted too.",
    labels: ["workflow", "status"],
    words: { status: ENDED_STATUSES },
    reader: `Overview: Part done; Overview: Runs ended by status; ${BY_WORKFLOW}`,
  },
  {
    name: "jr2_runs_live",
    type: "gauge",
    help: "Runs that this Orchestrator hosts now.",
    labels: ["workflow"],
    reader: "Overview: Live runs",
  },
  {
    name: "jr2_run_duration_seconds",
    type: "histogram",
    help: "The time from the start of a run to its end, for a run that this process ended.",
    unit: "seconds",
    labels: ["workflow", "status"],
    words: { status: ENDED_STATUSES },
    buckets: RUN_DURATION_BUCKETS,
    reader: BY_WORKFLOW,
  },
  {
    name: "jr2_run_cost_usd",
    type: "histogram",
    help: "The cost of a run at its end, in US dollars, for a run whose cost is more than 0.",
    unit: "usd",
    labels: ["workflow"],
    buckets: COST_BUCKETS,
    reader: "Usage: A run's cost",
  },
  {
    name: "jr2_run_tokens",
    type: "histogram",
    help: "The tokens of a run at its end (input, output, cache read and cache write), for a run with counted Usage.",
    unit: "tokens",
    labels: ["workflow"],
    buckets: TOKEN_BUCKETS,
    reader: "Usage: A run's tokens",
  },
  // Gates
  {
    name: "jr2_gates_answered",
    type: "counter",
    help: "Gates that got an answer.",
    labels: ["workflow", "gate"],
    reader: "Overview: Gates answered",
  },
  {
    name: "jr2_gates_open",
    type: "gauge",
    help: "Gates that are open now.",
    labels: ["workflow", "gate"],
    reader: "Overview: Open Gates",
  },
  {
    name: "jr2_gate_oldest_open_seconds",
    type: "gauge",
    help: "The time since the oldest open Gate opened, or 0 when no Gate is open.",
    unit: "seconds",
    labels: [],
    reader: "Overview: Oldest open Gate; alert: Jr2GateOpenTooLong",
  },
  {
    name: "jr2_gate_open_seconds",
    type: "histogram",
    help: "The time from when a Gate opened to its answer.",
    unit: "seconds",
    labels: ["workflow", "gate"],
    buckets: GATE_BUCKETS,
    reader: "Overview: Time to answer",
  },
  // Turns
  {
    name: "jr2_turns_ended",
    type: "counter",
    help: "Turns that ended: by their own pick, because something else ended them, or by a fault.",
    labels: ["workflow", "agent", "cause"],
    words: { cause: TURN_END_CAUSES },
    reader: `${BY_AGENT}; Reliability: Turns ended by cause; Reliability: Turns ended by a fault`,
  },
  {
    name: "jr2_settlements",
    type: "counter",
    help: "Settlements that the run's record counted, by outcome and by the type of their error.",
    labels: ["workflow", "agent", "outcome", "error"],
    words: { outcome: SETTLEMENT_OUTCOMES, error: SETTLEMENT_ERRORS },
    reader: "Reliability: Settlements",
  },
  {
    name: "jr2_turn_nudges",
    type: "counter",
    help: "Nudges: an open Turn that sent no pick was prompted again.",
    labels: ["workflow", "agent"],
    reader: BY_AGENT,
  },
  {
    name: "jr2_turn_wakes",
    type: "counter",
    help: "Wakes: an open Turn was prompted again because its picks are allowed again.",
    labels: ["workflow", "agent"],
    reader: BY_AGENT,
  },
  {
    name: "jr2_runaway_rerolls",
    type: "counter",
    help: "Turns that were a Runaway and that jr2 tried again on a new conversation.",
    labels: ["workflow", "agent"],
    reader: "Reliability: Runaway rerolls",
  },
  {
    name: "jr2_usage_unknown_submissions",
    type: "counter",
    help: "Submissions that the run's record counted with no known Usage.",
    labels: ["workflow"],
    reader: "Usage: Submissions with no Usage",
  },
  {
    name: "jr2_turns_open",
    type: "gauge",
    help: "Turns that are open now.",
    labels: ["workflow", "agent"],
    reader: BY_WORKFLOW,
  },
  {
    name: "jr2_turn_duration_seconds",
    type: "histogram",
    help: "The time from the start of a Turn to its end.",
    unit: "seconds",
    labels: ["workflow", "agent"],
    buckets: LONG_DURATION_BUCKETS,
    reader: "Reliability: Turn duration",
  },
  // Usage
  {
    name: "jr2_usage_tokens",
    type: "counter",
    help: "Tokens of Usage that the run's record counted, by kind.",
    unit: "tokens",
    labels: ["workflow", "agent", "model", "kind"],
    words: { kind: TOKEN_KINDS },
    reader: "Usage: Tokens; Usage: Tokens by kind; Usage: Cache part; Usage: By Workflow, Agent and model",
  },
  {
    name: "jr2_usage_cost_usd",
    type: "counter",
    help: "The cost of the Usage that the run's record counted, in US dollars.",
    unit: "usd",
    labels: ["workflow", "agent", "model"],
    reader:
      "Overview: Cost; Usage: Cost; Usage: Cost by Workflow; Usage: Cost by model; Usage: By Workflow, Agent and model",
  },
  // Workspaces
  {
    name: "jr2_incidents",
    type: "counter",
    help: "Incidents that the run's record added, by kind.",
    labels: ["workflow", "kind"],
    words: { kind: INCIDENT_KINDS },
    reader: "Overview: Incidents; Reliability: Incidents by kind; Reliability: Incidents; Reliability: Memory kills",
  },
  {
    name: "jr2_custodian_refusals",
    type: "counter",
    help: `Refusals that a Custodian counted: a host that the Egress list does not name, a DNS name, or a dial that the dial guard refused. A run keeps the record of ${MAX_WORKSPACES} Sandboxes: past that, the refusals of a Sandbox's first report are not counted.`,
    labels: ["workflow", "reason"],
    words: { reason: REFUSAL_REASONS },
    reader: "Reliability: Custodian refusals",
  },
  {
    name: "jr2_workspaces_waiting",
    type: "gauge",
    help: "Workspaces that wait for capacity now.",
    labels: ["workflow"],
    reader: "Overview: Workspaces waiting",
  },
  {
    name: "jr2_workspaces_live",
    type: "gauge",
    help: "Workspaces that are live now.",
    labels: ["workflow"],
    reader: BY_WORKFLOW,
  },
  {
    name: "jr2_workspace_ready_seconds",
    type: "histogram",
    help: "The time from the start of a Workspace's placement to when it is ready, for a Workspace that this process placed.",
    unit: "seconds",
    labels: ["workflow"],
    buckets: SHORT_DURATION_BUCKETS,
    reader: "Reliability: Time to ready",
  },
  {
    name: "jr2_workspace_peak_memory_ratio",
    type: "histogram",
    help: "The peak memory of a Workspace's Sandbox as a part of the memory limit of the Sandbox Image's container, from the read before its delete.",
    unit: "ratio",
    labels: ["workflow"],
    buckets: RATIO_BUCKETS,
    reader: "Reliability: Peak memory; Reliability: Workspaces above 90% of their limit",
  },
  // Effects
  {
    name: "jr2_effects_ended",
    type: "counter",
    help: "Effects that ended, by kind and by the outcome of their output, or aborted.",
    labels: ["workflow", "kind", "outcome"],
    words: { kind: [...EFFECT_KINDS], outcome: EFFECT_OUTCOMES },
    reader: "Reliability: Effects ended",
  },
  {
    name: "jr2_effect_duration_seconds",
    type: "histogram",
    help: "The time from an Effect's intent to its end.",
    unit: "seconds",
    labels: ["workflow", "kind"],
    words: { kind: [...EFFECT_KINDS] },
    buckets: SHORT_DURATION_BUCKETS,
    reader: "Reliability: Effect duration",
  },
  // Scripts and Queries
  {
    name: "jr2_function_ready_seconds",
    type: "histogram",
    help: "The time from the intent of a Script or a Query to the first start of its function in a pod.",
    unit: "seconds",
    labels: ["workflow", "kind"],
    words: { kind: FUNCTION_KINDS },
    buckets: SHORT_DURATION_BUCKETS,
    reader: "Reliability: Time to start a function",
  },
  {
    name: "jr2_functions_waiting",
    type: "gauge",
    help: "Scripts and Queries that wait now: for a pod or for a bound, or one of their programs, files, calls or answers waits.",
    labels: ["kind"],
    words: { kind: FUNCTION_KINDS },
    reader: "Overview: Functions waiting",
  },
  {
    name: "jr2_function_pods",
    type: "gauge",
    help: "The script pods and query pods of the Instance now: ready in the pool, or serving. A script pod serves its Workspace until that closes.",
    labels: ["kind", "state"],
    words: { kind: FUNCTION_KINDS, state: FUNCTION_POD_STATES },
    reader: "Overview: Pods of functions",
  },
  {
    name: "jr2_script_pods_taken",
    type: "counter",
    help: "Script pods that a Workspace's first Script or a pinned Script took: from the pool (ready), or made for it (new).",
    labels: ["result"],
    words: { result: SCRIPT_POD_RESULTS },
    reader: "Reliability: Script pods taken",
  },
  {
    name: "jr2_script_programs_ended",
    type: "counter",
    help: "Programs that Scripts started, by outcome. exited has each exit code. aborted: jr2 ended it with its Script.",
    labels: ["workflow", "outcome"],
    words: { outcome: PROGRAM_OUTCOMES },
    reader: "Reliability: Programs of Scripts",
  },
  {
    name: "jr2_query_calls_ended",
    type: "counter",
    help: "Calls of Queries, by kind and outcome. A call that retry() sends again counts again. An http with any status is a response. A call whose name or input jr2 refused is in jr2_function_refusals.",
    labels: ["workflow", "kind", "outcome"],
    words: { kind: CALL_KINDS, outcome: CALL_OUTCOMES },
    reader: "Reliability: Calls of Queries",
  },
  {
    name: "jr2_function_refusals",
    type: "counter",
    help: "What the Orchestrator refused of the pod of a function: not the random value of its object (value), a frame past a bound or of a wrong form (frame), a name, an input or a count of calls that the Assembly does not accept (request), or a frame after the end of the function (late).",
    labels: ["kind", "reason"],
    words: { kind: FUNCTION_KINDS, reason: FUNCTION_REFUSAL_REASONS },
    reader: "Reliability: Refusals of functions",
  },
  // Reads, Hooks and Pools
  {
    name: "jr2_reads_ended",
    type: "counter",
    help: "Reads of a Gate's look and of a Pool's read Source that ended, by what started each one. The next of a pull Source is no read.",
    labels: ["workflow", "kind", "cause", "outcome"],
    words: { kind: READ_KINDS, cause: READ_CAUSES, outcome: READ_OUTCOMES },
    reader: "Reliability: Reads; Reliability: Reads by cause",
  },
  {
    name: "jr2_pools_ended",
    type: "counter",
    help: "Pools that ended, by the status of the end. unread: the last read of the Source failed, so the run failed. A standing Pool never ends by itself.",
    labels: ["workflow", "status"],
    words: { status: POOL_ENDS },
    reader: "Reliability: Pools ended",
  },
  {
    name: "jr2_hook_deliveries",
    type: "counter",
    help: "Deliveries that the Hook door answered, by Hook and result.",
    labels: ["hook", "result"],
    words: { result: HOOK_RESULTS },
    reader: "Overview: Hook deliveries",
  },
  {
    name: "jr2_pool_held_items",
    type: "gauge",
    help: "Items that the live runs of the standing Workflows hold now.",
    labels: ["workflow"],
    reader: BY_WORKFLOW,
  },
  {
    name: "jr2_standing_workflows",
    type: "gauge",
    help: "Standing Workflows now, by state.",
    labels: ["state"],
    words: { state: STANDING_STATES },
    reader: "Overview: Standing Workflows",
  },
  // Health
  {
    name: "jr2_restored_runs",
    type: "counter",
    help: "Runs that a restore found, by what it did with them.",
    labels: ["outcome"],
    words: { outcome: RESTORE_OUTCOMES },
    reader: "Overview: Restored runs",
  },
  {
    name: "jr2_save_failures",
    type: "counter",
    help: "Saves that failed: a run's save, or a write of its record.",
    labels: ["kind"],
    words: { kind: SAVE_KINDS },
    reader: "Overview: Failed saves",
  },
  {
    name: "jr2_kube_relists",
    type: "counter",
    help: "Watches of the Kubernetes API that had to list again after their first list.",
    labels: [],
    reader: "Overview: Watch re-lists",
  },
  {
    name: "jr2_dial_retries",
    type: "counter",
    help: "Dials to a Harness that were tried again, on the Agent's wire and at the attach. A retry of an exec is not counted.",
    labels: [],
    reader: "Overview: Dial retries",
  },
  {
    name: "jr2_dropped_spans",
    type: "counter",
    help: "Spans that the Orchestrator made and did not send: the buffer was full, the trace endpoint refused or rejected them, a publish removed the endpoint, the close could not send them, or a time of the span was not a number that can be sent.",
    labels: [],
    reader: "Overview: Dropped spans",
  },
  {
    name: "jr2_http_responses",
    type: "counter",
    help: "Answers of the HTTP API (port 4000), by the class of their status.",
    labels: ["class"],
    words: { class: HTTP_CLASSES },
    reader: "Overview: API answers",
  },
  {
    name: "jr2_state_volume_used_bytes",
    type: "gauge",
    help: "The bytes that jr2's files use on the state volume: the files of the stores as of the scrape, and the other files as of the last sweep, at most an hour old.",
    unit: "bytes",
    labels: [],
    reader: "Overview: State volume; alert: Jr2StateVolumeAlmostFull",
  },
  {
    name: "jr2_state_volume_size_bytes",
    type: "gauge",
    help: "The size of the state volume in bytes.",
    unit: "bytes",
    labels: [],
    reader: "Overview: State volume; alert: Jr2StateVolumeAlmostFull",
  },
  {
    name: "jr2_event_loop_lag_seconds",
    type: "gauge",
    help: "The mean lag of the Orchestrator's event loop in the last full window of 15 seconds.",
    unit: "seconds",
    labels: [],
    reader: "Overview: Event-loop lag",
  },
  {
    name: "jr2_kit",
    type: "info",
    help: "The Kit version of this Orchestrator.",
    labels: ["version"],
    reader: "Overview: Version",
  },
] as const satisfies readonly MetricDef[];

type Def = (typeof METRICS)[number];
/** The name of a metric of the table. */
export type MetricName = Def["name"];
/** The name of a counter. */
export type CounterName = Extract<Def, { type: "counter" }>["name"];
/** The name of a gauge. */
export type GaugeName = Extract<Def, { type: "gauge" }>["name"];
/** The name of a histogram. */
export type HistogramName = Extract<Def, { type: "histogram" }>["name"];

/** The counters that are 0 for each Workflow registered now, for each fixed word of their other label
 * (`Metrics.workflows`): each counter whose labels are `workflow` alone, or `workflow` and one label of
 * fixed words, but for those of a part that most Workflows do not have. `jr2_effects_ended` is not here: most pairs of an Effect kind and an outcome never happen. The counters of the
 * Pools, the Scripts and the Queries are not here: most Workflows have none of them. */
export const ZEROED_FOR_WORKFLOW: readonly CounterName[] = [
  "jr2_runs_started",
  "jr2_runs_ended",
  "jr2_usage_unknown_submissions",
  "jr2_incidents",
  "jr2_custodian_refusals",
];

/** The most series of one metric. A new series past it is not kept. */
export const MAX_SERIES = 1000;

// --- The registry ----------------------------------------------------------------------------------

/** The labels of one count, by name. A label that the metric does not have is ignored. */
export type Labels = Partial<Record<LabelName, string>>;

/** The exemplar of one observation: the run's id, and its trace id while the Orchestrator sends
 * the run's spans. `at`: the time of the observation, in milliseconds since the epoch (default: the
 * time of the observe). */
export type Exemplar = { runId: string; traceId?: string; at?: number };

/** The most code points of an exemplar's label names and values together (OpenMetrics). A longer
 * exemplar is not kept. */
export const MAX_EXEMPLAR_CHARS = 128;

/** An exemplar as a bucket keeps it: its labels in the order of the text, the observed value and
 * the time in milliseconds since the epoch. */
export type KeptExemplar = { labels: ReadonlyArray<readonly [string, string]>; value: number; at: number };

/** The labels of `exemplar` (`trace_id`, then `run_id`), or undefined when their names and values
 * are more than {@link MAX_EXEMPLAR_CHARS} code points. */
export function exemplarLabels(exemplar: Exemplar): Array<[string, string]> | undefined {
  const labels: Array<[string, string]> = [];
  if (exemplar.traceId) labels.push(["trace_id", exemplar.traceId]);
  labels.push(["run_id", exemplar.runId]);
  let chars = 0;
  for (const [name, value] of labels) chars += Array.from(name).length + Array.from(value).length;
  return chars > MAX_EXEMPLAR_CHARS ? undefined : labels;
}

/** One value that a level function gives at a scrape: of a gauge, or of a counter that a module of
 * the process keeps itself. Samples of the same series add up. */
export type LevelSample = { metric: GaugeName | CounterName; labels?: Labels; value: number };

/** A function that the scrape calls. It must not throw; a throw loses its samples of that scrape. */
export type LevelSource = () => Iterable<LevelSample>;

/** The metrics of one Instance. */
export type Metrics = {
  /** The counter `name`. */
  counter(name: CounterName): { add(labels?: Labels, n?: number): void };
  /** The histogram `name`. A value that is not finite, or is below 0, is not observed. Each bucket
   * keeps the exemplar of its last observation that had one, and the text writes it on the
   * bucket's line. */
  histogram(name: HistogramName): { observe(labels: Labels, value: number, exemplar?: Exemplar): void };
  /** Add a function that gives levels at each scrape. */
  levels(source: LevelSource): void;
  /** Add a function that gives the labels of the Workflows that are registered now. At each scrape,
   * each of {@link ZEROED_FOR_WORKFLOW} writes 0 for each of them that it has no count of. The
   * zeros are not kept: a Workflow that a publish drops loses them, and they never meet the bound
   * of the series. A zero's `_created` is the time that the registry was made. It must not throw; a
   * throw loses the zeros of that scrape. */
  workflows(source: () => Iterable<string>): void;
  /** The OpenMetrics text of every metric now. */
  text(): string;
};

const BY_NAME: ReadonlyMap<string, MetricDef> = new Map(METRICS.map((def) => [def.name, def]));

/** `created`: when the series was made, in milliseconds since the epoch. */
type CounterSeries = { values: string[]; value: number; created: number };
type HistogramSeries = {
  values: string[];
  created: number;
  /** The count of observations in each bucket (not cumulative); the last is above every bound. */
  counts: number[];
  sum: number;
  exemplars: Array<KeptExemplar | undefined>;
};

/** The value of each label of `def`, by the label rule. */
export function labelValues(def: MetricDef, labels: Labels | undefined): string[] {
  return def.labels.map((name) => {
    const value = labels?.[name];
    const words = def.words?.[name];
    if (words) return value !== undefined && words.includes(value) ? value : OTHER_WORD;
    return value ? value : UNKNOWN_WORD;
  });
}

/** Make the metrics of one Instance. `version`: the Kit version. `log` prints a line (default:
 * stderr). `now`: the time in milliseconds, for the time that a series is made and for an exemplar
 * with no `at` (default: `Date.now`).
 *
 * A series that the registry keeps is made at its first count or observation, and its `_created` is
 * that time. A series that is not kept (a zero of {@link ZEROED_FOR_WORKFLOW}, a count that a level
 * source gives) has the time that the registry was made: its count began then. */
export function createMetrics(opts: { version: string; log?: (line: string) => void; now?: () => number }): Metrics {
  const log = opts.log ?? ((line: string) => console.error(line));
  const now = opts.now ?? Date.now;
  const born = now();
  const counters = new Map<string, Map<string, CounterSeries>>();
  const histograms = new Map<string, Map<string, HistogramSeries>>();
  const sources: LevelSource[] = [];
  const workflowSources: Array<() => Iterable<string>> = [];
  const failedSources = new WeakSet<object>();
  const bounded = new Set<string>();

  const failed = (source: object, err: unknown): void => {
    if (failedSources.has(source)) return;
    failedSources.add(source);
    say(() => orchestratorLine("metrics-level-failed", ["error", errorOf(err)]));
  };
  const say = (line: () => string): void => {
    try {
      log(line());
    } catch {
      // A count never changes what jr2 does, also when its line cannot be printed.
    }
  };
  const atBound = (name: string, size: number): boolean => {
    if (size < MAX_SERIES) return false;
    if (!bounded.has(name)) {
      bounded.add(name);
      say(() => orchestratorLine("metrics-series-bound", ["metric", name]));
    }
    return true;
  };
  const seriesOf = <S>(all: Map<string, Map<string, S>>, name: string): Map<string, S> => {
    let series = all.get(name);
    if (!series) all.set(name, (series = new Map()));
    return series;
  };
  const addCounter = (def: MetricDef, values: string[], n: number, at?: number): void => {
    const series = seriesOf(counters, def.name);
    const key = JSON.stringify(values);
    const found = series.get(key);
    if (found) found.value += n;
    else if (!atBound(def.name, series.size)) series.set(key, { values, value: n, created: at ?? now() });
  };

  // Each counter with no label, and each label set of a counter whose labels all have fixed words,
  // is kept from the start, with the registry's time.
  for (const def of METRICS as readonly MetricDef[]) {
    if (def.type !== "counter") continue;
    if (def.labels.every((name) => def.words?.[name])) {
      for (const values of product(def.labels.map((name) => def.words![name]!))) addCounter(def, values, 0, born);
    }
  }

  return {
    counter(name) {
      const def = BY_NAME.get(name)!;
      return {
        add(labels, n = 1) {
          if (!Number.isFinite(n) || n < 0) return;
          addCounter(def, labelValues(def, labels), n);
        },
      };
    },
    histogram(name) {
      const def = BY_NAME.get(name)!;
      const bounds = def.buckets ?? [];
      return {
        observe(labels, value, exemplar) {
          // No histogram of the table has a negative bound, so its `_sum` must not go down.
          if (!Number.isFinite(value) || value < 0) return;
          const values = labelValues(def, labels);
          const series = seriesOf(histograms, def.name);
          const key = JSON.stringify(values);
          let found = series.get(key);
          if (!found) {
            if (atBound(def.name, series.size)) return;
            found = { values, created: now(), counts: new Array(bounds.length + 1).fill(0), sum: 0, exemplars: [] };
            series.set(key, found);
          }
          let at = bounds.findIndex((bound) => value <= bound);
          if (at < 0) at = bounds.length;
          found.counts[at] = (found.counts[at] ?? 0) + 1;
          found.sum += value;
          const kept = exemplar ? exemplarLabels(exemplar) : undefined;
          if (kept) {
            const time = exemplar?.at;
            found.exemplars[at] = {
              labels: kept,
              value,
              at: time !== undefined && Number.isFinite(time) ? time : now(),
            };
          }
        },
      };
    },
    levels(source) {
      sources.push(source);
    },
    workflows(source) {
      workflowSources.push(source);
    },
    text() {
      // The levels of this scrape, by metric and series; samples of one series add up.
      const read = new Map<string, Map<string, CounterSeries>>();
      for (const source of sources) {
        try {
          for (const sample of source()) {
            const def = BY_NAME.get(sample.metric);
            if (!def || !Number.isFinite(sample.value)) continue;
            const values = labelValues(def, sample.labels);
            const series = seriesOf(read, def.name);
            const key = JSON.stringify(values);
            const found = series.get(key);
            if (found) found.value += sample.value;
            else if (!atBound(def.name, series.size)) series.set(key, { values, value: sample.value, created: born });
          }
        } catch (err) {
          failed(source, err);
        }
      }
      // The zeros of the Workflows registered now, where no series is kept.
      const workflows = new Set<string>();
      for (const source of workflowSources) {
        try {
          for (const workflow of source()) workflows.add(workflow);
        } catch (err) {
          failed(source, err);
        }
      }
      const zeros = new Map<string, Map<string, CounterSeries>>();
      for (const name of ZEROED_FOR_WORKFLOW) {
        const def = BY_NAME.get(name)!;
        const series = seriesOf(zeros, name);
        for (const workflow of workflows) {
          const lists = def.labels.map((label) => (label === "workflow" ? [workflow] : (def.words?.[label] ?? [])));
          for (const words of product(lists)) {
            const values = labelValues(def, Object.fromEntries(def.labels.map((label, i) => [label, words[i]])));
            series.set(JSON.stringify(values), { values, value: 0, created: born });
          }
        }
      }
      return writeOpenMetrics(METRICS, {
        counter: (name) => merge(counters.get(name), zeros.get(name), read.get(name)),
        gauge: (name) => [...(read.get(name)?.values() ?? [])],
        histogram: (name) => [...(histograms.get(name)?.values() ?? [])],
        info: () => [{ values: [opts.version || UNKNOWN_WORD], value: 1 }],
      });
    },
  };
}

/** The series of each part (the kept counters, then the zeros and the levels' samples) of one
 * metric, with the values of the same series added. A series has the `created` of its first part:
 * the kept series' own time where there is one. */
function merge(...parts: Array<Map<string, CounterSeries> | undefined>) {
  const all = new Map<string, CounterSeries>();
  for (const part of parts) {
    for (const [key, series] of part ?? []) {
      const found = all.get(key);
      if (found) found.value += series.value;
      else all.set(key, { values: series.values, value: series.value, created: series.created });
    }
  }
  return [...all.values()];
}

/** Each list of one word from each of `lists`, in order. */
function product(lists: ReadonlyArray<readonly string[]>): string[][] {
  let out: string[][] = [[]];
  for (const list of lists) out = out.flatMap((head) => list.map((word) => [...head, word]));
  return out;
}

// --- The writer ----------------------------------------------------------------------------------------

/** The content type of the OpenMetrics text. */
export const OPENMETRICS_CONTENT_TYPE = "application/openmetrics-text; version=1.0.0; charset=utf-8";

/** The series of one metric, as the writer reads them. `created`: when a series of a counter or a
 * histogram was made, in milliseconds since the epoch; the writer gives it as the `_created` sample. */
export type WriterSeries = {
  counter(name: string): Array<{ values: string[]; value: number; created?: number }>;
  gauge(name: string): Array<{ values: string[]; value: number }>;
  /** `exemplars`: the exemplar of each bucket, in the order of `counts`. */
  histogram(name: string): Array<{
    values: string[];
    created?: number;
    counts: number[];
    sum: number;
    exemplars?: ReadonlyArray<KeptExemplar | undefined>;
  }>;
  info(name: string): Array<{ values: string[]; value: number }>;
};

/**
 * The OpenMetrics 1.0 text of `defs`, in their order: for each family its `# TYPE`, `# UNIT` (when
 * it has one) and `# HELP`, then its samples in the order of their label values, then `# EOF`. A
 * counter's sample is `<name>_total`; an info's is `<name>_info`; a histogram writes `_bucket` for
 * each bound and `+Inf`, then `_count` and `_sum`. A series of a counter or a histogram that has a
 * `created` time then writes `<name>_created`, in seconds since the epoch with 3 decimals, after its
 * last sample. A `_bucket` line ends with the exemplar of its bucket when it has one:
 * ` # {trace_id="…",run_id="…"} <value> <seconds since the epoch, 3 decimals>`.
 */
export function writeOpenMetrics(defs: readonly MetricDef[], series: WriterSeries): string {
  const lines: string[] = [];
  for (const def of defs) {
    lines.push(`# TYPE ${def.name} ${def.type}`);
    if (def.unit) lines.push(`# UNIT ${def.name} ${def.unit}`);
    lines.push(`# HELP ${def.name} ${escapeText(def.help)}`);
    const pairs = (values: readonly string[], extra: string[] = []): string => {
      const all = [...def.labels.map((name, i) => `${name}="${escapeText(values[i] ?? "")}"`), ...extra];
      return all.length ? `{${all.join(",")}}` : "";
    };
    if (def.type === "histogram") {
      const bounds = def.buckets ?? [];
      for (const s of sorted(series.histogram(def.name))) {
        let cumulative = 0;
        const exemplar = (i: number): string => {
          const e = s.exemplars?.[i];
          if (!e) return "";
          const labels = e.labels.map(([name, value]) => `${name}="${escapeText(value)}"`).join(",");
          return ` # {${labels}} ${canonicalNumber(e.value)} ${(e.at / 1000).toFixed(3)}`;
        };
        bounds.forEach((bound, i) => {
          cumulative += s.counts[i] ?? 0;
          lines.push(
            `${def.name}_bucket${pairs(s.values, [`le="${canonicalNumber(bound)}"`])} ${cumulative}${exemplar(i)}`,
          );
        });
        cumulative += s.counts[bounds.length] ?? 0;
        lines.push(`${def.name}_bucket${pairs(s.values, ['le="+Inf"'])} ${cumulative}${exemplar(bounds.length)}`);
        lines.push(`${def.name}_count${pairs(s.values)} ${cumulative}`);
        lines.push(`${def.name}_sum${pairs(s.values)} ${canonicalNumber(s.sum)}`);
        if (s.created !== undefined) lines.push(createdLine(def.name, pairs(s.values), s.created));
      }
      continue;
    }
    if (def.type === "info") {
      for (const s of sorted(series.info(def.name))) lines.push(`${def.name}_info${pairs(s.values)} 1`);
      continue;
    }
    if (def.type === "counter") {
      for (const s of sorted(series.counter(def.name))) {
        lines.push(`${def.name}_total${pairs(s.values)} ${canonicalNumber(s.value)}`);
        if (s.created !== undefined) lines.push(createdLine(def.name, pairs(s.values), s.created));
      }
      continue;
    }
    for (const s of sorted(series.gauge(def.name)))
      lines.push(`${def.name}${pairs(s.values)} ${canonicalNumber(s.value)}`);
  }
  lines.push("# EOF");
  return `${lines.join("\n")}\n`;
}

/** The `_created` line of one series: the time in milliseconds, written in seconds with 3 decimals. */
function createdLine(name: string, labels: string, created: number): string {
  return `${name}_created${labels} ${(created / 1000).toFixed(3)}`;
}

function sorted<S extends { values: string[] }>(series: readonly S[]): S[] {
  return [...series].sort((a, b) => compareValues(a.values, b.values));
}

function compareValues(a: readonly string[], b: readonly string[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? "";
    const y = b[i] ?? "";
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** A label value or a help text with `\`, `"` and a newline escaped. */
export function escapeText(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

/**
 * A number in the canonical form of Prometheus (Go's shortest `%g`, with `.0` added to a number with
 * no point and no exponent): `1.0`, `0.5`, `250000.0`, `1e+06`, `2.5e+07`, `1e-05`, `+Inf`, `NaN`.
 */
export function canonicalNumber(n: number): string {
  if (Number.isNaN(n)) return "NaN";
  if (n === Number.POSITIVE_INFINITY) return "+Inf";
  if (n === Number.NEGATIVE_INFINITY) return "-Inf";
  if (n === 0) return "0.0";
  const [mantissa, exponentText] = n.toExponential().split("e") as [string, string];
  const exponent = Number(exponentText);
  if (exponent < -4 || exponent >= 6) {
    const digits = String(Math.abs(exponent)).padStart(2, "0");
    return `${mantissa}e${exponent < 0 ? "-" : "+"}${digits}`;
  }
  const plain = String(n);
  return plain.includes(".") ? plain : `${plain}.0`;
}
