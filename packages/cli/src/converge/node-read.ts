// The node read (ADR-0085): one short pod on each node, in `jr2-system` (`/manager node-read` of the operator image), on
// the node's network and in the node's PID namespace, with the node's /dev read-only, no privilege and no capability. It
// reads whether the node has KVM, the size of its /dev/shm, the vsock listeners of the node's network namespace, and
// whether the node's PID namespace is the first one of its kernel. The read proves nothing by itself: a Trial does
// (trials.ts), and the Level `no-listeners` takes two of these facts (vsock-trial.ts).
//
// jr2 writes the facts of each node that answered into the ConfigMap `jr2-system/jr2-kata-nodes`, one entry for each node
// by its name, bound to the node's uid and kernel version. It holds what a read saw. What a Trial showed is a Proof on the
// node, and what the cluster's admin chose is in the cluster's record.

import { WRITE_ROUNDS, writeBackoff } from "./cluster-record.ts";
import { OPERATOR_NAMESPACE } from "./deploy.ts";
import type { NodeObject } from "./nodes.ts";
import {
  ctxOf,
  makeSystemNamespace,
  noResult,
  POD_USER,
  POD_WAIT_MS,
  resultLineOf,
  RESTRICTED,
  runShortPods,
  terminatedOf,
  type Ctx,
  type Json,
  type ShortPod,
} from "./short-pods.ts";
import { readConfigMap, type KubeAdmin } from "../kube.ts";

/** jr2's record of the facts of each node that a node read answered (`NodeFacts`, by node name): a later converge
 * does not ask to install Kata for a node with no KVM again, and `jr2 up` with `operator.manage: false` reads the facts
 * of each Sandbox node from it alone. In `jr2-system`; `jr2 cluster remove` removes it with the namespace. */
export const KATA_RECORD = "jr2-kata-nodes";
/** The start of the node read's result line (`packages/operator/internal/nodefacts`). */
export const NODE_READ_PREFIX = "jr2.node-read ";
/** The `app` label of the node read's pods. */
export const NODE_READ_APP = "jr2-node-read";

export type VsockListener = { cid: number; port: number; type: string };
/** What the node read of one node answered. */
export type NodeRead = {
  kvm: "yes" | "no" | "unknown";
  kvmWhy?: string;
  vsock?: VsockListener[];
  vsockOk: boolean;
  vsockWhy?: string;
  /** Whether the node's PID namespace is the first one of its kernel, absent when the read failed
   * (`pidNamespaceWhy`). A node that is a container on another machine's kernel, such as a kind node, is not. */
  firstPidNamespace?: boolean;
  pidNamespaceWhy?: string;
  /** The size of the node's /dev/shm, absent when the read failed (`shmWhy`). */
  shmBytes?: number;
  shmWhy?: string;
};

/** The entry of one node (`KATA_RECORD`), as a node read answered it: the node's uid and kernel version, its KVM
 * (`yes` or `no`, never unknown: a read that did not answer is not recorded), its vsock facts, its PID namespace, the
 * size of its /dev/shm, and the time of the read (RFC 3339). An entry of another form names no node, and an entry whose
 * uid or kernel version is not the node's is of another node, or of the node before a change of its kernel: in each case
 * the node is not read (ADR-0085). The entry is not bound to the node's boot: a restart on the same kernel keeps it. */
export type NodeFacts = Omit<NodeRead, "kvm"> & { uid?: string; kernel?: string; kvm: "yes" | "no"; at: string };

const isString = (v: unknown): v is string => typeof v === "string";
const optional = (v: unknown, is: (v: unknown) => boolean): boolean => v === undefined || is(v);
const isListener = (v: unknown): boolean => {
  const l = v as VsockListener | null;
  return (
    typeof l === "object" &&
    l !== null &&
    Number.isInteger(l.cid) &&
    Number.isInteger(l.port) &&
    typeof l.type === "string"
  );
};

