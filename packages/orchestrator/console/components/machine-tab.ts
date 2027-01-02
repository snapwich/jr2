// The Machine tab: what the graph cannot say of the selected Workflow's Machine. Its id, the
// transitions of its root, which has no box, and who may send what in each state, with the load
// warnings (ADR-0015), as `jr2 up` prints them, for the Machine and every Machine it composes.
// Structure, so it needs no token.

import { h, type JSX } from "preact";
import { docSeats } from "../store.ts";
import type { MachineDoc, MachineStateDoc, MachineTransitionDoc } from "../machine.ts";

export function MachineTab(props: { doc: MachineDoc | null }): JSX.Element {
  const { doc } = props;
  if (!doc) return h("p", { class: "dim" }, "no Machine to show");
  const { seats, warnings } = docSeats(doc);
  const root = doc.transitions.filter((t) => t.source === doc.root.id);
  return h(
    "div",
    null,
    h("p", { id: "machine-id", class: "dim" }, `machine: ${doc.id}`),
    warnings.length
      ? h(
          "ul",
          { class: "seat-warnings" },
          warnings.map((w) => h("li", { key: w }, w)),
        )
      : null,
    root.length
      ? h(
          "section",
          null,
          h("h3", null, "From any state"),
          h(
            "ul",
            { id: "root-transitions" },
            root.map((t, i) => h("li", { key: i }, rootTransition(doc, t))),
          ),
        )
      : null,
    h(
      "section",
      { id: "seats" },
      h("h3", null, "Who may send what"),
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

/** One transition of the root: an edge from the root would lie, because the root has no box. */
function rootTransition(doc: MachineDoc, t: MachineTransitionDoc): string {
  const keyOf = new Map<string, string>();
  const index = (s: MachineStateDoc): void => {
    keyOf.set(s.id, s.key);
    s.states.forEach(index);
  };
  index(doc.root);
  const guard = t.guard ? ` [${t.guard}]` : "";
  const target = t.targets.length ? ` → ${t.targets.map((id) => keyOf.get(id) ?? id).join(", ")}` : "";
  return `on ${t.label}${guard}${target}`;
}
