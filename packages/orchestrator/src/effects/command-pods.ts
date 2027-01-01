// The Command pods as a `command` Effect drives them (ADR-0001, ADR-0068): the port that asks for one, the
// view of its Command object, and what that view tells the Settlement of the Effect. A `command` with a secret, a
// `pin` or `files` runs in one. The object, its watch and the verdict are the same for each: whether the pod
// holds a secret is a fact of the converged ConfigMap, which the Command object does not state.
// cluster/command-kube.ts is the port on Kubernetes, and cluster/command-object.ts reads the view.
//
// The verdict (`commandVerdict`) is what the status tells the Settlement: a pod that could not start
// (Refused, an image that does not pull, no node in the command's timeout), or a pod that ended or went
// while the command ran (ADR-0067, ADR-0068).

import type { PodView } from "../cluster/workspace-object.ts";
import type { PlacementRoute } from "../config/held-secrets.ts";
import type { Waits } from "./effect-waits.ts";

/** The operator's one word for a Command pod (command_types.go). */
export type CommandPhase = "Pending" | "Running" | "Succeeded" | "Failed" | "Lost" | "Refused";

/** The phases after which the operator does nothing more for the object. */
const LAST_PHASES: ReadonlySet<string> = new Set(["Succeeded", "Failed", "Lost", "Refused"]);

/** A Command object, read by its shape. */
export type CommandView = {
  name: string;
  uid?: string;
  deleting: boolean;
  /** When the API server made the object (ms since the epoch), when it states a time. */
  created?: number;
  run?: string;
  effect?: string;
  spec: { workspace?: string; command?: string };
  phase?: CommandPhase;
  message?: string;
  pod?: PodView;
  lost?: { reason?: string; message?: string };
};

/** The kubelet's reasons for a container that does not start: an image that cannot be pulled, or a
 * config that cannot be made. The operator makes the pod one time, with no restart, so none mends. */
const NOT_STARTING: ReadonlySet<string> = new Set([
  "InvalidImageName",
  "ErrImageNeverPull",
  "ImagePullBackOff",
  "CreateContainerConfigError",
  "CreateContainerError",
]);

/** Did the pod of this status start its command's container: the phase says Running, or a
 * container of the pod is ready, ended or restarted? */
export function commandStarted(view: CommandView | undefined): boolean {
  if (view === undefined) return false;
  if (view.phase === "Running") return true;
  return (view.pod?.containers ?? []).some((c) => !c.init && (c.ready || c.lastEnd !== undefined || c.restarts > 0));
}

/**
 * What the status of a Command object tells the Settlement of its Effect, or undefined while there
 * is nothing to tell (ADR-0068):
 *
 *   - `started: false`: the pod did not start, and will not: the operator refused the object, a
 *     container cannot start, the pod ended or went before it started, or it did not start within
 *     the command's timeout. The command did not run.
 *   - `started: true`: the pod ended or went after its command started. The Effector says how the
 *     command ended; without its word the outcome is not known.
 *
 * `seen`: the watch held the object at least one time. An object that the watch never held is not
 * judged gone: a create is not in the watch at once.
 */
export function commandVerdict(
  view: CommandView | undefined,
  at: { now: number; since: number; timeoutMs: number; synced: boolean; seen: boolean; sawStart: boolean },
): { started: boolean; reason: string } | undefined {
  const started = at.sawStart || commandStarted(view);
  if (view === undefined) {
    if (at.synced && at.seen) return { started, reason: "the Command object is gone" };
  } else {
    if (view.phase === "Refused") {
      return {
        started: false,
        reason: `the operator refused the Command object: ${view.message ?? "no reason given"}`,
      };
    }
    if (view.phase !== undefined && LAST_PHASES.has(view.phase)) {
      const lost = view.lost?.reason
        ? ` (${view.lost.reason}${view.lost.message ? `: ${view.lost.message}` : ""})`
        : "";
      return { started, reason: `the Command pod is ${view.phase}${lost}${view.message ? `: ${view.message}` : ""}` };
    }
    if (view.deleting) return { started, reason: "the Command object is being deleted" };
    if (!started) {
      for (const c of view.pod?.containers ?? []) {
        const why = c.waiting?.reason;
        if (why !== undefined && NOT_STARTING.has(why)) {
          return {
            started: false,
            reason: `the Command pod's container "${c.name}" cannot start: ${why}${c.waiting?.message ? `: ${c.waiting.message}` : ""}`,
          };
        }
      }
    }
  }
  if (!started && at.now - at.since > at.timeoutMs) {
    const s = view?.pod?.scheduled;
    const why =
      s?.status === "False"
        ? `no node: ${s.message ?? s.reason ?? "no reason given"}`
        : (view?.message ?? (view === undefined ? "the operator wrote no status" : `phase ${view.phase ?? "none"}`));
    return { started: false, reason: `the Command pod did not start in ${Math.round(at.timeoutMs / 1000)}s: ${why}` };
  }
  return undefined;
}

/** Why the pod of a Command object does not run yet, in the words of the operator or of the scheduler, or undefined when
 * there is nothing to say: it runs, it ended, or no status is there. Above the bound of the Command pods of its Workspace the
 * operator says so (ADR-0001). */
export function commandWait(view: CommandView | undefined): string | undefined {
  if (view === undefined || view.deleting || view.phase !== "Pending" || commandStarted(view)) return undefined;
  const scheduled = view.pod?.scheduled;
  if (scheduled?.status === "False") return `no node: ${scheduled.message ?? scheduled.reason ?? "no reason given"}`;
  return view.message;
}

/** How often {@link followCommandWait} reads the view: it is in the memory of this process. */
const WAIT_READ_MS = 500;

/** Tell `waits` why a Command pod does not run yet, until the function that it gives is called. The Effector holds a poll for
 * many seconds, so the wait for the Effector's word does not tell it. */
export function followCommandWait(view: () => CommandView | undefined, waits: Waits): () => void {
  const timer = setInterval(() => waits(commandWait(view())), WAIT_READ_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    waits(undefined);
  };
}

/** One ask for a Command pod. */
export type CommandAsk = {
  /** The name of the Command's Workspace object. */
  workspace: string;
  /** The placement route to the Machine of the Effect, and the Effect's slot there. */
  route: PlacementRoute;
  slot: string;
  run: string;
  effect: string;
};

/** The port of the Command pods, as a `command` Effect with a secret, a `pin` or `files` drives it (ADR-0068). */
export interface CommandPods {
  /** Write one Command object; answers its name and its random value. */
  create(ask: CommandAsk): Promise<{ name: string; value: string }>;
  /** True once the watch's first list has landed. Before it, `view` knows nothing. */
  readonly synced: boolean;
  /** The Command object of this name, as last seen, or undefined. */
  view(name: string): CommandView | undefined;
  /** The newest Command object of an Effect, as last seen, or undefined. */
  ofEffect(effect: string): CommandView | undefined;
  /** Delete each Command object of an Effect; answers their names. */
  release(effect: string): Promise<string[]>;
  /** Delete each Command object whose run `live` does not hold; answers their names. */
  sweep(live: (run: string) => boolean): Promise<string[]>;
  /** Stop the watch. */
  stop(): void;
}
