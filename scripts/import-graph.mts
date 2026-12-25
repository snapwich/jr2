// The import graph of a package's `src`, and the two rules that `test/folders.test.ts` of
// @jr2/orchestrator and @jr2/harness holds it to: no cycle of value imports, and one direction between
// the folders. Each of the two tests states its own folders.
//
// A file imports from its own folder and from the folders before it in the list. A file at the root of
// `src` (an entry) imports from each folder, and no folder imports it.
//
// The kind of an import is what Node loads, not what the program uses: `import type` is erased, and
// `import { type A }` still loads the module, so it is a value import. A cycle of type imports alone
// has no order of evaluation to break, so the first rule permits it. The second rule reads both kinds.
//
// A file of `src` does not import its own package by name: such an import goes through an entry, which
// loads almost every folder, so neither rule would see where it goes. No rule sees
// an `import()` of a computed URL, which has no name to read, or a `require()`, which no file of `src` uses.

import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import ts from "typescript";

/** The files of a `src`: each path below it, with `/`, and its text. */
export type Sources = Map<string, string>;

export type ImportEdge = { from: string; to: string; kind: "value" | "type" };

/** An import against the direction that is right as it is, and why. A `type` one permits no value import. */
export type Exception = ImportEdge & { why: string };

export type Layout = {
  /** The name of the package, which no file of its own `src` imports. */
  name: string;
  /** The folders of `src`, from the base up, and what each one has. */
  folders: ReadonlyArray<readonly [folder: string, holds: string]>;
  /** The files at the root of `src`. */
  entries: readonly string[];
  exceptions: readonly Exception[];
};

/** Read the modules below `src`: TypeScript, and JavaScript for a generated one. A `.d.ts` is no module. */
export function readSources(src: string): Sources {
  const files = readdirSync(src, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.[cm]?[jt]sx?$/.test(e.name) && !/\.d\.[cm]?ts$/.test(e.name))
    .map((e) => join(e.parentPath, e.name).slice(src.length).replaceAll("\\", "/").replace(/^\/+/, ""));
  return new Map(files.sort().map((f) => [f, readFileSync(join(src, f), "utf8")]));
}

const isOwnName = (specifier: string, name: string): boolean => specifier === name || specifier.startsWith(`${name}/`);

/** Each import of each file that is relative or has the package's own name, one edge for a pair of files
 * and a kind. The `to` of the second sort is the specifier. */
function importsOf(sources: Sources, name: string): ImportEdge[] {
  const edges = new Map<string, ImportEdge>();
  for (const [from, text] of sources) {
    const add = (specifier: ts.Node | undefined, kind: ImportEdge["kind"]): void => {
      if (specifier === undefined || !ts.isStringLiteralLike(specifier)) return;
      const own = isOwnName(specifier.text, name);
      if (!own && !specifier.text.startsWith(".")) return;
      const to = own ? specifier.text : posix.join(posix.dirname(from), specifier.text);
      edges.set(`${from} ${to} ${kind}`, { from, to, kind });
    };
    const visit = (n: ts.Node): void => {
      if (ts.isImportDeclaration(n)) add(n.moduleSpecifier, n.importClause?.isTypeOnly ? "type" : "value");
      else if (ts.isExportDeclaration(n)) add(n.moduleSpecifier, n.isTypeOnly ? "type" : "value");
      else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument)) add(n.argument.literal, "type");
      else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword)
        add(n.arguments[0], "value");
      ts.forEachChild(n, visit);
    };
    visit(ts.createSourceFile(from, text, ts.ScriptTarget.Latest));
  }
  return [...edges.values()];
}

/** One cycle of the value imports, as the files on it with the first one again at the end, for each
 * import that closes one. */
function valueCycles(edges: readonly ImportEdge[]): string[][] {
  const next = new Map<string, string[]>();
  for (const e of edges) if (e.kind === "value") next.set(e.from, [...(next.get(e.from) ?? []), e.to]);
  const cycles: string[][] = [];
  const done = new Set<string>();
  const path: string[] = [];
  const walk = (file: string): void => {
    const at = path.indexOf(file);
    if (at >= 0) cycles.push([...path.slice(at), file]);
    if (at >= 0 || done.has(file)) return;
    path.push(file);
    for (const to of next.get(file) ?? []) walk(to);
    path.pop();
    done.add(file);
  };
  for (const file of next.keys()) walk(file);
  return cycles;
}

/** Each fault of a `src` against its layout, one line each. None: the two rules hold. */
export function layoutFaults(sources: Sources, layout: Layout): string[] {
  const faults: string[] = [];
  const order = layout.folders.map(([folder]) => folder);
  const folderOf = (file: string): string | undefined =>
    file.includes("/") ? file.slice(0, file.indexOf("/")) : undefined;

  // The list is the whole of src, so a file that no rule reads is a fault, and so is an empty search.
  if (sources.size === 0) faults.push("src has no files: the search found nothing, so no rule was checked");
  for (const file of sources.keys()) {
    const folder = folderOf(file);
    if (folder === undefined && !layout.entries.includes(file))
      faults.push(`${file} is in no folder, and it is no entry`);
    if (folder !== undefined && !order.includes(folder))
      faults.push(`${file} is in a folder that the list does not have`);
  }
  for (const entry of layout.entries) if (!sources.has(entry)) faults.push(`the entry ${entry} is not in src`);
  for (const folder of order)
    if (![...sources.keys()].some((f) => folderOf(f) === folder)) faults.push(`the folder ${folder} has no files`);

  const edges = importsOf(sources, layout.name);
  for (const cycle of valueCycles(edges)) faults.push(`a cycle of value imports: ${cycle.join(" -> ")}`);

  const permitted = new Set<Exception>();
  for (const { from, to, kind } of edges) {
    if (isOwnName(to, layout.name)) {
      faults.push(`${from} imports ${to} (${kind}): src does not import its own package by name`);
      continue;
    }
    if (!sources.has(to)) {
      faults.push(`${from} imports ${to}, which is no module of src`);
      continue;
    }
    const [low, high] = [folderOf(from), folderOf(to)];
    if (low === undefined) continue;
    if (high === undefined) faults.push(`${from} imports ${to}: no folder imports an entry`);
    else if (order.indexOf(high) > order.indexOf(low)) {
      const exception = layout.exceptions.find((x) => x.from === from && x.to === to && x.kind === kind);
      if (exception) permitted.add(exception);
      else faults.push(`${from} imports ${to} (${kind}): ${high} is above ${low}`);
    }
  }
  for (const x of layout.exceptions)
    if (!permitted.has(x)) faults.push(`the exception ${x.from} -> ${x.to} (${x.kind}) permits no import: remove it`);
  return faults;
}
