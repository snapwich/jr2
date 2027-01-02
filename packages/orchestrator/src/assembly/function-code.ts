// The code of a Script and of a Query (ADR-0090), as its author wrote it: what a person reads in the Console to know what a
// state does (ADR-0032). A Caller with `read` gets it, and the Machine doc of the open band has only its id (ADR-0014).
//
// Node gives a function its source with a space for each character of a type, so each character keeps its place. So jr2
// finds the text of the function in the files of the Assembly, with their types erased in the same way, and cuts the same
// place out of the file. A function that is in no file of the Assembly (a package has it), or in two places, has the text that
// Node gives, and no file.

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import tsBlankSpace from "ts-blank-space";
import type { AnyStateMachine } from "xstate";
import { addressesOf } from "../authoring/function-address.ts";
import type { FunctionDefinition } from "../effects/function-effect.ts";

/** The code of one function. */
export type FunctionCode = {
  /** The function alone, and not the code that it calls. A cast that ends an arrow function with no braces is after the end
   * of the function, as Node sees it, so it is not in the text. */
  text: string;
  /** Its file, from the root of the Assembly, and its first line, from 1. */
  file?: string;
  line?: number;
};

/** The most characters of the code of one function. */
const MAX_CODE = 100_000;
const SOURCE = /\.[cm]?[jt]s$/;

type Fn = FunctionDefinition["fn"];

/** What the files of an Assembly say of a function. It goes with the function. */
const written = new WeakMap<Fn, FunctionCode>();

/** The code of a Script or of a Query, and its id: a digest of the code and of its place. */
export function codeOf({ fn }: FunctionDefinition): { id: string; code: FunctionCode } {
  const code = written.get(fn) ?? { text: cut(String(fn)) };
  return { id: createHash("sha256").update(JSON.stringify(code)).digest("hex").slice(0, 12), code };
}

const cut = (text: string): string => (text.length > MAX_CODE ? `${text.slice(0, MAX_CODE)}…` : text);

/** Find the code of each Script and of each Query of these Workflows in the files of `root`, the Assembly that they were
 * imported from. It never rejects: a file that jr2 cannot read costs the place and the types of the code, not the Workflow. */
export async function findFunctionCode(
  root: string,
  workflows: readonly { readonly name: string; readonly machine: AnyStateMachine }[],
): Promise<void> {
  const functions = new Set(
    workflows.flatMap(({ name, machine }) =>
      addressesOf(machine, `workflows/${name}.ts`).map(({ definition }) => definition.fn),
    ),
  );
  if (functions.size === 0) return;
  const files = await sourcesOf(root);
  for (const fn of functions) {
    const text = erased(String(fn));
    const places = files.flatMap((file) => {
      const from = file.erased.indexOf(text);
      if (from < 0) return [];
      return file.erased.includes(text, from + 1) ? [undefined, undefined] : [{ file, from }];
    });
    const [place] = places;
    if (places.length !== 1 || place === undefined) continue;
    const { file, from } = place;
    written.set(fn, {
      text: cut(file.text.slice(from, from + text.length)),
      file: file.path,
      line: file.text.slice(0, from).split("\n").length,
    });
  }
}

type Source = { readonly path: string; readonly text: string; readonly erased: string };

/** The files of the author: no package, and no folder whose name starts with a dot. */
async function sourcesOf(root: string): Promise<Source[]> {
  const out: Source[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && !entry.name.startsWith(".")) await walk(path);
      } else if (entry.isFile() && SOURCE.test(entry.name)) {
        const text = await readFile(path, "utf8").catch(() => undefined);
        if (text === undefined) continue;
        try {
          const js = entry.name.endsWith("ts") ? tsBlankSpace(text) : text;
          out.push({ path: relative(root, path).replaceAll("\\", "/"), text, erased: erased(js) });
        } catch {
          // Not TypeScript that can be erased: Node could not import it, so no function is from it.
        }
      }
    }
  };
  await walk(root);
  return out;
}

/** The one difference between the two erasers: a `;` or a space in place of a statement that is only a type. */
const erased = (js: string): string => js.replaceAll(";", " ");
