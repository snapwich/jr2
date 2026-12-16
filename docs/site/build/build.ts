// docs:build (ADR-0072): assemble the docs bundle that `@jr2/orchestrator` ships. Its inputs are
// the pages in docs/site, the Reference generated from the code, GLOSSARY.md and docs/adr; its
// output is plain CommonMark + GFM at the sitemap's paths, every ADR under reference/decisions/,
// `llms.txt`, and `agents-block.md`. The whole bundle is made in memory and checked — the source
// format, the titles, every link — and written only when nothing failed, so a failed build leaves
// no half bundle behind.
//
// --partial is for the time before every page exists: a sitemap page with no file is skipped, and
// a link to it counts as resolved. The default is strict, and a missing page fails it.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { agentsBlock, llmsTxt, type Described } from "./indexes.ts";
import { rewriteLinks, type DocsSet } from "./links.ts";
import { anchorsIn, pageHead, parseFrontmatter, type BuildError } from "./markdown.ts";
import { CLI_FOLDER_NOTE, CLI_PAGE, renderCli } from "./reference/cli.ts";
import { CONFIG_FOLDER_NOTE, CONFIG_PAGE, readConfig, renderConfig } from "./reference/config.ts";
import { readAdrs, type RefContext } from "./reference/context.ts";
import { GLOSSARY_PAGE, renderDecisions, renderGlossary } from "./reference/glossary.ts";
import { HTTP_PAGE, renderHttp } from "./reference/http-api.ts";
import { EVENTS_PAGE, readMechanismEvents, renderMechanismEvents } from "./reference/mechanism-events.ts";
import { METRICS_PAGE, renderMetrics } from "./reference/metrics.ts";
import { renderSpans, SPANS_PAGE } from "./reference/spans.ts";
import { examplesOf, readModules, readSurface, renderSurface, type EntryPage } from "./reference/surface.ts";
import { allPages, readSitemap, type Page } from "./sitemap.ts";
import { createProgram, HOOKS_MODULES, type Program } from "./tsdoc.ts";
import { generatorSyntax, headingOnes, toPlainMarkdown } from "./vitepress.ts";

export const REPO = fileURLToPath(new URL("../../../", import.meta.url));
export const DEFAULT_OUT = join(REPO, "packages/orchestrator/docs");

export type BuildOptions = {
  /** The repo root. */
  repo?: string;
  /** The folder of the hand-written pages and sitemap.json. Its pages resolve their links as
   * pages of docs/site. */
  site?: string;
  /** Skip a sitemap page that has no file, and let a link to it resolve. */
  partial?: boolean;
};

export type BuildResult = {
  /** Every bundle file, by its bundle path. */
  files: Map<string, string>;
  /** The sitemap pages --partial skipped. */
  skipped: string[];
  errors: BuildError[];
};

/** The generated Reference pages: what each says it holds. */
const GENERATED: Record<string, string> = {
  "reference/authoring-surface":
    "Every name that @jr2/orchestrator exports from its root, by group, with a link to its page: its signature, its TSDoc, and an example.",
  "reference/machines": "The Machines that @jr2/machines ships: their input, their output, and their Open parts.",
  "reference/hooks":
    "Every name that @jr2/orchestrator/hooks exports: the interface of a Hook kind, the kinds that jr2 ships, and webhook().",
  "reference/config":
    "Every field of jr2.config.ts, with a link to the page of its top-level field: its type, whether it is required, its default, and what it does.",
  "reference/cli":
    "Every jr2 command, with a link to its page: its synopsis, its arguments, flags and env vars, and what it prints.",
  "reference/http-api":
    "Every route of the Orchestrator's HTTP API, by access band, and the types of its bodies and answers.",
  "reference/mechanism-events": "The events that jr2 itself sends into every jr2Setup Machine, and their payloads.",
  "reference/metrics":
    "Every metric that the Orchestrator serves: its sample names, its type, its unit, its labels with their fixed words, and what it counts.",
  "reference/spans":
    "Every span of a run that the Orchestrator sends to a trace store: its name, its parent, its times, its attributes, its events and its status.",
  "reference/glossary": "The terms of jr2: what each one means, and the words to avoid.",
  "reference/decisions": "Every architecture decision record of jr2, by number.",
};

/** What the AGENTS.md block says that the folder of a split generated page holds, by its page. */
const FOLDER_NOTES: Record<string, string> = { [CONFIG_PAGE]: CONFIG_FOLDER_NOTE, [CLI_PAGE]: CLI_FOLDER_NOTE };

const programs = new Map<string, Program>();

/** The compiler program over the repo's sources. One build process makes it once. */
function programFor(repo: string): Program {
  let p = programs.get(repo);
  if (!p) programs.set(repo, (p = createProgram(repo)));
  return p;
}

