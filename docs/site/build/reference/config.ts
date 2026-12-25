// The `jr2.config.ts` pages (ADR-0072): every field of `JR2Config`, nested, in declared order — its
// path, its type, whether it is required, its default where the TSDoc states one, and its TSDoc.
// The walk follows the declared types: an object, a list of objects, a map of objects, and a type
// alias the config module declares are opened; a type on the Authoring surface (`Size`) is linked.
//
// One page of all the fields is more than one read of a file tool, so the page is split, as the
// Authoring surface is. `reference/config.md` is the contents page: each field, with its anchor and
// the first sentence of its TSDoc, and a link to its page. Each top-level field has a page of its
// own, `reference/config/<field>.md`, with its nested fields in full. Each field keeps its anchor on
// the contents page, so a link to `config.md#<field>` still finds it.

import ts from "typescript";
import { anchor, code, maskCode } from "../markdown.ts";
import { docOf, renderInline, sourceFile, typeText, isKitSource, type Doc } from "../tsdoc.ts";
import { relativeHref } from "../links.ts";
import { anchorOf, checkVoice, linkAdrMentions, linker, renderProse, seeAlso, type RefContext } from "./context.ts";
import { firstSentence, type EntryPage } from "./surface.ts";

export const CONFIG_PAGE = "reference/config.md";
/** What the AGENTS.md block says that the folder of the config's field pages holds. */
export const CONFIG_FOLDER_NOTE = "one file per top-level field";
const CONFIG_FILE = "packages/orchestrator/src/config/config.ts";

/** The page of a top-level field, which also holds each field nested in it. */
const fieldPage = (top: string) => `reference/config/${anchorOf(top)}.md`;

type Field = {
  path: string;
  anchor: string;
  /** The page that holds the field in full: the page of its top-level field. */
  page: string;
  type: string;
  optional: boolean;
  doc?: Doc;
  /** The alternatives of a field that is one of several objects, rendered inside it. */
  forms?: Field[][];
  depth: number;
};

/** How a type node opens: the members it holds, and the path suffix that reaches them. */
type Opened = { members: ts.TypeElement[]; suffix: string; via?: string } | { forms: ts.TypeElement[][] } | undefined;

function aliasOf(ctx: RefContext, node: ts.TypeReferenceNode): ts.TypeAliasDeclaration | undefined {
  const { checker } = ctx.program;
  let sym = checker.getSymbolAtLocation(node.typeName);
  if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
  const d = sym?.declarations?.[0];
  return d && ts.isTypeAliasDeclaration(d) && isKitSource(ctx.program, d) ? d : undefined;
}

/** The members of an object type node: a literal, an intersection of them, or an alias the config
 * module declares that is one. */
function membersOf(ctx: RefContext, node: ts.TypeNode): ts.TypeElement[] | undefined {
  if (ts.isTypeLiteralNode(node)) return [...node.members];
  if (ts.isParenthesizedTypeNode(node)) return membersOf(ctx, node.type);
  if (ts.isIntersectionTypeNode(node)) {
    const parts = node.types.map((t) => membersOf(ctx, t));
    return parts.every(Boolean) ? parts.flatMap((p) => p!) : undefined;
  }
  if (ts.isTypeReferenceNode(node) && !ctx.names.has(node.typeName.getText())) {
    const alias = aliasOf(ctx, node);
    if (alias && alias.getSourceFile().fileName.endsWith(CONFIG_FILE)) return membersOf(ctx, alias.type);
  }
  return undefined;
}

function open(ctx: RefContext, node: ts.TypeNode): Opened {
  if (ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.ReadonlyKeyword) return open(ctx, node.type);
  if (ts.isArrayTypeNode(node)) {
    const m = membersOf(ctx, node.elementType);
    return m && { members: m, suffix: "[]" };
  }
  if (ts.isTypeReferenceNode(node)) {
    const name = node.typeName.getText();
    const args = node.typeArguments ?? [];
    if (name === "Readonly" && args[0]) return open(ctx, args[0]);
    if (name === "Record" && args[1]) {
      const m = membersOf(ctx, args[1]);
      return m && { members: m, suffix: ".<name>" };
    }
  }
  if (ts.isUnionTypeNode(node)) {
    const forms = node.types.map((t) => membersOf(ctx, t));
    if (forms.every(Boolean) && forms.length > 1) return { forms: forms as ts.TypeElement[][] };
  }
  const m = membersOf(ctx, node);
  return m && { members: m, suffix: "" };
}

