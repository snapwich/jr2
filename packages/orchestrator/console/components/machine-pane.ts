// The center pane: the selected workflow's Machine, with all of the pane's space. The vdom renders the
// pane's chrome — one line for a notice, and the legend, the zoom controls and the minimap in the
// corners — and mounts the <svg>s it then never looks inside: canvas.ts owns everything under those
// refs imperatively (ADR-0034 — the canvas is deliberately NOT vdom-ified; elk's layout is async and
// pan/zoom is a 60Hz transform).

import { Fragment, h, type JSX } from "preact";
import { useEffect, useRef } from "preact/hooks";
import type { GateCard, ObservedRun } from "../store.ts";
import type { PlaceTalk } from "../places.ts";
import { clearCanvas, initCanvas, updateCanvas } from "../canvas.ts";
import { AgentIcon, GearIcon } from "./icon.ts";
import type { AppApi, MachineView } from "./app.ts";

export function MachinePane(props: {
  view: MachineView;
  run: ObservedRun | null;
  selectedNodeId: string | null;
  gates: GateCard[];
  /** The conversations of each Agent's place on the diagram; null when the page knows none. */
  talk: ReadonlyMap<string, PlaceTalk> | null;
  zoomPct: number;
  onSelectNode: (nodeId: string) => void;
  api: AppApi;
}): JSX.Element {
  const { view, run, selectedNodeId, gates, talk, zoomPct, onSelectNode, api } = props;
  // The canvas keeps the hooks of the mount; this ref gives them the handler of the last render.
  const selectNode = useRef(onSelectNode);
  selectNode.current = onSelectNode;
  const canvasRef = useRef<HTMLElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const minimapRef = useRef<SVGSVGElement>(null);

  // Mount: hand the refs to the imperative island once. Declared first, so it runs before the
  // update effect below (same commit, declaration order).
  useEffect(() => {
    initCanvas(
      { canvas: canvasRef.current!, svg: svgRef.current!, minimap: minimapRef.current! },
      {
        onSelectNode: (nodeId) => selectNode.current(nodeId),
        onOpenAgent: (slot, conversation) =>
          api.dispatch({ kind: "bottom", open: true, ...(conversation === null ? { slot } : { conversation }) }),
        onScale: api.onScale,
      },
    );
    // The canvas outlives every render and there is exactly one pane — no teardown to return.
  }, []);

  // Re-run the imperative render when its inputs move: the doc, the selected run's status (a new
  // object per frame), the node selection, the gate paths, the conversations. `updateCanvas` re-lays
  // out only when the doc or the instance SET changed; everything else is a highlight pass
  // (canvas.ts). No doc means FORGET the diagram now — frames landing before the next doc arrives
  // must not touch the machine the reader just left.
  const gateKey = gates.map((g) => (g.path ?? []).join("/")).join(",");
  useEffect(() => {
    if (view.doc) updateCanvas(view.doc, run, selectedNodeId, gates, talk);
    else clearCanvas();
  }, [view.doc, run, selectedNodeId, gateKey, talk]);

  return h(
    Fragment,
    null,
    h("div", { id: "error", hidden: !view.note, class: view.note?.notice ? "notice" : "" }, view.note?.text ?? ""),
    h(
      "section",
      { id: "canvas", ref: canvasRef },
      h("svg", { id: "machine-svg", ref: svgRef }),
      h("div", { id: "placeholder", hidden: !view.placeholder }, view.placeholder ?? ""),
      h(
        "div",
        { class: "zoom", hidden: !view.doc },
        h("button", { id: "zoom-out", title: "zoom out", onClick: () => api.zoomOut() }, "−"),
        h("button", { id: "zoom-reset", title: "reset zoom", onClick: () => api.zoomReset() }, `${zoomPct}%`),
        h("button", { id: "zoom-in", title: "zoom in", onClick: () => api.zoomIn() }, "+"),
        h("button", { id: "zoom-fit", title: "fit the whole Machine", onClick: () => api.zoomFit() }, "fit"),
      ),
      h(
        "div",
        { id: "legend", hidden: !view.doc },
        h("span", { class: "legend-agent" }, h(AgentIcon, null), "Agent"),
        h("span", { class: "legend-effect" }, h(GearIcon, null), "Script or Effect"),
      ),
      h("svg", { id: "minimap", class: "minimap--off", ref: minimapRef }),
    ),
  );
}
