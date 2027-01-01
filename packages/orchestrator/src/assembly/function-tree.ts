// The trees of the Assemblies as the pods of the functions get them (ADR-0069, ADR-0090): the archives of
// `packFunctionTree` (assembly-tar.ts).

import { join } from "node:path";
import { MAX_ASSEMBLY_TREE_BYTES } from "../effects/function-wire.ts";
import { assembliesDir, isAssemblyHash } from "./assembly.ts";
import { AssemblyTarRefusal, packFunctionTree } from "./assembly-tar.ts";

/** How many trees stay in memory: that of the current Assembly, and that of one that a run holds. */
const KEPT = 2;

/** The trees of the Assemblies on the volume of an Instance, by hash. An Assembly does not change, so a tree that was packed
 * is kept for the next pod, and so is the refusal of one: a tree above MAX_ASSEMBLY_TREE_BYTES, which `jr2 up` refuses first,
 * is refused before a file of it is read. `dir` is the folder of the Instance. */
export function functionTrees(dir: string): (assembly: string) => Promise<Uint8Array> {
  const kept = new Map<string, Promise<Uint8Array>>();
  return (assembly) => {
    if (!isAssemblyHash(assembly))
      return Promise.reject(new Error(`${JSON.stringify(assembly)} is no Assembly's hash`));
    const known = kept.get(assembly) ?? packFunctionTree(join(assembliesDir(dir), assembly), MAX_ASSEMBLY_TREE_BYTES);
    kept.delete(assembly);
    kept.set(assembly, known);
    if (kept.size > KEPT) kept.delete(kept.keys().next().value as string);
    known.catch((err: unknown) => {
      if (!(err instanceof AssemblyTarRefusal) && kept.get(assembly) === known) kept.delete(assembly);
    });
    return known;
  };
}
