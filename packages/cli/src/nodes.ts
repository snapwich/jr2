// Which nodes are an Instance's Sandbox nodes (ADR-0052), read off the cluster's nodes with the
// scheduler's own rules: not cordoned, every label of `sandbox.nodeSelector` present, and every
// NoSchedule/NoExecute taint tolerated by `sandbox.tolerations`. No jr2 label exists — taints and
// cordons already say "not for ordinary work" for every workload, and jr2 reads them instead of
// asking for a second, jr2-only opt-in. The predicate is pure and mirrors what the Sandbox pod and
// the cache agent's DaemonSet carry, so the set `jr2 up` reports is the set the scheduler will use —
// at the moment of the read. The set moves (a pool autoscales, a node is cordoned), which is why an
// empty set is reported and never refused.

import {
  cpuMillis,
  memoryBytes,
  type ResolvedSize,
  type SandboxPlacement,
  type Toleration,
} from "@jr2/orchestrator/internal";

/** A cluster node, read for the facts that decide placement and platform (ADR-0045/0052). */
export type NodeObject = {
  metadata: { name: string; labels?: Record<string, string> };
  spec?: { unschedulable?: boolean; taints?: readonly Taint[] };
  status?: { nodeInfo?: { architecture?: string; kernelVersion?: string }; allocatable?: Record<string, string> };
};

export type Taint = { key: string; value?: string; effect: string };

/** One node's exclusion, in the words a human acts on: the taint or label that kept it out. */
export type Excluded = { name: string; reason: string };

export type SandboxNodes = { nodes: NodeObject[]; excluded: Excluded[] };

/** The Sandbox nodes among `nodes`, and why each other one is not. */
export function sandboxNodes(nodes: readonly NodeObject[], placement: SandboxPlacement | undefined): SandboxNodes {
  const out: SandboxNodes = { nodes: [], excluded: [] };
  for (const node of nodes) {
    const reason = excludedBecause(node, placement);
    if (reason === undefined) out.nodes.push(node);
    else out.excluded.push({ name: node.metadata.name, reason });
  }
  return out;
}

/**
 * The nodes the build set is derived from (ADR-0045 as rewritten by ADR-0052): the union of the
 * nodes an ordinary pod lands on — the Orchestrator Deployment's own placement, no selector, no
 * tolerations — and the Sandbox nodes. A tainted pool no Sandbox reaches is never built for.
 */
export function buildNodes(nodes: readonly NodeObject[], placement: SandboxPlacement | undefined): NodeObject[] {
  return nodes.filter(
    (n) => excludedBecause(n, undefined) === undefined || excludedBecause(n, placement) === undefined,
  );
}

/** The label that kata-deploy puts on each node where it installed Kata, and that jr2's RuntimeClass selects. */
export const KATA_NODE_LABEL = "katacontainers.io/kata-runtime";

/**
 * The Sandbox placement of the Kata case (ADR-0085): the Instance's own predicate, and the node label of jr2's Kata, so
 * that a pod that is not on jr2's RuntimeClass lands on the nodes that the RuntimeClass selects.
 */
export function withKataNodes(placement: SandboxPlacement | undefined): SandboxPlacement {
  return { ...placement, nodeSelector: { ...placement?.nodeSelector, [KATA_NODE_LABEL]: "true" } };
}

/** Why `node` is not a Sandbox node under `placement`, or undefined when it is. */
export function excludedBecause(node: NodeObject, placement: SandboxPlacement | undefined): string | undefined {
  if (node.spec?.unschedulable === true) return "cordoned (spec.unschedulable)";
  for (const [key, value] of Object.entries(placement?.nodeSelector ?? {})) {
    const has = node.metadata.labels?.[key];
    if (has !== value)
      return has === undefined
        ? `lacks the label ${key} that sandbox.nodeSelector requires`
        : `label ${key}=${has} is not the ${key}=${value} that sandbox.nodeSelector requires`;
  }
  for (const taint of node.spec?.taints ?? []) {
    if (taint.effect === "PreferNoSchedule") continue;
    if (!(placement?.tolerations ?? []).some((t) => tolerates(t, taint)))
      return `taint ${taint.key}${taint.value !== undefined && taint.value !== "" ? `=${taint.value}` : ""}:${taint.effect} is not tolerated by sandbox.tolerations`;
  }
  return undefined;
}

/** Kubernetes' own rule: an empty key with `Exists` matches every taint; an absent effect matches
 * every effect; `Equal` (the default) also compares the value. */
export function tolerates(t: Toleration, taint: Taint): boolean {
  if (t.effect !== undefined && t.effect !== taint.effect) return false;
  if (t.key === undefined || t.key === "") return t.operator === "Exists";
  if (t.key !== taint.key) return false;
  if (t.operator === "Exists") return true;
  return (t.value ?? "") === (taint.value ?? "");
}

/**
 * Whether any of `nodes` could hold `size` (ADR-0060): its allocatable memory and cpu both at least
 * the whole Size and the pod's overhead — what the scheduler compares a Guaranteed pod against on an
 * empty node. The overhead is the `overhead.podFixed` of jr2's RuntimeClass in the Kata case, the VM's
 * cost on top of the Size (ADR-0085, ADR-0064), and none in the node's-kernel case. `undefined`
 * when no node reports allocatable, which is an unknown, never a no. A WARNING at `jr2 up`, never a
 * refusal: the node set moves (ADR-0052), and a pool may scale up a bigger node tomorrow.
 */
export function anyNodeHolds(
  nodes: readonly NodeObject[],
  size: ResolvedSize,
  overhead: { memoryBytes: number; cpuMillis: number } = { memoryBytes: 0, cpuMillis: 0 },
): boolean | undefined {
  let known = false;
  for (const node of nodes) {
    const alloc = node.status?.allocatable;
    if (alloc?.memory === undefined || alloc.cpu === undefined) continue;
    let memory: number;
    let cpu: number;
    try {
      memory = memoryBytes(alloc.memory);
      cpu = cpuMillis(alloc.cpu);
    } catch {
      continue;
    }
    known = true;
    if (memory >= size.memory.bytes + overhead.memoryBytes && cpu >= size.cpu.millis + overhead.cpuMillis) return true;
  }
  return known ? false : undefined;
}
