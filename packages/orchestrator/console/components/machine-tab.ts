// The Machine tab: what the boxes of the graph do not say of the selected Workflow's Machine. With no
// state selected: each state, with what its author says of it, the transitions of the root, which has
// no box, and who may send what, with the load warnings (ADR-0015), as `jr2 up` prints them. With a
// state selected: that state alone, what it runs, where each of its transitions goes and why, and what
// the selected run did there. The structure needs no token; what the run did needs `read`.

import { h, type ComponentChildren, type JSX } from "preact";
import { docSeats, selectedRun, type Seat, type Store } from "../store.ts";
import type {
  EffectDoc,
  FunctionCode,
  MachineBodyDoc,
  MachineDoc,
  MachineStateDoc,
  MachineTransitionDoc,
  RunChild,
} from "../machine.ts";
import { boxesOf, isAtPath, placesOfRow, type Box, type Place } from "../places.ts";
import { clock, count, duration, runSteps, shownCode, shownText, type Step } from "../run-record.ts";
import { AgentIcon, GearIcon } from "./icon.ts";
import type { AppApi } from "./app.ts";

export function MachineTab(props: {
  doc: MachineDoc | null;
  store: Store;
  places: readonly Place[];
  /** The Caller has `read` on the selected Workflow. */
  canRead: boolean;
  api: AppApi;
}): JSX.Element {
  const { doc, store, places, canRead, api } = props;
  if (!doc) return h("p", { class: "dim" }, "no Machine to show");
  const boxes = boxesOf(doc, (selectedRun(store)?.children ?? []) as RunChild[]);
  const box = boxes.find((b) => b.nodeId === store.selectedNodeId);
  const go = (nodeId: string): void => {
    // The frame toggles, so a link to the state that shows already must not send it.
    if (nodeId !== store.selectedNodeId) api.dispatch({ kind: "selectNode", nodeId });
    api.reveal(nodeId);
  };
  if (!box) return overview(doc, boxes, go);
  return h(
    "div",
    { id: "state-view", key: box.nodeId },
    h(
      "button",
      { class: "link state-back", onClick: () => api.dispatch({ kind: "selectNode", nodeId: null }) },
      "‹ all states",
    ),
    stateView(box, go, store.code),
    canRead && !box.child ? inThisRun(box, store, places, api) : null,
  );
}

const section = (id: string, head: string, ...rest: ComponentChildren[]): JSX.Element =>
  h("section", { id, key: id }, h("h3", null, head), ...rest);

/** The title of a box: the state's key; of a child Machine its name, and its instance when that is
 *  another one. */
function titleOf({ state, child, instance }: Box): string {
  if (!child) return state.key;
  return `▣ ${child.label}${instance !== undefined && instance !== child.label ? ` · ${instance}` : ""}`;
}

// ---- All the states -----------------------------------------------------------------------------

function overview(doc: MachineDoc, boxes: readonly Box[], go: (nodeId: string) => void): JSX.Element {
  const { seats, warnings } = docSeats(doc);
  const root = doc.transitions.filter((t) => t.source === doc.root.id);
  return h(
    "div",
    null,
    h("p", { id: "machine-id", class: "dim" }, `machine: ${doc.id}`),
    doc.root.description ? h("p", { id: "machine-description" }, doc.root.description) : null,
    warnings.length
      ? h(
          "ul",
          { class: "seat-warnings" },
          warnings.map((w) => h("li", { key: w }, w)),
        )
      : null,
    section(
      "states",
      "States",
      h(
        "ul",
        { id: "state-list" },
        // The copies of a child Machine have the same states: the list has the first one.
        boxes
          .filter((b) => b.first)
          .map((b) =>
            h(
              "li",
              { key: b.nodeId, style: { paddingLeft: `${b.depth * 12}px` } },
              h(
                "button",
                { class: "state-row", onClick: () => go(b.nodeId) },
                h(
                  "span",
                  { class: b.child ? "state-name state-name--machine" : "state-name" },
                  titleOf({ ...b, instance: undefined }),
                ),
                b.state.description ? h("span", { class: "state-says" }, b.state.description) : null,
              ),
            ),
          ),
      ),
    ),
    root.length
      ? section(
          "root-transitions",
          "From any state",
          eventGroups(root).map((group) => eventView(group, doc.root, doc, [], (id) => go(id))),
        )
      : null,
    section(
      "seats",
      "Who may send what",
      seats.length
        ? h(
            "ul",
            { class: "seat-list" },
            seats.map((seat) =>
              h(
                "li",
                { key: `${seat.state} ${seat.party} ${seat.agent ?? ""}` },
                h("span", { class: "seat-state" }, seat.state),
                h("span", { class: "dim" }, seat.party === "agent" ? ` agent:${seat.agent}` : " gate"),
                h("span", { class: "seat-names" }, ` ${seat.names.length ? seat.names.join(", ") : "—"}`),
              ),
            ),
          )
        : h("p", { class: "dim" }, "no state of this Machine has an Agent or a Gate"),
    ),
  );
}

