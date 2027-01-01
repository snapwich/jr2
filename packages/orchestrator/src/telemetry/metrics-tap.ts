// The metrics as a listener of the tap (ADR-0087): each event of the tap counts in its metrics, and
// `FEEDS` says what feeds each metric of the table: an event of the tap, a level that the RunHost
// gives, a level or a count that the process gives, or the Kit version.

import type { Exemplar, Metrics, MetricName } from "./metrics.ts";
import type { TapEvent, TapEventType, TapListener } from "../turns/tap.ts";
import { traceIdOf } from "../turns/trace-id.ts";

/** What feeds a metric: the events of the tap that count in it, the RunHost's levels, the
 * process's levels (also the counts that a module keeps itself), or the Kit version. */
export type Feed = { events: readonly TapEventType[] } | "host-levels" | "process-levels" | "kit";

/** What feeds each metric of the table. */
export const FEEDS: Readonly<Record<MetricName, Feed>> = {
  jr2_runs_started: { events: ["run-started"] },
  jr2_runs_ended: { events: ["run-ended"] },
  jr2_runs_live: "host-levels",
  jr2_run_duration_seconds: { events: ["run-ended"] },
  jr2_run_cost_usd: { events: ["run-ended"] },
  jr2_run_tokens: { events: ["run-ended"] },
  jr2_gates_answered: { events: ["gate-answered"] },
  jr2_gates_open: "host-levels",
  jr2_gate_oldest_open_seconds: "host-levels",
  jr2_gate_open_seconds: { events: ["gate-answered"] },
  jr2_turns_ended: { events: ["turn-ended"] },
  jr2_settlements: { events: ["settlement"] },
  jr2_turn_nudges: { events: ["turn-nudged"] },
  jr2_turn_wakes: { events: ["turn-woken"] },
  jr2_runaway_rerolls: { events: ["turn-rerolled"] },
  jr2_usage_unknown_submissions: { events: ["usage-unknown"] },
  jr2_turns_open: "host-levels",
  jr2_turn_duration_seconds: { events: ["turn-ended"] },
  jr2_usage_tokens: { events: ["usage"] },
  jr2_usage_cost_usd: { events: ["usage"] },
  jr2_incidents: { events: ["incident"] },
  jr2_custodian_refusals: { events: ["refusals"] },
  jr2_workspaces_waiting: "host-levels",
  jr2_workspaces_live: "host-levels",
  jr2_workspace_ready_seconds: { events: ["workspace-ready"] },
  jr2_workspace_peak_memory_ratio: { events: ["workspace-peak"] },
  jr2_effects_ended: { events: ["effect-ended"] },
  jr2_effect_duration_seconds: { events: ["effect-ended"] },
  jr2_function_ready_seconds: { events: ["function-started"] },
  jr2_functions_waiting: "host-levels",
  jr2_function_pods: "process-levels",
  jr2_script_pods_taken: { events: ["script-pod-taken"] },
  jr2_script_programs_ended: { events: ["program-ended"] },
  jr2_query_calls_ended: { events: ["call-ended"] },
  jr2_function_refusals: { events: ["function-refused"] },
  jr2_reads_ended: { events: ["read-ended"] },
  jr2_pools_ended: { events: ["pool-ended"] },
  jr2_hook_deliveries: { events: ["hook-delivery"] },
  jr2_pool_held_items: "host-levels",
  jr2_standing_workflows: "host-levels",
  jr2_restored_runs: { events: ["run-restored"] },
  jr2_save_failures: { events: ["save-failed"] },
  jr2_kube_relists: "process-levels",
  jr2_dial_retries: "process-levels",
  jr2_dropped_spans: "process-levels",
  jr2_http_responses: { events: ["http-response"] },
  jr2_state_volume_used_bytes: "process-levels",
  jr2_state_volume_size_bytes: "process-levels",
  jr2_event_loop_lag_seconds: "process-levels",
  jr2_kit: "kit",
};

/** The seconds from `from` to `to`, never below 0: a start that another process wrote (a restored
 * run, Gate or Turn) can be on another clock. */
const seconds = (from: number, to: number): number => Math.max(0, (to - from) / 1000);

/** What the metrics listener asks of the process. `traces`: whether the Orchestrator sends spans
 * now (the config sets `traces.endpoint`). Absent, no exemplar has a trace id. */
export type CountTapOptions = { traces?: () => boolean };

/** The exemplar of a run's event: its run id and the time of the event, and its trace id while
 * spans are sent and the run is not a standing run (which sends no span). */
function exemplarOf(event: TapEvent, opts: CountTapOptions): Exemplar | undefined {
  if (!("runId" in event) || !event.runId) return undefined;
  const at = "at" in event ? event.at : undefined;
  const traced = !("standing" in event && event.standing) && opts.traces?.() === true;
  return {
    runId: event.runId,
    ...(traced ? { traceId: traceIdOf(event.runId) } : {}),
    ...(at !== undefined ? { at } : {}),
  };
}

/** The listener that counts each event of the tap in `metrics`. Each observation of a histogram
 * carries the exemplar of its run. */
