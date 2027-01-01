// The tree of the Assembly in the pod of a function (ADR-0069, ADR-0090): the Orchestrator sends it on the wire, without
// `images/` and `jr2.config.ts`, and the pod writes it into its private temporary folder. The pod holds one tree for its
// life: it serves one Workspace of one run, or one Query, and a run holds one Assembly.
//
//   <folder>/node_modules     a link to the packages of the Kit image
//   <folder>/tree-<random>/   the tree, with `workflows/`, `lib/` and its own `node_modules/`
//
// So a bare import of a workflow file finds a package of the Assembly first, and then the one of the Kit image, as it does
// in the Orchestrator: there is one copy of `@jr2/orchestrator`, of `xstate` and of `zod`.
//
// `unpackAssembly` refuses each path that leaves the folder, and each link that does. The pod trusts the Orchestrator, but
// a fault there must not become a write in another place.

import { existsSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { unpackAssembly } from "../assembly/assembly-tar.ts";

export type Tree = { readonly assembly: string; readonly root: string };

export class Trees {
  readonly #folder: string;
  #held: Tree | undefined;

  /** `packages`: the `node_modules` of the Kit image. `temporary`: the private temporary folder of the pod. */
  constructor(packages: string, temporary: string) {
    if (!existsSync(join(packages, "@jr2", "orchestrator", "package.json"))) {
      throw new Error(`${packages} has no @jr2/orchestrator: the program starts in the folder of the Kit's packages`);
    }
    // Real paths: Node gives a module its real path, and a message of it names that one.
    this.#folder = mkdtempSync(join(realpathSync(temporary), "jr2-function-"));
    symlinkSync(realpathSync(packages), join(this.#folder, "node_modules"));
  }

  /** The tree that the pod holds. */
  get held(): Tree | undefined {
    return this.#held;
  }

  /** Write the tree of `assembly` from the parts of its archive. When another function brought a tree in the meantime, that
   * one stays. */
  async write(assembly: string, parts: readonly Uint8Array[]): Promise<Tree> {
    const root = await mkdtemp(join(this.#folder, "tree-"));
    try {
      await unpackAssembly(
        (async function* () {
          yield* parts;
        })(),
        root,
      );
    } catch (error) {
      await rm(root, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    if (this.#held === undefined) return (this.#held = { assembly, root });
    await rm(root, { recursive: true, force: true }).catch(() => {});
    return this.#held;
  }

  async remove(): Promise<void> {
    await rm(this.#folder, { recursive: true, force: true }).catch(() => {});
  }
}