/** The type names a field's type node names, for `{@link}` to land on the field. */
function namedTypes(node: ts.TypeNode): string[] {
  const out: string[] = [];
  const walk = (n: ts.Node) => {
    if (ts.isTypeReferenceNode(n)) out.push(n.typeName.getText());
    ts.forEachChild(n, walk);
  };
  walk(node);
  return out;
}

function walk(
  ctx: RefContext,
  members: readonly ts.TypeElement[],
  prefix: string,
  depth: number,
  out: Field[],
  page?: string,
) {
  for (const m of members) {
    if (!ts.isPropertySignature(m) || !m.type) continue;
    const name = m.name.getText();
    const path = prefix ? `${prefix}.${name}` : name;
    const home = page ?? fieldPage(path);
    const opened = open(ctx, m.type);
    const doc = docOf(ctx.program, m);
    const literal = ts.isTypeLiteralNode(m.type);
    const field: Field = {
      path,
      anchor: anchorOf(path.replace(/\[\]/g, "").replace(/<name>/g, "name")),
      page: home,
      type: literal || (opened && "forms" in opened) ? "object" : typeText(m.type),
      optional: !!m.questionToken,
      ...(doc ? { doc } : {}),
      depth,
    };
    for (const t of namedTypes(m.type))
      if (!ctx.names.has(t) && !/^(Readonly|Record)$/.test(t)) ctx.names.set(t, { page: home, anchor: field.anchor });
    if (opened && "forms" in opened) {
      field.forms = opened.forms.map((form) => {
        const sub: Field[] = [];
        walk(ctx, form, "", depth + 1, sub, home);
        return sub;
      });
    }
    out.push(field);
    if (opened && "members" in opened) walk(ctx, opened.members, path + opened.suffix, depth + 1, out, home);
  }
}

/** The fields of `JR2Config`, in the order a reader meets them. Fills `ctx.names` with the config
 * types a TSDoc links to. */
export function readConfig(ctx: RefContext): Field[] {
  const sf = sourceFile(ctx.program, CONFIG_FILE);
  const decl = sf.statements.find(
    (s): s is ts.TypeAliasDeclaration => ts.isTypeAliasDeclaration(s) && s.name.text === "JR2Config",
  );
  if (!decl) throw new Error("docs:build: JR2Config is not in config.ts");
  ctx.names.set("JR2Config", ctx.names.get("JR2Config") ?? { page: CONFIG_PAGE, anchor: "jr2config" });
  const out: Field[] = [];
  walk(ctx, membersOf(ctx, decl.type) ?? [], "", 0, out);
  return out;
}

/** The default a field's TSDoc states, the sentence that starts `Default:`, and the summary
 * without that sentence. The page shows the default once, in the field's facts. */
export function splitDefault(summary: string): { def?: string; rest: string } {
  const masked = maskCode(summary);
  const at = masked.indexOf("Default:");
  if (at < 0) return { rest: summary };
  const from = at + "Default:".length;
  const stop = /\.(?=\s|$)/.exec(masked.slice(from));
  const end = stop ? from + stop.index : summary.length;
  const def = summary
    .slice(from, end)
    .replace(/\s*\n\s*/g, " ")
    .trim();
  const after = summary.slice(stop ? end + 1 : end).replace(/^[ \t]*\n?[ \t]*/, "");
  const before = summary.slice(0, at).replace(/[ \t]+$/, "");
  const rest = before && after && !before.endsWith("\n") ? `${before} ${after}` : before + after;
  return { def, rest: rest.trim() };
}

/** A TSDoc text as the field's prose on its page, where a `{@link}` to the field's own section is
 * plain code: a link to the section the reader is in leads nowhere. */
function fieldProse(ctx: RefContext, text: string, f: Field): string {
  const link = linker(ctx, f.page);
  const to = (name: string) => {
    const at = ctx.names.get(name);
    return at && at.page === f.page && at.anchor === f.anchor ? undefined : link(name);
  };
  return linkAdrMentions(ctx, renderInline(text, to), f.page);
}

function renderForms(ctx: RefContext, forms: Field[][]): string {
  return forms
    .map((form, i) => {
      const keys = form.map((f) => code(f.path)).join(", ");
      const items = form.map((f) => {
        checkVoice(ctx, f.doc);
        const doc = f.doc?.summary ? `: ${fieldProse(ctx, f.doc.summary.replace(/\s*\n\s*/g, " "), f)}` : "";
        return `  - ${code(f.path)}${f.optional ? " (optional)" : ""}, ${code(f.type)}${doc}`;
      });
      return `- Form ${i + 1}: ${keys}\n${items.join("\n")}`;
    })
    .join("\n");
}

