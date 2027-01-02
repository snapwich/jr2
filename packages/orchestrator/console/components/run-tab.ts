// The Run tab: the record of the selected run (ADR-0087, ADR-0032). First what a person must act on or
// know: why the run failed, what waits, its Incidents, the same ones together, each with a link to the
// conversation that it happened in. Then its Usage by Agent, its Workspaces' figures, and who started
// it. The record is guarded, so a Caller with no `read` sees only what the open band says. Each text
// of it is a text node: a name in it is data.

import { h, type ComponentChildren, type JSX } from "preact";
import {
  agentOf,
  dispatchStrip,
  dispatchedStrip,
  selectedRun,
  selectedRunFailure,
  selectedRunHeld,
  selectedRunStarter,
  selectedRunWaiting,
  slotRows,
  slotTabs,
  type HeldLine,
  type Store,
  type WaitingLine,
} from "../store.ts";
import {
  clock,
  dayTime,
  droppedLine,
  incidentGroups,
  usageView,
  workspaceFigures,
  type IncidentGroup,
} from "../run-record.ts";
import { placesOfRow, type Place } from "../places.ts";
import { AgentIcon } from "./icon.ts";
import type { AppApi } from "./app.ts";

export function RunTab(props: { store: Store; places: readonly Place[]; canRead: boolean; api: AppApi }): JSX.Element {
  const { store, places, canRead, api } = props;
  const run = selectedRun(store);
  const record = store.selectedRunId === null ? undefined : store.records.get(store.selectedRunId);
  const failure = selectedRunFailure(store);
  const incidents = incidentGroups(record?.incidents);
  const dropped = droppedLine(record?.incidentsDropped);
  const workspaces = workspaceFigures(record?.workspaces);
  const starter = selectedRunStarter(store);
  const by = [starter, dispatchStrip(run)].filter((line) => line !== null);
  const started = dispatchedStrip(run);
  return h(
    "div",
    { id: "run-record" },
    canRead ? null : h("p", { class: "dim" }, "to see the record of a run, the Caller needs the read scope"),
    failure !== null ? h("div", { id: "failure" }, `failed: ${failure}`) : null,
    waitingList(selectedRunWaiting(store)),
    heldList(selectedRunHeld(store)),
    incidents.length || dropped
      ? section(
          "incidents",
          "Incidents",
          incidents.map((group, i) => incidentCard(group, i, store, places, api)),
          dropped ? h("p", { class: "dim" }, dropped) : null,
        )
      : null,
    usageSection(store, places, canRead, api),
    workspaces.length
      ? section(
          "workspaces",
          workspaces.length === 1 ? "Workspace" : "Workspaces",
          workspaces.map((w, i) =>
            h(
              "div",
              { key: i, class: "facts" },
              fact("Peak memory", w.memory),
              fact("Refused calls", w.refusals),
              h("div", { class: "dim facts-wide" }, `${w.workspace}${w.final ? "" : ", not final"}`),
            ),
          ),
        )
      : null,
    by.length || record?.startedAt || started
      ? section(
          "started",
          "Started",
          by.map((line) => h("div", { key: line, id: line === starter ? "started-by" : "dispatched-by" }, line)),
          record?.startedAt ? h("div", { class: "dim" }, dayTime(record.startedAt, Date.now())) : null,
          started ? h("div", { id: "dispatched", class: "dim" }, started) : null,
        )
      : null,
  );
}

function section(id: string, head: string, ...body: ComponentChildren[]): JSX.Element {
  return h("section", { id }, h("h3", null, head), ...body);
}

function fact(name: string, value: string): JSX.Element {
  return h("div", { class: "fact" }, h("span", { class: "dim" }, name), h("span", null, value));
}

/** The same Incidents as one card: the kind and the count, the Agent and its states, the facts, then
 *  one line for each, which opens its conversation. */
function incidentCard(
  group: IncidentGroup,
  i: number,
  store: Store,
  places: readonly Place[],
  api: AppApi,
): JSX.Element {
  const rows = new Map(store.talk?.rows.map((row) => [row.instanceId, row]));
  const at = new Map<string, Place>();
  for (const { instanceId } of group.each) {
    const row = instanceId === null ? undefined : rows.get(instanceId);
    for (const place of row ? placesOfRow(places, row) : []) at.set(place.nodeId, place);
  }
  return h(
    "div",
    { key: i, class: "incident" },
    h(
      "div",
      { class: "incident-head" },
      h("strong", { class: "incident-kind" }, group.kind),
      group.each.length > 1 ? h("strong", null, `${group.each.length} times`) : null,
    ),
    group.agent !== null || group.workspace !== null
      ? h(
          "div",
          { class: "dim" },
          [group.agent, group.workspace].filter((name) => name !== null).join(" · "),
          at.size ? ", in " : "",
          [...at.values()].map((place) =>
            h(
              "button",
              {
                key: place.nodeId,
                class: "link",
                title: "show this state on the graph",
                onClick: () => api.reveal(place.nodeId),
              },
              place.state,
            ),
          ),
        )
      : null,
    group.facts ? h("p", null, group.facts) : null,
    h(
      "ul",
      null,
      group.each.map(({ at: when, instanceId }, n) => {
        const row = instanceId === null ? undefined : rows.get(instanceId);
        return h(
          "li",
          { key: n },
          h("span", { class: "dim" }, clock(when)),
          row
            ? h(
                "button",
                {
                  class: "link one-line",
                  title: "read this conversation",
                  onClick: () => api.dispatch({ kind: "bottom", open: true, conversation: row.instanceId }),
                },
                row.title ?? "the conversation",
              )
            : null,
        );
      }),
    ),
  );
}

