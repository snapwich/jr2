// The Runs page (ADR-0032): each run of the selected Workflow, or of all the Workflows when none is
// selected, found by its state, its time, its title or its id, a page at a time, as `GET /runs` gives them. It has the center, over the graph, which stays mounted
// below it. The filter is in the address, so a person can send a link to what they see.
//
// The list needs `read`. Without it, the page has the live runs of the open feed, and says what it
// does not show.

import { h, type JSX } from "preact";
import {
  may,
  mayListRuns,
  observedRuns,
  olderAssemblyMark,
  runWaits,
  starterLabel,
  type RunSummaryView,
  type Store,
} from "../store.ts";
import { dayOf, dayTime, duration, shownText } from "../run-record.ts";
import { RUNS_SHOWS, RUNS_SINCE, type RunsFilter } from "../runs-list.ts";
import { runTitleOf } from "./run-title.ts";
import type { AppApi } from "./app.ts";

export function RunsPage(props: { store: Store; api: AppApi }): JSX.Element {
  const { store, api } = props;
  const { filter, next } = store.runsPage;
  const canRead = mayListRuns(store);
  const observed = observedRuns(store).map(({ runId, workflow, status }) => ({ runId, workflow, status }));
  const rows: RunSummaryView[] | null = canRead ? store.runsPage.rows : observed;
  return h(
    "section",
    { id: "runs-page" },
    canRead ? filters(store, api) : null,
    h(
      "div",
      { id: "runs-rows", class: store.workflow === null ? "runs-of-all" : "" },
      canRead
        ? null
        : h(
            "p",
            { id: "runs-live-only" },
            store.caller === null
              ? "These are the live runs. To see the runs that ended, and to filter, enter a token at the top of the page."
              : "These are the live runs. To see the runs that ended, and to filter, the Caller needs the read scope.",
          ),
      rows === null ? h("p", { class: "dim" }, "reading the runs…") : null,
      rows?.length === 0
        ? h("p", { id: "no-runs", class: "dim" }, canRead ? "no run matches" : "no run is live")
        : null,
      groups(rows ?? []).map(([head, runs]) => [
        h("h3", { key: head }, head),
        ...runs.map((run) => runLine(run, store, api)),
      ]),
      canRead && next ? h("button", { id: "runs-more", onClick: () => api.moreRuns() }, "load 50 more") : null,
    ),
  );
}

function filters(store: Store, api: AppApi): JSX.Element {
  const { filter } = store.runsPage;
  const set = (part: Partial<RunsFilter>): void =>
    api.dispatch({ kind: "runsPage", open: true, filter: { ...filter, ...part } });
  const valueOf = (e: Event): string => (e.currentTarget as HTMLInputElement | HTMLSelectElement).value;
  return h(
    "div",
    { id: "runs-filters" },
    h(
      "select",
      {
        id: "runs-workflow",
        "aria-label": "Workflow",
        value: store.workflow ?? "",
        // The other filters stay: a person looks for the same thing in more Workflows, or in one.
        onChange: (e: Event) => void api.selectWorkflow(valueOf(e) || null, { push: true, runs: filter }),
      },
      h("option", { key: "", value: "" }, "all Workflows"),
      store.workflows
        .filter((name) => may(store, "read", name))
        .map((name) => h("option", { key: name, value: name }, name)),
    ),
    h(
      "div",
      { class: "choice", role: "group", "aria-label": "state" },
      RUNS_SHOWS.map(({ show, label }) =>
        h("button", { key: show, "aria-pressed": show === filter.show, onClick: () => set({ show }) }, label),
      ),
    ),
    h(
      "select",
      {
        id: "runs-since",
        "aria-label": "start of the runs that ended",
        title: "when a run that ended started; a live run shows whenever it started",
        value: filter.since ?? "",
        onChange: (e: Event) => set({ since: valueOf(e) || null }),
      },
      RUNS_SINCE.map(({ since, label }) => h("option", { key: label, value: since ?? "" }, label)),
    ),
    h("input", {
      id: "runs-find",
      type: "search",
      value: filter.find,
      placeholder: "find a title or a run ID",
      "aria-label": "find a run by a part of its title, or by the start of its ID",
      // A space at the end stays while the person types the next word of a title.
      onInput: (e: Event) => set({ find: valueOf(e).trimStart() }),
    }),
  );
}

/** The rows under their headings, in the order of the rows: the live runs, then each day. */
function groups(rows: readonly RunSummaryView[]): Array<[string, RunSummaryView[]]> {
  const now = Date.now();
  const out = new Map<string, RunSummaryView[]>();
  for (const run of rows) {
    const head = run.status === "active" ? "live" : dayOf(run.startedAt, now);
    const group = out.get(head);
    if (group) group.push(run);
    else out.set(head, [run]);
  }
  return [...out];
}

function runLine(run: RunSummaryView, store: Store, api: AppApi): JSX.Element {
  const live = run.status === "active";
  const now = Date.now();
  const older = olderAssemblyMark(store, run.runId);
  const waits = live && runWaits(store, run.runId);
  const reason = run.reason === undefined ? null : shownText(run.reason);
  const end = live ? now : Date.parse(run.endedAt ?? "");
  // A live run is under "live", whatever its day: its start says the day too.
  const started = live ? dayTime(run.startedAt, now) : dayTime(run.startedAt, now).split(" ").at(-1);
  return h(
    "button",
    {
      key: run.runId,
      class: "run-line",
      title: [run.runId, older].filter((t) => t !== null).join(" · "),
      onClick: () =>
        store.workflow === null
          ? void api.selectWorkflow(run.workflow, { push: true, runId: run.runId })
          : api.dispatch({ kind: "selectRun", runId: run.runId }),
    },
    store.workflow === null ? h("span", { class: "run-line-workflow one-line" }, run.workflow) : null,
    h(
      "span",
      { class: "one-line" },
      runTitleOf(store, run.runId),
      h("span", { class: "run-id" }, run.runId.slice(0, 8)),
      reason !== null ? h("span", { class: "run-line-why dim" }, reason) : null,
    ),
    waits
      ? h("span", { class: "gate-badge" }, "⚑ waits")
      : h("span", { class: `run-status status--${run.status}` }, live ? "live" : run.status),
    h("span", { class: "run-incidents" }, incidents(run.incidents)),
    h("span", { class: "dim" }, run.startedAt === undefined ? "" : (duration(end - Date.parse(run.startedAt)) ?? "")),
    h("span", { class: "dim" }, started),
    h("span", { class: "dim one-line" }, run.startedBy ? shownText(starterLabel(run.startedBy)) : ""),
  );
}

/** `2 Incidents`, or nothing for a run with none. */
export const incidents = (n: number | undefined): string => (n ? `${n} Incident${n === 1 ? "" : "s"}` : "");
