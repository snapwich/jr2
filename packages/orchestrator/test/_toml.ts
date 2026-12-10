// A Chart that a test writes as an object, as the TOML text that each door takes (ADR-0070). The
// tests of the text itself (a parse error, a date, `inf`, the size before the parse, comments and
// layout) write their TOML by hand.

import { stringify } from "smol-toml";

/** The TOML text of a Chart that a test writes as an object. A string stays as it is. */
export function toml(chart: unknown): string {
  return typeof chart === "string" ? chart : stringify(chart);
}