/** The Usage: the sum of the run, then each Agent with its conversations and each model that it used;
 *  then the Agents of the Machine that this run has no conversation of. */
function usageSection(store: Store, places: readonly Place[], canRead: boolean, api: AppApi): JSX.Element | null {
  const record = store.selectedRunId === null ? undefined : store.records.get(store.selectedRunId);
  const usage = usageView(record?.usage);
  const tabs = slotTabs(store, places);
  if (!canRead || (!usage && !tabs.length)) return null;
  const counted = (usage?.agents ?? []).map((a) => a.agent);
  // The Usage names an Agent by its name, and two slots can have one name: they are one row.
  const agents = [...new Set([...counted, ...tabs.map((t) => agentOf(t.slot))])];
  return section(
    "usage",
    "Usage",
    usage
      ? h(
          "div",
          { class: "facts" },
          fact("Tokens", usage.tokens),
          fact("Cache", usage.cache),
          fact("Cost", usage.cost),
          usage.why ? h("div", { class: "dim facts-wide" }, `a lower bound: ${usage.why}`) : null,
        )
      : null,
    agents.map((agent) => {
      const own = tabs.filter((t) => agentOf(t.slot) === agent);
      const count = own.reduce((n, t) => n + slotRows(store, t.slot).length, 0);
      const models = usage?.agents.find((a) => a.agent === agent)?.models ?? [];
      const slot = (own.find((t) => t.count) ?? own[0])?.slot;
      return h(
        "div",
        { key: agent, class: "facts usage-agent" },
        h(
          "div",
          { class: "fact" },
          h(
            "button",
            {
              class: "link",
              disabled: slot === undefined,
              onClick: () => slot !== undefined && api.dispatch({ kind: "bottom", open: true, slot }),
            },
            h(AgentIcon, null),
            agent,
          ),
          h(
            "span",
            { class: count ? "" : "dim" },
            count ? `${count} conversation${count === 1 ? "" : "s"}` : "no conversation",
          ),
        ),
        models.map((m) =>
          h(
            "div",
            { key: m.model, class: "fact", title: `cache: ${m.cache}; Submissions: ${m.submissions}` },
            h("span", { class: "dim" }, m.model),
            h("span", null, `${m.tokens}, ${m.cost}`),
          ),
        ),
      );
    }),
    usage?.rest ? h("div", { class: "facts" }, fact("other Agents", `${usage.rest.tokens}, ${usage.rest.cost}`)) : null,
  );
}

const WAITS_FOR = {
  node: "a node",
  quota: "quota",
  replacement: "its Sandbox, which the operator makes again",
} as const;

/** What waits: a Workspace for its capacity, or the Effect of a slot, whose message has the whole reason. */
const waitingHead = (w: WaitingLine): string =>
  "slot" in w
    ? `${w.slot}${w.child ? ` in ${w.child}` : ""} waits`
    : `${w.child || "Workspace"} waits for ${WAITS_FOR[w.on]}`;

/** Why the run's Workspaces and Effects wait (ADR-0064, ADR-0021, ADR-0090), one each, in the
 *  scheduler's, the quota's, the operator's or the bound's own words. */
function waitingList(waiting: WaitingLine[]): JSX.Element | null {
  if (!waiting.length) return null;
  return h(
    "ul",
    { id: "waiting" },
    waiting.map((w) =>
      h(
        "li",
        { key: "slot" in w ? `${w.child}/${w.slot}` : w.child },
        h("span", { class: "waiting-head" }, waitingHead(w)),
        h("span", { class: "dim", title: w.since }, ` since ${clock(w.since)}`),
        h("div", { class: "waiting-message" }, w.message),
      ),
    ),
  );
}

/** The run's outstanding picks (ADR-0024): the Agent, its pick, and since when it is outstanding. A
 *  held Turn has no default time bound, so this is where a human sees one that waits too long. */
function heldList(held: HeldLine[]): JSX.Element | null {
  if (!held.length) return null;
  return h(
    "ul",
    { id: "held" },
    held.map((line) =>
      h(
        "li",
        { key: `${line.agent} ${line.pick}` },
        h("span", { class: "held-head" }, `${line.agent || "Agent"}'s pick ${line.pick} runs`),
        h("span", { class: "dim", title: line.since }, ` outstanding since ${clock(line.since)}`),
      ),
    ),
  );
}