// ---- One state ----------------------------------------------------------------------------------

function stateView(box: Box, go: (nodeId: string) => void, code: ReadonlyMap<string, FunctionCode>): JSX.Element {
  const { state, body, child } = box;
  const seats = body.seats.filter((s) => s.state === state.id);
  // A child Machine has a box of its own, which says what it is.
  const runs = state.invoke.filter((i) => !state.children.some((c) => c.src === i.src));
  const from = body.transitions.filter((t) => t.source === state.id);
  return h(
    "div",
    null,
    h("h2", null, titleOf(box)),
    h("div", { class: "dim" }, child ? `the Machine ${body.id}` : `in ${body.id}`),
    state.description ? h("p", { id: "state-description" }, state.description) : null,
    !child && runs.length
      ? section(
          "state-runs",
          "Runs",
          runs.map((inv) => runLine(inv, seats, runs.length === 1, code)),
        )
      : null,
    from.length
      ? section(
          "state-exits",
          child ? "From any state in it" : "Then",
          eventGroups(from).map((group) => eventView(group, state, body, seats, (id) => go(box.scope + id))),
        )
      : null,
  );
}

/** What one invoke of the state is, from the plain data of its slot. */
function runLine(
  inv: MachineStateDoc["invoke"][number],
  seats: readonly Seat[],
  alone: boolean,
  code: ReadonlyMap<string, FunctionCode>,
): JSX.Element {
  const e = inv.effect;
  const id = e?.kind === "script" || e?.kind === "query" ? e.code : undefined;
  // The doc does not mark a Gate's slot: a state that invokes one thing and has a Gate's seat does.
  const gate = alone && seats.some((s) => s.party === "gate");
  const facts = inv.agent
    ? ["Agent"]
    : inv.fail
      ? ["ends the run as failed"]
      : inv.effect
        ? effectFacts(inv.effect)
        : gate
          ? ["Gate: a person or a service answers"]
          : [];
  return h(
    "div",
    { key: inv.id, class: "runs-line" },
    h(
      "span",
      { class: inv.agent ? "runs-name runs-name--agent" : "runs-name" },
      inv.agent ? h(AgentIcon, null) : gate ? "⚑ " : h(GearIcon, null),
      inv.src,
    ),
    facts.length ? h("span", { class: "dim" }, facts.join(" · ")) : null,
    // The doc of a run that ended on an older jr2 has no list of the calls.
    e?.kind === "query" && e.calls?.length
      ? h(
          "ul",
          { class: "calls" },
          e.calls.map(({ name, effect }) =>
            h("li", { key: name }, `${name}: `, h("span", { class: "dim" }, effectFacts(effect).join(" · "))),
          ),
        )
      : null,
    id === undefined ? null : codeView(code.get(id)),
  );
}

