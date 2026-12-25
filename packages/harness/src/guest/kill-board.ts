// Where a memory kill meets the conversations (ADR-0061, ADR-0062): the running `bash` calls that
// hear its verdict, the listeners that put it on the streams and in the pod's list, and the tellers
// that hear when a call returned the verdict to its model. The guest agent's guard announces the
// kills here: they come on its connection as events (`guest-kills.ts`, ADR-0084). This module reads
// no file and starts no process.

import { logLine } from "@jr2/agent-protocol/log-line";
import type { KillCause, KilledProcess } from "@jr2/agent-protocol/wire";

/** The fixed prefix of a memory kill's text — the same prefix the Orchestrator's fault reason for
 * an `OOMKilled` Harness starts with (ADR-0061, layer 5), so both read as one kind of fault. */
export const MEMORY_LIMIT_KILLED = "killed: memory limit";

/** One `bash` call under the guard: `end()` when it settles, then `verdict()` — the kill text
 * when the guard fired while it ran — and `told()` once the call has returned that text to the
 * model, which puts its conversation in the kill's `told` (ADR-0062). */
export type GuardWatch = { end(): void; verdict(): string | undefined; told(): void };

/** Whose `bash` call a watch is: the conversation it runs in (ADR-0062). */
export type GuardOwner = { agent: string; instanceId: string };

/** One kill as the guard reports it, in this process's memory alone (ADR-0061): sizes written the
 * way a Size is, and `seq`, the board's own number for it — what `onTold` names it by. A kill of
 * the guard has its `peak`: it killed every process of the Agent. A kernel kill that the guard
 * missed has `processes`, how many the kernel killed, and no peak: the guard did not read one. It
 * has no id yet: the Harness gives it one (`killId`) when it puts the kill on the streams and in
 * the pod's list (ADR-0062). `at`, when the kill is older than its report (a guest agent kept it
 * while no connection was live), is when it happened; else the report's time is. */
export type FiredKill = { seq: number; limit: string; at?: Date } & (
  | { peak: string; top?: KilledProcess[] }
  | { processes: number; cause?: KillCause }
);

/** A kill as a source announces it: a `FiredKill` with no `seq` yet. `top`, on a kill of the
 * guard: the processes that held the most memory (ADR-0087), for a person; the verdict does not
 * name them. */
export type AnnouncedKill = { limit: string; at?: Date } & (
  | { peak: string; top?: KilledProcess[] }
  | { processes: number; cause?: KillCause }
);

/** What a turn and the Harness's routes need of a source of kills. */
export type MemoryKills = Pick<KillBoard, "watch" | "onKill" | "onTold">;

/** The verdict of a kill of the guard, which the running `bash` calls answer. */
export function guardVerdict(peak: string, limit: string): string {
  return `${MEMORY_LIMIT_KILLED} (peak ${peak} of ${limit}); use fewer workers or a larger Size`;
}

export class KillBoard {
  readonly #active = new Set<{ verdict?: string; seq?: number; owner?: GuardOwner }>();
  readonly #listeners = new Set<(kill: FiredKill) => void>();
  readonly #tellers = new Set<(seq: number, owner: GuardOwner) => void>();
  #seq = 0;

  /** Watch one `bash` call, for its verdict alone. `owner` is the conversation the call runs in,
   * for the kill's `told`. */
  watch(owner?: GuardOwner): GuardWatch {
    const call: { verdict?: string; seq?: number; owner?: GuardOwner } = owner === undefined ? {} : { owner };
    this.#active.add(call);
    return {
      end: () => void this.#active.delete(call),
      verdict: () => call.verdict,
      // Told only when the answer reached the model: a call cut short — the container's end, a
      // restart — never told it, and its conversation stays out of `told`.
      told: () => {
        if (call.seq === undefined || call.owner === undefined) return;
        for (const teller of this.#tellers) teller(call.seq, call.owner);
      },
    };
  }

  /** Hear when a `bash` call returned a kill's verdict to its model: the kill's `seq`, and the
   * conversation it told. Returns the unsubscribe. */
  onTold(teller: (seq: number, owner: GuardOwner) => void): () => void {
    this.#tellers.add(teller);
    return () => void this.#tellers.delete(teller);
  }

  /** Hear every kill — how the conversations whose Submissions run put it on their streams, so
   * the Orchestrator keeps a workspace notice for the next Agent (ADR-0062). Returns the
   * unsubscribe. */
  onKill(listener: (kill: FiredKill) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /** One kill. A kill of the guard (`peak`) gives its verdict to each running `bash` call that has
   * none yet; a kernel kill gives none, because no one can say whose process died. Then each
   * listener hears it. A listener that throws is said in `log` and stops no other. */
  announce(kill: AnnouncedKill, log: (line: string) => void = (line) => console.error(line)): number {
    const seq = ++this.#seq;
    if ("peak" in kill) {
      const verdict = guardVerdict(kill.peak, kill.limit);
      for (const call of this.#active) {
        if (call.verdict !== undefined) continue;
        call.verdict = verdict;
        call.seq = seq;
      }
    }
    const fired = { seq, ...kill } as FiredKill;
    for (const listener of this.#listeners) {
      try {
        listener(fired);
      } catch (err) {
        log(
          logLine("harness", [
            ["action", "listener-threw"],
            ["error", err instanceof Error ? err.message : String(err)],
            ["msg", "a listener of memory kills threw"],
          ]),
        );
      }
    }
    return seq;
  }
}

/** A byte count the way a Size is written: `2Gi`, `1.9Gi`, `512Mi`. */
export function formatBytes(bytes: number): string {
  const gi = bytes / 1024 ** 3;
  if (gi >= 1) return `${Number(gi.toFixed(1))}Gi`;
  return `${Math.round(bytes / 1024 ** 2)}Mi`;
}
