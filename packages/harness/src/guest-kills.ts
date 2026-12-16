// The guest agent's memory kills, as the Harness hears them (ADR-0061, ADR-0084). The Harness is in
// the Sandbox's Custodian, in another pod, so it cannot read the Sandbox's cgroup or signal its
// processes: the guest agent guards them (`effector/internal/memguard`) and sends each kill on its
// connection as an event, a frame with no id (the contract: `effector/internal/spawner`):
//
//   {"op":"memory-kill","limitBytes":N,"peakBytes":N,"top":[{"name":S,"bytes":N}],"ageMs":N,"dropped":N}
//   {"op":"memory-kill","limitBytes":N,"processes":N,"cause":"limit"|"sandbox","ageMs":N,"dropped":N}
//   {"op":"memory-peak","peakBytes":N,"limitBytes":N}
//
// A kill of the guard names the processes that held the most memory (`top`, ADR-0087), for a
// person. A `top` that is not in its shape is dropped and said, and the kill is kept: a name is data
// of the Sandbox, and no name may cost a kill. The memory-peak frame is the guard's running peak
// (ADR-0087): it comes at the connection's start and as the peak goes up. It takes its own path, not
// the rate of the kills: each frame is read, only the highest peak is kept, and a wrong one is
// dropped and said once. A frame costs one check of three fields and one maximum, so no flood of
// peak frames can slow a kill, drop one, or break the channel. No frame is dropped unread: the
// guard sends a peak only once on each connection, so a dropped one could stay lost.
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

import { logLine } from "./log-line.ts";
import { formatBytes, KillBoard, type AnnouncedKill } from "./kill-board.ts";
import { topOf } from "./pod-kills.ts";
import { KILL_CAUSES, MAX_KILLED_PROCESSES, type KillCause, type KilledProcess } from "./wire.ts";

/** The largest size an event may name: 1 PiB, far above any Size. */
export const MAX_KILL_BYTES = 2 ** 50;
/** The oldest a kill may be when it arrives: a day. An older `ageMs` is taken as a day. */
export const MAX_KILL_AGE_MS = 24 * 60 * 60 * 1000;
/** The most kills that reach the board in one window. The guard's own kills are rare: each ends
 * every process of the Agent, and a kernel kill joins a spike for a second. */
export const RATE = { kills: 10, windowMs: 60_000 } as const;

/** The fields an event may carry. */
const FIELDS = new Set(["op", "limitBytes", "peakBytes", "processes", "cause", "ageMs", "dropped", "top"]);

/** A memory-peak frame's check: the peak and the container's limit (absent when the guard gave
 * none), or undefined when the frame is not in its shape. */