export function kitVersion(repo: string): string {
  return (JSON.parse(readFileSync(join(repo, "packages/orchestrator/package.json"), "utf8")) as { version: string })
    .version;
}

type Source = { page: Page; file: string; title: string; description: string; body: string; bodyLine: number };

/** Read and check one hand-written page: its frontmatter, its title, and the source format. */
function readPage(page: Page, site: string, errors: BuildError[]): Source | undefined {
  const file = `docs/site/${page.slug}.md`;
  const text = readFileSync(join(site, `${page.slug}.md`), "utf8");
  const fm = parseFrontmatter(text);
  const err = (line: number, message: string) => errors.push({ file, line, message });
  if (!fm) return (err(1, "a page starts with frontmatter that holds its title and description"), undefined);
  for (const e of fm.errors) err(1, e);
  const keys = Object.keys(fm.data).sort();
  if (keys.join(",") !== "description,title")
    err(1, `the frontmatter holds title and description and nothing else, not: ${keys.join(", ") || "nothing"}`);
  if (fm.data.title !== undefined && fm.data.title !== page.title)
    err(2, `the title "${fm.data.title}" is not the sitemap's "${page.title}"`);
  errors.push(...generatorSyntax(fm.body, file, fm.bodyLine), ...headingOnes(fm.body, file, fm.bodyLine));
  return {
    page,
    file,
    title: page.title,
    description: fm.data.description ?? "",
    body: fm.body,
    bodyLine: fm.bodyLine,
  };
}

/** The Reference context: the program, the docs set's pages and ADRs, and the names each page
 * documents. */
export function referenceContext(repo: string, pages: readonly Page[]): RefContext {
  return { repo, program: programFor(repo), pages, adrs: readAdrs(repo), names: new Map(), errors: [] };
}

/** The text that heads each module's group on the `@jr2/orchestrator/hooks` page. */
const HOOKS_INTROS: Record<(typeof HOOKS_MODULES)[number], string> = {
  index:
    "The interface between the door of a Hook and a kind: `defineHookKind`, which makes a kind, the types of a kind, the helpers that read a request, and `HookKinds`, to which each kind adds its id and its payloads.",
  github: "The kind of GitHub. It verifies with `mac`, over the raw body.",
  gitlab: "The kind of GitLab. It verifies with `token`, in the header `X-Gitlab-Token`.",
  slack:
    "The kind of one Slack app: its slash commands, its clicks and its Events API. It verifies with `mac`, over the signed time and the body.",
  discord:
    "The kind of a Discord application's Interactions Endpoint URL. It verifies with `ed25519`, over the signed time and the body.",
  webhook:
    "`webhook()` makes a kind from data, for a service that has no kind: a verifier over the raw body, the event key, the delivery id, `onBehalfOf`, and a schema for each event.",
};

/** The surface pages that are split into a contents page and a folder of group and entry pages, by slug,
 * and what the AGENTS.md block says that the folder holds. The Authoring surface is too long for
 * one read of a file tool (about 200 KB as one page). The machines page is short. */
export const SPLIT: Record<string, string> = {
  "reference/authoring-surface": "one file per group, export and type",
};

export type GeneratedReference = {
  /** Each Reference page's body, by slug: the sitemap's pages and their entry pages. */
  pages: Map<string, string>;
  /** The entry pages of each contents page, by the contents page's slug. */
  entries: Map<string, EntryPage[]>;
  examples: { page: string; name: string; code: string }[];
};