/** An RFC 3339 time (`date-time`), as `Date.prototype.toISOString` writes it. `Date.parse` alone takes many other
 * forms of text. */
const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;

const isTime = (v: unknown): v is string => isString(v) && RFC3339.test(v) && !Number.isNaN(Date.parse(v));

/** One entry of jr2's record, or undefined when it is not of the record's form. */
export function nodeFactsOf(value: string): NodeFacts | undefined {
  let e: Record<string, unknown>;
  try {
    e = JSON.parse(value) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (typeof e !== "object" || e === null || Array.isArray(e)) return undefined;
  const ok =
    (e.kvm === "yes" || e.kvm === "no") &&
    typeof e.vsockOk === "boolean" &&
    isTime(e.at) &&
    optional(e.uid, isString) &&
    optional(e.kvmWhy, isString) &&
    optional(e.vsockWhy, isString) &&
    optional(e.firstPidNamespace, (v) => typeof v === "boolean") &&
    optional(e.pidNamespaceWhy, isString) &&
    optional(e.kernel, isString) &&
    optional(e.shmWhy, isString) &&
    optional(e.shmBytes, (v) => Number.isSafeInteger(v) && (v as number) >= 0) &&
    optional(e.vsock, (v) => Array.isArray(v) && v.every(isListener));
  return ok ? (e as unknown as NodeFacts) : undefined;
}

/** An empty map of node names to facts, with no prototype: a node name such as `constructor`, and a record key such as
 * `__proto__`, are keys of their own, never a property that each object has (ADR-0085: jr2 never takes a node that it
 * did not read for a node that it read). */
export const byNode = <T = NodeFacts>(): Record<string, T> => Object.create(null) as Record<string, T>;

/** The facts of the node `node` in `facts`, only when `facts` has an entry of its own of that name. */
export const factsFor = (facts: Readonly<Record<string, NodeFacts>>, node: string): NodeFacts | undefined =>
  Object.hasOwn(facts, node) ? facts[node] : undefined;

const uidOf = (n: NodeObject): string | undefined => (n.metadata as { uid?: string }).uid;
const kernelOf = (n: NodeObject): string | undefined => n.status?.nodeInfo?.kernelVersion;

/** Whether a record entry is of this node as it is now: its uid and its kernel version (ADR-0085). The entry of a
 * node object that was made again, or of a node before its kernel changed, states facts that may not hold now. An
 * entry with no uid or no kernel names no node. The boot is not part of it: a restart on the same kernel keeps the
 * facts that the node read measured. */
export const isOwnEntry = (entry: NodeFacts, n: NodeObject): boolean =>
  entry.uid !== undefined && entry.uid === uidOf(n) && entry.kernel !== undefined && entry.kernel === kernelOf(n);

/** The facts of one node that a node read answered, for jr2's record. */
export function factsOf(node: NodeObject, read: NodeRead, at: string): NodeFacts | undefined {
  if (read.kvm === "unknown") return undefined;
  const uid = uidOf(node);
  const kernel = kernelOf(node);
  return {
    ...(uid !== undefined ? { uid } : {}),
    ...(kernel !== undefined ? { kernel } : {}),
    ...read,
    kvm: read.kvm,
    at,
  };
}

/** jr2's record as read: each entry of the record's form. An absent record has no entry. A record that jr2 cannot read
 * is a refusal that names it and the right that the cluster's admin grants: a node that jr2 cannot read the record of
 * is never taken for a node that was read. Each other failure throws. */
export async function readRecord(kube: Pick<KubeAdmin, "listJson">, ctx: Ctx): Promise<Record<string, NodeFacts>> {
  return (await readRecordAt(kube, ctx)).record;
}

/** jr2's record as {@link readRecord} reads it, with the `resourceVersion` of the read: undefined when the record is
 * absent. */
async function readRecordAt(
  kube: Pick<KubeAdmin, "listJson">,
  ctx: Ctx,
): Promise<{ record: Record<string, NodeFacts>; resourceVersion?: string }> {
  const got = await readConfigMap(kube, { namespace: OPERATOR_NAMESPACE, name: KATA_RECORD, ...ctx });
  if (got !== "missing" && "forbidden" in got) {
    throw new Error(
      `kata: jr2 cannot read its record of the nodes, the ConfigMap ${OPERATOR_NAMESPACE}/${KATA_RECORD} ` +
        `(${got.forbidden}). The cluster's admin grants the user of this command \`list\` on ConfigMaps in ` +
        `${OPERATOR_NAMESPACE} (a Role and a RoleBinding), then run the command again (ADR-0085).`,
    );
  }
  const record = byNode();
  if (got === "missing") return { record };
  for (const [node, value] of Object.entries(got.data ?? {})) {
    // An entry of another form names no node: the node is not read.
    const facts = nodeFactsOf(value);
    if (facts !== undefined) record[node] = facts;
  }
  const resourceVersion = (got.metadata as { resourceVersion?: string } | undefined)?.resourceVersion;
  return { record, ...(resourceVersion !== undefined ? { resourceVersion } : {}) };
}

/** The result line in a pod's termination message, parsed, or undefined. */
export function nodeReadOf(pod: ShortPod | undefined): NodeRead | undefined {
  const r = resultLineOf<NodeRead>(NODE_READ_PREFIX, terminatedOf(pod)?.message);
  return r?.kvm === "yes" || r?.kvm === "no" || r?.kvm === "unknown" ? r : undefined;
}

/** The node read's pod of one node: on the node's network and in its PID namespace, with the node's /dev read-only, and
 * no privilege. */
export function nodeReadPod(opts: { name: string; node: string; image: string }): Json {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: opts.name,
      namespace: OPERATOR_NAMESPACE,
      labels: { app: NODE_READ_APP, "app.kubernetes.io/managed-by": "jr2" },
      annotations: { "jr2.dev/node": opts.node },
    },
    spec: {
      nodeName: opts.node,
      restartPolicy: "Never",
      activeDeadlineSeconds: POD_WAIT_MS / 1000,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      // The vsock listeners are those of the node's network namespace.
      hostNetwork: true,
      // So /proc/self/ns/pid of the pod is the node's.
      hostPID: true,
      // Each node, also a tainted one: it reads any Sandbox node.
      tolerations: [{ operator: "Exists" }],
      securityContext: {
        runAsUser: POD_USER,
        runAsGroup: POD_USER,
        runAsNonRoot: true,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [
        {
          name: "read",
          image: opts.image,
          imagePullPolicy: "IfNotPresent",
          command: ["/manager", "node-read", "--dev", "/host/dev"],
          terminationMessagePolicy: "FallbackToLogsOnError",
          resources: { requests: { cpu: "10m", memory: "16Mi" }, limits: { memory: "32Mi" } },
          securityContext: RESTRICTED,
          // Read-only with each mount under it (/dev/shm, /dev/pts, …) where the container runtime can make a
          // recursive read-only mount; a runtime that cannot makes /dev itself read-only.
          volumeMounts: [{ name: "dev", mountPath: "/host/dev", readOnly: true, recursiveReadOnly: "IfPossible" }],
        },
      ],
      volumes: [{ name: "dev", hostPath: { path: "/dev", type: "Directory" } }],
    },
  };
}