export function parsePeakEvent(f: Record<string, unknown>): { peakBytes: number; limitBytes?: number } | undefined {
  for (const key of Object.keys(f)) if (key !== "op" && key !== "peakBytes" && key !== "limitBytes") return undefined;
  if (!isBytes(f.peakBytes)) return undefined;
  if (f.limitBytes === undefined || f.limitBytes === 0) return { peakBytes: f.peakBytes };
  if (!isBytes(f.limitBytes)) return undefined;
  return { peakBytes: f.peakBytes, limitBytes: f.limitBytes };
}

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
        top?: KilledProcess[];
        /** The event had a `top` that is not in its shape: it is dropped, and the kill kept. */
        topDropped?: true;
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
    if (f.top === undefined) return { kill: { ...base, peakBytes: f.peakBytes } };
    const top = topOf(f.top);
    return {
      kill: { ...base, peakBytes: f.peakBytes, ...(top === undefined ? { topDropped: true as const } : { top }) },
    };
  }
  // A kernel kill names no process: the guard did not act, and read none (ADR-0061).
  if (f.top !== undefined) return { wrong: "a memory-kill event with a count of processes and a top" };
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
  /** The highest peak that the guard reported, and the container's limit with it. */
  #peak: { peakBytes: number; limitBytes?: number } | undefined;
  /** A wrong memory-peak frame was said: it is said once. */
  #peakWrongSaid = false;

  /** `now` is a clock in ms for the rate (default `performance.now`, monotonic). */
  constructor(
    log: (line: string) => void = (line) => console.error(line),
    now: () => number = () => performance.now(),
  ) {
    this.#log = log;
    this.#now = now;
  }

  /** The highest memory use of the Sandbox's container that the guard reported, of its peak frames
   * and its kills, and the container's limit; undefined until it reports one (ADR-0087). */
  peak(): { peakBytes: number; limitBytes?: number } | undefined {
    return this.#peak === undefined ? undefined : { ...this.#peak };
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
    if (f.op === "memory-peak") {
      this.#receivePeak(f);
      return undefined;
    }
    const parsed = parseKillEvent(f);
    if ("wrong" in parsed) return parsed.wrong;
    const { kill } = parsed;
    const now = this.#now();
    if (now - this.#windowStart >= RATE.windowMs) {
      if (this.#droppedInWindow > 0) {
        this.#log(
          logLine("harness", [
            ["action", "kills-dropped"],
            ["dropped", this.#droppedInWindow],
            ["guest_dropped", this.#guestDroppedInWindow > 0 ? this.#guestDroppedInWindow : undefined],
            [
              "msg",
              "the rate dropped more memory kills of the guest agent; guest_dropped is the count that the guest " +
                "agent itself had dropped while no connection was live (ADR-0061)",
            ],
          ]),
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
          logLine("harness", [
            ["action", "kills-rate"],
            ["kills", RATE.kills],
            ["window_s", RATE.windowMs / 1000],
            [
              "msg",
              "the guest agent sent more memory kills in the window than the rate: the rest of it is dropped (ADR-0061)",
            ],
          ]),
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
        logLine("harness", [
          ["action", "kills-dropped"],
          ["guest_dropped", kill.dropped],
          ["msg", "the guest agent dropped memory kills that it kept while no connection was live (ADR-0061)"],
        ]),
      );
    }
    if (kill.topDropped) {
      this.#log(
        logLine("harness", [
          ["action", "kill-wrong-top"],
          [
            "msg",
            "a memory kill of the guest agent named its processes in a wrong shape: kept without them (ADR-0087)",
          ],
        ]),
      );
    }
    if (kill.peakBytes !== undefined) this.#raisePeak(kill.peakBytes, kill.limitBytes);
    const at = new Date(Date.now() - kill.ageMs);
    const limit = formatBytes(kill.limitBytes);
    const announced: AnnouncedKill =
      kill.peakBytes !== undefined
        ? {
            peak: formatBytes(kill.peakBytes),
            limit,
            ...(kill.top === undefined ? {} : { top: kill.top }),
            ...(kill.ageMs > 0 ? { at } : {}),
          }
        : {
            processes: kill.processes!,
            limit,
            ...(kill.cause === undefined ? {} : { cause: kill.cause }),
            ...(kill.ageMs > 0 ? { at } : {}),
          };
    this.#board.announce(announced, this.#log);
    return undefined;
  }

  /** One memory-peak frame: only the highest peak is kept. Never a fault of the channel. */
  #receivePeak(f: Record<string, unknown>): void {
    const peak = parsePeakEvent(f);
    if (peak === undefined) {
      if (!this.#peakWrongSaid) {
        this.#peakWrongSaid = true;
        this.#log(
          logLine("harness", [
            ["action", "peak-wrong"],
            ["msg", "the guest agent sent a memory-peak frame in a wrong shape: dropped (ADR-0087)"],
          ]),
        );
      }
      return;
    }
    this.#raisePeak(peak.peakBytes, peak.limitBytes);
  }

  /** Keep a peak if it is the highest. The limit goes with the newest frame that gives one. */
  #raisePeak(peakBytes: number, limitBytes: number | undefined): void {
    const limit = limitBytes ?? this.#peak?.limitBytes;
    const highest = Math.max(peakBytes, this.#peak?.peakBytes ?? 0);
    this.#peak = { peakBytes: highest, ...(limit === undefined ? {} : { limitBytes: limit }) };
  }
}

function isBytes(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= MAX_KILL_BYTES;
}

function isCount(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}
