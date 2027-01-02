// The page's address (ADR-0032): `/`, `/workflows/<name>`, `/workflows/<name>/runs/<runId>` with
// `?conversation=<…>` for the conversation that the drawer shows, and `/workflows/<name>/runs` for the
// Runs page of a Workflow or `/runs` for that of them all, with `?show`, `?since` and `?find` for its
// filter. Pure: main.ts reads the address
// with `parseAddress` and writes it with `formatAddress`, so a link that a person copies opens the
// page that they see.
//
// The value of `conversation` is the Instance ID without its first segment, the run id, which the
// path has already.

import { ALL_RUNS, RUNS_SHOWS, RUNS_SINCE, type RunsFilter } from "./runs-list.ts";

/** What an address selects. `runs`: the Runs page, with its filter; an address of it has no run, and
 *  with no `workflow` it is the page of all the Workflows. */
export type Address = {
  workflow: string | null;
  runId: string | null;
  conversation: string | null;
  runs?: RunsFilter;
};

/** One encoded path segment as text, or null for an encoding that is not correct. */
function segment(text: string | undefined): string | null {
  if (text === undefined) return null;
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

/** What `pathname` and `search` select. A path that is no page address selects nothing. */
export function parseAddress(pathname: string, search = ""): Address {
  if (/^\/runs\/?$/.test(pathname)) {
    return { workflow: null, runId: null, conversation: null, runs: parseFilter(search) };
  }
  const match = /^\/workflows\/([^/]+)(?:\/runs\/([^/]+))?\/?$/.exec(pathname);
  const workflow = segment(match?.[1]);
  const list = /^\/workflows\/([^/]+)\/runs\/?$/.exec(pathname);
  const listed = segment(list?.[1]);
  if (listed !== null) return { workflow: listed, runId: null, conversation: null, runs: parseFilter(search) };
  const runId = workflow === null ? null : segment(match?.[2]);
  const value = runId === null ? null : new URLSearchParams(search).get("conversation");
  return { workflow, runId, conversation: value ? `${runId}/${value}` : null };
}

/** The filter of a Runs page's query. A word that the page does not know is as if it was not there. */
function parseFilter(search: string): RunsFilter {
  const q = new URLSearchParams(search);
  return {
    show: RUNS_SHOWS.find((s) => s.show === q.get("show"))?.show ?? ALL_RUNS.show,
    since: RUNS_SINCE.find((s) => s.since === q.get("since"))?.since ?? ALL_RUNS.since,
    find: q.get("find") ?? ALL_RUNS.find,
  };
}

function formatFilter({ show, since, find }: RunsFilter): string {
  const q = new URLSearchParams();
  if (show !== ALL_RUNS.show) q.set("show", show);
  if (since !== null) q.set("since", since);
  if (find) q.set("find", find);
  const text = q.toString();
  return text ? `?${text}` : "";
}

/** The address of a selection. The `/` of an Instance ID and of a conversation stay readable. */
export function formatAddress({ workflow, runId, conversation, runs }: Address): string {
  if (workflow === null) return runs ? `/runs${formatFilter(runs)}` : "/";
  const page = `/workflows/${encodeURIComponent(workflow)}`;
  if (runs) return `${page}/runs${formatFilter(runs)}`;
  if (runId === null) return page;
  const run = `${page}/runs/${encodeURIComponent(runId)}`;
  if (conversation === null || !conversation.startsWith(`${runId}/`)) return run;
  const value = encodeURIComponent(conversation.slice(runId.length + 1)).replaceAll("%2F", "/");
  return `${run}?conversation=${value}`;
}
