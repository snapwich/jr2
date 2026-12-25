// The models of pi's catalog that a guest harness can use (ADR-0086), made from pi-ai's data at the
// exact pin this package holds. `@jr2/orchestrator` has no pi dependency and must not grow one, so
// it does not read pi at run time: this script writes the table as plain data, and the file is
// checked in. `jr2 check`, `jr2 up` and the door read it, so they refuse a guest harness on a model
// that is not on Anthropic Messages before a converge touches the cluster.
//
//   node packages/harness/scripts/guest-catalog.ts [out-file]   (default: guest-catalog.generated.ts)
//
// `just guest-catalog` runs it. The script formats the file with the repo's prettier config itself,
// so the checked-in text is exactly what it makes. Run it at each pi bump. `test/claude-code/guest-catalog.test.ts`
// is the gate: it checks the table against pi itself, and that the file is this script's text.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { format, resolveConfig } from "prettier";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";

/** The wire API that a guest harness speaks. */
const ANTHROPIC_MESSAGES = "anthropic-messages";

/** The ids of the catalog's models on Anthropic Messages, by provider, in catalog order. A provider
 * with no such model is not in the table. */
export function guestCatalog(): Record<string, string[]> {
  const table: Record<string, string[]> = {};
  for (const model of builtinModels().getModels()) {
    if (model.api !== ANTHROPIC_MESSAGES) continue;
    (table[model.provider] ??= []).push(model.id);
  }
  return table;
}

/** The checked-in file, from the repo root. */
export const GUEST_CATALOG_FILE = fileURLToPath(
  new URL("../../orchestrator/src/turns/guest-catalog.generated.ts", import.meta.url),
);

/** The table as the Orchestrator's source file, formatted as `out` (the file's path) is. */
export async function guestCatalogSource(table: Record<string, string[]>, out: string): Promise<string> {
  // The pin this package holds: pi-ai exports no `package.json`.
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    dependencies: Record<string, string>;
  };
  const version = manifest.dependencies["@earendil-works/pi-ai"];
  const text = [
    `// Made from @earendil-works/pi-ai ${version} by \`just guest-catalog\` (packages/harness/scripts/guest-catalog.ts).`,
    "// Do not edit: run the recipe at each pi bump. `guest-harness.ts` says what the table means (ADR-0086).",
    "",
    "/** The ids of the models of pi's catalog whose API is Anthropic Messages, by provider. */",
    "export const GUEST_CATALOG: Readonly<Record<string, readonly string[]>> = {",
    ...Object.entries(table).map(([provider, ids]) => `  ${JSON.stringify(provider)}: ${JSON.stringify(ids)},`),
    "};",
    "",
  ].join("\n");
  return format(text, { ...(await resolveConfig(out)), filepath: out });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = process.argv[2] ?? GUEST_CATALOG_FILE;
  writeFileSync(out, await guestCatalogSource(guestCatalog(), out));
}
