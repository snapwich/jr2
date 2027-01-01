// The functions of a running Orchestrator (ADR-0090): one service, made at the start of the server, that each Script and each
// Query of each run uses. It holds the pods of functions, the bounds of the Instance, the trees of the Assemblies, and the
// facts of the Workspace that a Script is in. `startFunction` (function-start.ts) takes it from the binding of the run.
//
// It keeps the pool of ready script pods at what the current Assembly asks for, it deletes the script pods of a Workspace
// that closes, and it deletes the Function objects that no live run and no Effect that runs holds (ADR-0001).

import type { AmbientHandles } from "../turns/ambient.ts";
import type { FunctionPods, FunctionWorkspace } from "./function-pods.ts";
import type { FunctionRunnerParts } from "./function-run.ts";
import { podBytes } from "./pod-bytes.ts";
import { queryBounds, type QueryLimits } from "./query-bounds.ts";
import { scriptBounds } from "./script-bounds.ts";

/** What the service reads of a Workspace object: its UID, and the hash of the Assembly that placed it. */
export type WorkspaceObject = { readonly uid: string; readonly assembly: string };

export type FunctionServiceOptions = {
  readonly pods: FunctionPods;
  /** The values of `functions` in the config that applies now, with the defaults. It is read at each use. */
  readonly bounds: () => QueryLimits & { readyScriptPods(nodeClass?: string): number };
  /** The archive of an Assembly for the pod of a function (assembly/function-tree.ts). */
  readonly tree: (assembly: string) => Promise<Uint8Array>;
  /** The Workspace object of a Sandbox, by its name. It waits until the Orchestrator knows the objects. Undefined: none. */
  readonly workspaceObject: (name: string) => Promise<WorkspaceObject | undefined>;
  /** For a test. */
  readonly runner?: Pick<FunctionRunnerParts, "connect" | "times">;
};

export interface FunctionService {
  /** What `runFunction` uses of the Instance. */
  readonly runner: FunctionRunnerParts;
  /** It aborts when the Orchestrator stops: each function goes on in its pod, and the next process takes it. */
  readonly stopping: AbortSignal;
  /** The Workspace of these handles, as a script pod needs it, or undefined when it has no Workspace object any more. */
  workspaceOf(ambient: Pick<AmbientHandles, "sandbox" | "nodes">): Promise<FunctionWorkspace | undefined>;
  /** Hold the ready script pods that the current Assembly asks for: `nodeClasses` has the Node class of each Workspace that
   * has a Script, and undefined for the Instance's own selection. An empty list: no Workflow has a Script. */
  keepReady(assembly: string, nodeClasses: readonly (string | undefined)[]): void;
  /** Delete each Function object that `live` does not hold ({@link FunctionPods.sweep}). It gives their names. */
  sweep(live: (run: string, effect?: string) => boolean): Promise<string[]>;
  /** Stop: no function ends, and nothing is deleted. */
  stop(): void;
}

export function functionService(opts: FunctionServiceOptions): FunctionService {
  const { pods } = opts;
  const stopping = new AbortController();
  /** This process asked for a pool once. An Instance with no Script starts no watch on the objects. */
  let held = false;
  return {
    runner: {
      pods,
      bounds: queryBounds(opts.bounds),
      scripts: scriptBounds(),
      podBytes: podBytes(),
      tree: opts.tree,
      stopping: stopping.signal,
      ...opts.runner,
    },
    stopping: stopping.signal,
    async workspaceOf({ sandbox, nodes }): Promise<FunctionWorkspace | undefined> {
      const object = await opts.workspaceObject(sandbox);
      if (object === undefined) return undefined;
      const { nodeClass, docker } = nodes ?? { docker: false };
      return {
        name: sandbox,
        uid: object.uid,
        // The Assembly of the object, as the operator reads it: a run that holds an older one has the selection of that one.
        selection: { assembly: object.assembly, ...(nodeClass !== undefined ? { nodeClass } : {}) },
        // A Workspace with Docker access never has a lower Level of the kernel (ADR-0085). The admin of the cluster can
        // accept a lower one for each other, which only the operator knows: it judges each take.
        levels: docker ? { kernel: ["own"] } : {},
      };
    },
    keepReady(assembly, nodeClasses) {
      if (!held && nodeClasses.length === 0) return;
      held = true;
      const { readyScriptPods } = opts.bounds();
      pods.keepReady(
        [...new Set(nodeClasses)].map((nodeClass) => ({
          assembly,
          ...(nodeClass !== undefined ? { nodeClass } : {}),
          size: readyScriptPods(nodeClass),
        })),
      );
    },
    sweep: (live) => pods.sweep(live),
    stop() {
      stopping.abort(new Error("the Orchestrator stops"));
      pods.stop();
    },
  };
}
