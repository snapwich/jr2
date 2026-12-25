// Which nodes are an Instance's Sandbox nodes (ADR-0052), read off the cluster's nodes with the
// scheduler's own rules: not cordoned, every label of `sandbox.nodeSelector` present, and every
// NoSchedule/NoExecute taint tolerated by `sandbox.tolerations`. A Workspace that names a Node class
// has the class's two keys in place of those, so an Instance has one set of nodes for each selection
// that a registered Workspace uses (`nodeSetsOf`). A person puts no jr2 label on a
// node — taints and cordons already say "not for ordinary work" for every workload, and jr2 reads
// them instead of asking for a second, jr2-only opt-in. In the VM case jr2 itself labels each node
// that passed its trials (`vsockNodeLabel`, ADR-0085). The predicate is pure and mirrors what the Sandbox pod and
// each Command pod carry, so the set `jr2 up` reports is the set the scheduler will use —
// at the moment of the read. The set moves (a pool autoscales, a node is cordoned), which is why an
// empty set is reported and never refused.

import {
  cpuMillis,
  memoryBytes,
  type ResolvedSize,
  type SandboxConfig,
  type SandboxPlacement,
  type SandboxVsock,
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

/**
 * The selection of a Workspace (ADR-0052): its Node class's, whole, or the Instance's own when it names
 * none. A class takes nothing from the Instance's own keys. The check refused an unmapped class
 * (`nodeClassRefusals`), so one here is a jr2 defect, and never the default set in silence.
 */
export function placementOf(sandbox: SandboxConfig | undefined, nodeClass?: string): SandboxPlacement {
  if (nodeClass !== undefined && !Object.hasOwn(sandbox?.nodeClasses ?? {}, nodeClass)) {
    throw new Error(`the Node class ${JSON.stringify(nodeClass)} is not in sandbox.nodeClasses — a jr2 defect`);
  }
  const { nodeSelector, tolerations } = (nodeClass === undefined ? sandbox : sandbox!.nodeClasses![nodeClass]) ?? {};
  return {
    ...(nodeSelector !== undefined ? { nodeSelector } : {}),
    ...(tolerations !== undefined ? { tolerations } : {}),
  };
}

/** Where jr2.config.ts writes a selection: the text that a line about a node names. */
export function placementAt(nodeClass?: string): string {
  if (nodeClass === undefined) return "sandbox";
  return /^[A-Za-z_$][\w$]*$/.test(nodeClass)
    ? `sandbox.nodeClasses.${nodeClass}`
    : `sandbox.nodeClasses[${JSON.stringify(nodeClass)}]`;
}

/** One Workspace of a set: what it needs of a node. */
export type SetMember = { workflow: string; size: ResolvedSize };

/** One selection that a registered Workspace uses, with the nodes that it admits right now. */
export type NodeSet = SandboxNodes & {
  /** The Node class; absent for the Instance's own selection. */
  nodeClass?: string;
  /** The Workspaces that land in this set. */
  members: SetMember[];
};

/**
 * The node sets of an Instance (ADR-0052): one for the Instance's own selection when a registered
 * Workspace names no class, then one for each Node class that a registered Workspace names. A
 * selection that no Workspace uses is no set, so a class that is only mapped costs no check and can
 * refuse no converge.
 */
export function nodeSetsOf(
  nodes: readonly NodeObject[],
  sandbox: SandboxConfig | undefined,
  workspaces: ReadonlyArray<SetMember & { carried: { nodeClass?: string } }>,
): NodeSet[] {
  const members = new Map<string | undefined, SetMember[]>();
  if (workspaces.some((w) => w.carried.nodeClass === undefined)) members.set(undefined, []);
  for (const { workflow, size, carried } of workspaces) {
    const of = members.get(carried.nodeClass) ?? [];
    of.push({ workflow, size });
    members.set(carried.nodeClass, of);
  }
  return [...members].map(([nodeClass, of]) => ({
    ...(nodeClass !== undefined ? { nodeClass } : {}),
    members: of,
    ...sandboxNodes(nodes, placementOf(sandbox, nodeClass), placementAt(nodeClass)),
  }));
}

/** Every Sandbox node of the Instance: the union of its sets, in the order of `nodes`. Each other node
 * comes with the reason of each set that excludes it. */
export function allSandboxNodes(nodes: readonly NodeObject[], sets: readonly NodeSet[]): SandboxNodes {
  const inSet = new Set(sets.flatMap((s) => s.nodes.map((n) => n.metadata.name)));
  return {
    nodes: nodes.filter((n) => inSet.has(n.metadata.name)),
    excluded: nodes
      .filter((n) => !inSet.has(n.metadata.name))
      .map((n) => ({
        name: n.metadata.name,
        reason: [
          ...new Set(sets.flatMap((s) => s.excluded.filter((e) => e.name === n.metadata.name).map((e) => e.reason))),
        ].join("; "),
      })),
  };
}

/** For each Sandbox node, the memory of the largest Size that can land on it (ADR-0085): what its
 * /dev/shm must hold in the VM case. A big Size of one class says nothing of another set's nodes. */
export function largestSizes(sets: readonly NodeSet[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const s of sets) {
    const most = Math.max(...s.members.map((m) => m.size.memory.bytes));
    for (const n of s.nodes) out.set(n.metadata.name, Math.max(out.get(n.metadata.name) ?? 0, most));
  }
  return out;
}

/** The Sandbox nodes among `nodes`, and why each other one is not. `at` is where the config writes
 * the selection ({@link placementAt}). */
export function sandboxNodes(
  nodes: readonly NodeObject[],
  placement: SandboxPlacement | undefined,
  at = "sandbox",
): SandboxNodes {
  const out: SandboxNodes = { nodes: [], excluded: [] };
  for (const node of nodes) {
    const reason = excludedBecause(node, placement, at);
    if (reason === undefined) out.nodes.push(node);
    else out.excluded.push({ name: node.metadata.name, reason });
  }
  return out;
}

/**
 * The nodes the build set is derived from (ADR-0045 as rewritten by ADR-0052): the union of the
 * nodes an ordinary pod lands on — the Orchestrator Deployment's own placement, no selector, no
 * tolerations — and the nodes of each set. A tainted pool no Sandbox reaches is never built for.
 */
export function buildNodes(nodes: readonly NodeObject[], sets: readonly NodeSet[]): NodeObject[] {
  const sandbox = new Set(allSandboxNodes(nodes, sets).nodes);
  return nodes.filter((n) => excludedBecause(n, undefined) === undefined || sandbox.has(n));
}

/** The label that kata-deploy puts on each node where it installed Kata, and that jr2's RuntimeClass selects. */
export const KATA_NODE_LABEL = "katacontainers.io/kata-runtime";

/** The start of jr2's node label of each `sandbox.vsock` value (ADR-0085): `sandbox-vsock.jr2.dev/<value>`. */
export const VSOCK_NODE_LABEL_PREFIX = "sandbox-vsock.jr2.dev/";

/**
 * jr2's label of the nodes that meet `sandbox.vsock: <value>` (ADR-0085), with the value `true`. `jr2 up` (unless
 * `operator.manage: false`) and `jr2 cluster init` put it on each node of jr2's Kata that passed jr2's trial of the
 * runtime and what that value asks: `warn` asks nothing more, `no-listeners` asks the vsock-isolation trial or a read
 * with no vsock listener on a node that is not of kind, and `isolated` asks the vsock-isolation trial. They take it off
 * a node that no longer does. A Sandbox is placed only on a node with the label of its Instance's value, so a node
 * that no trial of jr2's tried (a node that joined later, with a Kata of another owner that labels it) gets no
 * Sandbox until a converge tries it.
 */
export const vsockNodeLabel = (vsock: SandboxVsock): string => `${VSOCK_NODE_LABEL_PREFIX}${vsock}`;

/**
 * A Sandbox placement of the Kata case (ADR-0085): the Instance's own predicate, the node label of jr2's Kata, so
 * that a pod that is not on jr2's RuntimeClass lands on the nodes that the RuntimeClass selects, and jr2's label of
 * the nodes that passed what the Instance's `sandbox.vsock` asks.
 */
export function withKataNodes(placement: SandboxPlacement | undefined, vsock: SandboxVsock): SandboxPlacement {
  return {
    ...placement,
    nodeSelector: { ...placement?.nodeSelector, [KATA_NODE_LABEL]: "true", [vsockNodeLabel(vsock)]: "true" },
  };
}

/** {@link withKataNodes} on each selection of `sandbox`, the Instance's own and each Node class: jr2's
 * labels state what jr2 proved of a node, so no class goes without them. */
export function withKataSandbox(sandbox: SandboxConfig | undefined, vsock: SandboxVsock): SandboxConfig {
  return {
    ...sandbox,
    ...withKataNodes(placementOf(sandbox), vsock),
    ...(sandbox?.nodeClasses !== undefined
      ? {
          nodeClasses: Object.fromEntries(
            Object.entries(sandbox.nodeClasses).map(([name, placement]) => [name, withKataNodes(placement, vsock)]),
          ),
        }
      : {}),
  };
}

/** Why `node` is not a Sandbox node under `placement`, or undefined when it is. */
export function excludedBecause(
  node: NodeObject,
  placement: SandboxPlacement | undefined,
  at = "sandbox",
): string | undefined {
  if (node.spec?.unschedulable === true) return "cordoned (spec.unschedulable)";
  for (const [key, value] of Object.entries(placement?.nodeSelector ?? {})) {
    const has = node.metadata.labels?.[key];
    if (has !== value)
      return has === undefined
        ? `lacks the label ${key} that ${at}.nodeSelector requires`
        : `label ${key}=${has} is not the ${key}=${value} that ${at}.nodeSelector requires`;
  }
  for (const taint of node.spec?.taints ?? []) {
    if (taint.effect === "PreferNoSchedule") continue;
    if (!(placement?.tolerations ?? []).some((t) => tolerates(t, taint)))
      return `taint ${taint.key}${taint.value !== undefined && taint.value !== "" ? `=${taint.value}` : ""}:${taint.effect} is not tolerated by ${at}.tolerations`;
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
