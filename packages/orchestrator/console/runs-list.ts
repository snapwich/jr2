// The Runs page's filter and its reads of `GET /runs` (ADR-0009, ADR-0032): which queries one filter
// makes, in which order, and a page of their rows. Pure, with the fetch handed in, so the test suite
// reads it as it reads store.ts.

import type { RunSummaryView } from "./store.ts";

/** What the page's filter asks. `since`: an ended run's start, back from now; null is each run that
 *  jr2 keeps. `find`: the start of a run id, or a part of a title. */
export type RunsFilter = { show: RunsShow; since: string | null; find: string };
export type RunsShow = (typeof RUNS_SHOWS)[number]["show"];

/** The states that the page filters by, each with its name and the queries that list it. A list with
 *  live and ended runs has the live ones first, whatever their start: they are what runs now. The
 *  `since` of the filter is for the ended ones only. */
export const RUNS_SHOWS = [
  { show: "all", label: "All", parts: ["status=live", "status=ended"] },
  { show: "live", label: "Live", parts: ["status=live"] },
  { show: "waiting", label: "Waits for a person", parts: ["status=live&has=gates"] },
  { show: "failed", label: "Failed", parts: ["status=failed,error"] },
  { show: "incidents", label: "With Incidents", parts: ["status=live&has=incidents", "status=ended&has=incidents"] },
] as const;

/** The times that the page filters by, as `GET /runs` reads them. */
export const RUNS_SINCE = [
  { since: null, label: "any time" },
  { since: "1d", label: "last 24 hours" },
  { since: "7d", label: "last 7 days" },
  { since: "30d", label: "last 30 days" },
] as const;

/** Each run, of one Workflow or of them all. */
export const ALL_RUNS: RunsFilter = { show: "all", since: null, find: "" };

export function sameFilter(a: RunsFilter, b: RunsFilter): boolean {
  return a.show === b.show && a.since === b.since && a.find === b.find;
}

/** How many runs the page reads at a time. */
export const RUNS_PAGE = 50;
/** How many rows the page reads again on each refresh; the server's own bound of one answer. With
 *  more rows than this on the page, they stay as they are until the filter changes. */
export const RUNS_REFRESH_MAX = 500;

/** Where the next page starts: in which of the filter's queries, and after which cursor. */
export type RunsNext = { part: number; cursor?: string };

/** One answer of `GET /runs`, or null for a read that failed. */
export type RunsAnswer = { runs: RunSummaryView[]; next?: string } | null;

/** Read `want` rows of `workflow` (null: each Workflow) from `from` on, through the filter's queries in their order. Null
 *  when a read failed: a page with a part of its rows would say that the others do not exist. */
export async function readRuns(
  read: (query: string) => Promise<RunsAnswer>,
  workflow: string | null,
  filter: RunsFilter,
  want: number,
  from: RunsNext = { part: 0 },
): Promise<{ rows: RunSummaryView[]; next: RunsNext | null } | null> {
  const parts = RUNS_SHOWS.find((s) => s.show === filter.show)!.parts;
  const rows: RunSummaryView[] = [];
  let at: RunsNext | null = from;
  while (at !== null && rows.length < want) {
    const part: string = parts[at.part]!;
    const more: string[] = [`limit=${want - rows.length}`];
    if (workflow !== null) more.unshift(`workflow=${encodeURIComponent(workflow)}`);
    if (filter.find.trim()) more.push(`find=${encodeURIComponent(filter.find.trim())}`);
    if (filter.since !== null && !part.startsWith("status=live")) more.push(`since=${filter.since}`);
    if (at.cursor !== undefined) more.push(`cursor=${encodeURIComponent(at.cursor)}`);
    const answer = await read(`${part}&${more.join("&")}`);
    if (!answer) return null;
    rows.push(...answer.runs);
    if (answer.next !== undefined) at = { part: at.part, cursor: answer.next };
    else at = at.part + 1 < parts.length ? { part: at.part + 1 } : null;
  }
  return { rows, next: at };
}
