// The tap (ADR-0087): the one way that the Orchestrator tells its own listeners what it does. A
// count site emits one event for one fact; the metrics are one listener (metrics-tap.ts). An event
// carries its labels as the count site computed them (the label rule: each value is a name that an
// author wrote in code or config, or one of jr2's fixed words), and apart from them the run id and
// the times. The run id is never a label.
//
// `emit` is synchronous and never throws to its caller: a listener that throws is caught, and its
// first failure prints one line. With no listener, `emit` does nothing.

import { errorOf, orchestratorLine } from "../lib/log.ts";
import type { AppendedEntries } from "../runs/conversations.ts";
import type { Caller } from "../config/tokens.ts";
import type { ModelUsage, Notice } from "@jr2/agent-protocol/wire";
import type { PlacingWait } from "./registration.ts";

/** The labels of a fact of a run's Workflow. `workflow` is the label of M7: the full name of a
 * Workflow or of a Chart from a file, else the wrapper's name. */
type OfWorkflow = { workflow: string };
/** The labels of a fact of a Turn: the Workflow and the Agent's label (the Agent's name in its
 * Machine, or `chart` for an Agent that a Chart minted). */
type OfAgent = OfWorkflow & { agent: string };

/** A fact of a run: its id, which is never a label, and its labels. `standing`: the run is a
 * standing run (`standingPoolOf` of its Machine), which sends no span. Only the RunHost sets it
 * (`bindRunEvent`); a site that tells through `RunBinding.tap` never does. */
type OfRun<L> = { runId: string; labels: L; standing?: true };

/**
 * The keys of a Turn on each event of the Turn. `key` is the Instance ID of the Agent's invocation
 * (the key of the Turn's ledger entry), and `turnId` is the Turn ID, when the invocation has one (an
 * Agent of a plain `setup()` Machine can have none). A span finds its Turn by `turnId`, else by `key`
 * and the Turn's start (`turnKeyOf` in trace.ts).
 */
export type TurnKeys = { turnId?: string; key: string };

/** The names that a Turn can call, as its engine prints them in a kept entry (trace.ts `callOf`):
 * the Agent's Working tools, the event names of its Menu, and the names of its MCP servers. */
export type TurnNames = { working: readonly string[]; menu: readonly string[]; mcp: readonly string[] };

/** The Usage of one Submission of a Turn: its four token counts and its cost, `unknown` when the
 * Submission ended with no Usage that jr2 could read, or `none` when its read ended with nothing to
 * count. */
export type TurnUsage = ModelUsage | "unknown" | "none";

/** The Usage view of a run's record: the sums of its four token counts and its cost, and
 * `complete`, false when the record counts a Submission whose Usage is not known or an open read. */
export type RecordUsage = ModelUsage & { complete: boolean };

/** Which run dispatched a run (its `dispatchedBy`, `registration.ts`): the starter's run id, the id of
 * the starter's `dispatch` Effect, and the Pool's item key when a Pool of runs started it. */
export type DispatchedFrom = { run: string; effect: string; key?: string };

/** How a Workspace's start ended: its body started, its start failed, or its state exited first. */
export type WorkspaceStartOutcome = "ready" | "failed" | "aborted";
/** How a Sandbox's wait for capacity (Placing) ended. */
export type PlacingOutcome = "placed" | "failed" | "aborted";

/** The fixed word for a value that is not in its label's word list. */
export const OTHER_WORD = "other";

/** The fixed word for an Agent that a Chart minted and for a Gate in a Chart. */
export const CHART_WORD = "chart";

/** How a Turn ended: its own pick, something else ended it, or a fault. */
export const TURN_END_CAUSES = ["pick", "aborted", "fault"] as const;

/** What a restore did with a run it found (`RestoreOutcome`). */
export const RESTORE_OUTCOMES = ["reattached", "lost", "drifted", "failed", "faulted"] as const;
/** What failed to save: a run's save, or a write of its record (Incidents, figures, Usage). */
export const SAVE_KINDS = ["run", "record"] as const;

