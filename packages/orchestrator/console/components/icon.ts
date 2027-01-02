// The signs of the page: the speech bubble marks an Agent, and the gear a Script or another Effect, on the
// graph, in the tabs and in the lists of steps. Each is one path (canvas.ts), so the sign is the same in
// each place and in each browser.

import { h, type JSX } from "preact";
import { AGENT_ICON, GEAR_ICON } from "../canvas.ts";

const icon = (cls: string, d: string): JSX.Element =>
  h("svg", { class: cls, viewBox: "0 0 12 12", "aria-hidden": "true" }, h("path", { d }));

export const AgentIcon = (): JSX.Element => icon("agent-icon", AGENT_ICON);
export const GearIcon = (): JSX.Element => icon("gear-icon", GEAR_ICON);
