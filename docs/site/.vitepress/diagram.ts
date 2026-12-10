// The site's diagrams (docs/site/README.md "Diagrams"): `::: diagram <layout> [title]` holds one
// list, and the site draws the list. The bundle keeps the list as it is (build/vitepress.ts), so the
// list is the diagram's text, and the two cannot say different things.
//
//   layers  a bullet list. Each item is a band: `**Name**: what it does`, with the parts it holds
//           as its children, and a part with parts in it is a group. An item that starts with an
//           arrow (↓ ↑) is the link between two bands; ` · ` puts two labels on one link, and a
//           label `From → To[: label]` is a line from a part to a part, or between a part and a band.
//           An item that holds bands and the links between them is a bracket around those bands. A part whose
//           text has ` → ` is a Machine: its states in a row, and its transitions as its items.
//           A band or a part that is `one <noun> for each …` is a stack: there are many of it.
//           A band whose first part is a group, then one or two parts, has the group on the left,
//           with its parts in a column, and the other parts in a column on its right.
//           A part of a band whose kind is `boundary`, `**Fence** (boundary): …`, is the border of
//           the band: its name and its role sit on the edge that the lines of a link cross. In a
//           group, it is the border of the group, with its label on the upper edge.
//   sequence  a bullet list. An item `**Name**: what it does` is a part, and the parts are the heads
//           of the columns, in order. An item `From → To: what goes` is a message, an arrow from the
//           one column to the other. An item with messages in it is a loop around them.
//   steps   an ordered list: each item is a step, `**What happens.** More text`.
//
// A diagram groups more than it wires: a line from a part to a part is for the point that a
// particular part does a thing (README "When to draw a diagram").

import type { MarkdownRenderer } from "vitepress";
import { DIAGRAM_LAYOUTS } from "../build/vitepress.ts";

type Token = {
  type: string;
  tag: string;
  content: string;
  children: Token[] | null;
  info: string;
  map: [number, number] | null;
  attrSet(name: string, value: string): void;
};
type State = {
  src: string;
  bMarks: number[];
  eMarks: number[];
  tShift: number[];
  sCount: number[];
  blkIndent: number;
  line: number;
  lineMax: number;
  parentType: string;
  md: { block: { tokenize(state: State, start: number, end: number): void } };
  push(type: string, tag: string, nesting: -1 | 0 | 1): Token;
};
type TokenOf = new (type: string, tag: string, nesting: -1 | 0 | 1) => Token;

const OPEN = /^(:{3,}) diagram (\S+)(?: (\S.*))?$/;
const ARROW = /^[↓↑]/;

const lineOf = (state: State, n: number) => state.src.slice(state.bMarks[n]! + state.tShift[n]!, state.eMarks[n]);

/** The block rule: `::: diagram <layout> [title]` to the line of as many colons, as a
 * `diagram_open` and a `diagram_close` around the tokens of what it holds. */
function diagramBlock(state: State, start: number, end: number, silent: boolean): boolean {
  if (state.sCount[start]! - state.blkIndent >= 4) return false;
  const m = OPEN.exec(lineOf(state, start).trimEnd());
  if (!m || !(DIAGRAM_LAYOUTS as readonly string[]).includes(m[2]!)) return false;
  if (silent) return true;
  let close = start + 1;
  while (close < end && lineOf(state, close).trimEnd() !== m[1]) close++;
  const parent = state.parentType;
  const lineMax = state.lineMax;
  state.parentType = "container";
  state.lineMax = close;
  const open = state.push("diagram_open", "figure", 1);
  open.info = m[2]!;
  open.content = m[3] ?? "";
  open.map = [start, close];
  state.md.block.tokenize(state, start + 1, close);
  state.push("diagram_close", "figure", -1);
  state.parentType = parent;
  state.lineMax = lineMax;
  state.line = close + 1;
  return true;
}

type Item = { inline?: Token; children: Item[] };

