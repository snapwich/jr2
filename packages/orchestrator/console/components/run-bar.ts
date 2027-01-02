// The run bar: one line above the graph that says which run is selected and how it is (ADR-0032). Its title, its status, its
// Incidents (a run with Incidents can end `done`, so the count is here and not only in the record),
// its conversations, its time and its tokens, then the two acts on a run: copy its link, and cancel
// it. What needs more than a word is in the Run tab, so the graph keeps its space. Its first control
// changes the center between the graph and the Runs page.

import { h, type JSX } from "preact";
import { useState } from "preact/hooks";
import { may, mayListRuns, olderAssemblyMark, runFacts, type Store } from "../store.ts";
import { AgentIcon } from "./icon.ts";
import { ALL_RUNS } from "../runs-list.ts";
import { runTitleOf } from "./run-title.ts";
import type { AppApi } from "./app.ts";

export function RunBar(props: { store: Store; onOpenRun: () => void; api: AppApi }): JSX.Element | null {
  const { store, onOpenRun, api } = props;
  const { open } = store.runsPage;
  const which = mayListRuns(store) ? "runs" : "live runs";
  // `Runs` is the runs of all the Workflows, with none selected; the rail links to those of one. `Graph`
  // goes back to what the person left.
  const pages = h(
    "span",
    { id: "center-pages", class: "choice" },
    h("button", { "aria-pressed": !open, onClick: () => showGraph(store, api) }, "Graph"),
    h("button", { "aria-pressed": open, onClick: () => showRuns(store, api) }, "Runs"),
  );
  if (!store.workflow) {
    if (!open) return null;
    // An address of this page that the person opened has no graph to go back to.
    return h(
      "div",
      { id: "run-bar" },
      store.graph ? pages : null,
      h("span", { class: "dim" }, `the ${which} of all Workflows`),
    );
  }
  if (open) return h("div", { id: "run-bar" }, pages, h("span", { class: "dim" }, `the ${which} of ${store.workflow}`));
  const facts = runFacts(store, Date.now());
  if (!facts) {
    return h(
      "div",
      { id: "run-bar" },
      pages,
      h("span", { class: "dim" }, "no run is chosen: this is the Machine alone"),
    );
  }
  const { runId, live, status, incidents, conversations, took, tokens } = facts;
  const older = olderAssemblyMark(store, runId);
  const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;
  return h(
    "div",
    { id: "run-bar" },
    pages,
    runTitleOf(store, runId),
    status === null
      ? h(
          "span",
          { class: "dim" },
          may(store, "read", store.workflow)
            ? "the run is not read"
            : "to see this run, the Caller needs the read scope",
        )
      : h("strong", { class: `run-status status--${status}` }, status),
    incidents
      ? h(
          "button",
          { id: "run-incidents", title: "what went wrong under this run", onClick: onOpenRun },
          plural(incidents, "Incident"),
        )
      : null,
    conversations !== null
      ? h(
          "button",
          {
            id: "run-conversations",
            class: "link",
            title: "read the Agents' conversations of this run",
            onClick: () => api.dispatch({ kind: "bottom", open: true }),
          },
          h(AgentIcon, null),
          plural(conversations, "conversation"),
        )
      : null,
    took !== null ? h("span", { title: live ? "the time since its start" : "the time it took" }, took) : null,
    tokens !== null ? h("span", { title: "tokens" }, tokens) : null,
    older
      ? h("span", { id: "older-assembly", title: `${older}: the graph is this run's own Machine` }, "older Assembly")
      : null,
    h(
      "span",
      { class: "run-acts", key: runId },
      h(CopyLink, { key: "copy" }),
      live && may(store, "cancel", store.workflow) ? h(CancelRun, { key: "cancel", runId, api }) : null,
    ),
  );
}

function showGraph(store: Store, api: AppApi): void {
  if (store.workflow !== null) return api.dispatch({ kind: "runsPage", open: false });
  if (store.graph) void api.selectWorkflow(store.graph.workflow, { push: true, runId: store.graph.runId });
}

function showRuns(store: Store, api: AppApi): void {
  // With no `read`, the page has the live runs only, as its link in the rail says.
  const runs = may(store, "read") ? store.runsPage.filter : { ...ALL_RUNS, show: "live" as const };
  void api.selectWorkflow(null, { push: true, runs });
}

/** Copy the address, which says what the page shows. */
function CopyLink(): JSX.Element {
  const [note, setNote] = useState("copy link");
  const say = (text: string): void => {
    setNote(text);
    setTimeout(() => setNote("copy link"), 1500);
  };
  const copy = (): void => {
    // A page on plain http, not on localhost, has no clipboard: the address bar has the link.
    if (!navigator.clipboard) return say("the address bar has it");
    navigator.clipboard.writeText(location.href).then(
      () => say("copied"),
      () => say("the address bar has it"),
    );
  };
  return h("button", { id: "copy-link", onClick: copy }, note);
}

/** The control that the Caller's `cancel` opens on a live run. A refusal shows where the person
 *  clicked, as the forms do. */
function CancelRun(props: { runId: string; api: AppApi }): JSX.Element {
  const { runId, api } = props;
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const cancel = (): void => {
    if (!confirm(`Cancel run ${runId.slice(0, 8)}?`)) return;
    setBusy(true);
    setNote(null);
    void api.cancelRun(runId).then((failure) => {
      setBusy(false);
      setNote(failure ? `cancel refused: ${failure}` : null);
    });
  };
  return h(
    "span",
    { id: "run-controls" },
    note !== null ? h("span", { id: "run-controls-note", class: "form-error" }, note) : null,
    h("button", { id: "cancel-run", disabled: busy, onClick: cancel }, "cancel run"),
  );
}
