// What a command takes away when a signal stops it: Ctrl-C and a supervisor's SIGTERM.

import { constants as osConstants } from "node:os";

/** The signals that stop a command while a thing that it made lives. */
const STOPPING_SIGNALS = ["SIGINT", "SIGTERM"] as const;

/** Each removal that a live hook has, in the order that the hooks were made. */
const removals = new Set<() => Promise<void>>();
let handlers: ReadonlyArray<readonly [(typeof STOPPING_SIGNALS)[number], () => void]> = [];

function unlisten(): void {
  for (const [signal, handler] of handlers) process.removeListener(signal, handler);
  handlers = [];
}

/**
 * On each of `STOPPING_SIGNALS`, `remove` runs, with the removal of each other hook that is live, then this process exits
 * as that signal would have ended it (128 + its number). A second signal while they run takes its default action. Returns
 * the unhook.
 */
export function removeOnSignals(remove: () => Promise<void>): () => void {
  removals.add(remove);
  if (handlers.length === 0) {
    handlers = STOPPING_SIGNALS.map((signal) => {
      const handler = () => {
        unlisten();
        void Promise.allSettled([...removals].map((r) => r())).finally(() =>
          process.exit(128 + osConstants.signals[signal]),
        );
      };
      process.on(signal, handler);
      return [signal, handler] as const;
    });
  }
  return () => {
    removals.delete(remove);
    if (removals.size === 0) unlisten();
  };
}
