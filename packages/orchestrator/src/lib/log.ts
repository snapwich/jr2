// The Orchestrator's own log lines (ADR-0087): `jr2.orchestrator action=<word> [run=] <facts>
// [cut=] [msg=]`, each made by `logLine`. Three other lines of the Orchestrator are made elsewhere:
// the JSON announce line (server.ts, ADR-0030), the `jr2.routability` line (dial.ts) and the
// `jr2.incident` line (incidents.ts).

import { logLine, type LogPair } from "@jr2/agent-protocol/log-line";

/** The line `jr2.orchestrator action=<action>` with `pairs` after it. `action` is a fixed word of
 * the code that names what happened; `run` comes first in `pairs` when the line has it, and `msg`
 * last. */
export function orchestratorLine(action: string, ...pairs: LogPair[]): string {
  return logLine("orchestrator", [["action", action], ...pairs]);
}

/** The message of a thrown value, for `error=`. */
export function errorOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