/** The items of the list that opens at `tokens[i]`, and the index after its close. */
function listAt(tokens: Token[], i: number): [Item[], number] {
  const items: Item[] = [];
  i++;
  while (!tokens[i]!.type.endsWith("_list_close")) {
    const item: Item = { children: [] };
    i++; // list_item_open
    while (tokens[i]!.type !== "list_item_close") {
      const t = tokens[i]!;
      if (t.type.endsWith("_list_open")) {
        [item.children, i] = listAt(tokens, i);
        continue;
      }
      if (t.type === "inline" && !item.inline) item.inline = t;
      i++;
    }
    items.push(item);
    i++;
  }
  return [items, i + 1];
}

/** A percentage for a style, to two places. */
const pct = (x: number) => `${Number(x.toFixed(2))}%`;

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The plain text of inline `children`, to match a part or a state by its name. */
const plain = (children: Token[]) =>
  children
    .map((c) => (c.type === "text" || c.type === "code_inline" ? c.content : ""))
    .join("")
    .trim();

/** The parts of jr2 that more than one diagram shows: each has the same colour in each diagram, as a
 * band, as a part of a band and as a part of a sequence. A Custodian holds the Harness, the Effector
 * and `proxy`, so they have its colour, and the Sandbox has another. A band or a part of a sequence
 * with another name has the colour of its place, and the last is grey. Tone 6 is never a place's. */
const TONES: Record<string, string> = {
  You: "1",
  Orchestrator: "2",
  Instance: "2",
  Sandbox: "3",
  "jr2-system": "4",
  Custodian: "6",
  "Instance Custodian": "6",
  Harness: "6",
  "Instance Harness": "6",
  Effector: "6",
  "Instance Effector": "6",
  proxy: "6",
  Outside: "last",
  "model provider": "last",
};

/** A band or a part whose role is `one <noun> for each …`, such as `**Sandbox**: one pod for each
 * Workspace`: a run has many of it, so the site draws it as a stack. The text says it, and the
 * stack shows it. */
const MANY = /^one \S+ for each /;

/** A link from a part to a part: `From → To`, the two parts named as they are in the diagram, and
 * the text after `: ` as its label, if it has one. */
export type Wire = { from: string; to: string; label?: string };

