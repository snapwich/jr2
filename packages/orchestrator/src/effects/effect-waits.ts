// The wait of an Effect before it runs (ADR-0064, ADR-0068): for room in the Harness or in the Effector, or for its Command
// pod. `jr2 status` shows it with its reason, as it shows the wait of a Workspace. The wait of a Script and of a Query is the
// runner's to tell (function-run.ts).

import type { AnyActorRef } from "xstate";
import { actorPath, type RunBinding } from "../turns/registration.ts";

/** Hear why something waits, again and again while it does, and `undefined` when it waits no more. */
export type Waits = (reason: string | undefined) => void;

/** For how long something waits before it is told. Most waits are some milliseconds. */
export const TELL_WAIT_MS = 1_000;

/** The Machine that invokes this actor, as `RunWaiting.child` names one. */
export const childOf = (self: AnyActorRef): string =>
  self._parent === undefined ? "" : actorPath(self._parent).join("/");

/** The Machine that invokes this actor, as a line of the feed names it: nothing for the root of the run. */
export const machineOf = (self: AnyActorRef): { child?: string } => {
  const child = childOf(self);
  return child === "" ? {} : { child };
};

/** Tell the waits of one Effect to the status of its run. */
export function effectWaits(
  binding: Pick<RunBinding, "effectWaits"> | undefined,
  { self, id, slot }: { self: AnyActorRef; id: string; slot: string },
  tellMs: number = TELL_WAIT_MS,
): Waits {
  let since: number | undefined;
  let told: string | undefined;
  let last: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tell = (): void => {
    timer = undefined;
    if (since === undefined || last === undefined || last === told) return;
    told = last;
    binding?.effectWaits?.(id, { child: childOf(self), slot, message: last, since: new Date(since).toISOString() });
  };
  return (reason) => {
    last = reason;
    if (reason === undefined) {
      clearTimeout(timer);
      timer = since = undefined;
      if (told !== undefined) binding?.effectWaits?.(id, undefined);
      told = undefined;
      return;
    }
    since ??= Date.now();
    if (told !== undefined) tell();
    else timer ??= setTimeout(tell, tellMs);
  };
}
