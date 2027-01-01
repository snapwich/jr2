// The Proofs of a node (ADR-0089): the record on the node that a Trial passed there, for one RuntimeClass. `jr2 up` and
// `jr2 cluster prove` write them, and the operator places each Sandbox by them.
//
// A Proof is two things on the node's API object. The label
// `<requirement>.proof.jr2.dev.node-restriction.kubernetes.io/<RuntimeClass>`, whose value is the Level that the Trial
// proved, is what the scheduler selects. The NodeRestriction admission plugin refuses a kubelet that writes a label under
// that domain on its own node. The annotation `jr2.dev/proofs` says of which node (its
// uid) and of which kernel version the Proofs are. A label with no entry that agrees is no Proof, and an annotation of
// another uid or another kernel version holds none.
//
// The operator reads them and counts none that it does not know, so it owns the format
// (`packages/operator/internal/workspace/proofs.go`). `packages/operator/testdata/proofs.cases.json` holds the cases of
// the format, and a test of each package reads that file.

import {
  isDay,
  REQUIREMENTS,
  runtimeClassFault,
  WRITE_ROUNDS,
  writeBackoff,
  type ClusterRecord,
  type LowerLevel,
} from "./cluster-record.ts";
import type { KubeAdmin } from "../kube.ts";

/** The annotation that holds each Proof of the node, as JSON. */
export const PROOFS_ANNOTATION = "jr2.dev/proofs";
/** The version of the annotation. */
export const PROOFS_VERSION = 1;
const LABEL_DOMAIN = ".proof.jr2.dev.node-restriction.kubernetes.io/";

/** The functions that a Sandbox needs and that are no Requirement (ADR-0089): `/work` works, and with Docker access the
 * kernel's overlay works on the folder of Docker's data and a privileged container starts. */
export const FUNCTIONS = ["work", "docker"] as const;
/** What a Proof for a RuntimeClass is of: a Requirement or a function, in the order of a report. */
export const PROOF_KEYS = [...REQUIREMENTS, ...FUNCTIONS] as const;
/** The Proof of "A query pod is closed" (ADR-0089), the one Requirement that is of no Sandbox. */
export const QUERY_PROOF = "query";
/** What that Proof has in the place of a RuntimeClass: a query pod runs on the node's kernel, and names none. It is no
 * RuntimeClass and no entry of the cluster's record, so a change of the record takes no such Proof away. */
export const QUERY_POD = "query_pod";
/** What a Proof is of. Each one of {@link PROOF_KEYS} is for a RuntimeClass, and {@link QUERY_PROOF} for
 * {@link QUERY_POD} alone. */
export type ProofKey = (typeof PROOF_KEYS)[number] | typeof QUERY_PROOF;

/** The Levels that a Trial can prove, by Requirement, the full one first. `full` is the one Level of a Requirement that
 * has no lower one. */
export const PROVEN_LEVELS = {
  fence: ["full"],
  kernel: ["own"],
  "node-reach": ["isolated", "no-listeners"],
  limits: ["full"],
  privilege: ["full"],
  [QUERY_PROOF]: ["full"],
} as const satisfies Record<(typeof REQUIREMENTS)[number] | typeof QUERY_PROOF, readonly string[]>;
/** The values of the Proof of a function, the one that serves each Workspace first. They are no Levels: no admin accepts
 * one. `work` is `full` where a default ACL works on `/work`, and `group` where only the pod's `fsGroup` shares it.
 * {@link workspaceKindOf} says which Workspace `group` serves. */
export const FUNCTION_VALUES = {
  work: ["full", "group"],
  docker: ["full"],
} as const satisfies Record<(typeof FUNCTIONS)[number], readonly string[]>;
const PROOF_VALUES: Record<ProofKey, readonly ProofValue[]> = { ...PROVEN_LEVELS, ...FUNCTION_VALUES };
export type ProvenLevel = (typeof PROVEN_LEVELS)[keyof typeof PROVEN_LEVELS][number];
export type FunctionValue = (typeof FUNCTION_VALUES)[keyof typeof FUNCTION_VALUES][number];
/** What a Proof holds: the Level of a Requirement, or the value of a function. The annotation calls each one `level`. */
export type ProofValue = ProvenLevel | FunctionValue;
/** Each Level: what a Trial proves, and what the cluster's admin can accept. */
export type Level = ProvenLevel | LowerLevel;