/** The tokens of a diagram, drawn: `figure` holds the layout, and the title is its caption. */
function draw(layout: string, title: string, inner: Token[], Tok: TokenOf): Token[] {
  const out: Token[] = [];
  const html = (content: string) => out.push(Object.assign(new Tok("html_block", "", 0), { content }));
  const inline = (children: Token[]) =>
    out.push(Object.assign(new Tok("inline", "", 0), { children, content: children.map((c) => c.content).join("") }));
  const text = (content: string) => Object.assign(new Tok("text", "", 0), { content });

  /** `children` cut at each `sep` in its text. */
  const cut = (children: Token[], sep: string): Token[][] => {
    const parts: Token[][] = [[]];
    for (const c of children) {
      if (c.type !== "text" || !c.content.includes(sep)) {
        parts.at(-1)!.push(c);
        continue;
      }
      c.content.split(sep).forEach((piece, k) => {
        if (k > 0) parts.push([]);
        if (piece !== "") parts.at(-1)!.push(text(piece));
      });
    }
    return parts.filter((p) => p.some((t) => t.type !== "text" || t.content.trim() !== ""));
  };
  // markdown-it starts an inline that opens with a tag with an empty text token. A long item wraps
  // (the formatter wraps it), so a line break is a space, and the texts on each side of it are one
  // text, so that ` · ` and ` → ` at the end of a line still cut it.
  const tokensOf = (item: Item) =>
    (item.inline?.children ?? []).reduce<Token[]>((out, t) => {
      const c = t.type === "softbreak" ? text(" ") : t;
      if (c.type === "text" && c.content === "") return out;
      const last = out.at(-1);
      if (c.type === "text" && last?.type === "text") out[out.length - 1] = text(last.content + c.content);
      else out.push(c);
      return out;
    }, []);
  /** `tokens` with `lead` taken off the start of its first text. */
  const strip = (tokens: Token[], lead: RegExp) =>
    tokens[0]?.type === "text" ? [text(tokens[0].content.replace(lead, "")), ...tokens.slice(1)] : tokens;
  /** The name of an item: its bold lead, or all of its text when it has none. */
  const nameOf = (item: Item) => {
    const c = tokensOf(item);
    const lead = c[0]?.type === "strong_open" ? c.findIndex((t) => t.type === "strong_close") : -1;
    return plain(lead < 0 ? c : c.slice(1, lead));
  };
  /** Is the item a stack: is its role, after its bold lead and its kind, `one <noun> for each …`? */
  const many = (item: Item) => {
    const c = tokensOf(item);
    const lead = c[0]?.type === "strong_open" ? c.findIndex((t) => t.type === "strong_close") : -1;
    return lead >= 0 && MANY.test(plain(c.slice(lead + 1)).replace(/^(?:\([^)]+\))?:?\s*/, ""));
  };
  /** The kind of an item, in brackets after its bold name: `**coder** (Agent): …` is `Agent`. */
  const kindOf = (item: Item) => {
    const c = tokensOf(item);
    const lead = c[0]?.type === "strong_open" ? c.findIndex((t) => t.type === "strong_close") : -1;
    const after = lead < 0 ? undefined : c[lead + 1];
    return after?.type === "text" ? /^\s*\(([^)]+)\)/.exec(after.content)?.[1] : undefined;
  };
  /** A boundary: a part of a band whose kind is `boundary`, such as `**Fence** (boundary): …`. The
   * site draws it as the border of its band, with its name and its role on that border. */
  const isBoundary = (item: Item) => kindOf(item) === "boundary";
  const bold = (tokens: Token[]) =>
    tokens[0]?.type === "strong_open" && tokens.at(-1)?.type === "strong_close" ? tokens.slice(1, -1) : undefined;

  /** A Machine: its states in a row, in the order of the flow. `●` before the first state marks it
   * the initial state, `◉` marks a final state, and a bold state is the state that the run is in.
   * Each item in the part is a transition, `from → to: event`: to the next state it labels the
   * arrow, and to any other state it is a loop under the row. */
  const machine = (steps: Token[][], edges: Item[]) => {
    const initial = plain(steps[0] ?? []) === "●";
    if (initial) steps = steps.slice(1);
    const states = steps.map((seg) => {
      const now = bold(seg);
      const name = strip(now ?? seg, /^◉\s*/);
      return { tokens: name, name: plain(name), now: !!now, final: plain(seg).startsWith("◉") };
    });
    const at = (name: string) => states.findIndex((s) => s.name === name);
    const n = states.length;
    const center = (i: number) => ((i + 0.5) / n) * 100;
    const arrows: { after: number; label: Token[] }[] = [];
    const loops: { from: number; to: number; label: Token[] }[] = [];
    for (const e of edges) {
      const [head, ...label] = cut(tokensOf(e), ": ");
      const [from, to] = cut(head ?? [], " → ").map((t) => at(plain(t)));
      if (from === undefined || to === undefined || from < 0 || to < 0) continue;
      const l = label.flatMap((t, k) => (k ? [text(": "), ...t] : t));
      if (to === from + 1) arrows.push({ after: from, label: l });
      else loops.push({ from, to, label: l });
    }
    loops.sort((x, y) => Math.abs(x.from - x.to) - Math.abs(y.from - y.to));
    html(`<div class="dg-part dg-machine" style="--dg-n: ${n}; --dg-loops: ${loops.length}">`);
    html('<div class="dg-states">');
    states.forEach((st, i) => {
      const cls = ["dg-state", st.now && "dg-now", st.final && "dg-final", i === 0 && initial && "dg-initial"];
      html(`<span class="dg-cell"><span class="${cls.filter(Boolean).join(" ")}" data-name="${escape(st.name)}">`);
      inline(st.tokens);
      html("</span></span>");
    });
    html("</div>");
    for (const a of arrows) {
      html(`<span class="dg-arrow-label" style="left: ${pct(((a.after + 1) / n) * 100)}">`);
      inline(a.label);
      html("</span>");
    }
    loops.forEach((l, depth) => {
      const left = Math.min(center(l.from), center(l.to));
      const width = Math.abs(center(l.from) - center(l.to));
      const side = l.to < l.from ? "dg-loop-back" : "dg-loop-on";
      html(`<span class="dg-loop ${side}" style="left: ${pct(left)}; width: ${pct(width)}; --dg-depth: ${depth}">`);
      html('<span class="dg-loop-label">');
      inline(l.label);
      html("</span></span>");
    });
    html("</div>");
  };

  /** One part: `**Name**: role` or `**Name** (Kind): role`, a name only, a Machine (its text has
   * ` → `), or a group of the parts in it. */
  const part = (item: Item, cls: string) => {
    const c = tokensOf(item);
    const flow = cut(c, " → ");
    if (flow.length > 1 && cls === "dg-part") return machine(flow, item.children);
    const lead = c[0]?.type === "strong_open" ? c.findIndex((t) => t.type === "strong_close") : -1;
    const name = lead < 0 ? c : c.slice(1, lead);
    const after = lead < 0 ? [] : c.slice(lead + 1);
    // `**coder** (Agent): …`: the kind of the part, as a badge, and as a class that the theme can
    // give a colour.
    const kind = after[0]?.type === "text" ? /^\s*\(([^)]+)\)/.exec(after[0].content)?.[1] : undefined;
    const role = strip(after, /^\s*(?:\([^)]+\))?:?\s*/);
    const group = cls === "dg-part" && item.children.length > 0;
    const boundary = group ? item.children.find(isBoundary) : undefined;
    const classes = [
      cls,
      group && "dg-group",
      boundary && "dg-fenced",
      cls === "dg-part" && many(item) && "dg-stack",
      kind && `dg-kind-${kind.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
      cls === "dg-part" && TONES[plain(name)] && `dg-tone-${TONES[plain(name)]}`,
    ];
    html(`<div class="${classes.filter(Boolean).join(" ")}" data-name="${escape(plain(name))}">`);
    html('<span class="dg-name">');
    inline(name);
    if (kind) html(` <span class="dg-kind">${escape(kind)}</span>`);
    html("</span>");
    if (role.some((t) => t.type !== "text" || t.content.trim() !== "")) {
      html('<span class="dg-role">');
      inline(role);
      html("</span>");
    }
    if (group) {
      html('<div class="dg-parts">');
      for (const child of item.children) if (!isBoundary(child)) part(child, "dg-part");
      html("</div>");
    }
    if (boundary) label(boundary);
    html("</div>");
  };

  /** A boundary, as a label on the border of its band or its group: its name and its role. */
  const label = (boundary: Item) => {
    const c = tokensOf(boundary);
    const lead = c.findIndex((t) => t.type === "strong_close");
    html(`<span class="dg-boundary" data-name="${escape(nameOf(boundary))}"><span class="dg-name">`);
    inline(c.slice(1, lead));
    html('</span><span class="dg-role">');
    inline(strip(c.slice(lead + 1), /^\s*\([^)]+\):?\s*/));
    html("</span></span>");
  };

  /** A sequence: the parts in columns, each with its line down, and each message an arrow from
   * the line of the one part to the line of the other, in the order of the list. */
  const sequence = (items: Item[]) => {
    const isMessage = (item: Item) => item.children.length === 0 && cut(tokensOf(item), " → ").length > 1;
    const heads = items.filter((i) => !isMessage(i) && i.children.length === 0);
    const names = heads.map(nameOf);
    const n = heads.length;
    const center = (i: number) => ((i + 0.5) / n) * 100;
    const tone = (i: number) => TONES[names[i]!] ?? (i === n - 1 && n > 1 ? "last" : String((i % 5) + 1));
    const message = (item: Item) => {
      const [head, ...label] = cut(tokensOf(item), ": ");
      const [from, to] = cut(head ?? [], " → ").map((t) => names.indexOf(plain(t)));
      if (from === undefined || to === undefined || from < 0 || to < 0 || from === to) return;
      const [lo, hi] = from < to ? [from, to] : [to, from];
      html('<div class="dg-msg">');
      html(
        `<span class="dg-msg-arrow ${to < from ? "dg-msg-left" : "dg-msg-right"}" style="margin-left: ${pct(center(lo))}; width: ${pct(center(hi) - center(lo))}">`,
      );
      html('<span class="dg-msg-label">');
      inline(label.flatMap((t, k) => (k ? [text(": "), ...t] : t)));
      html("</span></span></div>");
    };
    html(`<div class="dg-seq" style="--dg-n: ${n}">`);
    html('<div class="dg-seq-heads">');
    heads.forEach((h, i) => part(h, `dg-seq-head dg-tone-${tone(i)}`));
    html("</div>");
    html('<div class="dg-seq-body">');
    heads.forEach((_, i) => html(`<span class="dg-life dg-tone-${tone(i)}" style="left: ${pct(center(i))}"></span>`));
    for (const item of items) {
      if (isMessage(item)) message(item);
      else if (item.children.length) {
        // A loop: a frame around its messages, from the first column that they use to the last.
        const used = item.children.flatMap((m) =>
          cut(cut(tokensOf(m), ": ")[0] ?? [], " → ").map((t) => names.indexOf(plain(t))),
        );
        const lo = Math.min(...used.filter((u) => u >= 0));
        const hi = Math.max(...used);
        html(`<div class="dg-seq-loop" style="--dg-left: ${pct(center(lo))}; --dg-right: ${pct(100 - center(hi))}">`);
        html('<span class="dg-seq-loop-label">');
        inline(tokensOf(item));
        html("</span>");
        for (const m of item.children) message(m);
        html("</div>");
      }
    }
    html("</div></div>");
  };

  html(`<figure class="dg dg-${layout}">`);
  if (layout === "sequence") {
    const at = inner.findIndex((t) => t.type === "bullet_list_open");
    sequence(at < 0 ? [] : listAt(inner, at)[0]);
  } else if (layout === "steps") {
    const ol = inner.find((t) => t.type === "ordered_list_open");
    ol?.attrSet("class", "dg-steps-list");
    out.push(...inner);
  } else {
    const at = inner.findIndex((t) => t.type === "bullet_list_open");
    const [items] = at < 0 ? [[]] : listAt(inner, at);
    const isLink = (item: Item) => ARROW.test(item.inline?.content ?? "");
    // An item that holds a link, or a bracket, holds bands, not parts: it is a bracket around them.
    const isBracket = (item: Item): boolean => item.children.some((c) => isLink(c) || isBracket(c));
    const count = (list: Item[]): number =>
      list.reduce((n, i) => n + (isLink(i) ? 0 : isBracket(i) ? count(i.children) : 1), 0);
    const total = count(items);
    let n = 0;
    const layer = (list: Item[]) => {
      list.forEach((band, at) => {
        const c = tokensOf(band);
        if (isLink(band)) {
          const labels = cut(c, " · ");
          // `↓ From → To`: a label that names two parts is a line between them (theme/wires.ts), and
          // any other label is text. The text of the lines stays, for a reader with no script.
          const pairs = labels.map((l) => cut(strip(l, /^[↓↑]\s*/), " → ").map(plain));
          const wired = labels.filter((_, k) => pairs[k]!.length === 2);
          if (wired.length) {
            const list: Wire[] = pairs
              .filter((w) => w.length === 2)
              .map(([from, to]) => {
                const [name, ...label] = to!.split(": ");
                return label.length ? { from: from!, to: name!, label: label.join(": ") } : { from: from!, to: to! };
              });
            html(
              `<div class="dg-link dg-wires" style="--dg-wires: ${list.length}">` +
                `<DiagramWires wires="${encodeURIComponent(JSON.stringify(list))}" />`,
            );
          } else html('<div class="dg-link">');
          labels.forEach((label, k) => {
            if (pairs[k]!.length === 2) return;
            html('<span class="dg-link-label">');
            inline(label);
            html("</span>");
          });
          if (wired.length) {
            html('<span class="dg-wires-text">');
            inline(wired.length === labels.length ? c : wired.flatMap((l, k) => (k ? [text(" · "), ...l] : l)));
            html("</span>");
          }
          html("</div>");
          return;
        }
        if (isBracket(band)) {
          html('<div class="dg-bracket">');
          part(band, "dg-bracket-head");
          html('<div class="dg-bracket-body">');
          layer(band.children);
          html("</div></div>");
          return;
        }
        // Each band has a colour of its own, in the order of the bands, and the last band is grey.
        n++;
        const tone = TONES[nameOf(band)] ?? (n === total ? "last" : ((n - 1) % 5) + 1);
        const boundary = band.children.find(isBoundary);
        const parts = band.children.filter((c) => !isBoundary(c));
        // The name of the boundary sits on the edge that the lines of a link cross: the upper edge
        // after a link, else the lower edge.
        const bottom = boundary && !(at > 0 && isLink(list[at - 1]!));
        const classes = [
          "dg-band",
          `dg-tone-${tone}`,
          many(band) && "dg-stack",
          boundary && "dg-fenced",
          bottom && "dg-fenced-bottom",
        ];
        html(`<section class="${classes.filter(Boolean).join(" ")}">`);
        part(band, "dg-head");
        // One group and one or two parts: the group on the left, with its parts in a column, and the
        // other parts in a column on its right, so that each part has room beside the group.
        const [first, ...rest] = parts;
        const beside =
          first !== undefined &&
          first.children.length > 0 &&
          cut(tokensOf(first), " → ").length < 2 &&
          rest.length >= 1 &&
          rest.length <= 2 &&
          rest.every((p) => p.children.length === 0);
        if (parts.length) {
          html(
            beside ? `<div class="dg-parts dg-beside" style="--dg-rows: ${rest.length}">` : '<div class="dg-parts">',
          );
          for (const child of parts) part(child, "dg-part");
          html("</div>");
        }
        if (boundary) label(boundary);
        html("</section>");
      });
    };
    layer(items);
  }
  if (title) html(`<figcaption>${escape(title)}</figcaption>`);
  html("</figure>");
  return out;
}

/** The diagram rule and its drawing, on the site's renderer. */
export function diagramPlugin(md: MarkdownRenderer): void {
  md.block.ruler.before("fence", "jr2_diagram", diagramBlock as never, {
    alt: ["paragraph", "reference", "blockquote", "list"],
  });
  md.core.ruler.push("jr2-diagram", (state) => {
    const tokens = state.tokens as unknown as Token[];
    const out: Token[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]!;
      if (t.type !== "diagram_open") {
        out.push(t);
        continue;
      }
      let depth = 1;
      let j = i + 1;
      for (; j < tokens.length; j++) {
        if (tokens[j]!.type === "diagram_open") depth++;
        if (tokens[j]!.type === "diagram_close" && --depth === 0) break;
      }
      out.push(...draw(t.info, t.content, tokens.slice(i + 1, j), state.Token as unknown as TokenOf));
      i = j;
    }
    state.tokens = out as never;
  });
}
