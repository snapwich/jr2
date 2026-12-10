// The site's own config (ADR-0072), socket-free: the markdown renderer VitePress builds from it, and
// the options it sets. Seven fixes are held here: the H1 that the site adds gets its anchor (so the
// local search files each section under its page), a Glossary term is a `<dl>`, an ADR's page says
// that it is one, a table of flags has the class that keeps each flag on one line, a `::: diagram`
// is drawn from its list, a `::: graph` is the graph of its example's Machine, and the site writes
// sitemap.xml.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createMarkdownRenderer } from "vitepress";
import config from "../.vitepress/config.ts";

const site = new URL("..", import.meta.url).pathname;
const md = await createMarkdownRenderer(site, config.markdown, config.base);
const render = (src: string) => md.render(src, { path: `${site}page.md`, relativePath: "page.md" });

test("a page's H1 comes from its frontmatter, before the anchor rule, so it has an id", async () => {
  const html = await render("---\ntitle: Gates\ndescription: x\n---\n\nIntro text.\n\n## Rules\n\nText.\n");
  assert.match(html, /^<h1 id="gates" tabindex="-1">Gates/);
  assert.match(html, /<h2 id="rules" tabindex="-1">Rules/);
});

test("a page that has an H1 already gets no second one", async () => {
  const html = await render("---\ntitle: Gates\n---\n\n# Reference\n\nText.\n");
  assert.equal(html.match(/<h1/g)?.length, 1);
});

test("a line that wraps between two links keeps a space between them, which Vue would condense away", async () => {
  const html = await render(
    "---\ntitle: x\n---\n\nAn [xstate](https://xstate.js.org)\n[Machine](reference/glossary.md#machine).\n",
  );
  assert.match(html, /xstate<\/a> <a /);
});

const glossary = (src: string) =>
  md.render(src, { path: `${site}reference/glossary.md`, relativePath: "reference/glossary.md" });
const TERMS =
  '<a id="jr2-cli"></a>\n\n**jr2 CLI**:\nThe `jr2` binary.\nMore text.\n_Avoid_: cli tool,\nlauncher\n\n' +
  '<a id="writing"></a>\n\n**writing**:\nNo Avoid list.\n';

test("a Glossary term is a <dl>: the term with the anchor's id, its definition, then its Avoid list", async () => {
  const html = await glossary(TERMS);
  assert.ok(
    html.startsWith(
      '<dl class="glossary-term"><dt id="jr2-cli">jr2 CLI <a class="glossary-anchor" href="#jr2-cli"' +
        ' aria-label="Permalink to this term">#</a></dt><dd>The <code v-pre>jr2</code> binary. More text.</dd>' +
        '<dd class="glossary-avoid"><span class="glossary-avoid-label">Avoid</span> cli tool, launcher</dd></dl>',
    ),
    html,
  );
  assert.doesNotMatch(html, /<a id=/, "the anchor paragraph gives way to the term's id");
});

