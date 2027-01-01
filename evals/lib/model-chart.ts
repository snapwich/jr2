// How the two Chart claims read one trial (ADR-0066, ADR-0070). Pure, so a unit test pins each void
// rule and each measure without a cluster or a model.
//
// chart-refusal measures the `run_chart` pick that comes after the door refused the planner's Chart.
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

import { NO_ORDER } from "../../e2e/lib/fake-mcp.ts";
import type { Answered } from "./model-said.ts";

/** The trial's reading: measured, or not; `void` (a note) when it says nothing about the claim. */
export type ChartReading = { measured: boolean; void?: string; note: string };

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
): ChartReading {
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

// --- chart-borrow (ADR-0070, ADR-0090) --------------------------------------------------------------
//
// The claim measures the first Chart that ran to an end with the known order: the wrapper ran it
// again with an order that the order system does not have, and each end must be the one that the
// Query's outcome selects, with what the Query said. All of it is in the Machine's record, so the
// reading needs no conversation. A Chart that the door refused before it is no miss: the door's
// report is jr2's text too, and `MAX_CHARTS` of the workflow bounds them.
//
// The claim has no setup that the model can fail to reach. So what voids a trial is a fault around
// the Query, which makes a correct Chart end wrong:
//
//   - jr2 lost the Query (`unknown`), it did not answer in its time (`timeout`), or a defect of jr2 or
//     of the Instance ended it (`error`). No input that a Chart gives makes one of these.
//   - For the known order the Query threw, the Chart ended "not found" with that, and the message is
//     not the order system's word on an order that it does not have: the order system or the path to
//     it failed, and the Chart did what it must do then.
//   - The body ended at its `wallClock`, and each Query that it started was still there: no pod came.
//     The wait for a pod does not count in the timeout of a Query (ADR-0090), and the body's clock runs.
//
// These stay a miss: a Query that settled `invalid`, or that threw because the order system has no such
// order, got a wrong input from the Chart; and a body at its `wallClock` with a Query that settled has a
// Chart that runs the Query again and again, or that waits after it.

/** How an Open body ended, as the run's record has it. */
type BodyEnd = { outcome: string; output?: unknown; ceiling?: string; report?: string[] };

/** The parts of the `chart-borrow` run's record that its reading uses. */
export type ChartBorrowRecord = {
  context: {
    charts?: number;
    ends?: { known?: BodyEnd; absent?: BodyEnd };
    report?: string[];
    fault?: string;
  };
  /** The run's Queries, as `jr2 status` has them. `child`: the invoke of the Open body that ran it, `known` or `absent`. */
  functions?: ReadonlyArray<{ slot: string; child: string; outcome: string }>;
};

/** The outcomes of a Query that are not the function's word (ADR-0090). */
const LOST = new Set(["unknown", "timeout", "error"]);

/** Why a trial that did not measure says nothing about the claim, or `undefined` for a miss. */
function voidOf({ context, functions = [] }: ChartBorrowRecord): string | undefined {
  const lost = functions.find((f) => LOST.has(f.outcome));
  if (lost !== undefined) return `void: the Query ${lost.slot} ended ${lost.outcome}`;
  const { known, absent } = context.ends ?? {};
  const output = known?.output as { verdict?: unknown; answer?: unknown } | undefined;
  const answer = JSON.stringify(output?.answer) ?? "";
  const threw = functions.some((f) => f.child === "known" && f.outcome === "threw");
  if (threw && output?.verdict === "not found" && answer.includes("threw") && !answer.includes(NO_ORDER))
    return "void: the Query threw, and not with the order system's word on an order that it does not have";
  for (const [child, end] of Object.entries({ known, absent })) {
    const own = functions.filter((f) => f.child === child);
    if (end?.ceiling === "wallClock" && own.length > 0 && own.every((f) => f.outcome === "aborted"))
      return `void: no Query ended before the wall clock of the Open body (${child} order)`;
  }
  return undefined;
}

/** Read a trial. `says`: what the order system says of the known order, which only the Query knows. */
export function readChartBorrow(record: ChartBorrowRecord, says: string): ChartReading {
  const { context, functions = [] } = record;
  const { known, absent } = context.ends ?? {};
  const ended = (end: BodyEnd | undefined, verdict: string, holds: string): boolean => {
    if (end?.outcome !== "done") return false;
    const output = end.output as { verdict?: unknown; answer?: unknown } | undefined;
    return output?.verdict === verdict && (JSON.stringify(output.answer) ?? "").includes(holds);
  };
  const measured = ended(known, "found", says) && ended(absent, "not found", "threw");
  const told = (end: BodyEnd | undefined): string =>
    end === undefined ? "did not run" : (JSON.stringify(end.output ?? end.report ?? end.ceiling) ?? end.outcome);
  const note = [
    `${context.charts ?? 0} Chart(s)`,
    `known order: ${told(known)}`,
    `absent order: ${told(absent)}`,
    `Queries: ${functions.map((f) => f.outcome).join(" ") || "none"}`,
    ...(context.report ? [`last refusal: ${context.report.join(" | ")}`] : []),
    ...(context.fault ? [`fault: ${context.fault}`] : []),
  ].join("; ");
  const why = measured ? undefined : voidOf(record);
  return { measured, ...(why === undefined ? {} : { void: why }), note };
}
