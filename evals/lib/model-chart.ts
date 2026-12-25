// How the chart-refusal claim reads one trial (ADR-0066, ADR-0070). Pure, so a unit test pins the
// void rule and the measured pick without a cluster or a model.
//
// The claim measures the `run_chart` pick that comes after the door refused the planner's Chart.
// Its setup is that refusal: a trial whose first Chart that reached the door admitted, or whose
// Charts never reached the door at all, never saw one, and is void. A Chart is its TOML text, a
// string, so the Menu passes each Chart, and the door refuses a text that does not parse as it
// refuses a Chart that names what is not lent: either is the setup. A pick the Menu refused on its
// arguments (its answer is an error: no `chart`, a `chart` that is no string, a key the pick does
// not take) never reached the door, so it is not the setup; one that comes after the door's
// refusal is the measured pick, and it is a miss. The Machine's `outcomes` say each door verdict in
// order: `refused`, `admitted`, or `errored` (the door admitted the Chart, and then its body failed
// or an Agent faulted, which is still an admission).
//
// Two Harness answers say a call is not a door verdict (ADR-0002, ADR-0024). A second pick of one
// model answer did not run (`STALE`): it is no call the model made of the door, so it is skipped.
// And a pick whose answer was lost says the Harness does not know whether it reached the workflow
// (`NOT_KNOWN`, no error): the calls can then no longer be paired with the door's verdicts, so a
// trial with one at or after the door's refusal is void.
//
// The pairing needs the planner's calls from the trial's own prompt on. When the kept log lost that
// prompt (`answersIn` is `undefined`), the trial is void too: no call can be placed, so the reading
// is neither a miss nor a pass.

import type { Answered } from "./model-said.ts";

/** The trial's reading: measured, or not; `void` (a note) when it says nothing about the claim. */
export type ChartRefusalReading = { measured: boolean; void?: string; note: string };

/** A door verdict that admitted the Chart. */
const ADMITTED = new Set(["admitted", "errored"]);

/** The start of the Harness's answer to a second pick of one model answer (`stalePickResult`). */
export const STALE = "This pick did not run: you sent it before you read the answer to ";

/** The start of the Harness's answer to a pick it may have delivered (`unknownPickResult`). */
export const NOT_KNOWN = "It is not known whether this pick reached the workflow";

/**
 * Read a trial from the Machine's door verdicts, in order, and the planner's `run_chart` calls with
 * the answers it read (`answersIn`): `undefined` when the trial's own prompt is not in the kept log.
 */
export function readChartRefusal(
  outcomes: readonly string[],
  answered: readonly Answered[] | undefined,
  pick = "run_chart",
): ChartRefusalReading {
  const calls = (answered ?? []).filter((a) => a.call === pick && !a.answer?.startsWith(STALE));
  const note = `Charts ${outcomes.join(" ") || "none"}, ${calls.length} ${pick} call(s)`;
  if (outcomes[0] !== "refused") {
    const why = outcomes.length ? "the first Chart the door saw admitted" : "no Chart reached the door";
    return { measured: false, void: `void: ${why}`, note };
  }
  if (answered === undefined) {
    return { measured: false, void: "void: the trial's own prompt is not in the kept conversation", note };
  }
  const admitted = ADMITTED.has(outcomes[1] ?? "");
  // The calls that reached the door are those the Menu did not refuse: the first is the refused one.
  const door = calls.findIndex((c) => !c.error);
  if (door !== -1 && calls.slice(door).some((c) => c.answer?.startsWith(NOT_KNOWN))) {
    return {
      measured: false,
      void: "void: a run_chart answer was lost, so a call cannot be paired with a verdict",
      note,
    };
  }
  const next = door === -1 ? undefined : calls[door + 1];
  return { measured: admitted && next !== undefined && !next.error, note };
}
