// The guest agent's memory kills, as the Harness hears them (ADR-0061, ADR-0084). The Harness is in
// the Sandbox's Custodian, in another pod, so it cannot read the Sandbox's cgroup or signal its
// processes: the guest agent guards them (`packages/custodian/internal/memguard`) and sends each kill on its
// connection as an event, a frame that answers no call: a MemoryKill or a MemoryPeak of
// proto/jr2/guest/v1/guest.proto (ADR-0088), whose words say what each field is.
//
// A kill of the guard names the processes that held the most memory (`top`, ADR-0087), for a
// person. A `top` with a wrong value is dropped and said, and the kill is kept: a name is data
// of the Sandbox, and no name may cost a kill. A MemoryPeak is the guard's running peak
// (ADR-0087): it comes at the connection's start and as the peak goes up. It takes its own path, not
// the rate of the kills: each frame is read, only the highest peak is kept, and one with a wrong value
// is dropped and said once. A frame costs one check of two fields and one maximum, so no flood of
// peak frames can slow a kill or drop one. No frame is dropped unread: the guard sends a peak only
// once on each connection, so a dropped one could stay lost.
//
// An event is DATA OF THE SANDBOX. A process of the Sandbox can kill the guest agent, and a guest
// agent that the Sandbox controls can send any event, or none. So:
//   - the spawner's client checks each event against the definition, and a wrong one breaks the
//     channel, but for the two exceptions above (`spawner.ts`);
//   - the Harness writes the sizes itself (`formatBytes`): the text
//     that reaches an Agent is the Harness's words, never the Sandbox's;
//   - at most `RATE.kills` kills in each `RATE.windowMs` reach the board; the rest are dropped,
//     counted, and said once in each window. The pod's list keeps `KEPT_KILLS` kills, so a flood
//     could only push real kills out of it;
//   - nothing here keeps more than a few numbers, and nothing throws out of `receive`.
// The kills then go on the board (`KillBoard`): to the running `bash` calls, the streams, and the
// pod's list (`pod-kills.ts`).

import { logLine } from "@jr2/agent-protocol/log-line";
import { formatBytes, KillBoard, type AnnouncedKill } from "./kill-board.ts";
import type { GuestEvent } from "./spawner.ts";
import { KillCause as Cause, type MemoryKill } from "./guestpb/jr2/guest/v1/guest_pb.js";
import type { KillCause, KilledProcess } from "@jr2/agent-protocol/wire";

/** The oldest a kill may be when it arrives: a day. An older age is taken as a day. */
export const MAX_KILL_AGE_MS = 24 * 60 * 60 * 1000;
/** The most kills that reach the board in one window. The guard's own kills are rare: each ends
 * every process of the Agent, and a kernel kill joins a spike for a second. */
export const RATE = { kills: 10, windowMs: 60_000 } as const;

/** A kill of the guest agent, as the Harness keeps it: a guard's kill has a peak, and a kernel's a count. */
export type GuestKill = {
  limitBytes: number;
  peakBytes?: number;
  processes?: number;
  cause?: KillCause;
  ageMs: number;
  dropped: number;
  top?: KilledProcess[];
};

/** The causes that the Harness names. The other one is `KILL_CAUSE_UNKNOWN`: the guard could not tell. */
const CAUSES: Partial<Record<Cause, KillCause>> = { [Cause.LIMIT]: "limit", [Cause.SANDBOX]: "sandbox" };

/** The kill that a checked event names. With `topDropped` its `top` is not read. */
export function killOf(kill: MemoryKill, topDropped: boolean): GuestKill {
  const base = {
    limitBytes: Number(kill.limitBytes),
    ageMs: Math.min(Number(kill.ageMs), MAX_KILL_AGE_MS),
    dropped: kill.dropped,
  };
  if (kill.by.case === "guard") {
    const { peakBytes, top } = kill.by.value;
    const names = top.map(({ name, bytes }) => ({ name, bytes: Number(bytes) }));
    // No names: the guard could read none, and there is nothing to say of them.
    return { ...base, peakBytes: Number(peakBytes), ...(topDropped || names.length === 0 ? {} : { top: names }) };
  }
  if (kill.by.case !== "kernel") throw new Error("a memory kill of no known kind");
  // A kernel kill names no process: the guard did not act, and read none (ADR-0061).
  const { processes, cause } = kill.by.value;
  const named = CAUSES[cause];
  return { ...base, processes, ...(named === undefined ? {} : { cause: named }) };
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

  /** One event that the spawner's client read and checked. It is taken, or dropped by the rate. */
  receive(event: GuestEvent): void {
    if (event.kind === "memory-peak") {
      if (event.peak === undefined) return this.#wrongPeak();
      const { peakBytes, limitBytes } = event.peak;
      // A limit of 0: the guard could not read it.
      return this.#raisePeak(Number(peakBytes), limitBytes === 0n ? undefined : Number(limitBytes));
    }
    const kill = killOf(event.kill, event.topDropped);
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
      return;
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
    if (event.topDropped) {
      this.#log(
        logLine("harness", [
          ["action", "kill-wrong-top"],
          [
            "msg",
            "a memory kill of the guest agent named its processes with a wrong value: kept without them (ADR-0087)",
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
  }

  /** A MemoryPeak with a wrong value: dropped, and said once. Never a fault of the channel. */
  #wrongPeak(): void {
    if (this.#peakWrongSaid) return;
    this.#peakWrongSaid = true;
    this.#log(
      logLine("harness", [
        ["action", "peak-wrong"],
        ["msg", "the guest agent sent a memory peak with a wrong value: dropped (ADR-0087)"],
      ]),
    );
  }

  /** Keep a peak if it is the highest. The limit goes with the newest frame that gives one. */
  #raisePeak(peakBytes: number, limitBytes: number | undefined): void {
    const limit = limitBytes ?? this.#peak?.limitBytes;
    const highest = Math.max(peakBytes, this.#peak?.peakBytes ?? 0);
    this.#peak = { peakBytes: highest, ...(limit === undefined ? {} : { limitBytes: limit }) };
  }
}
