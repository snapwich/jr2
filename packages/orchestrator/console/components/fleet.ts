// The fleet rail: every registered workflow, one line for each — the master half of the
// master–detail shell (ADR-0032). The line says what a person looks for first: how the newest run
// that ended did end, how many live runs wait for a person, and how many are live. Every row derives
// from store selectors, never a component-local cache; the vdom's keyed diff is what keeps a
// half-typed start form alive under the status frames.
//
// A named Chart is a Workflow (ADR-0070): it lists under its Chart wrapper, indented, with its origin
// (`chart file` or `chart`) and, when a publish no longer admits it, `unrunnable` with the reason.
//
// Under the selected Workflow are the few runs that matter now (`railRuns`), and a link to the Runs
// page, which has each run: a rail that lists them all hides the Workflows below it. A run on an
// older Assembly carries the mark "older Assembly · <hash>" (ADR-0069).

import { h, type JSX } from "preact";
import {
  dispatchBadge,
  fleetEntries,
  heldAssembly,
  may,
  olderAssemblyMark,
  railRuns,
  workflowFacts,
  type FleetEntry,
  type RailRun,
  type Store,
} from "../store.ts";
import { ago, dayTime, shownText } from "../run-record.ts";
import { runTitleOf } from "./run-title.ts";
import { ALL_RUNS, sameFilter, type RunsFilter, type RunsShow } from "../runs-list.ts";
import { SchemaForm } from "./schema-form.ts";
import { incidents } from "./runs-page.ts";
import type { AppApi } from "./app.ts";

export function Fleet(props: { store: Store; schemas: ReadonlyMap<string, unknown>; api: AppApi }): JSX.Element {
  const { store, schemas, api } = props;
  const entries = fleetEntries(store.listing);
  // With no `read`, the Runs page has the live runs only, so the link says that.
  const canRead = may(store, "read");
  const filter: RunsFilter = { ...ALL_RUNS, show: canRead ? "all" : "live" };
  return h(
    "aside",
    { id: "fleet" },
    h(
      "div",
      { class: "sidebar-head" },
      h("h2", null, "Fleet"),
      h(
        "button",
        {
          id: "all-runs",
          class: "link",
          title: canRead ? "the runs of all Workflows" : "the live runs of all Workflows",
          "aria-current": shows(store, null, filter) ? "page" : undefined,
          onClick: () => void api.selectWorkflow(null, { push: true, runs: filter }),
        },
        canRead ? "all runs ›" : "all live runs ›",
      ),
    ),
    h(
      "ul",
      { id: "workflow-list" },
      entries.length
        ? entries.map((entry) => workflowItem(entry, store, schemas, api))
        : h("li", { class: "empty" }, "no workflows registered"),
    ),
  );
}

/** How the rail names an origin (ADR-0070); a Machine that is no Chart wrapper shows none. */
function originTag(entry: FleetEntry): string | null {
  if (entry.origin === "file") return "chart file";
  if (entry.origin === "runtime") return "chart";
  if (entry.wrapper) return entry.wrapper.oneShot ? "chart wrapper, one-shot" : "chart wrapper";
  return null;
}

function workflowItem(
  entry: FleetEntry,
  store: Store,
  schemas: ReadonlyMap<string, unknown>,
  api: AppApi,
): JSX.Element {
  const name = entry.name;
  const selected = name === store.workflow;
  const { live, waits, last } = workflowFacts(store, name);
  const tag = originTag(entry);
  return h(
    "li",
    {
      key: name,
      class: `${selected ? "wf wf--selected" : "wf"}${entry.depth ? " wf--chart" : ""}`,
      // A Chart indents under its wrapper; the rail's stylesheet has no rule for depth yet.
      style: entry.depth ? { marginLeft: "14px" } : undefined,
    },
    h(
      "div",
      { class: "wf-head" },
      h(
        "button",
        {
          class: "wf-line",
          // The Workflow that shows: a click on its name is the Machine alone.
          onClick: () => void api.selectWorkflow(name, { push: true, ...(selected ? { runId: null } : {}) }),
        },
        h(
          "span",
          {
            class: `wf-last status--${last ?? "none"}`,
            title: last === null ? "no run that ended is known" : `the newest run that ended: ${last}`,
          },
          "●",
        ),
        h("span", { class: "wf-name" }, name),
        waits
          ? h(
              "span",
              { class: "gate-badge", title: `${waits} ${waits === 1 ? "run waits" : "runs wait"} for a person` },
              `⚑ ${waits}`,
            )
          : null,
        live ? h("span", { class: "wf-count" }, `${live} live`) : null,
      ),
      may(store, "start", name) && !entry.unrunnable
        ? h(
            "button",
            { class: "wf-start-btn", title: `start a ${name} run`, onClick: () => void api.toggleStartForm(name) },
            "start",
          )
        : null,
    ),
    tag || entry.unrunnable || entry.shadows
      ? h(
          "div",
          { class: "wf-tags" },
          tag ? h("span", { class: "wf-count wf-origin" }, tag) : null,
          entry.unrunnable
            ? h("span", { class: "wf-count wf-unrunnable", title: entry.unrunnable }, "unrunnable")
            : null,
          entry.shadows
            ? h(
                "span",
                {
                  class: "wf-count wf-unrunnable",
                  title: entry.shadows.unrunnable ?? "a Chart of this name is shadowed",
                },
                entry.shadows.origin === "runtime" ? "shadows a chart" : "shadows a chart file",
              )
            : null,
        )
      : null,
    store.startFormFor === name ? startForm(name, schemas, api) : null,
    selected ? runRows(name, store, api) : null,
  );
}

