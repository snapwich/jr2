// The guest agent's memory kills, as the Harness hears them (ADR-0061, ADR-0084). The Harness is in
// the Sandbox's Custodian, in another pod, so it cannot read the Sandbox's cgroup or signal its
// processes: the guest agent guards them (`effector/internal/memguard`) and sends each kill on its
// connection as an event, a frame with no id (the contract: `effector/internal/spawner`):
//
//   {"op":"memory-kill","limitBytes":N,"peakBytes":N,"ageMs":N,"dropped":N}
//   {"op":"memory-kill","limitBytes":N,"processes":N,"cause":"limit"|"sandbox","ageMs":N,"dropped":N}
//
// An event is DATA OF THE SANDBOX. A process of the Sandbox can kill the guest agent, and a guest
// agent that the Sandbox controls can send any event, or none. So:
//   - each field is checked, and a frame with a wrong field or a field the contract does not name
//     breaks the channel, as any wrong frame does (`spawner.ts`);
//   - each number is bounded, and the Harness writes the sizes itself (`formatBytes`): the text
//     that reaches an Agent is the Harness's words, never the Sandbox's;
//   - at most `RATE.kills` kills in each `RATE.windowMs` reach the board; the rest are dropped,
//     counted, and said once in each window. The pod's list keeps `KEPT_KILLS` kills, so a flood
//     could only push real kills out of it;
//   - nothing here keeps more than a few numbers, and nothing throws out of `receive`.
// The kills then go on the board (`KillBoard`): to the running `bash` calls, the streams, and the
// pod's list (`pod-kills.ts`).

import { formatBytes, KillBoard, type AnnouncedKill } from "./kill-board.ts";
import { KILL_CAUSES, MAX_KILLED_PROCESSES, type KillCause } from "./wire.ts";

/** The largest size an event may name: 1 PiB, far above any Size. */
export const MAX_KILL_BYTES = 2 ** 50;
/** The oldest a kill may be when it arrives: a day. An older `ageMs` is taken as a day. */
export const MAX_KILL_AGE_MS = 24 * 60 * 60 * 1000;
/** The most kills that reach the board in one window. The guard's own kills are rare: each ends
 * every process of the Agent, and a kernel kill joins a spike for a second. */
export const RATE = { kills: 10, windowMs: 60_000 } as const;

/** The fields an event may carry. */
const FIELDS = new Set(["op", "limitBytes", "peakBytes", "processes", "cause", "ageMs", "dropped"]);

/** An event's check: the kill it names, or why it is wrong. */
export function parseKillEvent(f: Record<string, unknown>):
  | {
      kill: {
        limitBytes: number;
        peakBytes?: number;
        processes?: number;
        cause?: KillCause;
        ageMs: number;
        dropped: number;
      };
    }
  | { wrong: string } {
  for (const key of Object.keys(f))
    if (!FIELDS.has(key)) return { wrong: "a memory-kill event with a field it does not name" };
  if (!isBytes(f.limitBytes)) return { wrong: "a memory-kill event with no limit" };
  const ageMs = f.ageMs === undefined ? 0 : f.ageMs;
  if (!isCount(ageMs)) return { wrong: "a memory-kill event with a wrong ageMs" };
  const dropped = f.dropped === undefined ? 0 : f.dropped;
  if (!isCount(dropped)) return { wrong: "a memory-kill event with a wrong dropped" };
  const base = { limitBytes: f.limitBytes, ageMs: Math.min(ageMs, MAX_KILL_AGE_MS), dropped };
  if (f.peakBytes !== undefined) {
    if (f.processes !== undefined || f.cause !== undefined) {
      return { wrong: "a memory-kill event with a peak and a count of processes" };
    }
    if (!isBytes(f.peakBytes)) return { wrong: "a memory-kill event with a wrong peak" };
    return { kill: { ...base, peakBytes: f.peakBytes } };
  }
  const processes = f.processes;
  if (
    !(
      typeof processes === "number" &&
      Number.isInteger(processes) &&
      processes >= 1 &&
      processes <= MAX_KILLED_PROCESSES
    )
  ) {
    return { wrong: "a memory-kill event with no peak and no count of processes" };
  }
  if (f.cause !== undefined && !(typeof f.cause === "string" && (KILL_CAUSES as readonly string[]).includes(f.cause))) {
    return { wrong: "a memory-kill event with a wrong cause" };
  }
  return { kill: { ...base, processes, ...(f.cause === undefined ? {} : { cause: f.cause as KillCause }) } };
}

