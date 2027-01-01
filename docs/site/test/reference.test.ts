// The generated Reference covers the code it comes from (ADR-0072): each root export on the
// Authoring surface page, each command-table row on the CLI page, each route on the HTTP page, and
// each `JR2Config` field on the config page. Each list here is read from the code by another road
// than the generator's, so a generator that drops a name fails.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import ts from "typescript";
import * as surface from "@jr2/orchestrator";
import { HTTP_ROUTES, METRICS, SPANS, traceIdOf, type MetricDef, type SpanDef } from "@jr2/orchestrator/internal";
import { COMMANDS, nameOf } from "../../../packages/cli/src/command-table.ts";
import { generateReference, referenceContext, REPO } from "../build/build.ts";
import { commandAnchor } from "../build/reference/cli.ts";
import { checkVoice, seeLink, typeDocTail } from "../build/reference/context.ts";
import { firstSentence } from "../build/reference/surface.ts";
import { namedTypes, routeAnchor } from "../build/reference/http-api.ts";
import { allPages, readSitemap } from "../build/sitemap.ts";
import { sourceFile } from "../build/tsdoc.ts";

const ctx = referenceContext(REPO, allPages(await readSitemap()));
const { pages, entries } = generateReference(ctx);
const page = (slug: string) => pages.get(slug) ?? assert.fail(`no page ${slug}`);
const SURFACE = "reference/authoring-surface";
const CONFIG = "reference/config";
/** The Authoring surface's own page of a name: `type-<name>` for a type, the name for a value. */
const pageOf = (name: string, type = false) => page(`${SURFACE}/${type ? "type-" : ""}${name.toLowerCase()}`);
/** The Authoring surface's page of a group: `group-<title>`. */
const GROUP = `${SURFACE}/group-`;
const TYPES_GROUP = `${GROUP}types-these-signatures-name`;
const surfaceEntries = () => entries.get(SURFACE) ?? assert.fail("the Authoring surface has no entry pages");
const groupSlugs = () =>
  surfaceEntries()
    .filter((e) => e.slug.startsWith(GROUP))
    .map((e) => e.slug);
const entrySlugs = () =>
  surfaceEntries()
    .filter((e) => !e.slug.startsWith(GROUP))
    .map((e) => e.slug);

test("the generators report no error on the real code", () => {
  assert.deepEqual(ctx.errors, []);
});