/** The label key of a Proof. `runtimeClass` is the name of a RuntimeClass, `no_runtime_class`, or {@link QUERY_POD}. */
export const proofLabel = (requirement: ProofKey, runtimeClass: string): string =>
  `${requirement}${LABEL_DOMAIN}${runtimeClass}`;

/** One Proof: its value, and the time of its Trial (RFC 3339, in UTC). */
export type Proof = { level: ProofValue; at: string };
/** The Proofs of a node: by RuntimeClass (or {@link QUERY_POD}), then by what each one is of. */
export type NodeProofs = Map<string, Map<ProofKey, Proof>>;

/** What a read of the Proofs needs of a node. */
export type ProofNode = {
  metadata: {
    name: string;
    uid?: string;
    resourceVersion?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  };
  status?: { nodeInfo?: { kernelVersion?: string } };
};

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
/** Whether `v` is an object with exactly these keys. */
const hasKeys = (v: unknown, keys: readonly string[]): v is Json =>
  isObject(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const isProofKey = (v: string): v is ProofKey => v === QUERY_PROOF || (PROOF_KEYS as readonly string[]).includes(v);
/** Why no Proof of `requirement` can be for `runtimeClass`, or undefined when one can. */
const pairFault = (requirement: string, runtimeClass: string): string | undefined =>
  (requirement === QUERY_PROOF) === (runtimeClass === QUERY_POD)
    ? undefined
    : `${requirement} is no Proof for ${runtimeClass}`;
const classFault = (runtimeClass: string): string | undefined =>
  runtimeClass === QUERY_POD ? undefined : runtimeClassFault(runtimeClass);

const UTC_TIME = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,9})?Z$/;
const isTime = (v: unknown): v is string => typeof v === "string" && isDay(UTC_TIME.exec(v)?.[1] ?? "");

const isProven = (requirement: ProofKey, level: unknown): level is ProofValue =>
  (PROOF_VALUES[requirement] as readonly unknown[]).includes(level);

/** The entries of the annotation, or undefined when one part of it is not of the format. */
function parseProofs(text: string | undefined): { uid: string; kernel: string; proofs: NodeProofs } | undefined {
  let v: unknown;
  try {
    v = JSON.parse(text ?? "");
  } catch {
    return undefined;
  }
  if (!hasKeys(v, ["version", "uid", "kernel", "proofs"]) || v.version !== PROOFS_VERSION) return undefined;
  if (typeof v.uid !== "string" || typeof v.kernel !== "string" || !isObject(v.proofs)) return undefined;
  const proofs: NodeProofs = new Map();
  for (const [runtimeClass, entries] of Object.entries(v.proofs)) {
    if (classFault(runtimeClass) !== undefined || !isObject(entries)) return undefined;
    const of = new Map<ProofKey, Proof>();
    for (const [requirement, e] of Object.entries(entries)) {
      if (!isProofKey(requirement) || pairFault(requirement, runtimeClass) !== undefined) return undefined;
      if (!hasKeys(e, ["level", "at"])) return undefined;
      if (!isProven(requirement, e.level) || !isTime(e.at)) return undefined;
      of.set(requirement, { level: e.level, at: e.at });
    }
    proofs.set(runtimeClass, of);
  }
  return { uid: v.uid, kernel: v.kernel, proofs };
}

/** The Proofs of a node that count: the label and the annotation agree, and the annotation has the node's own uid and
 * kernel version. A RuntimeClass with no Proof is not in the map. */
export function proofsOf(node: ProofNode): NodeProofs {
  const out: NodeProofs = new Map();
  const { uid, labels = {}, annotations = {} } = node.metadata;
  const kernel = node.status?.nodeInfo?.kernelVersion;
  const found = parseProofs(annotations[PROOFS_ANNOTATION]);
  if (found === undefined || !uid || found.uid !== uid || !kernel || found.kernel !== kernel) return out;
  for (const [runtimeClass, entries] of found.proofs) {
    const counts = [...entries].filter(([requirement, p]) => labels[proofLabel(requirement, runtimeClass)] === p.level);
    if (counts.length > 0) out.set(runtimeClass, new Map(counts));
  }
  return out;
}