/**
 * The kills of one Sandbox's guest agent: `receive` takes each event that the spawner client read
 * (`SpawnerOptions.onEvent`), and the board's `watch`, `onKill` and `onTold` are what a turn and the
 * Harness's routes use.
 */
export class GuestKills {
  readonly #board = new KillBoard();
  readonly #log: (line: string) => void;
  readonly #now: () => number;
  #windowStart = -Infinity;
  #inWindow = 0;
  #droppedInWindow = 0;
  /** The sum of the guest agent's own dropped counts on the events that the rate dropped. */
  #guestDroppedInWindow = 0;

  /** `now` is a clock in ms for the rate (default `performance.now`, monotonic). */
  constructor(
    log: (line: string) => void = (line) => console.error(line),
    now: () => number = () => performance.now(),
  ) {
    this.#log = log;
    this.#now = now;
  }

  watch: KillBoard["watch"] = (owner) => this.#board.watch(owner);
  onKill: KillBoard["onKill"] = (listener) => this.#board.onKill(listener);
  onTold: KillBoard["onTold"] = (teller) => this.#board.onTold(teller);

  /**
   * One event, as the spawner client read it: a JSON object with `op` `memory-kill`. Returns why it
   * is wrong, for the client to break the channel, or undefined when it was taken (or dropped by
   * the rate). Throws nothing.
   */
  receive(f: Record<string, unknown>): string | undefined {
    const parsed = parseKillEvent(f);
    if ("wrong" in parsed) return parsed.wrong;
    const { kill } = parsed;
    const now = this.#now();
    if (now - this.#windowStart >= RATE.windowMs) {
      if (this.#droppedInWindow > 0) {
        const guest =
          this.#guestDroppedInWindow > 0
            ? `, and the guest agent had dropped ${this.#guestDroppedInWindow} more that it kept while no connection was live`
            : "";
        this.#log(
          `jr2 harness: ${this.#droppedInWindow} more memory kill(s) of the guest agent were dropped${guest} (ADR-0061)`,
        );
      }
      this.#windowStart = now;
      this.#inWindow = 0;
      this.#droppedInWindow = 0;
      this.#guestDroppedInWindow = 0;
    }
    if (this.#inWindow >= RATE.kills) {
      if (this.#droppedInWindow === 0) {
        this.#log(
          `jr2 harness: the guest agent sent more than ${RATE.kills} memory kills in ${RATE.windowMs / 1000} s: the rest of this time is dropped (ADR-0061)`,
        );
      }
      this.#droppedInWindow++;
      // The event's line is dropped, but its count is kept for the line at the end of the window.
      this.#guestDroppedInWindow += kill.dropped;
      return undefined;
    }
    this.#inWindow++;
    // After the rate, so that a flood of events that each carry a count writes no more lines than
    // the rate lets through.
    if (kill.dropped > 0) {
      this.#log(
        `jr2 harness: the guest agent dropped ${kill.dropped} memory kill(s) that it kept while no connection was live (ADR-0061)`,
      );
    }
    const at = new Date(Date.now() - kill.ageMs);
    const limit = formatBytes(kill.limitBytes);
    const announced: AnnouncedKill =
      kill.peakBytes !== undefined
        ? { peak: formatBytes(kill.peakBytes), limit, ...(kill.ageMs > 0 ? { at } : {}) }
        : {
            processes: kill.processes!,
            limit,
            ...(kill.cause === undefined ? {} : { cause: kill.cause }),
            ...(kill.ageMs > 0 ? { at } : {}),
          };
    this.#board.announce(announced, this.#log);
    return undefined;
  }
}

function isBytes(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= MAX_KILL_BYTES;
}

function isCount(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}
