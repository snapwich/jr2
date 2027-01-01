// What a program of a Command pod writes, on the run's feed while it runs (ADR-0067, ADR-0068): a `command` that runs
// there, but not one with `tail: 0`, and each program of a pinned Script. The Effector owns the stream and scrubs it
// (packages/custodian, internal/wire/stream.go), and this side reads it and puts it on the feed, as `followCall` of
// exec-drive.ts does for a program in the Sandbox.
//
// The stream is for the feed and for nothing else. The outcome of the program is read apart from it, so a stream that
// fails, that is slow or that lost bytes changes no outcome.

import { setTimeout as sleep } from "node:timers/promises";
import { errorOf, orchestratorLine } from "../lib/log.ts";
import type { EffectMarker } from "./effect.ts";
import { EffectorForged, EffectorMalformed, EffectorRefused, type StreamPart } from "./effector-wire.ts";

/** The times of a follower. A seam for the tests. */
export const STREAM_TIMING = {
  /** The first wait after an ask that failed. It doubles, up to `againMostMs`. */
  againMs: 250,
  againMostMs: 10_000,
  /** How long the outcome of a program waits for the rest of its stream. */
  restWithinMs: 2_000,
};

/** The follower of one program's stream. */
export type StreamFollower = {
  /** The program ended: wait for the rest of its stream, for a short time, and stop. It never rejects. */
  rest(): Promise<void>;
  /** Stop now: no line comes after it. */
  stop(): void;
};

/**
 * Follow a stream to its end. `read` asks for the text at a position, or at the position that the Effector knows for
 * `undefined`, and gives `undefined` when the Effector does not hold the stream. The first ask has no position, so an
 * Orchestrator that started again goes on where the last one was. Each next ask goes out as soon as the feed has the
 * text, because it is what tells the Effector so: the Effector waits for more text, and this side does not. `about` names
 * the program in a line of the log.
 */
export function followStream(
  read: (offset: number | undefined, signal: AbortSignal) => Promise<StreamPart | undefined>,
  mark: (marker: Pick<EffectMarker, "stage" | "text" | "dropped">) => void,
  signal: AbortSignal,
  about: ReadonlyArray<readonly [string, string | undefined]>,
): StreamFollower {
  const own = new AbortController();
  const all = AbortSignal.any([signal, own.signal]);
  let failing = false;
  /** The program ended, so an ask that fails is the last one. */
  let ended = false;

  const follow = async (): Promise<void> => {
    let offset: number | undefined;
    for (let again = STREAM_TIMING.againMs; !all.aborted; ) {
      let part: StreamPart | undefined;
      try {
        part = await read(offset, all);
      } catch (err) {
        if (all.aborted) return;
        if (err instanceof EffectorForged || err instanceof EffectorMalformed || err instanceof EffectorRefused)
          throw err;
        // The outcome does not wait for an Effector that does not answer.
        if (ended) return;
        failing = true;
        await sleep(again / 2 + Math.random() * (again / 2), undefined, { signal: all }).catch(() => {});
        again = Math.min(again * 2, STREAM_TIMING.againMostMs);
        continue;
      }
      if (all.aborted || part === undefined) return;
      failing = false;
      again = STREAM_TIMING.againMs;
      offset = part.next;
      const { text, dropped } = part;
      if (text !== "" || dropped > 0) mark({ stage: "output", text, ...(dropped > 0 ? { dropped } : {}) });
      if (part.ended) return;
    }
  };
  // Also what the feed throws ends the stream only.
  const followed = follow().catch((err: unknown) => {
    console.warn(orchestratorLine("effect-stream-ended", ...about, ["error", errorOf(err)]));
  });

  return {
    async rest() {
      ended = true;
      if (failing) own.abort();
      const timer = setTimeout(() => own.abort(), STREAM_TIMING.restWithinMs);
      await followed;
      clearTimeout(timer);
    },
    stop: () => own.abort(),
  };
}