/** The Reference pages, by slug, and the examples the surface pages carry. */
export function generateReference(ctx: RefContext): GeneratedReference {
  const read = (root: string, slug: string) => readSurface(ctx, root, `${slug}.md`, slug in SPLIT);
  const surface = read("packages/orchestrator/src/index.ts", "reference/authoring-surface");
  const machines = read("packages/machines/src/index.ts", "reference/machines");
  const hooks = readModules(
    ctx,
    HOOKS_MODULES.map((m) => ({
      root: `packages/orchestrator/src/hook-kinds/${m}.ts`,
      specifier: m === "index" ? "@jr2/orchestrator/hooks" : `@jr2/orchestrator/hooks/${m}`,
      intro: HOOKS_INTROS[m],
    })),
    "reference/hooks.md",
  );
  const config = readConfig(ctx);
  const configPages = renderConfig(ctx, config);
  const cliPages = renderCli(ctx);
  const events = readMechanismEvents(ctx);
  const surfacePages = renderSurface(
    ctx,
    surface,
    "The [Authoring surface](glossary.md#authoring-surface) is every name that `@jr2/orchestrator` exports from its root, and nothing else: a workflow module and `jr2.config.ts` import only these names. The groups and their order are those of the root's `src/index.ts`. This page gives each group its description and its names. Each group has a page of its own, in `authoring-surface/`, which gives each name of the group its kind and the first sentence of its TSDoc. Each name has a page of its own, in the same folder, with the file that declares it, its signature, and its TSDoc.",
  );
  const machinesPages = renderSurface(
    ctx,
    machines,
    "`@jr2/machines` ships Machines, not Workflows. A Machine becomes a Workflow when a file in the Instance's `workflows/` folder exports it, with each [Open](glossary.md#open) part bound by [`customize`](authoring-surface/customize.md). Install it beside `@jr2/orchestrator`, at the same version: it is a peer of the kit, never a copy of it.",
  );
  const hooksPages = renderSurface(
    ctx,
    hooks,
    "`@jr2/orchestrator/hooks` is the interface of a [Hook kind](glossary.md#hook-kind), and the kinds that jr2 ships. `jr2.config.ts` imports a kind to declare a [Hook](glossary.md#hook), and a workflow module imports a kind's types for the handlers of a Gate slot or a Source. It is part of `@jr2/orchestrator`, so an Instance installs nothing more. A kind from another package has a peer dependency on `@jr2/orchestrator` and states `api: 1`. Each group of this page is one module that you import.",
  );
  const pages = new Map<string, string>([
    ["reference/authoring-surface", surfacePages.body],
    ["reference/machines", machinesPages.body],
    ["reference/hooks", hooksPages.body],
    [CONFIG_PAGE.replace(/\.md$/, ""), configPages.body],
    [CLI_PAGE.replace(/\.md$/, ""), cliPages.body],
    [HTTP_PAGE.replace(/\.md$/, ""), renderHttp(ctx)],
    [EVENTS_PAGE.replace(/\.md$/, ""), renderMechanismEvents(ctx, events)],
    [METRICS_PAGE.replace(/\.md$/, ""), renderMetrics(ctx)],
    [SPANS_PAGE.replace(/\.md$/, ""), renderSpans(ctx)],
  ]);
  const entries = new Map<string, EntryPage[]>();
  for (const [slug, p] of [
    ["reference/authoring-surface", surfacePages],
    ["reference/machines", machinesPages],
    [CONFIG_PAGE.replace(/\.md$/, ""), configPages],
    [CLI_PAGE.replace(/\.md$/, ""), cliPages],
  ] as const) {
    if (!p.entries.length) continue;
    entries.set(slug, p.entries);
    for (const e of p.entries) {
      if (pages.has(e.slug))
        ctx.errors.push({ file: `${slug}.md (generated)`, line: 1, message: `two pages are ${e.slug}.md` });
      pages.set(e.slug, e.body);
    }
  }
  const examples = [
    ...examplesOf(ctx, surface).map((e) => ({ page: surface.page, ...e })),
    ...examplesOf(ctx, machines).map((e) => ({ page: machines.page, ...e })),
    ...examplesOf(ctx, hooks).map((e) => ({ page: hooks.page, ...e })),
  ];
  return { pages, entries, examples };
}

