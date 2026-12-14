// The order rule of one model answer's tool calls (ADR-0027, `engine.ts`): a fair line, in the
// model's order. A shared call (a tool that changes nothing: `read`, `grep`, `find`) starts when no
// earlier exclusive call is in the line or running, beside at most `SHARED_LIMIT - 1` other shared
// calls. An exclusive call (every other tool: `write`, `edit`, `bash`, each MCP tool, each Menu
// pick) starts when every earlier call has ended, and no later call starts until it ends. The line
// is first in, first out: a later call never starts before an earlier one, so a read the model
// wrote after a `write` waits for the `write`, also when a slot for a read is free.
//
// A call takes its place when the model's order is known (the engine's `beforeToolCall`), and waits
// for its start in its execution. Its place goes when the call ends, also on a throw. An abort ends
// the wait of each call in the line that waits on that signal: none of them runs. The abort fails
// all of them before the line moves, so an abort never starts a call that waited behind another.

/** How a call runs beside the other calls of its model answer. */
export type Access = "shared" | "exclusive";

/** The most shared calls of one model answer that run at the same time. */
export const SHARED_LIMIT = 8;

/** A call's place in the line. */
export type Place = {
  /** Resolves when the call may start. Rejects when an abort ends the wait first: the call does
   * not run. */
  readonly started: Promise<void>;
  /** The call ended, or will not run: the next calls in the line can start. A second call does
   * nothing. */
  leave(): void;
};

type Entry = {
  access: Access;
  start: () => void;
  fail: (error: Error) => void;
  signal: AbortSignal | undefined;
  state: "waiting" | "running" | "gone";
};

/** The line of one model answer's calls. */
export class ToolBarrier {
  readonly #limit: number;
  readonly #line: Entry[] = [];
  #shared = 0;
  #exclusive = false;

  constructor(limit: number = SHARED_LIMIT) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error(`the shared limit must be a whole number above 0`);
    this.#limit = limit;
  }

  /** Take the next place in the line: call this in the model's order. `signal` ends the wait. */
  join(access: Access, signal?: AbortSignal): Place {
    let start!: () => void;
    let fail!: (error: Error) => void;
    const started = new Promise<void>((resolve, reject) => {
      start = resolve;
      fail = reject;
    });
    // A place that no one awaits (its call never came to run) must not be an unhandled rejection.
    started.catch(() => {});
    const entry: Entry = { access, start, fail, signal, state: "waiting" };
    const onAbort = (): void => {
      if (entry.state !== "waiting") return;
      // Fail every call that waits on this signal first. A pump after only this one would start a
      // shared call that waited behind it, before that call's own listener runs.
      for (const waiting of this.#line.filter((e) => e.signal === signal)) {
        this.#drop(waiting);
        waiting.fail(new Error("Operation aborted"));
      }
      this.#pump();
    };
    if (signal?.aborted) {
      entry.state = "gone";
      entry.fail(new Error("Operation aborted"));
      return { started, leave: () => {} };
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    this.#line.push(entry);
    this.#pump();
    return {
      started,
      leave: () => {
        signal?.removeEventListener("abort", onAbort);
        if (entry.state === "gone") return;
        if (entry.state === "waiting") {
          this.#drop(entry);
          entry.fail(new Error("the call left the line before it started"));
        } else if (entry.access === "shared") {
          entry.state = "gone";
          this.#shared -= 1;
        } else {
          entry.state = "gone";
          this.#exclusive = false;
        }
        this.#pump();
      },
    };
  }

  /** Start each call at the head of the line that may start now, in order; stop at the first that
   * may not. */
  #pump(): void {
    while (this.#line.length > 0) {
      const next = this.#line[0]!;
      const free =
        next.access === "shared"
          ? !this.#exclusive && this.#shared < this.#limit
          : !this.#exclusive && this.#shared === 0;
      if (!free) return;
      this.#line.shift();
      next.state = "running";
      if (next.access === "shared") this.#shared += 1;
      else this.#exclusive = true;
      next.start();
    }
  }

  #drop(entry: Entry): void {
    const at = this.#line.indexOf(entry);
    if (at !== -1) this.#line.splice(at, 1);
    entry.state = "gone";
  }
}
