import { test } from "node:test";
import assert from "node:assert/strict";
import { budgetReport, THROWN_AWAY } from "./kind-budget.ts";

const t = (seconds: number) => ({ seconds, nanos: 0 });
/** The message file of a run that took `total` seconds, with scenarios one after another. */
function run(total: number, scenarios: Record<string, number>): string {
  const lines: unknown[] = [{ testRunStarted: { timestamp: t(0) } }];
  let clock = 0;
  for (const [name, seconds] of Object.entries(scenarios)) {
    lines.push(
      { pickle: { id: `p-${name}`, name } },
      { testCase: { id: `c-${name}`, pickleId: `p-${name}` } },
      { testCaseStarted: { id: `s-${name}`, testCaseId: `c-${name}`, timestamp: t(clock) } },
      { testCaseFinished: { testCaseStartedId: `s-${name}`, timestamp: t((clock += seconds)) } },
    );
  }
  lines.push({ testRunFinished: { timestamp: t(total) } });
  return lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
}

test("the time of the tier is the sum of its profiles, and the slowest scenarios come first", () => {
  assert.deepEqual(budgetReport([run(600, { quick: 20, slow: 90 }), run(120, { docker: 60 })], 20), [
    "time budget: 3 scenarios in 12.0 of 20 minutes",
    "    90 s  slow",
    "    60 s  docker",
    "    20 s  quick",
  ]);
});

test("a tier over its budget says by how much", () => {
  assert.match(budgetReport([run(1_290, { a: 1 })], 20)[0]!, /in 21\.5 of 20 minutes — OVER by 1\.5/);
});

test("a shared Instance that was thrown away is in the report, with its scenario and the reason", () => {
  const lines = run(60, { leaves: 30 }).trimEnd().split("\n");
  const body = `${THROWN_AWAY}: Service/follow is new`;
  lines.splice(-2, 0, JSON.stringify({ attachment: { testCaseStartedId: "s-leaves", body } }));
  assert.equal(
    budgetReport([lines.join("\n")])[1],
    '  the shared Instance is thrown away: Service/follow is new (after "leaves")',
  );
});

test("a run with no scenario has no report", () => {
  assert.deepEqual(budgetReport([run(3, {})]), []);
});
