// The speech bubble that marks an Agent: its state on the graph, its tab, its steps, and the count of
// conversations on the run bar. One path (canvas.ts), so the sign is the same in each place.

import { h, type JSX } from "preact";
import { AGENT_ICON } from "../canvas.ts";

export function AgentIcon(): JSX.Element {
  return h("svg", { class: "agent-icon", viewBox: "0 0 12 12", "aria-hidden": "true" }, h("path", { d: AGENT_ICON }));
}
