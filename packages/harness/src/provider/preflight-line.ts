// The provider preflight's result lines (ADR-0019): what `provider-preflight.ts` writes, one per model, and
// what `jr2 up` reads off the check container's log. Each line is in the log form (ADR-0087,
// `log-line.ts`), so a reason, a name or a list of a provider or a server cannot add a pair or a
// line. The only import is `log-line.ts`, so the CLI's test can load this file and hold its own parser
// to the same lines.
//
//   jr2.preflight model=<specifier> result=start
//   jr2.preflight model=<specifier> result=ok
//   jr2.preflight model=<specifier> result=<fault|busy|warn> reason=<reason on one line>
//
// The check of a model at a thinking level that an Agent's definition has (`--level`) has the same
// lines, with `thinking=<level>` after `model=`. They come after the model's own lines. A model whose own
// check is a fault has no such line: its levels are not checked.
//
// A `start` line comes before each model's check, so a reader of a pod that was stopped knows
// which model the check was on, and which it never reached. A reason is written in parts
// (`logParts`: `reason=`, then `reason2=` and on when it is longer than the bound of one value), so
// the person who reads it in `jr2 up`'s fault reads all of it.

import { logLine, logParts } from "@jr2/agent-protocol/log-line";

/** How one model answered the check (`checkModel`): `ok` — it called the tool; `fault` — the
 * converge fails; `busy` — the provider refused the load after the retries, and so answered with
 * the key (ADR-0064); `warn` — it answered but did not call a tool it was not forced to call. */
export type PreflightVerdict = { kind: "ok" } | { kind: "fault" | "busy" | "warn"; reason: string };

const FAMILY = "preflight";

/** A reason on one line: `jr2 up` puts it in its own words for a person. */
const oneLine = (reason: string) => reason.replace(/\s+/g, " ").trim();

/** The argv word that comes before the thinking levels to check, each one `<level>:<specifier>`: no
 * model specifier is this. */
export const PREFLIGHT_LEVEL_ARG = "--level";

/** One result line: of the model's own check, or of its check at the thinking level `level`. */
export function preflightLine(specifier: string, verdict: PreflightVerdict, level?: string): string {
  return logLine(FAMILY, [
    ["model", specifier],
    ["thinking", level],
    ["result", verdict.kind],
    ...logParts("reason", verdict.kind === "ok" ? undefined : oneLine(verdict.reason)),
  ]);
}

/** The line before a model's check, or before its check at the thinking level `level`. */
export function preflightStart(specifier: string, level?: string): string {
  return logLine(FAMILY, [
    ["model", specifier],
    ["thinking", level],
    ["result", "start"],
  ]);
}

/** Each model's whole budget in the check, and that of each level of it, in seconds: up to two
 * calls, each up to 120 s to its first event and 60 s of the gaps that follow. `provider-preflight.ts` stops a model at it, and
 * `jr2 up` gives the pod as long for each model; the CLI's test holds its own number to this one. */
export const PREFLIGHT_MODEL_BUDGET_SECONDS = 360;

// The MCP check's lines (ADR-0079), after the models' lines, one server at a time:
//
//   jr2.preflight mcp=<server> result=start
//   jr2.preflight mcp=<server> result=listed tools=<n> tool1=<name> … tool<n>=<name>
//   jr2.preflight mcp=<server> result=<refused|warn|fault> reason=<reason on one line>
//
// The tool names are sorted, each one its own pair, so that no list is cut at the bound of one
// value. A name longer than the bound is cut, and `cut=` names its key: no Agent can allowlist such
// a name (an MCP tool name is at most 128 characters), so `jr2 up` reads it as a listed name that
// no allowlist matches. `refused` is the server's 401 or 403 (the reason is the status); `warn` is a server that
// did not answer as MCP; `fault` is a check this Harness cannot make. `jr2 up` compares each list
// with the allowlists: the pod does not know which Agent lists which tool.

/** How one server answered the MCP check. */
export type McpPreflightVerdict =
  | { kind: "listed"; tools: string[] }
  | { kind: "refused" | "warn" | "fault"; reason: string };

/** One MCP result line. */
export function mcpPreflightLine(server: string, verdict: McpPreflightVerdict): string {
  if (verdict.kind === "listed") {
    return logLine(FAMILY, [
      ["mcp", server],
      ["result", "listed"],
      ["tools", verdict.tools.length],
      ...verdict.tools.map((tool, i) => [`tool${i + 1}`, tool] as const),
    ]);
  }
  return logLine(FAMILY, [["mcp", server], ["result", verdict.kind], ...logParts("reason", oneLine(verdict.reason))]);
}

/** The line before a server's check. */
export function mcpPreflightStart(server: string): string {
  return logLine(FAMILY, [
    ["mcp", server],
    ["result", "start"],
  ]);
}

/** Each MCP server's whole budget in the check, in seconds: every request of its listing. The check
 * stops a server at it, and `jr2 up` gives the pod as long for each server; the CLI's test holds
 * its own number (`CHECK_MCP_SECONDS`) to this one. */
export const PREFLIGHT_MCP_BUDGET_SECONDS = 60;

/** The argv word that comes before the MCP servers to check: no model specifier is this. */
export const PREFLIGHT_MCP_ARG = "--mcp";

// The guest harness check's lines (ADR-0019, ADR-0086), before the models' lines, one for each
// guest harness that `jr2 up` gives after `--guest`:
//
//   jr2.preflight guest=<n> result=models models=<k> model1=<model> … model<k>=<model>
//   jr2.preflight guest=<n> result=fault reason=<reason on one line>
//
// `<n>` is the place of the guest harness's argv word after `--guest`, from 1. The word itself, a
// `{"model":…,"extraModels":…}` of JSON, has no bound, and a value of the form has one: `jr2 up`
// knows the word of each place. The models are those of `guestModelsFor`, main first, each `<provider>/<modelId>` once: the
// pod then checks each one that the argv did not name, with the model lines above. `fault` is the
// refusal of `guestModelsFor`, or a model that resolves to nothing: the converge fails.

/** The argv word that comes before the guest harnesses to resolve: no model specifier is this. */
export const PREFLIGHT_GUEST_ARG = "--guest";

/** What the check made of one guest harness. */
export type GuestPreflightVerdict = { kind: "models"; models: string[] } | { kind: "fault"; reason: string };

/** One guest harness result line. */
export function guestPreflightLine(place: number, verdict: GuestPreflightVerdict): string {
  if (verdict.kind === "models") {
    return logLine(FAMILY, [
      ["guest", place],
      ["result", "models"],
      ["models", verdict.models.length],
      ...verdict.models.map((model, i) => [`model${i + 1}`, model] as const),
    ]);
  }
  return logLine(FAMILY, [["guest", place], ["result", "fault"], ...logParts("reason", oneLine(verdict.reason))]);
}
