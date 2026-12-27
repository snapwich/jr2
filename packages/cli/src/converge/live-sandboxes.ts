// The live Sandboxes on a node that lost a Proof (ADR-0089). A Sandbox that runs continues until it ends, and the node gets
// no new one that needs the Proof. So each command that runs the Trials names it: `jr2 up` for its Instance, and
// `jr2 cluster prove` and `jr2 cluster init` for each namespace.

import { DOCKERD_CONTAINER } from "@jr2/orchestrator/internal";
import { NO_RUNTIME_CLASS, runtimeClassesOf, type ClusterRecord } from "./cluster-record.ts";
import { LABEL_TRIAL } from "./deploy.ts";
import type { NodeObject } from "./nodes.ts";
import { needsOf, proofsOf, unmetNeeds, type Proof, type ProofKey, type ProofNode } from "./proofs.ts";
import { REQUIREMENT_NAMES, type NodeState } from "./requirements.ts";
import { ctxOf, saidClass } from "./short-pods.ts";
import type { KubeAdmin } from "../kube.ts";

/** The selector of each Sandbox's pod: the role `sandbox` of a pair, and no pod of a Trial. */
export const SANDBOX_POD_SELECTOR = `jr2.dev/role=sandbox,jr2.dev/pair,!${LABEL_TRIAL}`;

/**
 * One line for each live Sandbox on `nodes` whose node does not have, for the RuntimeClass of its pod, a Proof that it
 * needs. The Proofs are those that a node has now: what this command's Trials gave (`states`), and for the rest what the
 * node had before (`nodes`). A RuntimeClass that the cluster's record does not name has none: the Trials took its Proofs
 * away. `namespace` absent: each namespace, and a line names it.
 */
export async function liveUnproven(
  kube: Pick<KubeAdmin, "listJson">,
  opts: {
    record: ClusterRecord;
    nodes: readonly NodeObject[];
    states: readonly NodeState[];
    /** Say also a Sandbox on a node that `nodes` does not have, as one with no Proof. */
    otherNodes: boolean;
    namespace?: string;
    context?: string;
  },
): Promise<string[]> {
  type Pod = {
    metadata: { name: string; namespace?: string; deletionTimestamp?: string };
    spec?: { nodeName?: string; runtimeClassName?: string; containers?: Array<{ name: string }> };
  };
  const pods = await kube.listJson<Pod>({
    kind: "pod",
    selector: SANDBOX_POD_SELECTOR,
    ...(opts.namespace !== undefined ? { namespace: opts.namespace } : { allNamespaces: true }),
    ...ctxOf(opts.context),
  });
  return pods.flatMap((p) => {
    const { nodeName, runtimeClassName, containers } = p.spec ?? {};
    if (p.metadata.deletionTimestamp !== undefined || nodeName === undefined) return [];
    const runtimeClass = runtimeClassName ?? NO_RUNTIME_CLASS;
    const node = opts.nodes.find((n) => n.metadata.name === nodeName);
    if (node === undefined && !opts.otherNodes) return [];
    const proofs = new Map<ProofKey, Proof>(
      node === undefined || !runtimeClassesOf(opts.record).includes(runtimeClass)
        ? []
        : (proofsOf(node as ProofNode).get(runtimeClass) ?? []),
    );
    const state = opts.states.find((s) => s.node === nodeName && s.runtimeClass === runtimeClass);
    for (const [r, proof] of state?.proofs ?? []) proofs.set(r, proof);
    for (const r of state?.faults.keys() ?? []) proofs.delete(r);
    const docker = containers?.some((c) => c.name === DOCKERD_CONTAINER) === true;
    const unmet = unmetNeeds(needsOf(opts.record, docker), proofs);
    if (unmet.length === 0) return [];
    const where = opts.namespace === undefined ? ` of the namespace ${p.metadata.namespace}` : "";
    return [
      `warning: requirements: the live Sandbox ${p.metadata.name}${where} is on ${nodeName} with ` +
        `${saidClass(runtimeClass)}, which has no Proof of ` +
        `${unmet.map((n) => REQUIREMENT_NAMES[n.requirement]).join(", ")} now. It continues until it ends, and the node ` +
        "gets no new Sandbox that needs that Proof (ADR-0089)",
    ];
  });
}