/** What read: the look of a Gate, or the Source of a Pool. */
export const READ_KINDS = ["look", "source"] as const;
/** Why a read started. `timer`: the `every` of a look, or the `pollEvery` of a Source and its wait after a failed read.
 * `relook`: something said that the fact can have changed: a Hook's `relook()` or `reread()`, or the `wake` of a Source.
 * `start`: the Gate opened (a restore opens it again) or the Pool started. `settled`: a worker of the Pool ended. */
export const READ_CAUSES = ["timer", "relook", "start", "settled"] as const;
/** A word of {@link READ_CAUSES}. */
export type ReadCause = (typeof READ_CAUSES)[number];
/** How a read ended. `failed`: its promise rejected, its Effect did not pass (ADR-0067), or a Source got no items from it. */
export const READ_OUTCOMES = ["passed", "failed"] as const;
/** Why the Orchestrator refused something that the pod of a function sent (ADR-0090). */
export const FUNCTION_REFUSAL_REASONS = ["value", "frame", "request", "late"] as const;
/** Where the pod that a Script took came from: the pool, or made for it. */
export const SCRIPT_POD_RESULTS = ["ready", "new"] as const;

/**
 * One fact that the Orchestrator reports, one member for each kind of fact. Times are milliseconds
 * since the epoch: `at` is when the fact happened, and `startedAt`, where a member has it, is when
 * what ended began (a duration is `at - startedAt`). The metrics (metrics-tap.ts `FEEDS`) and the
 * spans (trace.ts `SPANS`) say which members each of them reads. A field that is an id or a key is
 * never in `labels`.
 *
 * A field of a member that a span reads is optional only where a site can lack it (a Gate's open
 * time, an Incident's time that does not parse, an Effect with no intent row): with it absent, the
 * span builder makes no span from the event, or a span with less (an Effect's span with no length).
 */
