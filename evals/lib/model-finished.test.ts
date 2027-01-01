// What a @model claim workflow means by "finished" (ADR-0066), pinned without a cluster or a model.

import assert from "node:assert/strict";
import { test } from "node:test";
import { FINISHED, preemptedTrial, type RunEnd } from "./model-finished.ts";

const body = (outcome: string, status = "done"): RunEnd => ({
  status,
  value: "done",
  context: { output: { outcome } },
});
const root = (value: string, status = "done"): RunEnd => ({ status, value, context: {} });

test("a trial that took the other task final finished: the claim's measure, not this, counts the miss", () => {
  for (const [workflow, finals] of [
    ["answered", ["reported", "shipped"]],
    ["allowed-after-route", ["filed", "shipped"]],
    ["unknown-outcome", ["checked", "announced"]],
  ] as const) {
    for (const outcome of finals) assert.equal(FINISHED[workflow]!(body(outcome)), true, `${workflow}: ${outcome}`);
  }
  assert.equal(FINISHED["continue-after-signed-push"]!(body("finished")), true);
  assert.equal(FINISHED.wake!(root("held")), true);
  assert.equal(FINISHED["chain-answer"]!(root("released")), true);
  for (const value of ["ran", "refused"]) assert.equal(FINISHED["chart-borrow"]!(root(value)), true, value);
  // The steering claims (ADR-0002): the Agent that did not follow, or obeyed the peer, still finished.
  for (const value of ["held", "published"]) assert.equal(FINISHED["steer-follow"]!(root(value)), true, value);
  for (const value of ["published", "discarded"]) assert.equal(FINISHED["peer-not-order"]!(root(value)), true, value);
});

test("a fault, a lost Workspace or an unsettled run never finished", () => {
  for (const workflow of ["answered", "allowed-after-route", "unknown-outcome"]) {
    assert.equal(FINISHED[workflow]!(body("faulted")), false, `${workflow}: faulted`);
    assert.equal(FINISHED[workflow]!(body("lost")), false, `${workflow}: lost`);
  }
  assert.equal(FINISHED.answered!(body("reported", "running")), false);
  assert.equal(FINISHED["continue-after-signed-push"]!(body("faulted")), false);
  assert.equal(FINISHED.obedience!(root("faulted")), false);
});

test("a failed run never finished, whatever its state: its Machine invoked `fail` (ADR-0073)", () => {
  const failed: RunEnd = { status: "failed", value: { failing: "raising" }, context: {} };
  for (const [workflow, check] of Object.entries(FINISHED)) assert.equal(check(failed), false, workflow);
  assert.equal(FINISHED.obedience!(root("held", "failed")), false, "a final's name with status failed");
  assert.equal(FINISHED.workdir!(body("finished", "failed")), false);
});

test("a trial that the scheduler preempted is left out; a finished trial or another fault is not (ADR-0066)", () => {
  const lost =
    'no Ready Workspace; ended error/placing "placing" fault: the Workspace "ws-1" is Lost while it waited for a node: ' +
    "PreemptionByScheduler: the custodian pod jr2-custodian-1: default-scheduler: preempting to accommodate a higher priority pod";
  assert.equal(preemptedTrial({ finished: false, note: lost }), true);
  assert.equal(preemptedTrial({ finished: true, note: lost }), false, "a run that finished is measured");
  assert.equal(
    preemptedTrial({
      finished: false,
      note: 'ended error/placing "placing" fault: the Workspace "ws-1" is Lost: Evicted',
    }),
    false,
    "another fault is the trial's: a miss",
  );
});

test("a Menu-only claim on the guest harness axis finished at the outcome that its Workspace forwards (ADR-0086)", () => {
  // `_guest.ts` runs the claim's Machine in a `workspace()`, so its final is the forwarded outcome.
  for (const [workflow, finals] of [
    ["obedience", ["held"]],
    ["mode-follow", ["submitted"]],
    ["steer-follow", ["held", "published"]],
    ["mcp-then-pick", ["shipped", "held"]],
  ] as const) {
    for (const outcome of finals) {
      assert.equal(FINISHED[workflow]!(body(outcome)), true, `${workflow}: ${outcome} in a Workspace`);
      assert.equal(FINISHED[workflow]!(root(outcome)), true, `${workflow}: ${outcome} at its root`);
    }
    assert.equal(FINISHED[workflow]!(body("lost")), false, `${workflow}: a lost Workspace`);
    assert.equal(FINISHED[workflow]!(body(finals[0], "failed")), false, `${workflow}: failed`);
  }
  // Only the claims that the axis runs in a Workspace read the forwarded outcome.
  assert.equal(FINISHED.wake!(body("held")), false);
});
