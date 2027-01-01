// The Requirement of a Query in `jr2 up` (ADR-0089): "A query pod is closed". An Instance needs it when a Workflow has a
// Query, with a Workspace or with none, so it stands apart from the Requirements of the Sandboxes (up-requirements.ts).
//
// It runs at the same two points of the converge: the Trial of the Proof on each node where an ordinary pod of the Instance
// lands, because a query pod is one (ADR-0052), and then the network part of that Trial in the Instance's namespace, on one
// node that has the Proof. With `operator.manage: false` the first one does not run, and the Proofs on the nodes are all
// that `jr2 up` reads.

import { partsOf, type loadWorkflows } from "@jr2/orchestrator/internal";
import { NO_RUNTIME_CLASS, type ClusterRecord } from "./cluster-record.ts";
import type { FunctionRole } from "./deploy.ts";
import { excludedBecause, type NodeObject } from "./nodes.ts";
import { QUERY_NEEDS } from "./proofs.ts";
import { faultTexts, nodeStates, queryNodes, type NodeState, type QueryReport } from "./requirements.ts";
import { ctxOf, pollOpts, type Ctx, type PollOpts } from "./short-pods.ts";
import { provenQueryStates, recordProofs, runQueryTrials } from "./trials.ts";
import { functionOn, tryOnProven, type RequirementsKube } from "./up-requirements.ts";

/** The names of the Workflows whose Machine carries a Script or a Query, at any depth and also in what it lends. */
export const workflowsWith = (
  kind: FunctionRole,
  workflows: ReadonlyArray<Pick<Awaited<ReturnType<typeof loadWorkflows>>[number], "name" | "machine">>,
): string[] => workflows.filter((w) => partsOf([w.machine]).effects.some((e) => e.kind === kind)).map((w) => w.name);

export type QueryRequirementOpts = {
  /** The nodes of the cluster: those where no ordinary pod lands are left out here. */
  nodes: readonly NodeObject[];
  /** The Workflows with a Query. */
  workflows: readonly string[];
  record: ClusterRecord;
  /** `operator.manage`. */
  manage: boolean;
  instance: string;
  namespace: string;
  context?: string;
  log: (line: string) => void;
} & PollOpts;

/** The Requirement of the Instance's query pods at one converge. Each method that can refuse gives the lines of the
 * refusal, and no line when the converge goes on. */
export class QueryRequirement {
  /** What holds on each node where an ordinary pod lands. */
  states: NodeState[] = [];
  private readonly nodes: readonly NodeObject[];
  private readonly ctx: Ctx;
  private readonly poll: PollOpts;
  private readonly kube: RequirementsKube;
  private readonly opts: QueryRequirementOpts;

  constructor(kube: RequirementsKube, opts: QueryRequirementOpts) {
    this.kube = kube;
    this.opts = opts;
    this.ctx = ctxOf(opts.context);
    this.poll = pollOpts(opts);
    this.nodes = opts.nodes.filter((n) => excludedBecause(n, undefined) === undefined);
  }

  /** No node runs an ordinary pod right now. */
  get empty(): boolean {
    return this.nodes.length === 0;
  }

  /** `operator.manage: false`: the Proofs on the nodes. It runs before the first write of the converge. */
  readProofs(): string[] {
    this.states = provenQueryStates(this.nodes);
    return this.refusal();
  }

  /** The first point: the Trial of the Proof on each node, and one write for each. */
  async runTrials(image: string): Promise<string[]> {
    const { nodes, kube, ctx } = this;
    const { record, log } = this.opts;
    const at = new Date((this.opts.now ?? Date.now)()).toISOString();
    const results = await runQueryTrials(kube, { ...ctx, ...this.poll, nodes, image, log });
    this.states = nodeStates(await recordProofs(kube, { nodes, results, record, at, ...ctx }), at);
    return this.refusal();
  }

  /** The second point, in the Instance's namespace, whose policy closes a query pod now: the network part of the Trial, on
   * one node that has the Proof. A policy of another owner there can open such a pod, as it can open a pair (ADR-0084). */
  async tryThere(image: string): Promise<string[]> {
    const { namespace, instance, log } = this.opts;
    return await tryOnProven({
      places: [{ runtimeClass: NO_RUNTIME_CLASS, nodes: queryNodes(this.states).proven }],
      namespace,
      log,
      word: "query pod",
      trial: "the Trial of a query pod",
      holds: '"A query pod is closed"',
      adrs: "ADR-0084, ADR-0089",
      run: (runtimeClass, names) =>
        functionOn(this.kube, {
          ...this.ctx,
          ...this.poll,
          nodes: this.nodes.filter((n) => names.includes(n.metadata.name)),
          kind: "query",
          runtimeClass,
          namespace,
          instance,
          image,
        }),
    });
  }

  /** What the report says of it. */
  report(): QueryReport {
    return { states: this.states, workflows: this.opts.workflows };
  }

  /** The refusal when there are nodes and none can serve a query pod. No node at all refuses nothing, as for a selection of
   * Sandbox nodes: a pool can be at zero now (ADR-0052). */
  private refusal(): string[] {
    if (this.states.length === 0 || queryNodes(this.states).proven.length > 0) return [];
    const names = this.opts.workflows.map((w) => JSON.stringify(w)).join(", ");
    return [
      `refusing: no node proves that a query pod is closed, which a Query of workflow ${names} requires of the cluster ` +
        "(ADR-0089):",
      ...this.states.flatMap((s) => faultTexts(s, QUERY_NEEDS).map((text) => `  ${s.node}: ${text}`)),
      this.opts.manage
        ? "  This Requirement has no lower Level. Fix the cause, then run `jr2 up` again."
        : "  With operator.manage: false, jr2 up writes no Proof. The cluster's admin runs `jr2 cluster prove`. Then run " +
          "`jr2 up` again. Nothing was applied.",
    ];
  }
}
