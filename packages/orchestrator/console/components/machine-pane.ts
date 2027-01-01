// The center pane: the selected workflow's Machine. The vdom renders the pane's chrome — the
// placeholder, the error/notice, the root-transition strip — and mounts one <svg> it then never
// looks inside: canvas.ts owns everything under that ref imperatively (ADR-0034 — the canvas is
// deliberately NOT vdom-ified; elk's layout is async and pan/zoom is a 60Hz transform).

import { h, type JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import {
  dispatchStrip,
  dispatchedStrip as dispatchedStripText,
  docSeats,
  type GateCard,
  type HeldLine,
  type ObservedRun,
  type selectedRunRecord,
  type WaitingLine,
} from "../store.ts";
import {
  clearCanvas,
  initCanvas,
  updateCanvas,
  type MachineDoc,
  type MachineStateDoc,
  type MachineTransitionDoc,
} from "../canvas.ts";
import type { AppApi, MachineView } from "./app.ts";

/** The lines of a run's record, as the store gives them. */
type RunRecordLines = NonNullable<ReturnType<typeof selectedRunRecord>>;

export function MachinePane(props: {
  view: MachineView;
  run: ObservedRun | null;
  selectedNodeId: string | null;
  gates: GateCard[];
  waiting: WaitingLine[];
  held: HeldLine[];
  failure: string | null;
  /** The lines of the selected run's record (ADR-0087); null when the page does not know it. */
  record: RunRecordLines | null;
  /** Who started the selected run (ADR-0078), as one line; null when the page does not know it. */
  starter: string | null;
  /** "older Assembly · <hash>" for a run on an Assembly that is not the current one (ADR-0069). */
  older: string | null;
  /** The page's Caller may cancel the selected run, and it is live (ADR-0032). */
  canCancel: boolean;
  api: AppApi;
}): JSX.Element {
  const { view, run, selectedNodeId, gates, waiting, held, failure, record, starter, older, canCancel, api } = props;
  const canvasRef = useRef<HTMLElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);

  // Mount: hand the refs to the imperative island once. Declared first, so it runs before the
  // update effect below (same commit, declaration order).
  useEffect(() => {
    initCanvas(
      { canvas: canvasRef.current!, svg: svgRef.current! },
      {
        onSelectNode: (nodeId) => api.dispatch({ kind: "selectNode", nodeId }),
        onScale: api.onScale,
      },
    );
    // The canvas outlives every render and there is exactly one pane — no teardown to return.
  }, []);

  // Re-run the imperative render when its inputs move: the doc, the selected run's status (a new
  // object per frame), the node selection, the gate paths. `updateCanvas` re-lays out only when
  // the doc or the instance SET changed; everything else is a highlight pass (canvas.ts). No doc
  // means FORGET the diagram now — frames landing before the next doc arrives must not touch the
  // machine the reader just left.
  const gateKey = gates.map((g) => (g.path ?? []).join("/")).join(",");
  useEffect(() => {
    if (view.doc) updateCanvas(view.doc, run, selectedNodeId, gates);
    else clearCanvas();
  }, [view.doc, run, selectedNodeId, gateKey]);

  return h(
    "section",
    { id: "canvas", ref: canvasRef },
    h("div", { id: "placeholder", hidden: !view.placeholder }, view.placeholder ?? ""),
    h("div", { id: "error", hidden: !view.note, class: view.note?.notice ? "notice" : "" }, view.note?.text ?? ""),
    dispatchedStrip(run),
    startedStrip(run),
    starterStrip(starter),
    olderStrip(older),
    run && canCancel ? h(RunControls, { key: run.runId, runId: run.runId, api }) : null,
    rootTransitionStrip(view.doc),
    seatsPanel(view.doc),
    failureStrip(failure),
    recordPanel(record),
    waitingStrip(waiting),
    heldStrip(held),
    h("svg", { id: "machine-svg", ref: svgRef }),
  );
}

/** Who dispatched the selected run (ADR-0071): its caller's run, slot and the chain's depth. Read
 *  off the open observation the pane already holds, so it shows for every viewer, with no fetch. */
function dispatchedStrip(run: ObservedRun | null): JSX.Element | null {
  const text = dispatchStrip(run);
  if (!text) return null;
  return h(
    "div",
    { id: "dispatched-by", class: "dim", style: { margin: "28px 28px 0", fontFamily: "var(--mono)" } },
    text,
  );
}

/** The runs the selected run dispatched (ADR-0071): the chain's other direction, off the same
 *  open observation, with no fetch. */
function startedStrip(run: ObservedRun | null): JSX.Element | null {
  const text = dispatchedStripText(run);
  if (!text) return null;
  return h("div", { id: "dispatched", class: "dim", style: { margin: "8px 28px 0", fontFamily: "var(--mono)" } }, text);
}

/** Who started the selected run (ADR-0078): a Caller, a run through a `dispatch`, or jr2. On the
 *  run's guarded status, so here only for a Caller with `read`. */
function starterStrip(text: string | null): JSX.Element | null {
  if (!text) return null;
  return h("div", { id: "started-by", class: "dim", style: { margin: "8px 28px 0", fontFamily: "var(--mono)" } }, text);
}

/** The mark of a run on an older Assembly (ADR-0069): the graph below is the run's own Machine,
 *  not the current one. Open structure, so it shows for every viewer. */
function olderStrip(text: string | null): JSX.Element | null {
  if (!text) return null;
  return h("div", { id: "older-assembly", class: "notice-line", style: { margin: "8px 28px 0" } }, text);
}

/**
 * The control on the selected live run that its Caller's `cancel` opens (ADR-0032). Keyed by run,
 * so a new selection starts clean. The Steering box is in the bottom drawer, beside the Agent slot
 * it steers. A refusal shows where the person clicked, as the forms do.
 */