/**
 * Read each node with the node read's pod in `jr2-system`. The read makes that namespace when the cluster has none: no
 * `jr2 cluster init` ran there, and the first converge of `jr2 up` makes the read before it applies the operator
 * (ADR-0085). A node whose pod did not answer has `kvm: "unknown"`, with the cause: never `no`.
 */
export async function readNodes(
  kube: Pick<KubeAdmin, "create" | "createObject" | "getJson" | "listJson" | "deleteObject">,
  opts: { nodes: readonly string[]; image: string; context?: string; pollMs?: number; now?: () => number },
): Promise<Map<string, NodeRead>> {
  if (opts.nodes.length > 0) {
    await makeSystemNamespace(kube, ctxOf(opts.context));
  }
  const ended = await runShortPods(kube, {
    ...opts,
    prefix: NODE_READ_APP,
    namespace: OPERATOR_NAMESPACE,
    pod: (name, node) => nodeReadPod({ name, node, image: opts.image }),
  });
  const reads = new Map<string, NodeRead>();
  for (const node of opts.nodes) {
    const e = ended.get(node);
    const read = nodeReadOf(e?.pod);
    if (read) {
      reads.set(node, read);
      continue;
    }
    const why = noResult(e);
    reads.set(node, { kvm: "unknown", kvmWhy: `jr2's read of the node failed: ${why}`, vsockOk: false, vsockWhy: why });
  }
  return reads;
}