export type TapEvent =
  /** A run started (not a restore). Metric: `jr2_runs_started`. */
  | ({ type: "run-started"; at: number } & OfRun<OfWorkflow>)
  /** A run ended with an `EndedStatus` word. `startedAt` when the run's record has its start.
   * `cost` and `tokens`: the run's Usage at its end, when it has counted Usage (the metrics).
   * `starter`: the kind of its `startedBy`. `dispatchedBy`: the run that dispatched it. `usage`: the
   * Usage view of its record, when it has one. `openReads`: the reads of Usage that are open on its
   * record. `incidents`: the count of the Incidents of its record. Metrics: `jr2_runs_ended`, `jr2_run_duration_seconds`, `jr2_run_cost_usd`,
   * `jr2_run_tokens`. Span: the run's root span. */
  | ({
      type: "run-ended";
      at: number;
      startedAt?: number;
      cost?: number;
      tokens?: number;
      starter?: "caller" | "run" | "jr2";
      dispatchedBy?: DispatchedFrom;
      usage?: RecordUsage;
      openReads?: number;
      incidents?: number;
    } & OfRun<OfWorkflow & { status: string }>)
  /** The Usage view of a run's record changed after the run ended (a read of a stopped Agent
   * counted). Span: the run's root span, while it waits for its open reads. */
  | ({ type: "run-usage"; at: number; usage: RecordUsage; openReads: number } & OfRun<OfWorkflow>)
  /** The Machine's state changed: `state` is the new leaf paths, joined by `, `, at most 256
   * characters. Span: the event `state` of the run's root span. */
  | ({ type: "state-changed"; at: number; state: string } & OfRun<OfWorkflow>)
  /** A Gate was answered. `startedAt`: when it opened. Metrics: `jr2_gates_answered`,
   * `jr2_gate_open_seconds`. */
  | ({ type: "gate-answered"; at: number; startedAt?: number } & OfRun<OfWorkflow & { gate: string }>)
  /** A Gate closed. `startedAt`: when it opened. `gateId`: the Gate's id, a key of the span's id,
   * never sent. `answer`: the type of the first event that a Caller gave it, and the Caller's `via`,
   * when a Caller answered it first. Span: the Gate's span. */
  | ({
      type: "gate-closed";
      at: number;
      startedAt?: number;
      gateId: string;
      answer?: { type: string; via: Caller["via"] };
    } & OfRun<OfWorkflow & { gate: string }>)
  /** A Turn started: told once, where the Turn is added to `openTurns`, and again by the Actor of a
   * Turn that a restore attached, with its saved start (`restored`). `conversation`: the live
   * Instance ID. `model`: the Agent's model specifier. `names`: what the Turn can call. `workspace`:
   * the name of the Workspace whose Sandbox hosts the Turn, when it has one (an Incident's span finds
   * its Turn by it). Span: the Turn's span, and the names of its tool calls. */
  | ({
      type: "turn-started";
      startedAt: number;
      restored: boolean;
      conversation: string;
      model?: string;
      names: TurnNames;
      workspace?: string;
    } & TurnKeys &
      OfRun<OfAgent>)
  /** A Turn ended: `cause` is `pick`, `aborted` or `fault`. `pending`: the Submission whose read of
   * Usage is open at the end. Metrics: `jr2_turns_ended`, `jr2_turn_duration_seconds`. Span: the
   * Turn's span. */
  | ({ type: "turn-ended"; at: number; startedAt: number; pending?: string } & TurnKeys &
      OfRun<OfAgent & { cause: string }>)
  /** A Turn was nudged (a re-prompt of an open Turn that sent no pick). Metric: `jr2_turn_nudges`.
   * Span: the event `nudge` of the Turn's span. */
  | ({ type: "turn-nudged"; at: number } & TurnKeys & OfRun<OfAgent>)
  /** A Turn was woken (its picks are allowed again). Metric: `jr2_turn_wakes`. Span: the event
   * `wake` of the Turn's span. */
  | ({ type: "turn-woken"; at: number } & TurnKeys & OfRun<OfAgent>)
  /** A Runaway Turn got its reroll. `conversation`: the new live Instance ID. Metric:
   * `jr2_runaway_rerolls`. Span: the event `reroll` of the Turn's span. */
  | ({ type: "turn-rerolled"; at: number; conversation: string } & TurnKeys & OfRun<OfAgent>)
  /** A Turn took a Notice of this kind (never a Steering message). Span: the event `notice` of the
   * Turn's span. */
  | ({ type: "turn-notice"; at: number; notice: Notice["kind"] } & TurnKeys & OfRun<OfAgent>)
  /** The Actor of a Turn counted, or ended with no count, the read of one Submission's Usage. Span:
   * the Usage of the Turn's span. */
  | ({ type: "turn-usage"; at: number; submissionId: string; usage: TurnUsage } & TurnKeys & OfRun<OfAgent>)
  /** The record counted one Settlement. `error` is the Settlement's `error.type`, or `none`. Metric:
   * `jr2_settlements`. */
  | ({ type: "settlement" } & OfRun<OfAgent & { outcome: string; error: string }>)
  /** The record counted the Usage of one part of a Settlement, under its model's label. Metrics:
   * `jr2_usage_tokens`, `jr2_usage_cost_usd`. */
  | ({
      type: "usage";
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      cost: number;
    } & OfRun<OfAgent & { model: string }>)
  /** The record counted `count` more Submissions whose Usage is not known. Metric:
   * `jr2_usage_unknown_submissions`. */
  | ({ type: "usage-unknown"; count: number } & OfRun<OfWorkflow>)
  /** The record added an Incident of this kind (not one that only filled). `at`: the Incident's
   * time. `agent`: the label of its Agent (as `TurnLabels.agent`), and `workspace`: its Workspace's
   * name, when the Incident has them. Metric: `jr2_incidents`. Span: an Incident's span. */
  | ({ type: "incident"; at?: number; agent?: string; workspace?: string } & OfRun<OfWorkflow & { kind: string }>)
  /** The refusals that a Custodian counted grew by these amounts. Metric:
   * `jr2_custodian_refusals`. */
  | ({ type: "refusals"; egress: number; dns: number; dialGuard: number } & OfRun<OfWorkflow>)
  /** A Workspace that this process placed is ready. `startedAt`: when its placement started.
   * Metric: `jr2_workspace_ready_seconds`. */
  | ({ type: "workspace-ready"; at: number; startedAt: number } & OfRun<OfWorkflow>)
  /** A Workspace's start ended: from its placement's start (`startedAt`, saved with the Workspace) to
   * its body's start, a failure or an abort. `name`: the Workspace's name. Span: the Workspace's
   * start span. */
  | ({
      type: "workspace-started";
      at: number;
      startedAt: number;
      name: string;
      outcome: WorkspaceStartOutcome;
    } & OfRun<OfWorkflow>)
  /** A Sandbox's wait for capacity (Placing) ended. `startedAt`: when the wait began (`since`);
   * `placementStartedAt`: the start of its Workspace's placement, the key of the parent span; `on`:
   * what it waited on. Span: the Placing span. */
  | ({
      type: "workspace-placed";
      at: number;
      startedAt: number;
      placementStartedAt: number;
      name: string;
      on: PlacingWait["on"];
      outcome: PlacingOutcome;
    } & OfRun<OfWorkflow>)
  /** The final read of a Workspace's Sandbox gave its peak memory as a part of the limit of the
   * Sandbox Image's container. Metric: `jr2_workspace_peak_memory_ratio`. */
  | ({ type: "workspace-peak"; ratio: number } & OfRun<OfWorkflow>)
  /** An Effect ended: settled with the `outcome` word of its output, or `aborted`. `startedAt`: the
   * time of its first intent row, when it had one. `effectId` and `slot`: the Effect's id and its
   * slot. `parts`: how many programs a Script started, or how many calls a Query made. Metrics:
   * `jr2_effects_ended`, `jr2_effect_duration_seconds`. Span: the Effect's span. */
  | ({
      type: "effect-ended";
      at: number;
      startedAt?: number;
      effectId: string;
      slot: string;
      parts?: number;
    } & OfRun<OfWorkflow & { kind: string; outcome: string }>)
  /** The function of a Script or of a Query started in a pod for the first time. `startedAt`: the time of the Effect's
   * intent. `effectId`: the Effect's id. Metric: `jr2_function_ready_seconds`. Span: the wait of the function. */
  | ({ type: "function-started"; at: number; startedAt: number; effectId: string } & OfRun<
      OfWorkflow & { kind: string }
    >)
  /** A Workspace's first Script, or a pinned Script, took a script pod. Metric: `jr2_script_pods_taken`. */
  | ({ type: "script-pod-taken" } & OfRun<OfWorkflow & { result: string }>)
  /** The Orchestrator refused something that the pod of a function sent. Metric: `jr2_function_refusals`. */
  | ({ type: "function-refused" } & OfRun<OfWorkflow & { kind: string; reason: string }>)
  /** A program that a Script started ended. `function` and `program`: the id of the run of the function and the number of
   * the program in it, the key of the span. `nth`: its place among all programs of the Script. `code`: of `exited`. Never
   * its argv. Metric: `jr2_script_programs_ended`. Span: the program's span. */
  | ({
      type: "program-ended";
      at: number;
      startedAt: number;
      effectId: string;
      function: string;
      program: number;
      nth: number;
      code?: number;
    } & OfRun<OfWorkflow & { outcome: string }>)
  /** A call of a Query ended. `function`, `request` and `startedAt`: the id of the run of the function, the number of the
   * request in it and the time of the call, the key of the span. `nth`: its place among all calls of the Query. `name`: its
   * name in `uses`. `status`: of an `http` with a response. Never its url or a body. Metric: `jr2_query_calls_ended`. Span:
   * the call's span. */
  | ({
      type: "call-ended";
      at: number;
      startedAt: number;
      effectId: string;
      function: string;
      request: number;
      nth: number;
      name: string;
      status?: number;
    } & OfRun<OfWorkflow & { kind: string; outcome: string }>)
  /** A read of a look or of a Source ended. A read that its Gate or its run stopped did not end. Metric:
   * `jr2_reads_ended`. */
  | ({ type: "read-ended" } & OfRun<OfWorkflow & { kind: string; cause: string; outcome: string }>)
  /** A Pool ended, with this status of its output. A standing Pool never ends by itself. Metric: `jr2_pools_ended`. */
  | ({ type: "pool-ended" } & OfRun<OfWorkflow & { status: string }>)
  /** The store kept new entries of a conversation (`ConversationStore.onAppended`): their ids,
   * places, times and kinds, never their text. `instanceId`: the conversation's Instance ID. Span: a
   * tool call's span and the event `compaction` of a Turn's span. */
  | ({ type: "kept-entries" } & AppendedEntries)
  /** The Hook door answered a delivery. `hook`: a key of the config's `hooks`, else `unknown`.
   * Metric: `jr2_hook_deliveries`. */
  | { type: "hook-delivery"; labels: { hook: string; result: string } }
  /** A restore found a run and did this with it. Metric: `jr2_restored_runs`. */
  | ({ type: "run-restored" } & OfRun<{ outcome: string }>)
  /** A save failed: `run`, a run's save, or `record`, a write of its record. Metric:
   * `jr2_save_failures`. */
  | { type: "save-failed"; runId?: string; labels: { kind: string } }
  /** The API listener answered a request. Metric: `jr2_http_responses`. */
  | { type: "http-response"; labels: { class: string } };

