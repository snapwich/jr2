// The lines of a diagram from a part to a part, or to a band (../diagram.ts, `↓ From → To`). Only
// the browser knows where a part is, so this component measures them and draws a line from the
// one to the other, down or up, through the link row that holds it: an elbow from a part to a
// part, and a straight line between a part and a band. A line from a part to a part that would cross
// a band between them goes round it, on the right of the bands. It draws again when the figure
// changes size. With no script, the link row shows its text instead.

import { defineComponent, h, onBeforeUnmount, onMounted, ref, type VNode } from "vue";
import type { Wire } from "../diagram.ts";

type Line = { d: string; label?: string; x: number; y: number; side: "left" | "right"; above?: boolean };
// The few DOM members this component uses: the site's tsconfig has no DOM library, since the rest
// of docs/site runs in Node.
type Rect = { left: number; top: number; bottom: number; width: number; height: number };
type El = {
  getBoundingClientRect(): Rect;
  parentElement: El | null;
  closest(selector: string): El | null;
  querySelectorAll(selector: string): ArrayLike<El>;
  dataset: Record<string, string | undefined>;
  classList: { toggle(name: string, on: boolean): void; contains(name: string): boolean };
};
type Observer = { observe(target: El): void; disconnect(): void };
const ResizeObserverOf = () =>
  (globalThis as { ResizeObserver?: new (callback: () => void) => Observer }).ResizeObserver;