test("each root export has its own page, and its group page and the Authoring surface contents page link to it", async () => {
  const index = await readFile(join(REPO, "packages/orchestrator/src/index.ts"), "utf8");
  const types = [...index.matchAll(/^export type \{([^}]*)\}/gm)].flatMap((m) =>
    m[1]!
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const values = Object.keys(surface);
  assert.ok(values.length + types.length > 30);
  const contents = page(SURFACE);
  const groups = groupSlugs().filter((g) => g !== TYPES_GROUP);
  for (const [name, type] of [...values.map((v) => [v, false] as const), ...types.map((t) => [t, true] as const)]) {
    const file = `${type ? "type-" : ""}${name.toLowerCase()}.md`;
    assert.match(pageOf(name, type), /^(?:Function|Constant|Class|Type), in `/, `${name} has no page of its own`);
    assert.ok(contents.includes(`[\`${name}\`](authoring-surface/${file})`), `the contents page does not list ${name}`);
    const listed = groups.filter((g) => page(g).includes(`\n- [\`${name}\`](${file}) (`));
    assert.equal(listed.length, 1, `${listed.length} group pages list ${name}`);
    // The contents page links to the group page, and the entry page links back to it.
    const group = listed[0]!.slice(SURFACE.length + 1);
    assert.ok(contents.includes(`](authoring-surface/${group}.md)\n`), `the contents page does not link to ${group}`);
    assert.ok(pageOf(name, type).includes(`](${group}.md) group of the [Authoring surface]`), `${name} names no group`);
  }
  // The contents page holds no entry: each name's signature is on its page.
  assert.doesNotMatch(contents, /^```ts$/m);
});

test("a class shows its heritage and its fields, and neither its constructor nor a value", () => {
  const text = pageOf("ProgramError");
  assert.match(
    text,
    /^class ProgramError extends Error implements Program \{\n {2}readonly name: "ProgramError";\n {2}readonly ok: boolean;$/m,
  );
  assert.doesNotMatch(text, /constructor|override/);
  // The type that a class implements has a definition on a page.
  assert.match(pageOf("CallError"), /implements CallFailure/);
  assert.match(pageOf("CallFailure", true), /Why it is a failure/);
});

test("the contents page, each group page and each entry page are short enough for one read of a file tool", () => {
  // The Authoring surface was one page of about 200 KB, which a file tool cuts off. The contents
  // page gives each group and its names; a group page gives the first sentence of the TSDoc of
  // each of its names (ADR-0072).
  for (const slug of [SURFACE, ...groupSlugs()]) {
    const size = Buffer.byteLength(page(slug));
    assert.ok(size < 25 * 1024, `${slug}.md is ${size} bytes`);
  }
  assert.ok(groupSlugs().length > 5, "the Authoring surface has no group pages");
  for (const slug of entrySlugs()) {
    const size = Buffer.byteLength(page(slug));
    assert.ok(size < 15 * 1024, `${slug}.md is ${size} bytes`);
  }
  assert.ok(!entries.has("reference/machines"), "the machines page is short, and stays one page");
});

test("each other generated Reference page is one read of a file tool, and the HTTP API page's routes are", () => {
  // ADR-0072: one read of a file tool shows about 30 KB. The HTTP API page is more, but its routes
  // come first and are less than that; the types after them are read by heading.
  const ONE_READ = 30 * 1024;
  assert.deepEqual(
    [...entries.keys()],
    [SURFACE, CONFIG, "reference/cli"],
    "only the Authoring surface, the config and the CLI have entry pages",
  );
  const split = new Set((entries.get(SURFACE) ?? []).map((e) => e.slug));
  for (const [slug, text] of pages) {
    if (slug === SURFACE || split.has(slug)) continue;
    let head = text;
    if (slug === "reference/http-api") {
      const types = text.indexOf("\n## Types\n");
      assert.ok(types > 0, "the HTTP API page has no Types section after its routes");
      head = text.slice(0, types);
    }
    const size = Buffer.byteLength(head);
    assert.ok(size < ONE_READ, `${slug}.md${head === text ? "" : " up to its Types"} is ${size} bytes`);
  }
});

test("the split Authoring surface does not send the reader to a signature on its contents page", () => {
  // The signatures are on the entry pages; the contents page and the group pages have none.
  const list = entries.get(SURFACE) ?? assert.fail("the Authoring surface has no entry pages");
  for (const slug of [SURFACE, ...list.map((e) => e.slug)])
    assert.doesNotMatch(page(slug).replace(/\s+/g, " "), /A signature (?:above|on the|or a type on the)/, slug);
  assert.match(
    pageOf("BodyAcceptsDoor", true),
    /The signature of an export, or a type that it names, names this type, so its declaration is here\. The \[Authoring surface\]\(\.\.\/authoring-surface\.md\) page lists each export\./,
  );
});

test("no line of the contents page, of a group page or of an entry page is longer than 1,000 characters", () => {
  // A file tool can cut off a long line, and a list of 60 links on one line is hard to read.
  const list = entries.get(SURFACE) ?? assert.fail("the Authoring surface has no entry pages");
  for (const slug of [SURFACE, ...list.map((e) => e.slug)])
    for (const [i, l] of page(slug).split("\n").entries())
      assert.ok(l.length <= 1000, `${slug}.md:${i + 1} is ${l.length} characters`);
});

test("a contents line is the first sentence of the TSDoc summary, as plain text", () => {
  // A colon does not end the sentence: "An invoke." alone tells nothing.
  assert.equal(
    firstSentence("Make a `command` Effect: an actor slot. It runs."),
    "Make a `command` Effect: an actor slot.",
  );
  assert.equal(firstSentence("An invoke: a lent Agent.\nMore."), "An invoke: a lent Agent.");
  assert.equal(firstSentence("The output `{ a: 1. b }` of x.\nMore."), "The output `{ a: 1. b }` of x.");
  assert.equal(firstSentence("See {@link Size} and [the guide](x.md) now"), "See `Size` and the guide now");
  assert.equal(firstSentence(undefined), undefined);
});

test("each @jr2/machines export is on its page", async () => {
  const machines = await import("@jr2/machines");
  const text = page("reference/machines");
  for (const name of Object.keys(machines)) assert.ok(text.includes(`\n### \`${name}\`\n`), name);
});

test("each export of each @jr2/orchestrator/hooks module is on its page, in the group of its module", async () => {
  // The modules a kind or a config imports; `door` is the Orchestrator's, and not on the page.
  const text = page("reference/hooks");
  const groups = text.split(/^## /m);
  for (const specifier of [
    "@jr2/orchestrator/hooks",
    ...["github", "gitlab", "slack", "discord", "webhook"].map((m) => `@jr2/orchestrator/hooks/${m}`),
  ]) {
    const mod = (await import(specifier)) as Record<string, unknown>;
    const group = groups.find((g) => g.startsWith(`\`${specifier}\`\n`)) ?? assert.fail(`no group ${specifier}`);
    for (const name of Object.keys(mod)) assert.ok(group.includes(`\n### \`${name}\`\n`), `${specifier} ${name}`);
  }
  assert.ok(!text.includes("hookParts"), "the door's module is not on the page");
});

test("each field of TaskInput is on the @jr2/machines page, with its TSDoc", async () => {
  // Read from the zod schema the type is inferred from, by its syntax alone.
  const file = join(REPO, "packages/machines/src/task.ts");
  const sf = ts.createSourceFile(file, await readFile(file, "utf8"), ts.ScriptTarget.Latest, true);
  let door: ts.ObjectLiteralExpression | undefined;
  sf.forEachChild(function find(n) {
    if (
      ts.isVariableDeclaration(n) &&
      n.name.getText() === "door" &&
      n.initializer &&
      ts.isCallExpression(n.initializer)
    )
      door = n.initializer.arguments[0] as ts.ObjectLiteralExpression;
    n.forEachChild(find);
  });
  const props = door!.properties.filter(ts.isPropertyAssignment);
  assert.ok(props.length >= 4);
  const text = page("reference/machines");
  const entry = text.slice(text.indexOf("\n### `TaskInput`\n"), text.indexOf("\n### `TaskOutput`\n"));
  assert.doesNotMatch(entry, /typeof door/);
  for (const p of props) {
    const optional = p.initializer.getText().includes(".optional()");
    const doc = ts.getJSDocCommentsAndTags(p).filter(ts.isJSDoc).at(-1);
    const first = String(doc?.comment ?? "")
      .split("\n")[0]!
      .trim();
    assert.ok(first, `${p.name.getText()} has no TSDoc`);
    assert.ok(entry.includes(`- \`${p.name.getText()}\`${optional ? " (optional)" : ""}: `), p.name.getText());
    assert.ok(entry.includes(first), `the TSDoc of ${p.name.getText()} is not on the page`);
  }
});

test("a union type lists one field list per form, and a kit type a signature names is defined", () => {
  // `PushOutput` is a union of forms; `TaskOutput` is one object, so its page lists fields.
  assert.match(
    pageOf("PushOutput", true),
    /\*\*Forms\*\*[\s\S]*- Form 1: `outcome`, `stage`, `reason`, `detail`[\s\S]*- Form 2: `outcome`, `reason`, `published`, `source`/,
  );
  // The stand-in of an open union is not a real outcome, so it is the last form of each page.
  for (const name of ["PushOutput", "CommandOutput", "HttpOutput", "DispatchOutput"]) {
    const forms = [...pageOf(name, true).matchAll(/^- Form \d+: .*\n\n\s+- `outcome`: `"(.*?)"`/gm)].map((m) => m[1]);
    assert.equal(forms.at(-1), "(a later outcome)", name);
    assert.equal(forms.indexOf("(a later outcome)"), forms.length - 1, name);
  }
  const text = page("reference/machines");
  const entry = text.slice(
    text.indexOf("\n### `TaskOutput`\n"),
    text.indexOf("\n<a id=", text.indexOf("\n### `TaskOutput`\n")),
  );
  assert.match(entry, /\*\*Fields\*\*\n\n- `branch`: `string`\n/);
  assert.match(pageOf("EventAudience", true), /^Type, in `/);
  assert.ok(page(TYPES_GROUP).includes("- [`EventAudience`](type-eventaudience.md): "));
});

test("a @see target is a sitemap page or an ADR, and anything else is an error", () => {
  const adr = ctx.adrs[0]!;
  assert.equal(typeof seeLink(ctx, "docs/reference/cli.md", "reference/machines.md"), "string");
  assert.equal(typeof seeLink(ctx, `docs/reference/decisions/${adr.file}`, "reference/machines.md"), "string");
  assert.equal(typeof seeLink(ctx, "@jr2/orchestrator/docs/reference/cli.md", "reference/machines.md"), "string");
  for (const bad of ["docs/guides/nope.md", "docs/reference/decisions/9999-nope.md", "../x.md", "https://x.dev"])
    assert.ok(typeof seeLink(ctx, bad, "reference/machines.md") === "object", bad);
});

test("a type in a Types section shows its @see links", () => {
  assert.ok(
    pageOf("EventAudience", true).includes("](../../concepts/the-menu.md)"),
    "EventAudience does not link to the Menu page",
  );
});

test("on a named type, a bad @see target and a tag the Reference drops are errors at their lines", () => {
  const errors: typeof ctx.errors = [];
  const doc = {
    summary: "A type.",
    file: "packages/orchestrator/src/x.ts",
    line: 3,
    tags: [
      { name: "see", text: "docs/concepts/no-such-page.md", line: 5 },
      { name: "deprecated", text: "gone", line: 6 },
      { name: "see", text: "docs/reference/cli.md", line: 7 },
    ],
  };
  const tail = typeDocTail({ ...ctx, errors }, doc, "reference/http-api.md");
  assert.deepEqual(
    errors.map((e) => `${e.file}:${e.line}`),
    ["packages/orchestrator/src/x.ts:6", "packages/orchestrator/src/x.ts:5"],
  );
  assert.ok(tail.join("\n").includes("](cli.md)"));
});

test("outside @jr2/orchestrator, a @see names the bundle by its package, and a docs/ path is an error", () => {
  const errors: typeof ctx.errors = [];
  const doc = {
    summary: "A type.",
    file: "packages/machines/src/x.ts",
    line: 3,
    tags: [
      { name: "see", text: "docs/reference/cli.md", line: 5 },
      { name: "see", text: "@jr2/orchestrator/docs/reference/cli.md", line: 6 },
    ],
  };
  const tail = typeDocTail({ ...ctx, errors }, doc, "reference/http-api.md");
  assert.deepEqual(
    errors.map((e) => `${e.file}:${e.line}`),
    ["packages/machines/src/x.ts:5"],
  );
  assert.equal(tail.join("\n").split("](cli.md)").length, 3);
});

test("each command-table row is on the CLI page with its anchor, and on its own page with each of its flags", () => {
  const text = page("reference/cli");
  for (const c of COMMANDS) {
    assert.ok(text.includes(`<a id="${commandAnchor(c)}"></a>\n\n### \`jr2 ${nameOf(c)}\``), nameOf(c));
    const own = page(`reference/cli/${commandAnchor(c)}`);
    assert.ok(own.includes(`<a id="${commandAnchor(c)}"></a>`), `reference/cli/${commandAnchor(c)}.md`);
    for (const f of c.flags) assert.ok(own.includes(`--${f.name}`), `${nameOf(c)} --${f.name}`);
  }
});

test("each HTTP_ROUTES row is on the HTTP page, and each type it names is defined there", () => {
  const text = page("reference/http-api");
  for (const r of HTTP_ROUTES)
    assert.ok(
      text.includes(`<a id="${routeAnchor(r)}"></a>\n\n### \`${r.method} ${r.path}\``),
      `${r.method} ${r.path}`,
    );
  for (const m of text.matchAll(/\]\(#(type-[a-z0-9-]+)\)/g))
    assert.ok(text.includes(`<a id="${m[1]}">`), `#${m[1]} is not on the page`);
  for (const name of ["RunStatus", "GateView", "MachineDoc", "AgentSurfaceView"])
    assert.ok(text.includes(`\n### \`${name}\`\n`), name);
});

test("a route that names a kit type which the internal root does not export is an error", () => {
  const route = { ...HTTP_ROUTES[0]!, response: "`AgentRunOptions`" };
  assert.throws(
    () => namedTypes(ctx, [route]),
    /a route names the type AgentRunOptions of packages\/orchestrator\/src\/turns\/actor\.ts/,
  );
});

test("each METRICS row is on the Metrics page, with its sample names, its unit and the fixed words of each label", () => {
  const text = page("reference/metrics");
  const suffixes = {
    counter: ["_total", "_created"],
    info: ["_info"],
    histogram: ["_bucket", "_count", "_sum", "_created"],
    gauge: [""],
  };
  for (const def of METRICS as readonly MetricDef[]) {
    const at = text.indexOf(`\n### \`${def.name}\`\n`);
    assert.ok(at > 0, `${def.name} has no entry`);
    const next = text.indexOf("\n### ", at + 1);
    const entry = text.slice(at, next < 0 ? undefined : next);
    assert.ok(entry.includes(def.help), `${def.name}: its help`);
    assert.ok(entry.includes(`- Type: ${def.type}\n`), `${def.name}: its type`);
    for (const s of suffixes[def.type]) assert.ok(entry.includes(`\`${def.name}${s}\``), `${def.name}${s}`);
    if (def.unit) assert.ok(entry.includes(`- Unit: ${def.unit}\n`), `${def.name}: its unit`);
    for (const label of def.labels) {
      assert.ok(entry.includes(`\`${label}\``), `${def.name}: the label ${label}`);
      for (const word of def.words?.[label] ?? [])
        assert.ok(entry.includes(`\`${word}\``), `${def.name}: the word ${word} of ${label}`);
    }
  }
  assert.match(text, /starts at 0 each time that the Orchestrator starts/);
  assert.match(text, /Each series of a counter and of a histogram has a `_created` sample/);
  assert.match(text, /counts in the same series as the word/);
  assert.match(
    text,
    /The `_bucket` line of a histogram carries an exemplar of the last value that fell in that bucket/,
  );
});

test("each SPANS row is on the Spans page, with its parent, its times, its status, each attribute and each event", () => {
  const text = page("reference/spans");
  for (const def of SPANS as readonly SpanDef[]) {
    const at = text.indexOf(`\n### \`${def.name}\`\n`);
    assert.ok(at > 0, `${def.name} has no entry`);
    const next = text.indexOf("\n### ", at + 1);
    const entry = text.slice(at, next < 0 ? undefined : next);
    for (const fact of [def.help, def.start, def.end, def.status, def.key, def.parent, def.links, ...(def.notes ?? [])])
      if (fact !== undefined) assert.ok(entry.includes(fact), `${def.name}: ${fact}`);
    for (const a of def.attributes) {
      assert.ok(entry.includes(`\`${a.name}\``), `${def.name}: the attribute ${a.name}`);
      assert.ok(entry.includes(a.help.replace(/\|/g, "\\|")), `${def.name}: the help of ${a.name}`);
    }
    for (const e of def.events) {
      assert.ok(entry.includes(`- \`${e.name}\`: ${e.help}`), `${def.name}: the event ${e.name}`);
      for (const a of e.attributes) assert.ok(entry.includes(`\`${a.name}\``), `${def.name}: ${e.name} ${a.name}`);
    }
  }
  const id = "0b6e0c8e-4f0b-4c4e-9a7a-6a1f2d3c4b5a";
  assert.equal(traceIdOf(id), id.replaceAll("-", ""));
  assert.ok(text.includes(`\`${traceIdOf(id)}\``), "the trace id of a run is its run id with no dashes");
  assert.match(text, /starts when the model's answer asked for the call, not when the call ran/);
  assert.match(text, /A standing run sends no span/);
  assert.match(text, /A restart of the Orchestrator loses them/);
  assert.match(
    text,
    /A Turn that was open when the endpoint was set has no `tool` or `pick` spans and no `compaction` events\. Its span has no model, its `jr2\.instance_id` is the Instance ID of its invocation, and its `jr2\.usage\.complete` is false\./,
  );
  assert.match(text, /The Working tools of a guest harness are one fixed list of the tools of the pinned `claude`/);
  assert.match(text, /A call of another tool of Claude Code gives `tool other`/);
  assert.match(text, /A Gate that hears only Hooks has no span\./);
  assert.match(text, /in development and can change/);
});

test("each JR2Config field, nested, is on a config page, and keeps its anchor on the contents page", () => {
  const { checker } = ctx.program;
  const config = sourceFile(ctx.program, "packages/orchestrator/src/config/config.ts");
  const decl = config.statements.find(
    (s): s is ts.TypeAliasDeclaration => ts.isTypeAliasDeclaration(s) && s.name.text === "JR2Config",
  )!;
  // The contents page holds each top-level field; the page of each top-level field holds its fields.
  const text = [page(CONFIG), ...(entries.get(CONFIG) ?? []).map((e) => page(e.slug))].join("\n");
  const opened = new Set<string>();
  const visit = (type: ts.Type, path: string, depth: number) => {
    if (depth > 6) return;
    type = checker.getNonNullableType(type);
    if (checker.isArrayType(type))
      return visit(checker.getTypeArguments(type as ts.TypeReference)[0]!, `${path}[]`, depth);
    const index = type.getStringIndexType();
    if (index && type.getProperties().length === 0) return visit(index, `${path}.<name>`, depth);
    if (type.isUnion() && type.types.every((t) => t.flags & ts.TypeFlags.Object)) {
      // One of several objects: its fields are listed inside the field, by name.
      for (const t of type.types)
        for (const p of t.getProperties()) assert.ok(text.includes(`\`${p.name}\``), `${path}: ${p.name}`);
      return;
    }
    if (!(type.flags & ts.TypeFlags.Object) || type.getCallSignatures().length) return;
    const props = type.getProperties();
    // A type the Authoring surface documents (Size) is linked, not opened.
    if (depth > 0 && type.aliasSymbol && ctx.names.get(type.aliasSymbol.name)?.page.startsWith(`${SURFACE}/`)) return;
    // A type of another package, or of the Hook kinds (a Hook, which a kind's constructor makes,
    // ADR-0078), is a value the config holds, not fields it writes: the page does not open it.
    const home = type.aliasSymbol?.declarations?.[0]?.getSourceFile().fileName ?? "";
    const foreign =
      !home.includes("/packages/orchestrator/") || home.includes("/packages/orchestrator/src/hook-kinds/");
    if (depth > 0 && home !== "" && foreign) return;
    // A config type that two fields use (Scopes) is opened at the first and linked at the next.
    const alias = type.aliasSymbol?.name;
    if (depth > 0 && alias !== undefined && ctx.names.get(alias)?.page.startsWith(`${CONFIG}/`)) {
      if (opened.has(alias)) return;
      opened.add(alias);
    }
    for (const p of props) {
      const child = path ? `${path}.${p.name}` : p.name;
      assert.ok(text.includes(`\`${child}\`\n`), `${child} is not on the page`);
      visit(checker.getTypeOfSymbol(p), child, depth + 1);
    }
  };
  visit(checker.getTypeAtLocation(decl.name), "", 0);
  // A link to `config.md#<field>` finds each field, on the contents page, with a link to its page.
  const contents = page(CONFIG);
  for (const e of entries.get(CONFIG) ?? [])
    for (const m of page(e.slug).matchAll(/<a id="([^"]+)"><\/a>/g)) {
      const at = `<a id="${m[1]}"></a>`;
      assert.ok(contents.includes(at), `#${m[1]} of ${e.slug}.md is not on the contents page`);
    }
});

test("each kit type that a signature or a field on a surface page shows has an anchor on a Reference page", () => {
  // The names the kit's own sources declare as types, read from every file of the program.
  const kit = new Set<string>();
  for (const sf of ctx.program.program.getSourceFiles()) {
    const file = sf.fileName.slice(REPO.length);
    if (!file.startsWith("packages/") || file.includes("node_modules")) continue;
    for (const s of sf.statements)
      if (ts.isTypeAliasDeclaration(s) || ts.isInterfaceDeclaration(s)) kit.add(s.name.text);
  }
  const anchors = new Set(
    [...pages.values()].flatMap((t) => [...t.matchAll(/<a id="([^"]+)"><\/a>/g)].map((m) => m[1]!)),
  );
  // The Authoring surface is its entry pages; the machines and hooks pages are one page each.
  const surfacePages = (entries.get(SURFACE) ?? []).map((e) => page(e.slug));
  for (const [slug, texts] of [
    [SURFACE, surfacePages],
    ["reference/machines", [page("reference/machines")]],
    ["reference/hooks", [page("reference/hooks")]],
  ] as const) {
    // The type plumbing is shown as its declarations alone; what those name is the kit's machinery.
    // An example is the author's own code, with its own type names.
    const text = texts
      .filter((t) => !t.includes("It is type plumbing"))
      .map((t) => t.split("**Type plumbing.**")[0]!)
      .join("\n")
      .replace(/\*\*Example\*\*\n\n```ts\n[\s\S]*?^```$/gm, "");
    const shown = [
      ...[...text.matchAll(/^```ts\n([\s\S]*?)^```$/gm)].map((m) => m[1]!),
      ...[...text.matchAll(/^\s*- `[^`]+`(?: \(optional\))?: (?:\[`([^`]+)`\]\([^)]*\)|`([^`]+)`)$/gm)].map(
        (m) => m[1] ?? m[2]!,
      ),
    ];
    const names = new Set(shown.flatMap((s) => [...s.matchAll(/\b[A-Z][A-Za-z0-9]*\b/g)].map((m) => m[0])));
    for (const name of names) {
      if (!kit.has(name)) continue;
      assert.ok(
        ctx.names.has(name) || anchors.has(`type-${name.toLowerCase()}`),
        `${slug} shows the kit type ${name}, and no Reference page defines it`,
      );
    }
  }
});

test("the TSDoc a Reference page shows names no repo path and no commit", () => {
  const errors: typeof ctx.errors = [];
  checkVoice(
    { ...ctx, errors },
    {
      summary: "Reads `ambient.ts` (the baba71f incident), see test/door-types.test.ts.",
      tags: [
        { name: "remarks", text: "Set it in jr2.config.ts, and read AGENTS.md.", line: 4 },
        { name: "example", text: "```ts\nimport x from './x.ts';\n```", line: 5 },
        { name: "see", text: "docs/concepts/effects.md", line: 8 },
      ],
      file: "packages/x/src/x.ts",
      line: 2,
    },
  );
  assert.deepEqual(
    errors.map((e) => `${e.line}: ${/names (\S+),/.exec(e.message)?.[1]}`),
    ["2: ambient.ts", "2: test/door-types.test.ts", "2: baba71f"],
  );
});

test("a type marked @internal is listed with its declaration alone", () => {
  const types = page(TYPES_GROUP);
  const plumbing = types.slice(types.indexOf("**Type plumbing.**"));
  assert.ok(plumbing.includes("[`BodyAcceptsDoor`](type-bodyacceptsdoor.md)"), "it is not listed");
  // Its page is the line that says what it is, and its declaration: no TSDoc, no fields.
  const own = pageOf("BodyAcceptsDoor", true);
  assert.match(own, /^Type, in `[^`]+`\. It is type plumbing: [^\n]*\n\n```ts\n[\s\S]*\n```\n$/);
  for (const e of entries.get(SURFACE) ?? []) assert.doesNotMatch(page(e.slug), /door-types\.test\.ts|claim 1/);
});

test("the Reference tells that the fields of `Workspaced` are the fields of the run input", () => {
  assert.ok(pageOf("Workspaced", true).includes("each field of [`WithoutEmptyIndex`](type-withoutemptyindex.md)"));
  const base = pageOf("WithoutEmptyIndex", true);
  assert.ok(!base.includes("It is type plumbing"), "its page shows only the declaration");
  assert.ok(base.includes("The fields of the run input `T`."), "its page does not say what its fields are");
});
