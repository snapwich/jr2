// The two bounds of an Instance on its query pods (ADR-0090): how many exist at one time, and how many start in one second.
// A Query above a bound waits, in the order of the asks, and hears why. The wait has no bound of its own.

import type { FunctionWait } from "./function-pods.ts";

export type QueryLimits = { readonly maxQueryPods: number; readonly queryPodStartsPerSecond: number };

export interface QueryBounds {
  /** Wait for a place, and take it with a start. It gives the function that frees the place: call it when the pod is deleted. */
  take(wait: FunctionWait): Promise<() => void>;
  /** Count a pod that exists already: that of a Query which went on while the Orchestrator started again. It never waits. */
  hold(): () => void;
}

const SECOND = 1000;

/** `limits` is read at each decision, so the config of a new Assembly counts from then on. */
export function queryBounds(limits: () => QueryLimits, now: () => number = () => performance.now()): QueryBounds {
  type Waiter = { admit: () => void; tell: (reason: string) => void };
  const queue: Waiter[] = [];
  /** The times of the starts of the last second. */
  let starts: number[] = [];
  let held = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const place = (): (() => void) => {
    held++;
    let free = false;
    return () => {
      if (free) return;
      free = true;
      held--;
      pump();
    };
  };

  /** Admit from the front of the queue what the bounds permit now, and tell the rest why it waits. */
  const pump = (): void => {
    clearTimeout(timer);
    timer = undefined;
    const { maxQueryPods, queryPodStartsPerSecond } = limits();
    while (queue.length > 0) {
      const at = now();
      starts = starts.filter((t) => at - t < SECOND);
      if (held >= maxQueryPods) {
        return tell(
          `${held} query pods of the Instance exist, and its bound is ${maxQueryPods} (functions.maxQueryPods)`,
        );
      }
      if (starts.length >= queryPodStartsPerSecond) {
        const next = starts[starts.length - queryPodStartsPerSecond]!;
        timer = setTimeout(pump, Math.max(1, Math.ceil(next + SECOND - at)));
        return tell(
          `${starts.length} query pods of the Instance started in the last second, and its bound is ` +
            `${queryPodStartsPerSecond} (functions.queryPodStartsPerSecond)`,
        );
      }
      starts.push(at);
      queue.shift()!.admit();
    }
  };
  const tell = (reason: string): void => {
    for (const waiter of queue) waiter.tell(reason);
  };

  return {
    take: ({ signal, waits }) =>
      new Promise((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        let told: string | undefined;
        const waiter: Waiter = {
          admit: () => {
            signal.removeEventListener("abort", leave);
            resolve(place());
          },
          tell: (reason) => {
            if (reason !== told) waits((told = reason));
          },
        };
        const leave = (): void => {
          const at = queue.indexOf(waiter);
          if (at >= 0) queue.splice(at, 1);
          reject(signal.reason);
        };
        signal.addEventListener("abort", leave, { once: true });
        queue.push(waiter);
        pump();
      }),
    hold: place,
  };
}