/** Each member's name. */
export type TapEventType = TapEvent["type"];

/** A fact of a run as an actor of the run gives it on its binding (`RunBinding.tap`): no run id,
 * no `workflow` label and no `standing`, which the RunHost adds (`bindRunEvent`). */
export type RunTapEvent = Unbound<TapEvent>;
type Unbound<E> = E extends { runId: string; labels: OfWorkflow }
  ? Omit<E, "runId" | "labels" | "standing"> & { labels: Omit<E["labels"], "workflow"> }
  : never;

/** A {@link RunTapEvent} with its run's id and `workflow` label, and `standing: true` for a
 * standing run. */
export function bindRunEvent(event: RunTapEvent, runId: string, workflow: string, standing = false): TapEvent {
  return {
    ...event,
    runId,
    labels: { ...event.labels, workflow },
    ...(standing ? { standing: true } : {}),
  } as TapEvent;
}

/** The labels that an Agent actor gives with a fact of its Turn (M7). */
export type TurnLabels = { agent: string };

/** The `class` label of an HTTP status. */
export function httpClass(status: number): string {
  return `${Math.floor(status / 100)}xx`;
}

/** The `error` label of a Settlement: its error's type, or `none` with no error. */
export function errorWord(error: { type?: string } | undefined): string {
  return error?.type || "none";
}

/** A listener of the tap. */
export type TapListener = (event: TapEvent) => void;

/** The tap of one Instance. */
export type Tap = {
  /** Tell each listener of one fact. Never throws, never awaits. */
  emit(event: TapEvent): void;
  /** Add a listener; returns its removal. */
  listen(listener: TapListener): () => void;
};

/** Make a tap. `log` prints a line (default: stderr). */
export function createTap(log: (line: string) => void = (line) => console.error(line)): Tap {
  const listeners = new Set<TapListener>();
  const failed = new WeakSet<TapListener>();
  return {
    emit(event) {
      for (const listener of listeners) {
        try {
          listener(event);
        } catch (err) {
          if (failed.has(listener)) continue;
          failed.add(listener);
          try {
            log(orchestratorLine("tap-listener-failed", ["event", event.type], ["error", errorOf(err)]));
          } catch {
            // The line is a courtesy: a log that throws changes nothing that jr2 does.
          }
        }
      }
    },
    listen(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