/** The code of a Script or a Query. Nothing without it: the Caller has no `read`, or the page did not read it yet. */
function codeView(code: FunctionCode | undefined): JSX.Element | null {
  if (code === undefined) return null;
  const place = code.file === undefined ? null : `${shownText(code.file)}:${code.line ?? 1}`;
  return h(
    "details",
    { class: "code" },
    h("summary", null, "code", place ? h("span", { class: "dim" }, ` ${place}`) : null),
    h("pre", null, shownCode(code.text)),
  );
}

/** What an Effect does, in a few words, and the longest time it may take. */
function effectFacts(e: EffectDoc): string[] {
  const does = (): string[] => {
    switch (e.kind) {
      case "script":
        return ["Script"];
      case "query":
        return ["Query"];
      case "command":
        return ["Command", e.argv.join(" ")];
      case "http":
        return [`${e.method} ${e.target}`];
      case "push":
        return ["pushes the branch"];
      case "dispatch":
        return [
          `starts a run of ${e.workflow}${e.target === undefined ? "" : ` at ${e.target}`}`,
          e.wait ? "waits for its end" : "does not wait for its end",
        ];
      case "mcp":
        return [`${e.op} ${e.tool ?? e.uri ?? e.prompt ?? ""} of the MCP server ${e.server}`];
      default:
        return [(e as { kind: string }).kind]; // a kind that a later Orchestrator has
    }
  };
  const limit = e.timeoutMs === undefined ? null : longest(e.timeoutMs);
  return [...does(), ...(limit === null ? [] : [`at most ${limit}`])];
}

/** A timeout as its author writes one: `20 m`, not `20 m 0 s`. */
function longest(ms: number): string | null {
  return duration(ms)?.replace(/ 0 [smh]$/, "") ?? null;
}

/** The transitions of a state by the event that they answer, in the order that xstate tries them. */
function eventGroups(from: readonly MachineTransitionDoc[]): MachineTransitionDoc[][] {
  const groups = new Map<string, MachineTransitionDoc[]>();
  for (const t of from) groups.set(t.event, [...(groups.get(t.event) ?? []), t]);
  return [...groups.values()];
}

/** One event of a state: who sends it, what its Vocabulary entry says, and where each of its
 *  transitions goes. */
function eventView(
  group: MachineTransitionDoc[],
  state: MachineStateDoc,
  body: MachineBodyDoc,
  seats: readonly Seat[],
  go: (stateId: string) => void,
): JSX.Element {
  const first = group[0]!;
  const senders = seats.filter((s) => s.names.includes(first.event));
  const says = body.events.find((e) => e.name === first.event)?.description;
  return h(
    "div",
    { key: first.event, class: "event-group" },
    h(
      "div",
      null,
      h("span", { class: `event-name event-name--${first.kind}` }, eventHead(first, state)),
      senders.map((s) =>
        h(
          "span",
          { key: s.agent ?? "gate", class: "dim" },
          s.party === "agent" ? ` · ${s.agent} picks it` : " · the Gate takes it",
        ),
      ),
    ),
    says ? h("div", { class: "event-says" }, `“${says}”`) : null,
    h(
      "ul",
      null,
      group.map((t, i) => {
        const why = t.description ?? guardSays(t, group.length > 1);
        return h(
          "li",
          { key: i, class: "exit" },
          t.targets.length
            ? t.targets.map((target) =>
                h(
                  "button",
                  { key: target, class: "link exit-target", title: "go to this state", onClick: () => go(target) },
                  `→ ${keyOf(body.root, target)}`,
                ),
              )
            : h("span", { class: "dim" }, "stays here"),
          why ? h("span", { class: t.description ? "exit-why" : "exit-why dim" }, why) : null,
        );
      }),
    ),
  );
}

/** What moves the transition, in the words of the state: its slot for an end or an error. */
function eventHead(t: MachineTransitionDoc, state: MachineStateDoc): string {
  const src = state.invoke.find((i) => t.event.endsWith(`.${i.id}`))?.src;
  if (t.kind === "done") return `when ${src ?? "it"} ends`;
  if (t.kind === "error") return `when ${src ?? "it"} fails`;
  if (t.kind === "always") return "at once";
  return t.kind === "after" ? t.label : t.event;
}