test("a Glossary term with no Avoid list has no Avoid line", async () => {
  const html = await glossary(TERMS);
  assert.match(html, /<dt id="writing">writing .*<\/dt><dd>No Avoid list\.<\/dd><\/dl>/s);
  assert.equal(html.match(/glossary-avoid"/g)?.length, 1);
});

test("only the Glossary page changes: a bold lead elsewhere, or not a term there, stays a paragraph", async () => {
  assert.match(await render(`---\ntitle: T\n---\n\n${TERMS}`), /<p><strong>jr2 CLI<\/strong>:/);
  assert.equal(await glossary("A **bold**: word.\n"), "<p>A <strong>bold</strong>: word.</p>\n");
});

test("an ADR's page opens with its number and a link to the Decisions page, before its H1", async () => {
  const adr =
    "reference/decisions/0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md";
  const html = await md.render("# Sandboxes\n\nText.\n", { path: `${site}${adr}`, relativePath: adr });
  assert.ok(
    html.startsWith(
      '<p class="adr-label"><span class="adr-number">ADR-0001</span> ' +
        '<a href="./../decisions.html">Architecture decision record</a></p><h1 id="sandboxes"',
    ),
    html,
  );
});

test("the Decisions page and every other page have no ADR label", async () => {
  const decisions = "reference/decisions.md";
  const index = await md.render("Text.\n", { path: `${site}${decisions}`, relativePath: decisions });
  assert.doesNotMatch(index + (await render("# T\n")), /adr-label/);
});

test("an ADR's title carries its number; another page's title stays as it is", () => {
  const adr = { relativePath: "reference/decisions/0066-a-model-tier.md", title: "A tier" };
  const other = { relativePath: "reference/glossary.md", title: "Glossary" };
  for (const p of [adr, other]) config.transformPageData!(p as never, {} as never);
  assert.equal(adr.title, "ADR-0066: A tier");
  assert.equal(other.title, "Glossary");
});

test("a table whose first header is Flag has the flag-table class; another table has none", async () => {
  const html = await render(
    "| Flag | Description |\n| --- | --- |\n| `--skip-provider-preflight` | x |\n\n" +
      "| Variable | Description |\n| --- | --- |\n| `NO_COLOR` | y |\n",
  );
  assert.deepEqual(html.match(/<table[^>]*>/g), ['<table class="flag-table" tabindex="0">', '<table tabindex="0">']);
});

test("a layers diagram draws each item as a band, a part in it as a part, and an arrow item as a link", async () => {
  const html = await render(
    "::: diagram layers The parts\n\n- **You**: start runs\n  - jr2 CLI\n  - **Console**: in a browser\n" +
      "- ↓ a run starts · ↑ a Gate asks\n- **Custodian**\n  - **Harness**: runs each Turn\n    - coder\n\n:::\n",
  );
  assert.equal(
    html,
    '<figure class="dg dg-layers">' +
      '<section class="dg-band dg-tone-1"><div class="dg-head" data-name="You"><span class="dg-name">You</span>' +
      '<span class="dg-role">start runs</span></div><div class="dg-parts">' +
      '<div class="dg-part" data-name="jr2 CLI"><span class="dg-name">jr2 CLI</span></div>' +
      '<div class="dg-part" data-name="Console"><span class="dg-name">Console</span>' +
      '<span class="dg-role">in a browser</span></div>' +
      "</div></section>" +
      '<div class="dg-link"><span class="dg-link-label">↓ a run starts</span>' +
      '<span class="dg-link-label">↑ a Gate asks</span></div>' +
      '<section class="dg-band dg-tone-6"><div class="dg-head" data-name="Custodian"><span class="dg-name">Custodian</span></div>' +
      '<div class="dg-parts"><div class="dg-part dg-group dg-tone-6" data-name="Harness"><span class="dg-name">Harness</span>' +
      '<span class="dg-role">runs each Turn</span><div class="dg-parts">' +
      '<div class="dg-part" data-name="coder"><span class="dg-name">coder</span></div></div></div></div></section>' +
      "<figcaption>The parts</figcaption></figure>",
  );
});

test("a part of jr2 has its colour in each band: the Custodian's, not the Sandbox's, for the parts in a Custodian", async () => {
  const html = await render(
    "::: diagram layers\n\n- **Instance**\n  - **Orchestrator**\n  - **Instance Custodian**: no Sandbox\n" +
      "- **Workspace**\n  - **Custodian**\n    - harness\n  - **Sandbox**\n    - sandbox\n\n:::\n",
  );
  assert.match(html, /<div class="dg-part dg-tone-2" data-name="Orchestrator">/);
  assert.match(html, /<div class="dg-part dg-tone-6" data-name="Instance Custodian">/);
  assert.match(html, /<div class="dg-part dg-group dg-tone-6" data-name="Custodian">/);
  assert.match(html, /<div class="dg-part dg-group dg-tone-3" data-name="Sandbox">/);
  assert.match(html, /<div class="dg-part" data-name="harness">/);
});

test("a part's kind, in brackets after its name, is a badge and a class", async () => {
  const html = await render("::: diagram layers\n\n- **Sandbox**\n  - **coder** (Agent): edits\n\n:::\n");
  assert.ok(
    html.includes(
      '<div class="dg-part dg-kind-agent" data-name="coder"><span class="dg-name">coder ' +
        '<span class="dg-kind">Agent</span></span><span class="dg-role">edits</span></div>',
    ),
    html,
  );
});

test("a band or a part that is `one <noun> for each …` is a stack, and `one for each …` is not", async () => {
  const html = await render(
    "::: diagram layers\n\n- **Sandbox**: one pod for each Workspace\n  - **coder** (Agent): one Turn for each step\n" +
      "- **jr2-system**: one for each cluster\n  - **operator**: keeps the Repo resources\n\n:::\n",
  );
  assert.match(html, /<section class="dg-band dg-tone-3 dg-stack">/);
  assert.match(html, /<div class="dg-part dg-stack dg-kind-agent" data-name="coder">/);
  assert.match(html, /<section class="dg-band dg-tone-4">/);
  assert.match(html, /<div class="dg-part" data-name="operator">/);
});

test("a → part is a Machine: its states, the one it is in, its final state, its events and its loops", async () => {
  const html = await render(
    "::: diagram layers\n\n- **Orchestrator**\n  - ● → code → **review** → ◉ done\n" +
      "    - review → done: `approved`\n    - review → code: `changes`\n    - done → nowhere: x\n\n:::\n",
  );
  assert.match(html, /<div class="dg-part dg-machine" style="--dg-n: 3; --dg-loops: 1">/);
  assert.match(html, /<span class="dg-state dg-initial" data-name="code">code<\/span>/);
  assert.match(html, /<span class="dg-state dg-now" data-name="review">review<\/span>/);
  assert.match(html, /<span class="dg-state dg-final" data-name="done">done<\/span>/);
  // `approved` labels the arrow from review to done, at the edge of the second cell of three.
  assert.match(html, /<span class="dg-arrow-label" style="left: 66\.67%"><code v-pre>approved<\/code><\/span>/);
  // `changes` is a loop back from the center of review to the center of code.
  assert.match(
    html,
    /<span class="dg-loop dg-loop-back" style="left: 16\.67%; width: 33\.33%; --dg-depth: 0"><span class="dg-loop-label"><code v-pre>changes<\/code>/,
  );
  assert.doesNotMatch(html, /nowhere/, "a transition to a state that is not in the row is not drawn");
});

test("a link whose labels each name two parts is drawn as lines, with its text for a reader with no script", async () => {
  const html = await render(
    "::: diagram layers\n\n- **Sandbox**\n  - Custodian\n- ↓ Custodian → model provider · Custodian → git host\n" +
      "- **Outside**\n  - model provider\n  - git host\n\n:::\n",
  );
  const wires = [
    { from: "Custodian", to: "model provider" },
    { from: "Custodian", to: "git host" },
  ];
  assert.ok(
    html.includes(
      `<div class="dg-link dg-wires" style="--dg-wires: 2"><DiagramWires wires="${encodeURIComponent(JSON.stringify(wires))}" />` +
        '<span class="dg-wires-text">↓ Custodian → model provider · Custodian → git host</span></div>',
    ),
    html,
  );
});

test("a link can hold text and lines: the text stays, a line can have a label, and the lines have a text of their own", async () => {
  const html = await render(
    "::: diagram layers\n\n- **You**\n- ↓ you start a run · ↑ approval → You: a Gate asks you · ↓ You → approval\n" +
      "- **Orchestrator**\n  - ● → **approval** → ◉ done\n\n:::\n",
  );
  const wires = [
    { from: "approval", to: "You", label: "a Gate asks you" },
    { from: "You", to: "approval" },
  ];
  assert.ok(
    html.includes(
      `<div class="dg-link dg-wires" style="--dg-wires: 2"><DiagramWires wires="${encodeURIComponent(JSON.stringify(wires))}" />` +
        '<span class="dg-link-label">↓ you start a run</span>' +
        '<span class="dg-wires-text">↑ approval → You: a Gate asks you · ↓ You → approval</span></div>',
    ),
    html,
  );
});

test("an item that holds bands and a link is a bracket, and each band has its colour in order", async () => {
  const html = await render(
    "::: diagram layers\n\n- **You**\n- **your cluster**: `jr2 up` sets it up\n  - **Orchestrator**\n  - ↓ a Turn\n" +
      "  - **Sandbox**\n- **Outside**\n\n:::\n",
  );
  assert.ok(
    html.includes(
      '<div class="dg-bracket"><div class="dg-bracket-head" data-name="your cluster"><span class="dg-name">your cluster</span>' +
        '<span class="dg-role"><code v-pre>jr2 up</code> sets it up</span></div><div class="dg-bracket-body">' +
        '<section class="dg-band dg-tone-2"><div class="dg-head" data-name="Orchestrator">',
    ),
    html,
  );
  assert.match(html, /<section class="dg-band dg-tone-3"><div class="dg-head" data-name="Sandbox">/);
  assert.match(html, /<\/div><\/div><section class="dg-band dg-tone-last"><div class="dg-head" data-name="Outside">/);
});

test("a boundary part is a label on the border of its band, on the edge that a link crosses, not a part", async () => {
  const html = await render(
    "::: diagram layers\n\n- **Sandbox**: one pod for each Workspace\n" +
      "  - **Fence** (boundary): sends only to its Custodian\n  - **guest agent**\n\n:::\n",
  );
  assert.ok(
    html.includes(
      '<section class="dg-band dg-tone-3 dg-stack dg-fenced dg-fenced-bottom">' +
        '<div class="dg-head" data-name="Sandbox">',
    ),
    html,
  );
  assert.ok(
    html.includes(
      '<div class="dg-parts"><div class="dg-part" data-name="guest agent"><span class="dg-name">guest agent</span></div></div>' +
        '<span class="dg-boundary" data-name="Fence"><span class="dg-name">Fence</span>' +
        '<span class="dg-role">sends only to its Custodian</span></span></section>',
    ),
    html,
  );
  assert.doesNotMatch(html, /class="dg-part[^"]*" data-name="Fence"/);
  // After a link, the name of the boundary sits on the upper edge, which the lines of that link cross.
  const below = await render(
    "::: diagram layers\n\n- **You**\n- ↓ a run\n- **Sandbox**\n  - **Fence** (boundary): x\n\n:::\n",
  );
  assert.match(below, /<section class="dg-band dg-tone-3 dg-fenced">/);
  assert.doesNotMatch(below, /dg-fenced-bottom/);
});

test("a boundary part of a group is a label on the group's border, not a part", async () => {
  const html = await render(
    "::: diagram layers\n\n- **Workspace**\n  - **Sandbox**: where the Agents work\n" +
      "    - **Fence** (boundary): sends only to its Custodian\n    - **sandbox**\n\n:::\n",
  );
  assert.ok(
    html.includes(
      '<div class="dg-part dg-group dg-fenced dg-tone-3" data-name="Sandbox">' +
        '<span class="dg-name">Sandbox</span><span class="dg-role">where the Agents work</span>' +
        '<div class="dg-parts"><div class="dg-part" data-name="sandbox"><span class="dg-name">sandbox</span></div></div>' +
        '<span class="dg-boundary" data-name="Fence"><span class="dg-name">Fence</span>' +
        '<span class="dg-role">sends only to its Custodian</span></span></div>',
    ),
    html,
  );
});

test("a band of one group and one or two parts puts the parts in a column beside the group", async () => {
  const html = await render(
    "::: diagram layers\n\n- **Custodian**\n  - **Harness**\n    - coder\n  - **Effector**\n  - **proxy**\n" +
      "- **Instance**\n  - **Orchestrator**\n    - Assembly\n  - a\n  - b\n  - c\n\n:::\n",
  );
  assert.match(html, /<div class="dg-parts dg-beside" style="--dg-rows: 2"><div class="dg-part dg-group dg-tone-6"/);
  assert.equal(html.match(/dg-beside/g)?.length, 1, "a group and three parts wrap as parts do");
});

test("a link that wraps over two lines is cut as one line", async () => {
  const html = await render(
    "::: diagram layers\n\n- **Custodian**\n  - proxy\n- ↓ proxy → model provider: each model call ·\n" +
      "  proxy → git host: a\n  push\n- **Outside**\n  - model provider\n  - git host\n\n:::\n",
  );
  const wires = [
    { from: "proxy", to: "model provider", label: "each model call" },
    { from: "proxy", to: "git host", label: "a push" },
  ];
  assert.ok(html.includes(`<DiagramWires wires="${encodeURIComponent(JSON.stringify(wires))}" />`), html);
});

test("a sequence diagram draws its parts as columns, each message as an arrow, and a loop as a frame", async () => {
  const html = await render(
    "::: diagram sequence\n\n- **Orchestrator**: the state\n- **Harness**\n- **model provider**\n" +
      "- Orchestrator → Harness: the Frame\n- zero or more times\n  - model provider → Harness: a tool call\n\n:::\n",
  );
  assert.ok(html.startsWith('<figure class="dg dg-sequence"><div class="dg-seq" style="--dg-n: 3">'), html);
  // Each part of jr2 has the colour that it has in each diagram, by its name.
  assert.match(html, /<div class="dg-seq-head dg-tone-2" data-name="Orchestrator">/);
  assert.match(html, /<div class="dg-seq-head dg-tone-6" data-name="Harness">/);
  assert.match(html, /<span class="dg-life dg-tone-last" style="left: 83\.33%"><\/span>/);
  assert.ok(
    html.includes(
      '<div class="dg-msg"><span class="dg-msg-arrow dg-msg-right" style="margin-left: 16.67%; width: 33.33%">' +
        '<span class="dg-msg-label">the Frame</span></span></div>',
    ),
    html,
  );
  assert.ok(
    html.includes(
      '<div class="dg-seq-loop" style="--dg-left: 50%; --dg-right: 16.67%"><span class="dg-seq-loop-label">zero or more times</span>' +
        '<div class="dg-msg"><span class="dg-msg-arrow dg-msg-left" style="margin-left: 50%; width: 33.33%">',
    ),
    html,
  );
});

test("a graph is the MachineGraph of its example, with the graph of the Machine that it exports", async () => {
  const html = await render("::: graph @/examples/get-started/a-model-decides/anthropic/triage.ts\n\n:::\n");
  const m = /^<MachineGraph doc="([^"]+)" \/>/.exec(html);
  assert.ok(m, html);
  const graph = JSON.parse(decodeURIComponent(m[1]!)) as { title: string; nodes: { title: string }[] };
  assert.equal(graph.title, "triage");
  assert.deepEqual(
    graph.nodes.map((n) => n.title),
    ["triaging", "clarify", "accepted", "rejected"],
  );
});

test("a steps diagram is its ordered list, with the class that numbers each step", async () => {
  const html = await render("::: diagram steps\n\n1. **One.** Text.\n2. **Two.**\n\n:::\n\nAfter.\n");
  assert.ok(html.startsWith('<figure class="dg dg-steps"><ol class="dg-steps-list">\n<li><strong>One.</strong>'), html);
  assert.match(html, /<\/ol>\n<\/figure><p>After\.<\/p>/);
});

test("a container that is not a diagram layout stays text", async () => {
  assert.equal(
    await render("::: diagram graph\n\n- a\n\n:::\n"),
    "<p>::: diagram graph</p>\n<ul>\n<li>a</li>\n</ul>\n<p>:::</p>\n",
  );
});

test("the site writes sitemap.xml for its base on GitHub Pages", () => {
  assert.equal(config.base, "/jr2/");
  assert.deepEqual(config.sitemap, { hostname: "https://snapwich.github.io/jr2/" });
});
