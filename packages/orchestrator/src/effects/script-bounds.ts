// The bound on the Scripts that run at one time in one script pod (ADR-0060, ADR-0090). One script pod serves each Script with
// no `pin` of its Workspace, and each function there is a process with memory of its own. The operator gives the pod the memory
// for MAX_SCRIPTS_AT_ONCE of them (function.go), so the two numbers are one choice. A Script above the bound waits, in the
// order of the asks, and hears why. The wait has no bound of its own.
//
// This count gives the order and the reason. It is lost when the Orchestrator starts again, so the pod counts its processes
// too, and a function above the bound waits there (function-wire.ts, `place`).

import type { FunctionWait } from "./function-pods.ts";
import { MAX_SCRIPTS_AT_ONCE } from "./function-wire.ts";

/** Why a Script waits for a place in the script pod. */
export const SCRIPT_POD_FULL = `${MAX_SCRIPTS_AT_ONCE} Scripts of the Workspace run in its script pod, and the bound is ${MAX_SCRIPTS_AT_ONCE}`;

export interface ScriptBounds {
  /** Wait for a place in the script pod of this Workspace, by the UID of its object, and take it. It gives the function that
   * frees the place: call it when the function ended in the pod. */
  take(workspace: string, wait: FunctionWait): Promise<() => void>;
  /** Count a Script that runs already: one that went on while the Orchestrator started again. It never waits. */
  hold(workspace: string): () => void;
}

export function scriptBounds(): ScriptBounds {
  type Held = { count: number; readonly queue: (() => void)[] };
  const pods = new Map<string, Held>();
  const heldOf = (workspace: string): Held => {
    const held = pods.get(workspace) ?? { count: 0, queue: [] };
    pods.set(workspace, held);
    return held;
  };
  const place = (workspace: string): (() => void) => {
    const held = heldOf(workspace);
    held.count++;
    let free = false;
    return () => {
      if (free) return;
      free = true;
      held.count--;
      while (held.count < MAX_SCRIPTS_AT_ONCE && held.queue.length > 0) held.queue.shift()!();
      if (held.count === 0) pods.delete(workspace);
    };
  };
  return {
    take: (workspace, { signal, waits }) =>
      new Promise((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        const held = heldOf(workspace);
        if (held.count < MAX_SCRIPTS_AT_ONCE) return resolve(place(workspace));
        const admit = (): void => {
          signal.removeEventListener("abort", leave);
          resolve(place(workspace));
        };
        const leave = (): void => {
          held.queue.splice(held.queue.indexOf(admit), 1);
          reject(signal.reason);
        };
        signal.addEventListener("abort", leave, { once: true });
        held.queue.push(admit);
        waits(SCRIPT_POD_FULL);
      }),
    hold: place,
  };
}
