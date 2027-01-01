// `passed`, `returnedOf` and `faultOf` over the output of each kind of Effect (the table of ADR-0067).

import { test } from "node:test";
import assert from "node:assert/strict";
import { faultOf, passed, returnedOf } from "../../src/effects/outcome.ts";

const answer = { headers: {}, contentType: "application/json", size: 2 };
const commit = "a".repeat(40);

test("passed is true for each output of the table, and faultOf is undefined exactly there", () => {
  for (const output of [
    { outcome: "exited", ok: true, code: 0, stderr: "" },
    { outcome: "exited", ok: true, code: 0, stdout: "", stderr: "a warning" },
    { outcome: "response", status: 200, ...answer },
    { outcome: "response", status: 299, ...answer },
    { outcome: "returned", isError: false, text: "" },
    { outcome: "returned", text: "" },
    { outcome: "returned", value: null },
    { outcome: "returned", value: { outcome: "threw", isError: true } },
    { outcome: "pushed", published: commit, source: commit },
    { outcome: "pushed", published: commit, source: commit, unchanged: true },
    { outcome: "started", run: "r-1" },
    { outcome: "settled", run: "r-1", status: "done", output: { reason: "of the callee" } },
    { outcome: "ready", path: "/work/app/fix", branch: "fix", head: commit },
  ]) {
    assert.equal(passed(output), true, JSON.stringify(output));
    assert.equal(faultOf(output), undefined, JSON.stringify(output));
  }
});

test("each other output has a fault in words", () => {
  const faults: Array<[{ outcome: string } & Record<string, unknown>, string]> = [
    [{ outcome: "exited", code: 1, stderr: "1 failed\n" }, "exit code 1: 1 failed"],
    [{ outcome: "exited", ok: false, code: 2, stdout: "x", stderr: "" }, "exit code 2"],
    [{ outcome: "exited", signal: "SIGTERM", stderr: "" }, "ended by SIGTERM"],
    [{ outcome: "timeout", stderr: "" }, "it ran past its timeout"],
    [{ outcome: "killed", signal: "SIGKILL", stderr: "out" }, "killed by SIGKILL: out"],
    [{ outcome: "response", status: 199, ...answer }, "status 199"],
    [{ outcome: "response", status: 304, ...answer, body: "" }, "status 304"],
    [{ outcome: "response", status: 404, ...answer, body: "no such issue" }, "status 404: no such issue"],
    [{ outcome: "invalid", status: 201, ...answer, reason: "the body is not JSON" }, "the body is not JSON"],
    [{ outcome: "returned", isError: true, text: "no channel" }, "the tool gave an error: no channel"],
    [{ outcome: "input-required", reason: "it asked" }, "it asked"],
    [{ outcome: "unreachable", reason: "no route" }, "no route"],
    [{ outcome: "refused", reason: "not a segment" }, "not a segment"],
    [{ outcome: "unknown", reason: "lost" }, "lost"],
    [{ outcome: "threw", message: "3 of 14 suites failed" }, "3 of 14 suites failed"],
    [{ outcome: "threw", message: "" }, "the function threw an error with no message"],
    [{ outcome: "invalid", message: "verdict: Invalid option" }, "verdict: Invalid option"],
    [{ outcome: "timeout" }, "it ran past its timeout"],
    [{ outcome: "rejected", stage: "push", reason: "non-fast-forward" }, "non-fast-forward"],
    [{ outcome: "diverged", reason: "no pair", published: commit, source: commit }, "no pair"],
    [{ outcome: "refused", status: 400, report: ["input.a: required"] }, "refused with status 400: input.a: required"],
    [{ outcome: "settled", run: "r-1", status: "live" }, "the run r-1 did not end before the timeout"],
    [{ outcome: "settled", run: "r-1", status: "failed", output: { reason: "red" } }, "the run r-1 ended failed: red"],
    [{ outcome: "settled", run: "r-1", status: "lost" }, "the run r-1 ended lost"],
    [{ outcome: "(a later outcome)" }, "the outcome is (a later outcome)"],
  ];
  for (const [output, fault] of faults) {
    assert.equal(passed(output), false, JSON.stringify(output));
    assert.equal(faultOf(output), fault);
    assert.equal(returnedOf(output), undefined);
  }
  const long = faultOf({ outcome: "exited", code: 1, stderr: `${"x".repeat(5000)}the end` } as { outcome: string })!;
  assert.ok(long.length < 1100 && long.endsWith("the end"), "the end of what a program wrote, bounded");
  const reason = faultOf({ outcome: "refused", reason: `the file ${"x".repeat(5000)}` } as { outcome: string })!;
  const threw = faultOf({ outcome: "threw", message: "x".repeat(5000) } as { outcome: string })!;
  assert.equal(threw, `${"x".repeat(1000)}…`);
  assert.ok(reason.length < 1100 && reason.startsWith("the file x") && reason.endsWith("x…"), "a reason, bounded too");
});

test("returnedOf gives the value, also a false one, and undefined with no schema", () => {
  assert.equal(returnedOf({ outcome: "returned", value: false }), false);
  assert.deepEqual(returnedOf({ outcome: "response", status: 200, ...answer, value: { n: 1 } }), { n: 1 });
  assert.equal(returnedOf({ outcome: "response", status: 200, ...answer, body: "{}" }), undefined);
});