/** One Proof that a Sandbox or a query pod needs, with the values that meet it. */
export type Need = { requirement: ProofKey; levels: readonly ProofValue[] };

/** What a Workspace asks of a node, more than each one asks. */
export type WorkspaceKind = {
  /** It has Docker access. */
  docker?: boolean;
  /** It needs no default ACL on `/work`, so the group alone is sufficient there. Absent: it needs one. */
  noAcl?: boolean;
};

/** The kind of a `workspace()`, from what it carries. Only the attach sets a default ACL, on the folder of each Repo Slot
 * (ADR-0005), so a Workspace with no Repo Slot needs none. The operator has the same rule (`NeedsACL` in
 * `packages/operator/internal/workspace/proofs.go`), and a test of each package reads the cases of the two. */
export const workspaceKindOf = (carried: { docker?: true; noSlot?: true }): { docker?: true; noAcl?: true } => ({
  ...(carried.docker ? { docker: true } : {}),
  ...(carried.noSlot ? { noAcl: true } : {}),
});

/**
 * The Proofs that a Sandbox needs on a cluster with this record (ADR-0089): the full Level of each Requirement, but where
 * the admin accepted a lower one. `node` and `open` state that nothing is proven, so they need no Proof. Docker access
 * needs a kernel of its own whatever the admin accepted, because its daemon is root there; it also needs a RuntimeClass
 * with a name (`no_runtime_class` is none). Each Sandbox needs the function `work`, at `full` or also at `group` by its
 * Workspace, and one with Docker access also needs `docker`.
 */
export function needsOf(record: ClusterRecord, { docker = false, noAcl = false }: WorkspaceKind = {}): Need[] {
  const needs: Need[] = [{ requirement: "fence", levels: ["full"] }];
  if (docker || record.accepted.kernel?.level !== "node") needs.push({ requirement: "kernel", levels: ["own"] });
  const reach = record.accepted["node-reach"]?.level;
  if (reach !== "open") {
    const levels: ProvenLevel[] = reach === "no-listeners" ? ["isolated", "no-listeners"] : ["isolated"];
    needs.push({ requirement: "node-reach", levels });
  }
  needs.push({ requirement: "limits", levels: ["full"] });
  if (docker) needs.push({ requirement: "privilege", levels: ["full"] });
  needs.push({ requirement: "work", levels: noAcl ? ["full", "group"] : ["full"] });
  if (docker) needs.push({ requirement: "docker", levels: ["full"] });
  return needs;
}

/** The Proof that a query pod needs of its node. */
export const QUERY_NEEDS: readonly Need[] = [{ requirement: QUERY_PROOF, levels: ["full"] }];

/** The needs that `proofs` (of one node and one RuntimeClass) do not meet. */
export const unmetNeeds = (needs: readonly Need[], proofs: ReadonlyMap<ProofKey, Proof> | undefined): Need[] =>
  needs.filter((n) => {
    const level = proofs?.get(n.requirement)?.level;
    return level === undefined || !n.levels.includes(level);
  });

/** What the Trials of one node showed, for {@link writeProofs}. */
export type ProofChange = {
  node: string;
  /** The node's uid and kernel version when the Trials ran: the Proofs are of that node and that kernel. */
  uid: string;
  kernel: string;
  /** Each Trial that passed. */
  proven: ReadonlyArray<{ runtimeClass: string; requirement: ProofKey; level: ProofValue; at: string }>;
  /** Each Proof to take away: its Trial did not pass, or its RuntimeClass left the cluster. */
  taken: ReadonlyArray<{ runtimeClass: string; requirement: ProofKey }>;
};

/**
 * Write the Proofs of one node, and keep each other Proof that counts. The write names the `resourceVersion` that it
 * read, so a Proof that another command wrote between the read and the write is never lost, and one that it took away
 * does not come back. It takes away each Proof label that no entry backs.
 *
 * `written`, or why nothing was written: `gone` (no such node now), or `changed` (the node has another uid or another
 * kernel version than the Trials saw, so they proved nothing of it; the old Proofs do not count there).
 */
