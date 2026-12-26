// The time budget of the @kind tier (ADR-0010): `just e2e-kind` prints how long the whole tier took
// against it, the shared Instances that were thrown away (`shared-kind.ts`: each one costs the wait for its
// rest and a converge, about 2 minutes of a worker), and the slowest scenarios. It is a warning and never a failure, because a loaded host
// makes a run slow too. e2e/AGENTS.md says what a change to the tier does when the tier is over.
//
//   node lib/kind-budget.ts <message file>...   (cucumber's `message` format, one file per profile)

import { existsSync, readFileSync } from "node:fs";

export const KIND_BUDGET_MINUTES = 20;
const SLOWEST = 8;
/** What the world logs in the message file when it throws a shared Instance away, before the reason. */
export const THROWN_AWAY = "the shared Instance is thrown away";

type Time = { seconds: number; nanos: number };
type Message = {
  pickle?: { id: string; name: string };
  testCase?: { id: string; pickleId: string };
  testCaseStarted?: { id: string; testCaseId: string; timestamp: Time };
  testCaseFinished?: { testCaseStartedId: string; timestamp: Time };
  attachment?: { testCaseStartedId?: string; body: string };
  testRunStarted?: { timestamp: Time };
  testRunFinished?: { timestamp: Time };
};

const at = (t: Time): number => t.seconds + t.nanos / 1e9;

/** The lines of the report on the runs, each given as the text of its message file. */
export function budgetReport(runs: readonly string[], minutes = KIND_BUDGET_MINUTES): string[] {
  let seconds = 0;
  const scenarios: Array<{ name: string; seconds: number }> = [];
  const thrown: string[] = [];
  for (const run of runs) {
    const pickles = new Map<string, string>();
    const cases = new Map<string, string>();
    const started = new Map<string, { name: string; at: number }>();
    let begin: number | undefined;
    for (const line of run.split("\n")) {
      if (line === "") continue;
      const m = JSON.parse(line) as Message;
      if (m.pickle) pickles.set(m.pickle.id, m.pickle.name);
      if (m.testCase) cases.set(m.testCase.id, pickles.get(m.testCase.pickleId) ?? "?");
      if (m.testRunStarted) begin = at(m.testRunStarted.timestamp);
      if (m.testRunFinished && begin !== undefined) seconds += at(m.testRunFinished.timestamp) - begin;
      const s = m.testCaseStarted;
      if (s) started.set(s.id, { name: cases.get(s.testCaseId) ?? "?", at: at(s.timestamp) });
      const a = m.attachment;
      if (a?.body.startsWith(THROWN_AWAY)) {
        const name = started.get(a.testCaseStartedId ?? "")?.name ?? "?";
        thrown.push(`  ${a.body} (after "${name}")`);
      }
      const f = m.testCaseFinished;
      const start = f && started.get(f.testCaseStartedId);
      if (start) scenarios.push({ name: start.name, seconds: at(f.timestamp) - start.at });
    }
  }
  if (scenarios.length === 0) return [];
  const took = (seconds / 60).toFixed(1);
  const over = seconds > minutes * 60;
  return [
    `time budget: ${scenarios.length} scenarios in ${took} of ${minutes} minutes` +
      (over ? ` — OVER by ${((seconds - minutes * 60) / 60).toFixed(1)}: win it back (e2e/AGENTS.md)` : ""),
    ...thrown,
    ...scenarios
      .sort((a, b) => b.seconds - a.seconds)
      .slice(0, SLOWEST)
      .map((s) => `  ${s.seconds.toFixed(0).padStart(4)} s  ${s.name}`),
  ];
}

if (import.meta.main) {
  const files = process.argv.slice(2).filter((f) => existsSync(f));
  for (const line of budgetReport(files.map((f) => readFileSync(f, "utf8")))) console.log(line);
}
