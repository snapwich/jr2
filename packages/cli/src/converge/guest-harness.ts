// The notice of a guest harness (ADR-0086, ADR-0076): at each converge, `jr2 up` names each Agent with
// a guest harness, then states the one exception to the rule that only the Harness acts as an Agent.
// A guest harness runs in the Agent's Sandbox, beside Workspace code at the same uid. So while one
// of its Turns is open, Workspace code there can write on the guest harness's stream, and spend the
// model key through the Turn's token (ADR-0059). The notice does not refuse.

import type { CheckedGuest } from "./instance-check.ts";
import { onMachine } from "./instance-check.ts";

/** One line for each Agent with a guest harness, in walk order, then the statement of the exception;
 * nothing when no Agent has one. */
export function guestHarnessNotice(guests: readonly CheckedGuest[]): string[] {
  if (guests.length === 0) return [];
  const lines = guests.map(
    (g) =>
      `guest harness: workflow "${g.workflow}"${onMachine(g.path)}: Agent "${g.slot}" runs its Turns in ` +
      `${g.guestHarness.name}, in its Sandbox, on ${g.model} (ADR-0086)`,
  );
  lines.push(
    "warning: guest harness: while a Turn of an Agent above is open, Workspace code in its Sandbox can act as that " +
      "Agent: it can write on the guest harness's stream, and so deliver a pick of the Turn's Allowed picks, and it " +
      "can spend the model key through the Turn's token. Give no guest harness to an Agent whose pick must be its " +
      "own, a reviewer above all (ADR-0076)",
  );
  return lines;
}
