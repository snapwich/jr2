// The bytes that wait for a place (ADR-0090): those in flight of one function, and those of one pod.
//
// One script pod serves each Script with no `pin` of its Workspace, and each of them can have MAX_IN_FLIGHT_BYTES in flight.
// The pod has the memory for that number one time. So the Orchestrator counts the bytes of the answers in one pod across its
// functions, from before an answer leaves until the process of the function has it (`taken`): an answer that left is still
// in the pod, in the listener or on its way to that process. An answer above the bound waits in the Orchestrator, where the
// bound of its own function counts it. A program holds nothing here while it runs, so a long one stops no other Script.

import { MAX_IN_FLIGHT_BYTES } from "./function-wire.ts";

/** Bytes in flight, up to MAX_IN_FLIGHT_BYTES, in the order of the asks. One ask that is larger than the bound gets its
 * place when nothing else is in flight. */
export class InFlight {
  #used = 0;
  readonly #queue: { bytes: number; go: () => void }[] = [];
  /** It gives false, and takes nothing, when `signal` aborts first. */
  take(bytes: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (this.#queue.length === 0 && this.#fits(bytes)) {
      this.#used += bytes;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const onAbort = (): void => {
        this.#queue.splice(this.#queue.indexOf(ask), 1);
        resolve(false);
        this.#admit();
      };
      const ask = {
        bytes,
        go: () => {
          signal.removeEventListener("abort", onAbort);
          resolve(true);
        },
      };
      this.#queue.push(ask);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
  /** Count bytes that are there already, with no wait, also above the bound. The next asks wait for them. */
  add(bytes: number): void {
    this.#used += bytes;
  }
  give(bytes: number): void {
    this.#used -= bytes;
    this.#admit();
  }
  /** Nothing is in flight, and nobody waits. */
  get idle(): boolean {
    return this.#used === 0 && this.#queue.length === 0;
  }
  #admit(): void {
    for (let next = this.#queue[0]; next !== undefined && this.#fits(next.bytes); next = this.#queue[0]) {
      this.#queue.shift();
      this.#used += next.bytes;
      next.go();
    }
  }
  #fits(bytes: number): boolean {
    return this.#used === 0 || this.#used + bytes <= MAX_IN_FLIGHT_BYTES;
  }
}

export interface PodBytes {
  /** Wait for a place for an answer in this pod. Give at least some bytes for an answer that has none, because the bound is
   * also that of the count of the places. It gives the function that frees the place, or undefined when `signal`
   * aborted first. */
  take(pod: string, bytes: number, signal: AbortSignal): Promise<(() => void) | undefined>;
}

/** The answers in each pod of a function. `pod` is the name of its Function object. */
export function podBytes(): PodBytes {
  const pods = new Map<string, InFlight>();
  return {
    async take(pod, bytes, signal) {
      const held = pods.get(pod) ?? new InFlight();
      pods.set(pod, held);
      const forget = (): void => void (held.idle && pods.get(pod) === held && pods.delete(pod));
      if (!(await held.take(bytes, signal))) {
        forget();
        return undefined;
      }
      let free = false;
      return () => {
        if (free) return;
        free = true;
        held.give(bytes);
        forget();
      };
    },
  };
}
