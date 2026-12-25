// The folders where a bare require() looks last (ADR-0076): node's `Module.globalPaths`. node fills
// them once, at its start, from HOME (`$HOME/.node_modules`, `$HOME/.node_libraries`), NODE_PATH
// and its own prefix (`<prefix>/lib/node`), and a later change of HOME does not change them. A
// module that a provider loads lazily, on its first Turn, can miss in `node_modules` and fall
// through to them (pi-ai's Bedrock path asks for `supports-color`, its Google path for
// `bufferutil`). A folder there that another process writes would run that process's code in the
// Harness process, with the Harness's key in its memory.
//
// The Harness image's `ENV` starts node with HOME=/run/jr2/home and no NODE_PATH, so each
// entry is under `/run/jr2` or `/opt/jr2`. This check makes that a mechanism: the Harness refuses
// to run when an entry is anywhere else (`module-paths-guard.ts`, the first import of `main.ts`).
// One entry is also
// trusted where it is: node's own `<prefix>/lib/node`, beside node's binary. A process that can
// write there can also replace node. In a pod it is `/opt/jr2/lib/node`; on a host, the folder of
// the host's own node.

import { createRequire } from "node:module";
import { resolve } from "node:path";

/** node's own `<prefix>/lib/node` (node's `Module.globalPaths` makes it from `process.execPath`). */
export function ownLibNode(execPath: string = process.execPath): string {
  return resolve(execPath, "..", "..", "lib", "node");
}

/** The folders that no process of the domain writes: jr2's runtime volume, and jr2's own folder,
 * which the domain cannot write (ADR-0076). */
export const TRUSTED_MODULE_ROOTS: readonly string[] = ["/opt/jr2", "/run/jr2"];

/** The folders of `paths` outside `roots` (and not node's own), from which a bare require() can
 * load a module. */
export function outsideModulePaths(
  paths: readonly string[],
  roots: readonly string[] = TRUSTED_MODULE_ROOTS,
  own: string = ownLibNode(),
): string[] {
  return paths.filter((p) => p !== own && !roots.some((root) => p === root || p.startsWith(`${root}/`)));
}

/** What a fault of the module paths means, and what to do. */
export function modulePathsRemedy(roots: readonly string[] = TRUSTED_MODULE_ROOTS): string {
  return (
    `outside ${roots.join(" and ")}: a module that the Agent's code puts there would run in the Harness ` +
    "process. Start the Harness with HOME=/run/jr2/home and no NODE_PATH, as the Harness image's ENV gives " +
    "them (ADR-0076)"
  );
}

/** Why `paths` let a bare require() load a module from a folder outside `roots`, or undefined. */
export function globalPathsFault(
  paths: readonly string[],
  roots: readonly string[] = TRUSTED_MODULE_ROOTS,
  own: string = ownLibNode(),
): string | undefined {
  const outside = outsideModulePaths(paths, roots, own);
  if (outside.length === 0) return undefined;
  return `node looks for modules in ${outside.join(", ")}, ${modulePathsRemedy(roots)}`;
}

/** This process's `Module.globalPaths`. */
export function globalPaths(): readonly string[] {
  const Module = createRequire(import.meta.url)("node:module") as { globalPaths?: readonly string[] };
  return Module.globalPaths ?? [];
}