/** Assemble the bundle in memory. Nothing is written. */
export async function buildDocs(opts: BuildOptions = {}): Promise<BuildResult> {
  const repo = resolve(opts.repo ?? REPO);
  const site = resolve(opts.site ?? join(repo, "docs/site"));
  const map = await readSitemap(pathToFileURL(join(site, "sitemap.json")));
  const version = kitVersion(repo);
  const errors: BuildError[] = [];
  const pages = allPages(map);

  // The hand-written pages, read and checked.
  const sources: Source[] = [];
  const skipped: string[] = [];
  for (const page of pages.filter((p) => p.source === "page")) {
    if (!existsSync(join(site, `${page.slug}.md`))) {
      if (opts.partial) skipped.push(page.slug);
      else
        errors.push({
          file: `docs/site/${page.slug}.md`,
          line: 1,
          message: `sitemap.json names the page ${page.slug}, and it has no file (build with --partial to skip it)`,
        });
      continue;
    }
    const s = readPage(page, site, errors);
    if (s) sources.push(s);
  }

  // The generated pages.
  const ctx = referenceContext(repo, pages);
  const reference = generateReference(ctx);
  errors.push(...ctx.errors);
  const glossary = renderGlossary(readFileSync(join(repo, "GLOSSARY.md"), "utf8"));
  for (const e of glossary.errors) errors.push({ file: "GLOSSARY.md", line: 1, message: e });
  reference.pages.set("reference/glossary", glossary.body);
  reference.pages.set("reference/decisions", renderDecisions(ctx.adrs));
  const entryPages = new Map([...reference.entries.values()].flat().map((e) => [e.slug, e]));
  for (const p of pages.filter((p) => p.source === "generated"))
    if (!reference.pages.has(p.slug) || !GENERATED[p.slug])
      errors.push({ file: "docs/site/sitemap.json", line: 1, message: `no generator makes the page ${p.slug}` });

  // The docs set the links resolve in.
  const adrFiles = ctx.adrs.map((a) => a.file);
  const bundle = new Set<string>([
    ...sources.map((s) => `${s.page.slug}.md`),
    ...[...reference.pages.keys()].map((slug) => `${slug}.md`),
    ...adrFiles.map((f) => `reference/decisions/${f}`),
  ]);
  const anchors = new Map<string, Set<string>>();
  for (const [slug, body] of reference.pages) {
    anchors.set(`${slug}.md`, anchorsIn(body));
    // Two names that slug alike (two routes that differ only in a `{regex}`) would share one
    // anchor, and a link to the second would land on the first.
    const ids = [...body.matchAll(/<a id="([^"]+)"><\/a>/g)].map((m) => m[1]!);
    for (const id of new Set(ids.filter((id, i) => ids.indexOf(id) !== i)))
      errors.push({ file: `${slug}.md (generated)`, line: 1, message: `two entries share the anchor #${id}` });
  }
  for (const f of adrFiles)
    anchors.set(`reference/decisions/${f}`, anchorsIn(readFileSync(join(repo, "docs/adr", f), "utf8")));
  const set: DocsSet = {
    version,
    repo,
    aliases: new Map([
      ["GLOSSARY.md", GLOSSARY_PAGE],
      ...adrFiles.map((f): [string, string] => [`docs/adr/${f}`, `reference/decisions/${f}`]),
    ]),
    bundle,
    skipped: new Set(skipped.map((s) => `${s}.md`)),
    anchors,
  };

  const files = new Map<string, string>();
  const described = new Map<string, Described>();
  for (const s of sources) {
    const bundlePath = `${s.page.slug}.md`;
    const linked = rewriteLinks(s.body, { from: s.file, bundle: bundlePath, file: s.file, firstLine: s.bodyLine }, set);
    errors.push(...linked.errors);
    const converted = toPlainMarkdown(linked.text, { file: s.file, site, repo, firstLine: s.bodyLine });
    errors.push(...converted.errors);
    files.set(bundlePath, `${pageHead(s.title, s.description)}${converted.text.replace(/^\n*/, "\n")}`);
    described.set(s.page.slug, { ...s.page, description: s.description });
  }
  for (const [slug, body] of reference.pages) {
    const page = pages.find((p) => p.slug === slug);
    const entry = entryPages.get(slug);
    const bundlePath = `${slug}.md`;
    const from = slug === "reference/glossary" ? "GLOSSARY.md" : `docs/site/${bundlePath}`;
    const label = slug === "reference/glossary" ? "GLOSSARY.md" : `${bundlePath} (generated)`;
    const head = entry
      ? pageHead(entry.title, entry.description, entry.heading)
      : pageHead(page?.title ?? slug, GENERATED[slug] ?? "");
    const linked = rewriteLinks(body, { from, bundle: bundlePath, file: label }, set);
    errors.push(...linked.errors);
    files.set(bundlePath, `${head}\n${linked.text}`);
    if (page) described.set(slug, { ...page, description: GENERATED[slug] ?? "" });
  }
  for (const f of adrFiles) {
    const from = `docs/adr/${f}`;
    const bundlePath = `reference/decisions/${f}`;
    const linked = rewriteLinks(readFileSync(join(repo, from), "utf8"), { from, bundle: bundlePath, file: from }, set);
    errors.push(...linked.errors);
    files.set(bundlePath, linked.text);
  }
  const children = new Map(
    [...reference.entries].map(([slug, list]): [string, Described[]] => [
      slug,
      list.map((e) => ({ slug: e.slug, title: e.heading, source: "generated", description: e.description })),
    ]),
  );
  const folders = [...reference.entries.keys()].map((slug) => ({
    dir: slug,
    note: SPLIT[slug] ?? FOLDER_NOTES[`${slug}.md`] ?? "one file per entry",
  }));
  files.set("llms.txt", llmsTxt(map, described, version, children));
  files.set(
    "agents-block.md",
    agentsBlock(map, (slug) => described.has(slug), version, errors, folders),
  );
  return { files, skipped, errors };
}

/** Write a built bundle to `out`, replacing an earlier bundle there. A folder that holds other
 * files and no `agents-block.md` is not a bundle, and is refused rather than emptied. */
export async function writeBundle(files: ReadonlyMap<string, string>, out: string): Promise<void> {
  if (existsSync(out) && readdirSync(out).length && !existsSync(join(out, "agents-block.md")))
    throw new Error(`docs:build: ${out} holds files and no agents-block.md, so it is not a docs bundle to replace`);
  await rm(out, { recursive: true, force: true });
  for (const [path, text] of files) {
    const file = join(out, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  }
}
