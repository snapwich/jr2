// The pods of functions as the runner drives them (ADR-0001, ADR-0090): the port that asks for a script pod or a query pod,
// waits for it, and deletes its Function object. cluster/function-kube.ts is the port on Kubernetes.

import type { KeyCert } from "@jr2/agent-protocol/key-cert";
import type { FunctionKind } from "./function-wire.ts";

/** What the Orchestrator needs to dial one pod of a function (ADR-0058). */
export type FunctionPod = {
  /** The name of its Function object. */
  readonly name: string;
  /** The IP address in the object's status. Never a name. */
  readonly ip: string;
  /** The value that the pod gives first. */
  readonly value: string;
  /** The Orchestrator's key pair for this one pod. */
  readonly own: KeyCert;
};

/** The selection of nodes of a Workspace, by its name in the converged facts of an Assembly (ADR-0052). */
export type FunctionSelection = {
  /** The hash of the Assembly. */
  readonly assembly: string;
  /** The Node class. Absent: the Instance's own selection. */
  readonly nodeClass?: string;
};

/** The Workspace that a Script is in. */
export type FunctionWorkspace = {
  /** The name and the UID of its Workspace object. */
  readonly name: string;
  readonly uid: string;
  /** Its selection. A ready pod of another selection does not serve it. */
  readonly selection: FunctionSelection;
  /** For each Requirement of its Sandbox, by its word: the Levels that are enough, such as
   * `{ kernel: ["own"] }` (ADR-0089). A ready pod serves the Workspace only when its node has one of them for each. */
  readonly levels: Readonly<Record<string, readonly string[]>>;
};

/** An ask for the pod of a Query. */
export type QueryPodAsk = {
  readonly run: string;
  /** The id of the Effect. */
  readonly effect: string;
  /** The hash of the Assembly that the run holds. */
  readonly assembly: string;
  /** The timeout of the Query and a margin, after which the pod ends by itself (ADR-0001). */
  readonly deadlineSeconds: number;
};

/** An ask for the pod of a Script. */
export type ScriptPodAsk = {
  readonly run: string;
  readonly effect: string;
  readonly workspace: FunctionWorkspace;
  /** A pinned Script gets a pod that ran no function, and no other Script gets that pod. */
  readonly pin: boolean;
  /** Take no ready pod, and ask for a new one: the operator did not accept the take of a ready one. */
  readonly fresh?: boolean;
};

/** The most script pods of the pinned Scripts of one Workspace at one time. With the one pod of its Scripts with no `pin`, a
 * Workspace has at most 9. */
export const MAX_PINNED_SCRIPT_PODS = 8;

/** Where a script pod came from: `ready`, the pool; `new`, made for this unit; `held`, the pod that the Workspace has
 * already. `ready` and `new` are the results of `jr2_script_pods_taken` (ADR-0087). */
export type ScriptPodFrom = "ready" | "new" | "held";

/** How a caller waits: until `signal` aborts, and `waits` hears each new reason for the wait. */
export type FunctionWait = { readonly signal: AbortSignal; waits(reason: string): void };

/** The pod of a Function object ended, went away or was refused. The operator makes no second pod for the object. */
export class FunctionPodEnded extends Error {
  /** `object`: the operator made no pod, and another object with the same facts is refused too. `take`: the operator did not
   * accept the take of the pod, so the Orchestrator sent nothing to it, and another pod can serve. */
  readonly refused?: "object" | "take";
  constructor(reason: string, refused?: "object" | "take") {
    super(reason);
    this.name = "FunctionPodEnded";
    if (refused !== undefined) this.refused = refused;
  }
}

/** The number of ready script pods that jr2 holds for one selection. */
export type ReadyPods = FunctionSelection & { readonly size: number };

/** The pods of functions now, for `jr2_function_pods` (ADR-0087). */
export type FunctionPodCount = {
  readonly kind: FunctionKind;
  readonly state: "ready" | "serving";
  readonly count: number;
};

/** The port of the pods of functions. */
export interface FunctionPods {
  /** Ask for a query pod. It gives the name of the Function object. A refusal of the API server throws. */
  queryPod(ask: QueryPodAsk, wait: FunctionWait): Promise<string>;
  /** The pod of a Script: the one that the Workspace has, a ready one that this call takes, or a new one. A pinned Script of
   * a Workspace that has {@link MAX_PINNED_SCRIPT_PODS} waits until one of them goes. */
  scriptPod(ask: ScriptPodAsk, wait: FunctionWait): Promise<{ name: string; from: ScriptPodFrom }>;
  /** Wait until the pod can be dialed. There is no bound on this wait (ADR-0090). A script pod can be dialed only when the
   * operator accepted its take, also one that was made for the Workspace: it compared the live node with each Level that the
   * Sandbox of the Workspace needs (ADR-0052). A query pod can be dialed only when the operator read on its node the Proof
   * that a query pod is closed (ADR-0089). It throws {@link FunctionPodEnded}. */
  ready(name: string, wait: FunctionWait): Promise<FunctionPod>;
  /** Hear, one time, that the pod ended or went away. It gives the function that stops the hearing. */
  onEnd(name: string, ended: (reason: string) => void): () => void;
  /** Delete one Function object, and never give it to a caller again. When the API server does not take the delete for about
   * 30 seconds, it resolves, and the delete is sent again until the object is gone. */
  release(name: string): Promise<void>;
  /** Delete the objects of a Query or of a pinned Script, by the id of its Effect: those that an ended Orchestrator left. */
  releaseEffect(effect: string, signal: AbortSignal): Promise<void>;
  /** Delete the object of each script pod that a Workspace took, when the Workspace closes. `uid` is that of its object. */
  releaseWorkspace(uid: string): Promise<void>;
  /** Hold this many ready script pods for each selection, from now on, and none for each other selection. An empty list: no
   * Workflow of the Instance has a Script. */
  keepReady(wanted: readonly ReadyPods[]): void;
  /** Delete each object that `live` does not hold, and each ready object that an ended Orchestrator left when `keepReady` was
   * not called: no Workflow has a Script now. `effect`: of the object of a Query or of a pinned Script, the id of its Effect.
   * It gives their names. */
  sweep(live: (run: string, effect?: string) => boolean): Promise<string[]>;
  counts(): FunctionPodCount[];
  /** Stop the watch and the pool. It deletes nothing. */
  stop(): void;
}
