// A Chart that a test writes as an object, as the TOML text that each door takes (ADR-0070). The
// tests of the text itself (a parse error, a date, `inf`, the size before the parse, comments and
// layout) write their TOML by hand.

import { stringify } from "smol-toml";

/** A Chart that a test needs to go on with no end, with an end that its run never gets to: each state
 * at its root has an edge to `over` on `workspace.lost`, which no test sends. The door refuses a
 * Chart that can never end. */
export function endable<C extends { states: Record<string, object> }>(chart: C): C {
  const states = Object.entries(chart.states).map(([name, s]) => {
    return [name, { ...s, on: { ...(s as { on?: object }).on, "workspace.lost": "over" } }] as const;
  });
  return { ...chart, states: { ...Object.fromEntries(states), over: { type: "final" } } };
}

/** The TOML text of a Chart that a test writes as an object. A string stays as it is. */
export function toml(chart: unknown): string {
  return typeof chart === "string" ? chart : stringify(chart);
}