function RunControls(props: { runId: string; api: AppApi }): JSX.Element {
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
    "div",
    { id: "run-controls", style: { margin: "8px 28px 0", maxWidth: "720px" } },
    h("button", { id: "cancel-run", disabled: busy, onClick: cancel }, "cancel run"),
    h("div", { id: "run-controls-note", class: "form-error", hidden: note === null }, note ?? ""),
  );
}

/** Machine-level transitions ("from any state") as the strip above the Machine — an edge from the
 *  root would lie, because the root has no box (it renders as the page). */
function rootTransitionStrip(doc: MachineDoc | null): JSX.Element {
  const transitions: MachineTransitionDoc[] = doc ? doc.transitions.filter((t) => t.source === doc.root.id) : [];
  const keyOf = new Map<string, string>();
  if (doc) {
    const index = (s: MachineStateDoc): void => {
      keyOf.set(s.id, s.key);
      s.states.forEach(index);
    };
    index(doc.root);
  }
  return h(
    "div",
    { id: "root-transitions" },
    transitions.map((t, i) => {
      const guard = t.guard ? ` [${t.guard}]` : "";
      const target = t.targets.length ? ` → ${t.targets.map((id) => keyOf.get(id) ?? id).join(", ")}` : "";
      return h("span", { key: i }, `on ${t.label}${guard}${target}`);
    }),
  );
}

/** Who may send what, per state, and the load warnings (ADR-0015) — what `jr2 up` prints, for the
 *  Machine and every Machine it composes. Structure, so tokenless too. Folded by default: the
 *  diagram keeps the pane, and a warning shows in the summary so it is not missed folded. */
function seatsPanel(doc: MachineDoc | null): JSX.Element | null {
  const { seats, warnings } = docSeats(doc);
  if (!seats.length && !warnings.length) return null;
  return h(
    "details",
    { id: "seats" },
    h(
      "summary",
      null,
      "who may send what",
      h("span", { class: "dim" }, ` · ${seats.length} seat${seats.length === 1 ? "" : "s"}`),
      warnings.length
        ? h("span", { class: "seats-warned" }, ` · ${warnings.length} warning${warnings.length === 1 ? "" : "s"}`)
        : null,
    ),
    h(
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
    ),
    warnings.length
      ? h(
          "ul",
          { class: "seat-warnings" },
          warnings.map((w) => h("li", { key: w }, w)),
        )
      : null,
  );
}

/** Why the selected run failed (ADR-0073): the reason that the Machine gave to `fail`, as `jr2 status`
 *  prints it. The rail colors a `failed` run for every viewer; the reason is in the run's output,
 *  which is guarded, so it is here only with a live token. */
function failureStrip(failure: string | null): JSX.Element {
  return h("div", { id: "failure", hidden: failure === null }, failure === null ? "" : `failed: ${failure}`);
}

/** What the selected run's record holds (ADR-0087): its Usage (the sum, then one line for each
 *  Agent and model), its Incidents, and the figures of each Workspace. The record is guarded, so it
 *  is here only with a live token that may `read`. Each line is a text node: a name in it is data. */
function recordPanel(record: RunRecordLines | null): JSX.Element | null {
  if (!record || (!record.usage && !record.incidents.length && !record.workspaces.length)) return null;
  const list = (id: string, head: string, lines: string[]): JSX.Element | null =>
    lines.length
      ? h(
          "div",
          { id },
          h("div", { class: "record-head" }, head),
          h(
            "ul",
            null,
            lines.map((line, i) => h("li", { key: i }, line)),
          ),
        )
      : null;
  return h(
    "section",
    { id: "run-record" },
    record.usage
      ? h(
          "div",
          { id: "usage" },
          h("div", { class: "record-head" }, "Usage"),
          h("div", { class: "usage-total" }, record.usage.total),
          h(
            "ul",
            null,
            record.usage.rows.map((line, i) => h("li", { key: i }, line)),
          ),
        )
      : null,
    list("incidents", "Incidents", record.incidents),
    list("workspaces", "Workspaces", record.workspaces),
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

/** Why the selected run's Workspaces and Effects wait (ADR-0064, ADR-0021, ADR-0090), one line each, in the scheduler's,
 *  the quota's, the operator's or the bound's own words. The diagram lights `placing` for every viewer; this reason
 *  is guarded, so it is here only with a live token. */
function waitingStrip(waiting: WaitingLine[]): JSX.Element {
  return h(
    "ul",
    { id: "waiting" },
    waiting.map((w) =>
      h(
        "li",
        { key: "slot" in w ? `${w.child}/${w.slot}` : w.child },
        h("span", { class: "waiting-head" }, waitingHead(w)),
        h("span", { class: "dim", title: w.since }, ` since ${new Date(w.since).toLocaleTimeString()}`),
        h("div", { class: "waiting-message" }, w.message),
      ),
    ),
  );
}

/** The selected run's outstanding picks (ADR-0024): the Agent, its pick, and since when it is
 *  outstanding. A held Turn has no default time bound, so this is where a human sees one that waits
 *  too long.
 *  Guarded like the waiting strip: here only with a live token. */
function heldStrip(held: HeldLine[]): JSX.Element {
  return h(
    "ul",
    { id: "held" },
    held.map((line) =>
      h(
        "li",
        { key: `${line.agent} ${line.pick}` },
        h("span", { class: "held-head" }, `${line.agent || "Agent"}'s pick ${line.pick} runs`),
        h(
          "span",
          { class: "dim", title: line.since },
          ` outstanding since ${new Date(line.since).toLocaleTimeString()}`,
        ),
      ),
    ),
  );
}
