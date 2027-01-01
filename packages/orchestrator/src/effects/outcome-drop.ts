// The drop of an outcome (ADR-0068): the Effector holds each outcome until the Orchestrator says that it needs it no more, and
// all of them have one bound of its memory. A call of a Query has no row, so its outcome goes as soon as the Orchestrator has
// it. The outcome of a state goes when its row is on the disk, and never before: an Orchestrator that starts again without the
// row asks for the outcome.

import type { EffectorPort } from "./effector-wire.ts";

/** The first and the longest wait before a drop is asked for again. */
const DROP_AGAIN_MS = 1_000;
const DROP_AGAIN_MOST_MS = 30_000;
/** For how long. The Effector drops by itself each outcome that is 10 minutes old (ADR-0068). */
const DROP_FOR_MS = 600_000;

/** Have the Effector drop the outcome of an Effect, now or when the Effect settled. Nobody waits for it, and it never rejects.
 * `wanted`: the outcome that the Effector has next is wanted again. */
export async function dropOutcome(port: EffectorPort, id: string, wanted: () => boolean = () => false): Promise<void> {
  const until = performance.now() + DROP_FOR_MS;
  for (let wait = DROP_AGAIN_MS; !wanted(); wait = Math.min(wait * 2, DROP_AGAIN_MOST_MS)) {
    const done = await port.drop(id, AbortSignal.timeout(DROP_AGAIN_MOST_MS)).catch(() => false);
    if (done || performance.now() + wait > until) return;
    // It holds no process open.
    await new Promise((resolve) => void setTimeout(resolve, wait).unref());
  }
}

/** Have the Effector drop the outcome of a state. `saved` is what `recordEffect` gave for the row: true when it is on the
 * disk. When nobody knows that, the outcome stays, and the Effector drops it by itself. */
export function dropWhenSaved(port: EffectorPort, id: string, saved: Promise<boolean> | void): void {
  void saved?.then(
    (onDisk) => (onDisk ? dropOutcome(port, id) : undefined),
    () => {},
  );
}