/** The start-run form (ADR-0033), or its placeholder while the input schema is on the wire. */
function startForm(name: string, schemas: ReadonlyMap<string, unknown>, api: AppApi): JSX.Element {
  if (!schemas.has(name)) return h("div", { class: "start-form" }, "loading input schema…");
  return h(
    "div",
    { class: "start-form" },
    h(SchemaForm, {
      schema: schemas.get(name),
      submitLabel: "start run",
      titled: true,
      onSubmit: (body, title) => api.startRun(name, body, title),
    }),
  );
}

/** Whether the Runs page shows `workflow` (null: them all) on `filter` now: a link to it is marked, so
 *  a click on it that changes nothing is no surprise. */
function shows(store: Store, workflow: string | null, filter: RunsFilter): boolean {
  return store.runsPage.open && store.workflow === workflow && sameFilter(store.runsPage.filter, filter);
}

/** The few runs of the selected Workflow, then the links to the Runs page. A link starts from no other
 *  filter, so it lists what it says. With no `read` there is no link to all the runs: the page has only
 *  the live ones, which the other link names. */
function runRows(name: string, store: Store, api: AppApi): JSX.Element {
  const { runs, moreLive } = railRuns(store);
  const canRead = may(store, "read", name);
  const link = (show: RunsShow, text: string): JSX.Element => {
    const filter = { ...ALL_RUNS, show };
    return h(
      "li",
      { key: `link-${show}` },
      h(
        "button",
        {
          class: "link runs-link",
          "aria-current": shows(store, name, filter) ? "page" : undefined,
          onClick: () => api.dispatch({ kind: "runsPage", open: true, filter }),
        },
        text,
      ),
    );
  };
  return h(
    "ul",
    { class: "wf-runs" },
    runs.map((run) => runRow(run, store, api)),
    moreLive ? link("live", `${moreLive} more live ›`) : null,
    canRead ? link("all", `all runs of ${name} ›`) : null,
    !canRead && !runs.length ? h("li", { class: "empty" }, "no live run") : null,
  );
}

function runRow(run: RailRun, store: Store, api: AppApi): JSX.Element {
  // On the Runs page no run shows, so none is marked.
  const selected = run.runId === store.selectedRunId && !store.runsPage.open;
  const now = Date.now();
  const at = run.endedAt ?? run.startedAt;
  // A dispatched run names its caller on the row (ADR-0071), off the open observation.
  const badge = dispatchBadge(run);
  const older = olderAssemblyMark(store, run.runId);
  const title = runTitleOf(store, run.runId);
  const id = h("span", { class: "run-id", title: run.runId }, run.runId.slice(0, 8));
  const state = run.settled ? run.status : run.waits ? "waits" : "live";
  return h(
    "li",
    { key: run.runId, class: run.settled ? "settled" : "" },
    h(
      "button",
      {
        class: selected ? "rail-run selected" : "rail-run",
        title: run.reason !== undefined ? `${run.status}: ${shownText(run.reason)}` : run.runId,
        onClick: () => api.dispatch({ kind: "selectRun", runId: run.runId }),
      },
      h(
        "span",
        { class: "rail-run-head" },
        title ?? id,
        badge && run.dispatchedBy
          ? h(
              "span",
              {
                class: "dispatch-badge dim small",
                title: `dispatched by ${run.dispatchedBy.run} (${run.dispatchedBy.slot}), depth ${run.dispatchedBy.depth}`,
              },
              badge,
            )
          : null,
      ),
      h(
        "span",
        { class: "rail-run-says small" },
        state === "waits"
          ? h("span", { class: "gate-badge", title: "a Gate of this run waits for a person" }, "⚑ waits")
          : h("span", { class: `run-status status--${run.status}` }, state),
        at !== undefined ? h("span", { class: "dim", title: dayTime(at, now) }, ago(at, now)) : null,
        title ? id : null,
        run.incidents ? h("span", { class: "run-incidents" }, incidents(run.incidents)) : null,
      ),
      older
        ? h("span", { class: "older-assembly dim small", title: olderAssemblyTitle(store, run.runId) }, older)
        : null,
      run.status === "drifted" && run.reason !== undefined
        ? h("span", { class: "run-reason dim small" }, shownText(run.reason))
        : null,
    ),
  );
}

/** The whole hash, for the mark's title. */
function olderAssemblyTitle(store: Store, runId: string): string {
  const hash = heldAssembly(store, runId);
  return `this run is on Assembly ${hash ?? "?"}; the current one is ${store.assembly.current ?? "?"}`;
}