/** What the guard says when the author says nothing. An inline guard has no name to show. */
function guardSays(t: MachineTransitionDoc, others: boolean): string | null {
  if (t.guard !== undefined) return t.guard === "inline" ? "on a condition" : `if ${t.guard}`;
  return others ? "otherwise" : null;
}

/** The key of a state, by its id, which an author can choose. */
function keyOf(root: MachineStateDoc, id: string): string {
  const find = (s: MachineStateDoc): string | null => {
    if (s.id === id) return s.key;
    for (const inner of s.states) {
      const key = find(inner);
      if (key !== null) return key;
    }
    return null;
  };
  return find(root) ?? id;
}

// ---- What the selected run did in the state -----------------------------------------------------

/** The conversations of the state's Agents, and the ends of its Effects, in time order. The run's record
 *  has no other trace of a state, so a state with none of these has no section. */
function inThisRun(box: Box, store: Store, places: readonly Place[], api: AppApi): JSX.Element | null {
  const record = store.selectedRunId === null ? undefined : store.records.get(store.selectedRunId);
  if (!record) return null;
  const slots = new Set(box.state.invoke.filter((i) => i.effect).map((i) => i.src));
  if (!slots.size && !box.state.invoke.some((i) => i.agent)) return null;
  const rows = (store.talk?.rows ?? []).filter((row) => placesOfRow(places, row).some((p) => p.nodeId === box.nodeId));
  const here = (e: { slot: string; child: string }): boolean => slots.has(e.slot) && isAtPath(box.path, e.child);
  const functions = (record.functions ?? []).filter(here);
  const effects = (record.effects ?? []).filter(here);
  const steps = runSteps({ functions, effects }, rows, null);
  return section(
    "state-steps",
    "In this run",
    steps.length
      ? h(
          "ol",
          null,
          steps.map((step, i) => {
            const at = h("span", { class: "dim", title: step.at ?? "" }, clock(step.at));
            const end = h("span", { class: `tone--${step.tone}` }, step.end);
            const conversation = step.conversation;
            if (step.commands?.length) return commandsView(step, i, i === steps.length - 1);
            if (conversation === undefined) {
              const why = step.why ? h("span", { class: "step-why" }, step.why) : null;
              return h("li", { key: i, class: "step step--effect" }, at, gear(), h("span", null, step.text, why), end);
            }
            return h(
              "li",
              { key: conversation },
              h(
                "button",
                {
                  class: "step step--agent",
                  title: "read this conversation",
                  onClick: () => api.dispatch({ kind: "bottom", open: true, conversation }),
                },
                at,
                h("span", null, h(AgentIcon, null)),
                h("span", null, step.text || "the conversation"),
                end,
              ),
            );
          }),
        )
      : h("p", { class: "dim" }, "the record of this run has nothing of this state"),
  );
}

const gear = (): JSX.Element => h("span", null, h(GearIcon, null));

/** One end of a Script in the state: its command lines, open for the last one. */
function commandsView(step: Step, key: number, last: boolean): JSX.Element {
  const { commands = [], older = 0 } = step;
  const all = commands.length + older;
  return h(
    "li",
    { key },
    h(
      "details",
      { class: "ran", open: last },
      h(
        "summary",
        { class: "step step--effect" },
        h("span", { class: "dim", title: step.at ?? "" }, clock(step.at)),
        gear(),
        h("span", null, `${step.text} · ${count(all)} ${all === 1 ? "command" : "commands"}`),
        h("span", { class: `tone--${step.tone}` }, step.end),
      ),
      older > 0 ? h("p", { class: "dim" }, `the newest ${commands.length}:`) : null,
      h(
        "ol",
        null,
        commands.map((c, n) =>
          h(
            "li",
            { key: n, class: c.tone === "bad" ? "tone--bad" : undefined },
            h("code", null, c.line),
            c.end ? h("strong", { class: `tone--${c.tone}` }, ` ${c.end}`) : null,
          ),
        ),
      ),
    ),
  );
}
