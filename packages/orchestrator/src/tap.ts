// The tap (ADR-0087): the one way that the Orchestrator tells its own listeners what it does. A
// count site emits one event for one fact; the metrics are one listener (metrics-tap.ts). An event
// carries its labels as the count site computed them (the label rule: each value is a name that an
// author wrote in code or config, or one of jr2's fixed words), and apart from them the run id and
// the times. The run id is never a label.
//
// `emit` is synchronous and never throws to its caller: a listener that throws is caught, and its
// first failure prints one line. With no listener, `emit` does nothing.

import { errorOf, orchestratorLine } from "./log.ts";

/** The labels of a fact of a run's Workflow. `workflow` is the label of M7: the full name of a
 * Workflow or of a Chart from a file, else the wrapper's name. */
type OfWorkflow = { workflow: string };
/** The labels of a fact of a Turn: the Workflow and the Agent's label (the Agent's name in its
 * Machine, or `chart` for an Agent that a Chart minted). */
type OfAgent = OfWorkflow & { agent: string };

/** A fact of a run: its id, which is never a label, and its labels. */
type OfRun<L> = { runId: string; labels: L };

/**
 * One fact that the Orchestrator reports, one member for each kind of fact. Times are milliseconds
 * since the epoch: `at` is when the fact happened, and `startedAt`, where a member has it, is when
 * what ended began (a duration is `at - startedAt`).
 */
export type TapEvent =
  /** A run started (not a restore). */
  | ({ type: "run-started"; at: number } & OfRun<OfWorkflow>)
  /** A run ended with an `EndedStatus` word. `startedAt` when this process knows its start.
   * `cost` and `tokens`: the run's Usage at its end, when it has counted Usage. */
  | ({ type: "run-ended"; at: number; startedAt?: number; cost?: number; tokens?: number } & OfRun<
      OfWorkflow & { status: string }
    >)
  /** A Gate was answered. `startedAt`: when it opened. */
  | ({ type: "gate-answered"; at: number; startedAt?: number } & OfRun<OfWorkflow & { gate: string }>)
  /** A Turn ended: `cause` is `pick`, `aborted` or `fault`. */
  | ({ type: "turn-ended"; at: number; startedAt: number } & OfRun<OfAgent & { cause: string }>)
  /** A Turn was nudged (a re-prompt of an open Turn that sent no pick). */
  | ({ type: "turn-nudged" } & OfRun<OfAgent>)
  /** A Turn was woken (its picks are allowed again). */
  | ({ type: "turn-woken" } & OfRun<OfAgent>)
  /** A Runaway Turn got its reroll. */
  | ({ type: "turn-rerolled" } & OfRun<OfAgent>)
  /** The record counted one Settlement. `error` is the Settlement's `error.type`, or `none`. */
  | ({ type: "settlement" } & OfRun<OfAgent & { outcome: string; error: string }>)
  /** The record counted the Usage of one part of a Settlement, under its model's label. */
  | ({
      type: "usage";
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      cost: number;
    } & OfRun<OfAgent & { model: string }>)
  /** The record counted `count` more Submissions whose Usage is not known. */
  | ({ type: "usage-unknown"; count: number } & OfRun<OfWorkflow>)
  /** The record added an Incident of this kind (not one that only filled). */
  | ({ type: "incident" } & OfRun<OfWorkflow & { kind: string }>)
  /** The refusals that a Custodian counted grew by these amounts. */
  | ({ type: "refusals"; egress: number; dns: number; dialGuard: number } & OfRun<OfWorkflow>)
  /** A Workspace that this process placed is ready. `startedAt`: when its placement started. */
  | ({ type: "workspace-ready"; at: number; startedAt: number } & OfRun<OfWorkflow>)
  /** The final read of a Workspace's Sandbox gave its peak memory as a part of the limit of the
   * Sandbox Image's container. */
  | ({ type: "workspace-peak"; ratio: number } & OfRun<OfWorkflow>)
  /** An Effect ended: settled with the `outcome` word of its output, or `aborted`. `startedAt`:
   * the time of its intent row, when it had one. */
  | ({ type: "effect-ended"; at: number; startedAt?: number } & OfRun<OfWorkflow & { kind: string; outcome: string }>)
  /** The Hook door answered a delivery. `hook`: a key of the config's `hooks`, else `unknown`. */
  | { type: "hook-delivery"; labels: { hook: string; result: string } }
  /** A restore found a run and did this with it. */
  | ({ type: "run-restored" } & OfRun<{ outcome: string }>)
  /** A save failed: `run`, a run's save, or `record`, a write of its record. */
  | { type: "save-failed"; runId?: string; labels: { kind: string } }
  /** The API listener answered a request. */
  | { type: "http-response"; labels: { class: string } };

/** Each member's name. */
export type TapEventType = TapEvent["type"];

/** A fact of a run as an actor of the run gives it on its binding (`RunBinding.tap`): no run id
 * and no `workflow` label, which the RunHost adds (`bindRunEvent`). */
export type RunTapEvent = Unbound<TapEvent>;
type Unbound<E> = E extends { runId: string; labels: OfWorkflow }
  ? Omit<E, "runId" | "labels"> & { labels: Omit<E["labels"], "workflow"> }
  : never;

/** A {@link RunTapEvent} with its run's id and `workflow` label. */
export function bindRunEvent(event: RunTapEvent, runId: string, workflow: string): TapEvent {
  return { ...event, runId, labels: { ...event.labels, workflow } } as TapEvent;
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