/** One field on its page. The top-level field is the page's own subject, under its H1, so it has
 * no heading; each field nested in it has an H2. */
function renderField(ctx: RefContext, f: Field): string {
  const link = linker(ctx, f.page);
  const { def, rest: summary } = splitDefault(f.doc?.summary ?? "");
  const named = ctx.names.get(f.type);
  const type = named && named.page !== f.page ? `[${code(f.type)}](${link(f.type)})` : code(f.type);
  const facts = [
    `- Type: ${type}`,
    `- Required: ${f.optional ? "no" : "yes"}`,
    ...(def ? [`- Default: ${renderInline(def, link)}`] : []),
  ];
  const head = f.depth === 0 ? anchor(f.anchor) : `${anchor(f.anchor)}\n\n## ${code(f.path)}`;
  const parts = [head, facts.join("\n")];
  checkVoice(ctx, f.doc);
  if (summary) parts.push(fieldProse(ctx, summary, f));
  if (f.forms) parts.push(`It is one of these objects:\n\n${renderForms(ctx, f.forms)}`);
  return parts.join("\n\n");
}

/** The first sentence of a field's TSDoc, without its default, as one line. */
const summaryOf = (f: Field) => firstSentence(splitDefault(f.doc?.summary ?? "").rest);

/** The contents page and the page of each top-level field. The contents page's intro is
 * `JR2Config`'s own TSDoc, its example and its `@see` links. */
export function renderConfig(ctx: RefContext, fields: Field[]): { body: string; entries: EntryPage[] } {
  const sf = sourceFile(ctx.program, CONFIG_FILE);
  const decl = sf.statements.find((s) => ts.isTypeAliasDeclaration(s) && s.name.text === "JR2Config")!;
  const doc = docOf(ctx.program, decl);
  const intro: string[] = [
    `An Instance's config is the default export of its ${code("jr2.config.ts")}: a ${code("JR2Config")}, written with ${code("defineConfig")}. Each field below has its path, as in ${code("git.credentials[].match")}, where ${code("[]")} is each entry of a list and ${code("<name>")} is each key of a map.`,
  ];
  checkVoice(ctx, doc);
  if (doc?.summary) intro.push(renderProse(ctx, doc.summary, CONFIG_PAGE));
  for (const t of doc?.tags.filter((t) => t.name === "example") ?? []) intro.push(`**Example**\n\n${t.text.trim()}`);
  const see = seeAlso(ctx, doc, CONFIG_PAGE);
  if (see) intro.push(see);
  intro.push(
    `This page lists each field with the first sentence of its TSDoc. Each top-level field has a page of its own, in ${code("config/")}, which gives each field in it its type, whether it is required, its default, and its full TSDoc.`,
  );

  const tops: Field[][] = [];
  for (const f of fields) {
    if (f.depth === 0) tops.push([f]);
    else tops[tops.length - 1]!.push(f);
  }
  const index = tops.map(([top]) => `[${code(top!.path)}](#${top!.anchor})`);
  const entries: EntryPage[] = [];
  const sections = tops.map((group) => {
    const top = group[0]!;
    const href = relativeHref(CONFIG_PAGE, top.page);
    const line = (f: Field) => {
      const summary = summaryOf(f);
      return `- ${anchor(f.anchor)}[${code(f.path)}](${href}#${f.anchor})${summary ? `: ${summary}` : ""}`;
    };
    const back = `This page is one field of ${code("jr2.config.ts")}. The [${code("jr2.config.ts")}](${relativeHref(top.page, CONFIG_PAGE)}) page lists each field.`;
    entries.push({
      slug: top.page.replace(/\.md$/, ""),
      title: `jr2.config.ts: ${top.path}`,
      heading: `${code(top.path)} in ${code("jr2.config.ts")}`,
      description: summaryOf(top) ?? `The field ${top.path} of jr2.config.ts.`,
      body: [back, ...group.map((f) => renderField(ctx, f))].join("\n\n") + "\n",
    });
    const nested = group.slice(1).map(line);
    return [
      `${anchor(top.anchor)}\n\n## ${code(top.path)}`,
      [`- Page: [${code(top.path)}](${href})${summaryOf(top) ? `: ${summaryOf(top)}` : ""}`, ...nested].join("\n"),
    ].join("\n\n");
  });
  return { body: [...intro, `Fields: ${index.join(", ")}.`, ...sections].join("\n\n") + "\n", entries };
}