export function countTap(metrics: Metrics, opts: CountTapOptions = {}): TapListener {
  return (event: TapEvent): void => {
    const exemplar = exemplarOf(event, opts);
    switch (event.type) {
      case "run-started":
        metrics.counter("jr2_runs_started").add(event.labels);
        return;
      case "run-ended": {
        metrics.counter("jr2_runs_ended").add(event.labels);
        // A run that a restore ends lost or drifted carries its start for its span: this process
        // did not run it, so its end has no duration.
        const restored = event.labels.status === "lost" || event.labels.status === "drifted";
        if (event.startedAt !== undefined && !restored) {
          metrics
            .histogram("jr2_run_duration_seconds")
            .observe(event.labels, seconds(event.startedAt, event.at), exemplar);
        }
        if (event.cost !== undefined && event.cost > 0) {
          metrics.histogram("jr2_run_cost_usd").observe(event.labels, event.cost, exemplar);
        }
        if (event.tokens !== undefined) {
          metrics.histogram("jr2_run_tokens").observe(event.labels, event.tokens, exemplar);
        }
        return;
      }
      case "gate-answered":
        metrics.counter("jr2_gates_answered").add(event.labels);
        if (event.startedAt !== undefined) {
          metrics
            .histogram("jr2_gate_open_seconds")
            .observe(event.labels, seconds(event.startedAt, event.at), exemplar);
        }
        return;
      case "turn-ended":
        metrics.counter("jr2_turns_ended").add(event.labels);
        metrics
          .histogram("jr2_turn_duration_seconds")
          .observe(event.labels, seconds(event.startedAt, event.at), exemplar);
        return;
      case "turn-nudged":
        metrics.counter("jr2_turn_nudges").add(event.labels);
        return;
      case "turn-woken":
        metrics.counter("jr2_turn_wakes").add(event.labels);
        return;
      case "turn-rerolled":
        metrics.counter("jr2_runaway_rerolls").add(event.labels);
        return;
      case "settlement":
        metrics.counter("jr2_settlements").add(event.labels);
        return;
      case "usage": {
        const tokens = metrics.counter("jr2_usage_tokens");
        tokens.add({ ...event.labels, kind: "input" }, event.input);
        tokens.add({ ...event.labels, kind: "output" }, event.output);
        tokens.add({ ...event.labels, kind: "cache_read" }, event.cacheRead);
        tokens.add({ ...event.labels, kind: "cache_write" }, event.cacheWrite);
        metrics.counter("jr2_usage_cost_usd").add(event.labels, event.cost);
        return;
      }
      case "usage-unknown":
        metrics.counter("jr2_usage_unknown_submissions").add(event.labels, event.count);
        return;
      case "incident":
        metrics.counter("jr2_incidents").add(event.labels);
        return;
      case "refusals": {
        const refusals = metrics.counter("jr2_custodian_refusals");
        if (event.egress > 0) refusals.add({ ...event.labels, reason: "egress" }, event.egress);
        if (event.dns > 0) refusals.add({ ...event.labels, reason: "dns" }, event.dns);
        if (event.dialGuard > 0) refusals.add({ ...event.labels, reason: "dial_guard" }, event.dialGuard);
        return;
      }
      case "workspace-ready":
        metrics
          .histogram("jr2_workspace_ready_seconds")
          .observe(event.labels, seconds(event.startedAt, event.at), exemplar);
        return;
      case "workspace-peak":
        metrics.histogram("jr2_workspace_peak_memory_ratio").observe(event.labels, event.ratio, exemplar);
        return;
      case "effect-ended":
        metrics.counter("jr2_effects_ended").add(event.labels);
        if (event.startedAt !== undefined) {
          metrics
            .histogram("jr2_effect_duration_seconds")
            .observe(event.labels, seconds(event.startedAt, event.at), exemplar);
        }
        return;
      case "function-started":
        metrics
          .histogram("jr2_function_ready_seconds")
          .observe(event.labels, seconds(event.startedAt, event.at), exemplar);
        return;
      case "script-pod-taken":
        metrics.counter("jr2_script_pods_taken").add(event.labels);
        return;
      case "function-refused":
        metrics.counter("jr2_function_refusals").add(event.labels);
        return;
      case "program-ended":
        metrics.counter("jr2_script_programs_ended").add(event.labels);
        return;
      case "call-ended":
        metrics.counter("jr2_query_calls_ended").add(event.labels);
        return;
      case "read-ended":
        metrics.counter("jr2_reads_ended").add(event.labels);
        return;
      case "pool-ended":
        metrics.counter("jr2_pools_ended").add(event.labels);
        return;
      case "hook-delivery":
        metrics.counter("jr2_hook_deliveries").add(event.labels);
        return;
      case "run-restored":
        metrics.counter("jr2_restored_runs").add(event.labels);
        return;
      case "save-failed":
        metrics.counter("jr2_save_failures").add(event.labels);
        return;
      case "http-response":
        metrics.counter("jr2_http_responses").add(event.labels);
        return;
      // These feed spans only (trace.ts `SPANS`).
      case "run-usage":
      case "state-changed":
      case "gate-closed":
      case "turn-started":
      case "turn-notice":
      case "turn-usage":
      case "workspace-started":
      case "workspace-placed":
      case "kept-entries":
        return;
      default: {
        const unmapped: never = event;
        void unmapped;
      }
    }
  };
}