export const DiagramWires = defineComponent({
  name: "DiagramWires",
  props: { wires: { type: String, required: true } },
  setup(props) {
    const wires = JSON.parse(decodeURIComponent(props.wires)) as Wire[];
    const anchor = ref<El>();
    const box = ref<{ width: number; height: number }>();
    const lines = ref<Line[]>([]);
    let observer: Observer | undefined;

    const measure = () => {
      const row = anchor.value?.parentElement;
      const figure = row?.closest("figure.dg");
      if (!row || !figure) return;
      const origin = figure.getBoundingClientRect();
      const named = (name: string) =>
        Array.from(figure.querySelectorAll("[data-name]")).find((e) => e.dataset.name === name);
      const gap = row.getBoundingClientRect();
      const drawn: Line[] = [];
      const bands = Array.from(figure.querySelectorAll(".dg-band"));
      const bandOf = (e: El | undefined) => e?.closest(".dg-band") ?? undefined;
      // A line from a part to a part that would cross a band between them goes round it, on the
      // right of the bands, so that it does not seem to pass through that band.
      const right = Math.max(...bands.map((b) => b.getBoundingClientRect().left + b.getBoundingClientRect().width));
      type Detour = { k: number; w: Wire; from: El; to: El; up: boolean };
      const detours: Detour[] = [];
      // The head of a band or a bracket names it: a line between a part and a band is straight, at the part.
      const end = (name: string) => {
        const e = named(name);
        const band =
          e?.classList.contains("dg-head") || e?.classList.contains("dg-bracket-head") ? e.parentElement : undefined;
        const at = (band ?? e)?.getBoundingClientRect();
        return at && { at, band: !!band, x: at.left + at.width / 2 - origin.left };
      };
      wires.forEach((w, k) => {
        const from = end(w.from);
        const to = end(w.to);
        if (!from || !to || (from.band && to.band)) return;
        const up = from.at.top >= to.at.bottom;
        if (!from.band && !to.band) {
          const [lo, hi] = up ? [to.at.bottom, from.at.top] : [from.at.bottom, to.at.top];
          const between = bands.some((b) => {
            const r = b.getBoundingClientRect();
            return r.top >= lo && r.top + r.height <= hi;
          });
          if (between) return void detours.push({ k, w, from: named(w.from)!, to: named(w.to)!, up });
        }
        // A line and the line back between the same two ends run side by side.
        const back = wires.findIndex((v) => v.from === w.to && v.to === w.from);
        const shift = back < 0 ? 0 : back > k ? -5 : 5;
        const x1 = (from.band ? to.x : from.x) + shift;
        const x2 = (to.band ? from.x : to.x) + shift;
        // A line goes up when its start is under its end.
        const y1 = (up ? from.at.top : from.at.bottom) - origin.top;
        const y2 = (up ? to.at.bottom + 2 : to.at.top - 2) - origin.top;
        // Each line turns at its own height in the gap, so that two lines do not run as one.
        const mid = gap.top - origin.top + (gap.height * (k + 1)) / (wires.length + 1);
        // Its label is beside it, at the middle of the gap, as the text labels of a link are.
        const y = gap.top - origin.top + gap.height / 2;
        drawn.push({
          d: `M ${x1} ${y1} V ${mid} H ${x2} V ${y2}`,
          label: w.label,
          x: mid > y ? x1 : x2,
          y,
          side: "right",
        });
        if (shift < 0) drawn.at(-1)!.side = "left";
      });
      // A label goes on the outer side of a line that has a line back, and on the left of the line
      // furthest to the left when the row has two or more, so that two labels do not meet.
      if (drawn.length > 1 && drawn.every((l) => l.side === "right")) {
        const first = drawn.reduce((a, l) => (l.x < a.x ? l : a));
        first.side = "left";
      }
      // The lines that go round. Each leaves its upper part on its right side, when no part of its
      // band is on its right there, or else at its bottom, a little right of the middle, and turns
      // right in the band's padding. The lines of one part run as one line to the right of the
      // bands, and then down (or up) to the gap of their link row, where each turns to its own part.
      // The part that leaves highest goes furthest out, and the part furthest left in the gap turns
      // highest there, so that no two lines cross when the parts that go furthest out go furthest
      // right. Each label is above its line in the gap, beside the part that it goes to.
      const upper = (d: Detour) => (d.up ? d.to : d.from);
      const lower = (d: Detour) => (d.up ? d.from : d.to);
      const mid = (e: El) => e.getBoundingClientRect().left + e.getBoundingClientRect().width / 2;
      const exits = new Map<El, { x: number; y: number; side: boolean }>();
      const bottoms = [...new Set(detours.map(upper))].sort((a, b) => mid(b) - mid(a));
      for (const e of bottoms) {
        const u = e.getBoundingClientRect();
        const band = bandOf(e);
        const blocked = Array.from(band?.querySelectorAll(".dg-part") ?? []).some((p) => {
          const r = p.getBoundingClientRect();
          return r.left >= u.left + u.width && r.top < u.top + u.height && r.top + r.height > u.top;
        });
        exits.set(
          e,
          blocked
            ? {
                x: u.left + u.width / 2 + Math.min(12, u.width / 4),
                y: u.top + u.height + 5 + 6 * exits.size,
                side: false,
              }
            : { x: u.left + u.width, y: u.top + u.height / 2, side: true },
        );
      }
      const starts = [...exits.keys()].sort((a, b) => exits.get(a)!.y - exits.get(b)!.y);
      const byTarget = [...detours].sort((a, b) => mid(lower(a)) - mid(lower(b)));
      for (const d of detours) {
        const u = upper(d).getBoundingClientRect();
        const l = lower(d).getBoundingClientRect();
        const exit = exits.get(upper(d))!;
        const sx = exit.x - origin.left;
        const h1 = exit.y - origin.top;
        const x = right - origin.left + 16 + 6 * (starts.length - 1 - starts.indexOf(upper(d)));
        const h2 = gap.top - origin.top + (gap.height * (byTarget.indexOf(d) + 1)) / (detours.length + 1);
        const tx = l.left + l.width / 2 - origin.left;
        const points: [number, number][] = [
          ...(exit.side ? [] : ([[sx, u.top + u.height - origin.top + (d.up ? 2 : 0)]] as [number, number][])),
          [sx + (exit.side && d.up ? 2 : 0), h1],
          [x, h1],
          [x, h2],
          [tx, h2],
          [tx, l.top - origin.top - (d.up ? 0 : 2)],
        ];
        if (d.up) points.reverse();
        drawn.push({
          d: points.map(([px, py], i) => `${i ? "L" : "M"} ${px} ${py}`).join(" "),
          label: d.w.label,
          x: tx,
          y: h2 - 2,
          // The lines that go round run on the right of the part furthest right, so its label is on
          // its left.
          side: d === byTarget.at(-1) && detours.length > 1 ? "left" : "right",
          above: true,
        });
      }
      box.value = { width: origin.width, height: origin.height };
      lines.value = drawn;
      row.classList.toggle("dg-wired", drawn.length === wires.length);
      row.classList.toggle("dg-detours", detours.length > 0);
    };

    onMounted(() => {
      const figure = anchor.value?.closest("figure.dg");
      measure();
      const Resize = ResizeObserverOf();
      if (figure && Resize) {
        observer = new Resize(measure);
        observer.observe(figure);
      }
    });
    onBeforeUnmount(() => observer?.disconnect());

    return (): VNode => {
      const b = box.value;
      const svg = b
        ? h("svg", { class: "dg-wire-lines", width: b.width, height: b.height, "aria-hidden": "true" }, [
            h("defs", [
              h(
                "marker",
                {
                  id: "dg-wire-head",
                  viewBox: "0 0 8 8",
                  refX: 6,
                  refY: 4,
                  markerWidth: 8,
                  markerHeight: 8,
                  orient: "auto",
                },
                [h("path", { d: "M 0 0 L 6 4 L 0 8", fill: "none", stroke: "currentColor", "stroke-width": 1.5 })],
              ),
            ]),
            ...lines.value.map((l) => h("path", { d: l.d, "marker-end": "url(#dg-wire-head)" })),
          ])
        : null;
      const labels = b
        ? lines.value
            .filter((l) => l.label)
            .map((l) =>
              h(
                "span",
                {
                  class: `dg-wire-label dg-wire-label-${l.side}${l.above ? " dg-wire-label-above" : ""}`,
                  style: { left: `${l.x}px`, top: `${l.y}px` },
                },
                l.label,
              ),
            )
        : [];
      return h("span", { ref: anchor, class: "dg-wire-anchor" }, svg ? [svg, ...labels] : []);
    };
  },
});