/**
 * Write the entries of `entries` in jr2's record, and keep each other entry as the record has it at the write (M-10).
 * The write names the `resourceVersion` that it read (a create when the record is absent), so another command's write
 * between the read and the write is never lost: the write reads the record again and puts its entries on that one.
 */
export async function writeRecord(
  kube: Pick<KubeAdmin, "listJson" | "create" | "replace">,
  entries: Readonly<Record<string, NodeFacts>>,
  ctx: Ctx,
): Promise<void> {
  for (let round = 0; round < WRITE_ROUNDS; round++) {
    await writeBackoff(round);
    const { record, resourceVersion } = await readRecordAt(kube, ctx);
    for (const [node, facts] of Object.entries(entries)) record[node] = facts;
    const manifest = JSON.stringify({
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: {
        name: KATA_RECORD,
        namespace: OPERATOR_NAMESPACE,
        labels: { "app.kubernetes.io/managed-by": "jr2" },
        ...(resourceVersion !== undefined ? { resourceVersion } : {}),
      },
      data: Object.fromEntries(Object.entries(record).map(([k, v]) => [k, JSON.stringify(v)])),
    });
    const done =
      resourceVersion === undefined
        ? (await kube.create({ manifest, ...ctx })) === "created"
        : (await kube.replace({ manifest, ...ctx })) === "replaced";
    if (done) return;
  }
  throw new Error(
    `kata: jr2's record of the nodes, the ConfigMap ${OPERATOR_NAMESPACE}/${KATA_RECORD}, changed ` +
      `${WRITE_ROUNDS} times between jr2's read of it and its write, so jr2 did not write it. Another command ` +
      "writes it at the same time: run this command again when that one has ended (ADR-0085).",
  );
}

/**
 * Read each node with the node read's pod in `jr2-system`, and write the facts of each node that answered in jr2's record,
 * with the time of the read; each other entry stays. A node whose read did not answer has `kvm: "unknown"` and the cause.
 * It is a fault of that node alone (ADR-0089): the caller leaves it out and names it, and never takes it for a node with
 * no KVM (ADR-0085). The read changes no node, so `jr2 cluster init` makes it also when it has nothing to install.
 */
export async function recordNodes(
  kube: Pick<KubeAdmin, "apply" | "create" | "createObject" | "replace" | "getJson" | "listJson" | "deleteObject">,
  opts: { nodes: readonly NodeObject[]; image: string; context?: string; pollMs?: number; now?: () => number },
): Promise<Map<string, NodeRead>> {
  const reads = await readNodes(kube, { ...opts, nodes: opts.nodes.map((n) => n.metadata.name) });
  const at = new Date((opts.now ?? Date.now)()).toISOString();
  const record = byNode();
  for (const n of opts.nodes) {
    const facts = factsOf(n, reads.get(n.metadata.name)!, at);
    if (facts !== undefined) record[n.metadata.name] = facts;
  }
  if (Object.keys(record).length > 0) await writeRecord(kube, record, ctxOf(opts.context));
  return reads;
}
