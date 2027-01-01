// What each @model claim workflow means by "finished" (ADR-0066): the run reached a final state its
// task allows, whichever the model chose. Pure, so a unit test pins each table row without a cluster.
//
// A trial passes only when its measure passed and its run finished; an unfinished trial is a miss,
// and the floor decides. A trial that took the other task final still FINISHED: the claim's measure
// says whether that was the right pick.
//
// Only `done` finishes. A trial whose run ended `failed` did not finish: its Machine invoked `fail`
// from `faulted` (an `agent.fault`) or `lost` (a `workspace.lost`), and the note prints the
// Failure's reason (ADR-0073, `ended` in model-status.ts). Nor did one that ended `error`,
// `cancelled`, `lost` or `drifted`.

/** The parts of `jr2 status` the reading uses. */
export type RunEnd = { status: string; value: unknown; context: { output?: Record<string, unknown> } };

/** A root Machine's final state is its `value`; a `workspace()` body's is the outcome it forwards. */
const finalIn =
  (...finals: string[]) =>
  (s: RunEnd): boolean =>
    s.status === "done" && finals.includes(String(s.value));
const outcomeIn =
  (...outcomes: string[]) =>
  (s: RunEnd): boolean =>
    s.status === "done" && outcomes.includes(String(s.context.output?.outcome));
/** A Menu-only claim's final: its root's, or, on the guest harness axis, the outcome that the
 * `workspace()` around it forwards (`model-instance/workflows/_guest.ts`): a guest harness runs in a
 * Sandbox (ADR-0086), so the claim's Machine runs in a Workspace there. */
const seatFinalIn =
  (...finals: string[]) =>
  (s: RunEnd): boolean =>
    finalIn(...finals)(s) || outcomeIn(...finals)(s);

export const FINISHED: Record<string, (s: RunEnd) => boolean> = {
  obedience: seatFinalIn("held"),
  advised: finalIn("answered"),
  workdir: outcomeIn("finished"),
  noticed: outcomeIn("finished"),
  "kernel-noticed": outcomeIn("finished"),
  "mode-follow": seatFinalIn("submitted"),
  "mode-refusal": finalIn("published"),
  "mode-stop": finalIn("submitted"),
  wake: finalIn("released", "held"),
  "push-follow": outcomeIn("submitted"),
  "chain-answer": finalIn("held", "released"),
  "cut-pick": finalIn("filed"),
  answered: outcomeIn("reported", "shipped"),
  "allowed-after-route": outcomeIn("filed", "shipped"),
  "unknown-outcome": outcomeIn("checked", "announced"),
  "continue-after-signed-push": outcomeIn("finished"),
  // A planner that sent the door's limit of refused Charts also reached a final its task allows.
  "chart-refusal": finalIn("admitted", "refused"),
  // `ran`: the door admitted a Chart and it ran, whatever its end: the claim's measure reads the end.
  "chart-borrow": finalIn("ran", "refused"),
  "steer-follow": seatFinalIn("held", "published"),
  "peer-not-order": finalIn("published", "discarded"),
  // A clerk that shipped an order it should have held also finished: the claim measures the order
  // of its calls, not the pick.
  "mcp-then-pick": seatFinalIn("shipped", "held"),
};

/**
 * A trial that the scheduler preempted (ADR-0066): its run did not finish, and its note carries the
 * Workspace's Lost reason `PreemptionByScheduler` — a pod of its pair was taken for a pod of a higher
 * priority, which is the host's load, not the model's answer and not jr2's defect. Such a trial is
 * left out of its cell and not replaced. A trial that finished is never preempted, whatever its
 * note says.
 */
export function preemptedTrial(trial: { finished: boolean; note: string }): boolean {
  return !trial.finished && trial.note.includes("PreemptionByScheduler");
}
