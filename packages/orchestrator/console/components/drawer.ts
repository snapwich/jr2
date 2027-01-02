// The right panel: one tab for each thing to know beside the graph (ADR-0032). Run is the selected
// run's record, Activity its steps and the emits, Machine what its states are for and what they do,
// and Attention the Gate inbox. With no run there is no Run tab, and Machine is the first. The
// Attention tab is there only for a Caller with `answer` on some Workflow (ADR-0078) — without it the
// page is the observer band of ADR-0014 — and a card is only ever a fact that `GET /gates` stated: it
// empties when the server's next answer leaves it out, never through bookkeeping on this side.

import { h, type JSX } from "preact";
import { lookLine, may, selectedRunGates, visibleGates, type GateCard, type Store } from "../store.ts";
import type { MachineDoc } from "../machine.ts";
import type { Place } from "../places.ts";
import { ActivityTab } from "./activity-tab.ts";
import { MachineTab } from "./machine-tab.ts";
import { RunTab } from "./run-tab.ts";
import { SchemaForm } from "./schema-form.ts";
import type { AppApi } from "./app.ts";

/** Which tab the reader last chose. View state like the zoom, not belief — the store decides which
 *  tabs exist at all. */
export type DrawerTab = "run" | "activity" | "machine" | "attention";

const LABELS: Record<DrawerTab, string> = {
  run: "Run",
  activity: "Activity",
  machine: "Machine",
  attention: "Attention",
};

/** The tab that shows: the chosen one while the page has it; else the Gate that the selected run
 *  waits at, the run's record, or, with no run, a Gate that waits elsewhere, else the Machine. */
function shownTab(store: Store, tabs: readonly DrawerTab[], chosen: DrawerTab | null, canRead: boolean): DrawerTab {
  if (chosen !== null && tabs.includes(chosen)) return chosen;
  const attention = tabs.includes("attention");
  if (store.selectedRunId === null) return attention && visibleGates(store).length ? "attention" : "machine";
  if (attention && selectedRunGates(store).length) return "attention";
  return canRead ? "run" : "activity";
}

export function Drawer(props: {
  store: Store;
  doc: MachineDoc | null;
  places: readonly Place[];
  /** The Caller has `read` on the selected Workflow. */
  canRead: boolean;
  chosenTab: DrawerTab | null;
  onChooseTab: (tab: DrawerTab) => void;
  api: AppApi;
}): JSX.Element {
  const { store, doc, places, canRead, chosenTab, onChooseTab, api } = props;
  const answers = may(store, "answer");
  const order: DrawerTab[] =
    store.selectedRunId === null ? ["machine", "attention", "activity"] : ["run", "activity", "machine", "attention"];
  const tabs = order.filter((t) => t !== "attention" || answers);
  const tab = shownTab(store, tabs, chosenTab, canRead);
  return h(
    "aside",
    { id: "drawer" },
    h(
      "div",
      { class: "drawer-tabs" },
      tabs.map((t) =>
        h(
          "button",
          { key: t, id: `tab-${t}`, class: t === tab ? "tab--active" : "", onClick: () => onChooseTab(t) },
          LABELS[t],
        ),
      ),
    ),
    h(
      "div",
      { class: "drawer-body", key: tab === "attention" ? "-" : tab, hidden: tab === "attention" },
      tab === "run" ? h(RunTab, { store, places, canRead, api }) : null,
      tab === "activity" ? h(ActivityTab, { store, canRead, api }) : null,
      tab === "machine" ? h(MachineTab, { doc, store, places, canRead, api }) : null,
    ),
    // Rendered also while another tab shows, so a half-typed form stays. A person who works in it
    // chose it: the Gate that they answer goes, and the panel must not move to another tab then.
    h(
      "div",
      {
        id: "attention-panel",
        key: "attention",
        hidden: tab !== "attention",
        onPointerDown: () => onChooseTab("attention"),
      },
      h(
        "label",
        { class: "inbox-scope" },
        h("input", {
          id: "inbox-all",
          type: "checkbox",
          checked: store.inboxAll,
          onChange: (e: Event) =>
            api.dispatch({ kind: "inboxScope", all: (e.currentTarget as HTMLInputElement).checked }),
        }),
        " all workflows",
      ),
      h("ul", { id: "gate-inbox" }, inbox(store, api)),
    ),
  );
}

function inbox(store: Store, api: AppApi): JSX.Element | JSX.Element[] {
  const cards = visibleGates(store);
  if (!cards.length) {
    return h(
      "li",
      { class: "empty" },
      store.inboxAll || !store.workflow ? "no gates waiting" : "no gates waiting here",
    );
  }
  return cards.flatMap(({ runId, workflow, gates }) =>
    gates.map((view) => inboxCard(runId, workflow, view, store, api)),
  );
}

/** One parked decision: meta to read, one form per accepted event (the shared ADR-0033 form). */
function inboxCard(runId: string, workflow: string, view: GateCard, store: Store, api: AppApi): JSX.Element {
  return h(
    "li",
    { key: `${runId}/${view.gate}`, class: "gate-card" },
    h(
      "div",
      {
        class: "gate-head",
        title: "show this run",
        onClick: () => {
          if (workflow === store.workflow) api.dispatch({ kind: "selectRun", runId });
          else void api.selectWorkflow(workflow, { push: true, runId });
        },
      },
      h("span", { class: "gate-id" }, `⚑ ${view.gate}`),
      h("span", { class: "dim" }, `${workflow} · ${runId.slice(0, 8)}`),
      view.openedAt
        ? h(
            "span",
            { class: "dim", title: view.openedAt },
            ` · open since ${new Date(view.openedAt).toLocaleTimeString()}`,
          )
        : null,
    ),
    lookLine(view.look) ? h("div", { class: "dim gate-look" }, lookLine(view.look)) : null,
    view.meta && Object.keys(view.meta).length
      ? h(
          "dl",
          { class: "gate-meta" },
          Object.entries(view.meta).flatMap(([k, v]) => [
            h("dt", { key: `t:${k}` }, k),
            h("dd", { key: `d:${k}` }, typeof v === "string" ? v : JSON.stringify(v)),
          ]),
        )
      : null,
    view.accepts.map((accepted) =>
      h(
        "div",
        { key: accepted.name, class: "gate-event" },
        h("div", { class: "gate-event-name", title: accepted.description }, accepted.name),
        h(SchemaForm, {
          schema: accepted.input,
          submitLabel: "send",
          // Deliberately NO local bookkeeping on success: the delivery moves the Machine, the move
          // lands a frame, the frame triggers the re-fetch, and the re-fetch empties this card
          // (ADR-0032) — `deliverGate` concludes nothing on its own.
          onSubmit: (body) => api.deliverGate(runId, view.gate, accepted.name, body),
        }),
      ),
    ),
  );
}