export async function writeProofs(
  kube: Pick<KubeAdmin, "listJson" | "patchMeta">,
  change: ProofChange,
  ctx: { context?: string },
): Promise<"written" | "gone" | "changed"> {
  return await patchProofs(kube, change.node, ctx, ({ metadata: { uid }, status }) => {
    const kernel = status?.nodeInfo?.kernelVersion;
    return !uid || uid !== change.uid || !kernel || kernel !== change.kernel ? "changed" : change;
  });
}

/** Each Proof of the node, but the one of a query pod, for a RuntimeClass that `kept` does not name. */
export const proofsNotOf = (
  node: ProofNode,
  kept: readonly string[],
): Array<{ runtimeClass: string; requirement: ProofKey }> =>
  [...proofsOf(node).keys()]
    .filter((c) => c !== QUERY_POD && !kept.includes(c))
    .flatMap((runtimeClass) => PROOF_KEYS.map((requirement) => ({ runtimeClass, requirement })));

/** The RuntimeClasses that some label of a Proof on the node names, also one that does not count: the admission policy
 * `jr2-sandbox-privileged` and the kubelet read the label alone. */
export const labelledClasses = (node: ProofNode): string[] =>
  [
    ...new Set(
      Object.keys(node.metadata.labels ?? {}).flatMap((key) =>
        key.includes(LABEL_DOMAIN) ? [key.slice(key.indexOf(LABEL_DOMAIN) + LABEL_DOMAIN.length)] : [],
      ),
    ),
  ].filter((name) => name !== QUERY_POD);

/**
 * Take off one node each Proof of a RuntimeClass that `kept` does not name, and with it each Proof label that no entry
 * backs. It is a removal, so it does not ask which kernel the node has. The write is on the version of its read, as
 * {@link writeProofs} is. The Proof of a query pod is of no RuntimeClass, so it stays unless `queryPod` asks for it too.
 * `gone`: no such node now.
 */
export async function dropProofs(
  kube: Pick<KubeAdmin, "listJson" | "patchMeta">,
  opts: { node: string; kept: readonly string[]; queryPod?: boolean; context?: string },
): Promise<"written" | "gone"> {
  const ctx = opts.context !== undefined ? { context: opts.context } : {};
  const done = await patchProofs(kube, opts.node, ctx, (node) => ({
    node: opts.node,
    uid: node.metadata.uid ?? "",
    kernel: node.status?.nodeInfo?.kernelVersion ?? "",
    proven: [],
    taken: [
      ...proofsNotOf(node, opts.kept),
      ...(opts.queryPod === true ? [{ runtimeClass: QUERY_POD, requirement: QUERY_PROOF } as const] : []),
    ],
  }));
  return done === "gone" ? "gone" : "written";
}

/** Read the node, and write what `changeOf` gives for it on the condition of the version that was read, again when another
 * command changed the node between the two. */
async function patchProofs(
  kube: Pick<KubeAdmin, "listJson" | "patchMeta">,
  name: string,
  ctx: { context?: string },
  changeOf: (node: ProofNode) => ProofChange | "changed",
): Promise<"written" | "gone" | "changed"> {
  for (let round = 0; round < WRITE_ROUNDS; round++) {
    await writeBackoff(round);
    const node = (
      await kube.listJson<ProofNode>({ kind: "node", fieldSelector: `metadata.name=${name}`, ...ctx })
    ).find((n) => n.metadata.name === name);
    if (node === undefined) return "gone";
    const change = changeOf(node);
    if (change === "changed") return "changed";
    const { resourceVersion } = node.metadata;
    if (!resourceVersion) throw new Error(`the node ${name} has no resourceVersion — a jr2 defect`);
    const meta = proofMeta(node, change);
    if (Object.keys(meta.labels).length === 0 && Object.keys(meta.annotations).length === 0) return "written";
    let done: "patched" | "changed";
    try {
      done = await kube.patchMeta({ kind: "node", name, resourceVersion, ...meta, ...ctx });
    } catch (err) {
      throw new Error(
        `jr2 cannot write the Proofs of the node ${name}: ${(err as Error).message}. The user of this command ` +
          "needs `patch` on nodes. With `operator.manage: false`, `jr2 up` writes none, and the cluster's admin runs " +
          "`jr2 cluster prove` (ADR-0089).",
        { cause: err },
      );
    }
    if (done === "patched") return "written";
  }
  throw new Error(
    `the node ${name} changed ${WRITE_ROUNDS} times between jr2's read of it and its write, so jr2 did not ` +
      "write its Proofs. Run this command again (ADR-0089).",
  );
}

