// The room of the Orchestrator for the large answers of its Effectors (ADR-0068). An Effector holds each outcome until it is
// dropped, and many outcomes can be ready at one time: 30 answers of 16 MiB, read together, do not fit the memory of the
// Orchestrator (ADR-0060), and after a restart it would read them all again. So a few large answers are read at one time,
// and each other one waits at the Effector, which holds it already. A small answer never waits.

import { setImmediate as nextTurn } from "node:timers";

/** An answer up to this size is read with no wait. */
export const SMALL_ANSWER_BYTES = 256 << 10;

/** How many answers above {@link SMALL_ANSWER_BYTES} the Orchestrator reads at one time. */
export const LARGE_ANSWERS_AT_ONCE = 4;

/** Places for large answers, given in the order of the asks. `take` gives the function that frees the place. It rejects when
 * `signal` aborts first. */
export type AnswerRoom = { take(signal?: AbortSignal): Promise<() => void> };

export function answerRoom(places: number = LARGE_ANSWERS_AT_ONCE): AnswerRoom {
  let free = places;
  const waiting = new Set<() => void>();
  const place = (): (() => void) => {
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const [next] = waiting;
      if (next === undefined) free++;
      else next();
    };
  };
  return {
    async take(signal) {
      signal?.throwIfAborted();
      if (free > 0) {
        free--;
        return place();
      }
      return new Promise((resolve, reject) => {
        const settle = (then: () => void) => (): void => {
          waiting.delete(given);
          signal?.removeEventListener("abort", gone);
          then();
        };
        const given = settle(() => resolve(place()));
        const gone = settle(() => reject(signal!.reason as Error));
        waiting.add(given);
        signal?.addEventListener("abort", gone, { once: true });
      });
    },
  };
}

/** The room of this process: its memory is one, whatever Instance Effector or Workspace gives the answer. */
const ofProcess = answerRoom();

/**
 * The bytes of an Effector's answer, read to at most `max`. Undefined: the answer is longer, and it was not read to its end.
 * A large one keeps its place until the next turn of the event loop after it is given: before that, its reader has made
 * the outcome of it, and a state has saved its row and sent it to the Machine.
 */
export async function readAnswer(
  body: ReadableStream<Uint8Array> | null,
  max: number,
  { room = ofProcess, signal }: { room?: AnswerRoom; signal?: AbortSignal } = {},
): Promise<Uint8Array | undefined> {
  const parts: Uint8Array[] = [];
  let size = 0;
  let release: (() => void) | undefined;
  try {
    // A `return` or a throw cancels the stream.
    for await (const part of body ?? []) {
      size += part.length;
      if (size > max) return undefined;
      parts.push(part);
      if (size > SMALL_ANSWER_BYTES) release ??= await room.take(signal);
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts, size);
  } finally {
    if (release !== undefined) nextTurn(release);
  }
}