/** The labels and the annotations that `change` changes on the node; null takes one away. */
function proofMeta(
  node: ProofNode,
  change: ProofChange,
): { labels: Record<string, string | null>; annotations: Record<string, string | null> } {
  const proofs = proofsOf(node);
  // Where no privileged container ran, the Trial of the reach dialed with no privilege, and it took the Proof of privilege
  // away (vsock-trial.ts). A Proof of privilege that comes back with no new Trial of the reach would join that `isolated`,
  // which says nothing of a privileged container. So the two are together only when one Trial of the reach had each right.
  for (const { runtimeClass, requirement } of change.proven) {
    const has = proofs.get(runtimeClass);
    if (requirement !== "privilege" || has === undefined || has.has("privilege")) continue;
    if (has.get("node-reach")?.level === "isolated") has.delete("node-reach");
  }
  // Each Trial runs in the kernel that a pod has there. So where no Proof of a kernel of its own counted, each other Proof
  // is of another kernel than the one that this change proves: the reach was dialed from the node's kernel, and the
  // seccomp profile of the limits was in force in that one. The kernel's Proof is written before the other Trials end
  // (trials.ts), and with an older Proof it could place a Sandbox that nothing proved. So the older ones go, and each
  // Trial of this run gives its own again.
  for (const { runtimeClass, requirement } of change.proven) {
    const has = proofs.get(runtimeClass);
    if (requirement === "kernel" && has !== undefined && !has.has("kernel")) has.clear();
  }
  // The other way too: where this change takes a Proof of the kernel that counted, the older one of the reach is of that
  // kernel. Each run tries the Fence, the limits and `work`, so those are of this run.
  for (const { runtimeClass, requirement } of change.taken) {
    const has = proofs.get(runtimeClass);
    if (requirement === "kernel" && has?.has("kernel")) has.delete("node-reach");
  }
  for (const t of change.taken) proofs.get(t.runtimeClass)?.delete(t.requirement);
  for (const p of change.proven) {
    const fault = classFault(p.runtimeClass) ?? pairFault(p.requirement, p.runtimeClass);
    if (fault !== undefined || !isProven(p.requirement, p.level) || !isTime(p.at)) {
      throw new Error(`no Proof of ${p.requirement} has this form (${fault ?? `${p.level}, ${p.at}`}) — a jr2 defect`);
    }
    const of = proofs.get(p.runtimeClass) ?? new Map<ProofKey, Proof>();
    proofs.set(p.runtimeClass, of.set(p.requirement, { level: p.level, at: p.at }));
  }
  const want = new Map<string, string>();
  const entries: Record<string, Record<string, Proof>> = {};
  for (const [runtimeClass, of] of proofs) {
    if (of.size === 0) continue;
    entries[runtimeClass] = Object.fromEntries(of);
    for (const [requirement, p] of of) want.set(proofLabel(requirement, runtimeClass), p.level);
  }
  const has = node.metadata.labels ?? {};
  const labels: Record<string, string | null> = {};
  for (const key of Object.keys(has)) if (key.includes(LABEL_DOMAIN) && !want.has(key)) labels[key] = null;
  for (const [key, level] of want) if (has[key] !== level) labels[key] = level;
  const text =
    want.size === 0
      ? null
      : JSON.stringify({ version: PROOFS_VERSION, uid: change.uid, kernel: change.kernel, proofs: entries });
  const was = node.metadata.annotations?.[PROOFS_ANNOTATION] ?? null;
  return { labels, annotations: text === was ? {} : { [PROOFS_ANNOTATION]: text } };
}
