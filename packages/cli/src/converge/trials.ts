// The Trials of ADR-0089, on each node for each RuntimeClass, and the Proofs that they give or take away. `jr2 up`,
// `jr2 cluster prove` and `jr2 cluster init` run them by one function ({@link runTrials}), so a Proof means the same
// whoever wrote it. Each pod runs in `jr2-system`, or in a namespace that the command made: only the cluster's admin can
// make or change a pod there. What a pod of an Instance's namespace says is no Proof (up-requirements.ts).
//
// For one RuntimeClass, the pods that tell the kernel and the limits run first (guest-trial.ts). Then at one time the reach
// to the node (vsock-trial.ts), `work` and `docker` (function-trials.ts). The Fence's runs last and alone (fence-trial.ts):
// it sees a policy that is enforced late, so its pod must start as fast as the node can. A Trial that gave no result runs
// one time more, because a pod can fail to start for a cause that is not the node's; after that, no result is a failure as
// a false property is. A Trial whose pods ran and that found the property false is not tried again: a boundary that holds
// at some times does not hold. A node whose first pod gave no result runs no other Trial on that RuntimeClass, because each
// would wait for the same cause.
//
// The Trial of a query pod is of no RuntimeClass, and runs one time on each node ({@link runQueryTrials}, query-trial.ts).
//
// Two questions are of the cluster and not of a node, and server-side dry runs ask them one time: whether it refuses a
// privileged pod on the node's kernel (a clause of the limits), and whether it admits one on a RuntimeClass of the record
// (`privilege`). Their answer goes to each node.

import { kataFix } from "./kata-install.ts";
import { NO_RUNTIME_CLASS, readClusterRecord, runtimeClassesOf, type ClusterRecord } from "./cluster-record.ts";
import { OPERATOR_NAMESPACE } from "./deploy.ts";
import { guardMissing, planDockerGuard, trialPrivilege } from "./docker-guard.ts";
import { trialFence } from "./fence-trial.ts";
import { trialDocker, trialWork } from "./function-trials.ts";
import { judgeGuest, nodePrivilegeFault, runGuestTrial } from "./guest-trial.ts";
import type { NodeRead } from "./node-read.ts";
import { lacksHandler, type NodeObject, type RuntimeClassObject } from "./nodes.ts";
import {
  dropProofs,
  needsOf,
  PROOF_KEYS,
  proofsNotOf,
  proofsOf,
  QUERY_POD,
  QUERY_PROOF,
  writeProofs,
  type ProofChange,
  type ProofKey,
  type ProofNode,
} from "./proofs.ts";
import { trialFunctionPods } from "./query-trial.ts";
import type { Fault, NodeState, TrialResult, Verdict } from "./requirements.ts";
import { ctxOf, firstLine, makeSystemNamespace, pollOpts, saidClass, type PollOpts } from "./short-pods.ts";
import { asInstance, NO_INSTANCE, withTrialNamespace } from "./trial-namespace.ts";
import { judgeNodeReach, trialVsock, type VsockIsolationResult } from "./vsock-trial.ts";
import type { KubeAdmin } from "../kube.ts";

/** The images of the Trials' pods, for the nodes that run them. */
export type TrialImages = { operator: string; harness: string };

/** The Trials that a command runs: each one, or those that some needs of an Instance ask for. */
export const triedFor = (record: ClusterRecord, docker: boolean): ReadonlySet<ProofKey> =>
  new Set(needsOf(record, { docker }).map((n) => n.requirement));
export const EACH_TRIAL: ReadonlySet<ProofKey> = new Set(PROOF_KEYS);
/** What needs a kernel of its own on the node. The kernel's Trial runs in each run. So where it proves none, a run takes
 * these Proofs away also when no need asked for them: the policy `jr2-sandbox-privileged` admits by the kernel's. */
const ON_OWN_KERNEL: readonly ProofKey[] = ["kernel", "privilege", "docker"];

/** Why no pod on `runtimeClass` can run on the node, or undefined when one can. `classes` are the cluster's. */
export function absentBecause(
  runtimeClass: string,
  node: NodeObject,
  classes: readonly RuntimeClassObject[],
): string | undefined {
  if (runtimeClass === NO_RUNTIME_CLASS) return undefined;
  const found = classes.find((c) => c.metadata.name === runtimeClass);
  if (found === undefined) return `the cluster has no RuntimeClass ${runtimeClass}`;
  for (const [key, value] of Object.entries(found.scheduling?.nodeSelector ?? {})) {
    if (node.metadata.labels?.[key] !== value) {
      return `the node lacks the label ${key}=${value} that the RuntimeClass ${runtimeClass} selects`;
    }
  }
  if (found.handler !== undefined && lacksHandler(node, found.handler)) {
    const fix = kataFix(found, "handler");
    return (
      `the node's status lists no runtime handler ${found.handler}, which the RuntimeClass ${runtimeClass} names` +
      (fix !== undefined ? `. ${fix}` : "")
    );
  }
  return undefined;
}

/** One Trial on some nodes: `run` gives each node's result, and each node whose result is `unread` runs one time more.
 * `merge` keeps, of the two, each verdict that the first try gave: a property that it found false stays false. A run that
 * throws, such as a pod that the API refuses, is no result for each of its nodes. */
export async function withRetry<T>(
  nodes: readonly NodeObject[],
  run: (nodes: readonly NodeObject[]) => Promise<ReadonlyMap<string, T>>,
  unread: (result: T | undefined) => boolean,
  failed: (why: string) => T,
  merge: (first: T | undefined, second: T) => T = (_, second) => second,
): Promise<Map<string, T>> {
  const once = async (of: readonly NodeObject[]) => {
    try {
      return new Map(await run(of));
    } catch (err) {
      return new Map(of.map((n) => [n.metadata.name, failed(firstLine(err))]));
    }
  };
  const out = nodes.length > 0 ? await once(nodes) : new Map<string, T>();
  const again = nodes.filter((n) => unread(out.get(n.metadata.name)));
  if (again.length > 0) for (const [node, result] of await once(again)) out.set(node, merge(out.get(node), result));
  return out;
}

/** Whether a verdict is no result, so that the Trial runs one time more. */
export const isUnread = (v: Verdict | undefined): boolean => v === undefined || ("cause" in v && v.cause === "unread");
const unread = (why: string): Fault => ({ cause: "unread", why });

const NO_KERNEL_READ = unread("the node reports no kernel version or no uid, so no Proof can be of it");
const notRead = (read: NodeRead | undefined): Fault => ({
  cause: "untried",
  why: `jr2 cannot read the node: ${read?.kvmWhy ?? "no read"}`,
});

const noPrivileged = (why: string): Fault => ({
  cause: "broken",
  why: `no privileged container ran there, so the reach to the node was tried with none: ${why}`,
});

/** The verdict with what the admin can do about it, where jr2 knows the runtime. */
function withFix(rc: RuntimeClassObject | undefined, verdict: Verdict, at: "start" | "guest"): Verdict {
  const fix = kataFix(rc, at);
  return "level" in verdict || fix === undefined ? verdict : { ...verdict, why: `${verdict.why}. ${fix}` };
}

export type TrialKube = Pick<
  KubeAdmin,
  "apply" | "createObject" | "create" | "getJson" | "listJson" | "deleteObject" | "logs" | "patchMeta" | "dryRunCreate"
>;

type RunOpts = {
  nodes: readonly NodeObject[];
  /** The node reads of this command. */
  reads: ReadonlyMap<string, NodeRead>;
  record: ClusterRecord;
  images: TrialImages;
  /** The Trials to run. The kernel's and the limits' run always, and tell what the others can show. */
  tried: ReadonlySet<ProofKey>;
  /** The time of the Trials (RFC 3339, in UTC), for the Proof that this run writes. */
  at: string;
  context?: string;
  log: (line: string) => void;
} & PollOpts;

/**
 * Run the Trials on each node for each RuntimeClass of the record. It installs nothing. Each node has a result of each
 * Trial of `tried` for each RuntimeClass. A node where no pod of a RuntimeClass can run has a failure of each one, and so
 * has a node that the node read could not read: jr2 knows nothing of it.
 *
 * A privileged container of a Trial runs on a RuntimeClass only after the cluster answered that it admits one there and
 * that jr2's policy denies one with no RuntimeClass and one with no affinity to the Proof of a kernel of its own. Until
 * then the namespace holds no pod, and with no policy on the cluster no command makes that namespace. That affinity holds
 * also for the Trial's own pod, and the kubelet judges it, so this function writes the Proof of the kernel before that pod
 * runs. It writes no other Proof: the caller does, with {@link recordProofs}. A Sandbox needs each Proof, so the one alone
 * places none, and a node that had no Proof of the kernel loses each older one with this write (proofs.ts).
 */
export async function runTrials(kube: TrialKube, opts: RunOpts): Promise<TrialResult[]> {
  const ctx = ctxOf(opts.context);
  if (opts.nodes.length === 0) return [];
  const classes = await kube.listJson<RuntimeClassObject>({ kind: "runtimeclass", ...ctx });
  await makeSystemNamespace(kube, ctx);
  const results: TrialResult[] = [];
  const runs = runtimeClassesOf(opts.record).flatMap((runtimeClass) => {
    const rc = classes.find((c) => c.metadata.name === runtimeClass);
    const nodes = opts.nodes.filter((n) => {
      const absent = absentBecause(runtimeClass, n, classes);
      const read = opts.reads.get(n.metadata.name);
      const fault: Fault | undefined =
        absent !== undefined
          ? { cause: "absent", why: absent }
          : !n.status?.nodeInfo?.kernelVersion || !(n as ProofNode).metadata.uid
            ? // A node whose kernel version jr2 cannot read fails each Trial, and a Proof names the node's uid.
              NO_KERNEL_READ
            : read === undefined || read.kvm === "unknown"
              ? notRead(read)
              : undefined;
      if (fault === undefined) return true;
      const keys = absent !== undefined ? EACH_TRIAL : opts.tried;
      for (const requirement of keys) results.push({ node: n.metadata.name, runtimeClass, requirement, ...fault });
      return false;
    });
    return nodes.length > 0 ? [{ runtimeClass, rc, nodes }] : [];
  });
  if (runs.length === 0) return results;

  const nodePrivilege = await nodePrivilegeOf(kube, opts);
  const named = runs.map((r) => r.runtimeClass).filter((c) => c !== NO_RUNTIME_CLASS);
  const run = async (privilegedNamespace: string | undefined) => {
    const privilege =
      privilegedNamespace === undefined
        ? new Map<string, Fault | undefined>(named.map((c) => [c, guardMissing()]))
        : await trialPrivilege(kube, {
            namespace: privilegedNamespace,
            runtimeClasses: named,
            ...ctx,
            ...pollOpts(opts),
          });
    for (const of of runs) {
      results.push(...(await tryClass(kube, { ...opts, ...of, nodePrivilege, privilege, privilegedNamespace })));
    }
  };
  const wanted = named.length > 0 && ["node-reach", "privilege", "docker"].some((r) => opts.tried.has(r as ProofKey));
  if (wanted && (await planDockerGuard(kube, ctx)) === "present") {
    await withTrialNamespace(kube, { trial: "privilege", labels: asInstance("privileged"), ctx }, run);
  } else {
    await run(undefined);
  }
  return results;
}

/**
 * Run the Trial of "A query pod is closed" one time on each node (ADR-0089): a query pod names no RuntimeClass, so the
 * cluster's record has no part in it. It runs in `jr2-system`, and after the other Trials of a command: it sees a policy
 * that is enforced late, as the Fence's does. `reads`: the node reads of this command, when it made some. The caller
 * writes the Proofs, with {@link recordProofs}.
 */
export async function runQueryTrials(
  kube: Pick<
    KubeAdmin,
    "apply" | "create" | "createObject" | "getJson" | "listJson" | "deleteObject" | "logs" | "execIn"
  >,
  opts: {
    nodes: readonly NodeObject[];
    reads?: ReadonlyMap<string, NodeRead>;
    /** The Harness image, which has the Trial's program. */
    image: string;
    context?: string;
    log: (line: string) => void;
  } & PollOpts,
): Promise<TrialResult[]> {
  if (opts.nodes.length === 0) return [];
  const faults = new Map<string, Fault>();
  for (const n of opts.nodes) {
    const read = opts.reads?.get(n.metadata.name);
    if (!n.status?.nodeInfo?.kernelVersion || !(n as ProofNode).metadata.uid)
      faults.set(n.metadata.name, NO_KERNEL_READ);
    else if (opts.reads !== undefined && (read === undefined || read.kvm === "unknown")) {
      faults.set(n.metadata.name, notRead(read));
    }
  }
  const nodes = opts.nodes.filter((n) => !faults.has(n.metadata.name));
  if (nodes.length > 0) opts.log(`trials: of a query pod, on ${nodes.map((n) => n.metadata.name).join(", ")}`);
  await makeSystemNamespace(kube, ctxOf(opts.context));
  const verdicts = await withRetry<Verdict>(
    nodes,
    (of) =>
      trialFunctionPods(kube, {
        ...ctxOf(opts.context),
        ...pollOpts(opts),
        nodes: of,
        kind: "query",
        runtimeClass: NO_RUNTIME_CLASS,
        image: opts.image,
        namespace: OPERATOR_NAMESPACE,
        instance: NO_INSTANCE,
        ownPolicy: true,
      }),
    isUnread,
    unread,
  );
  for (const [node, v] of verdicts) {
    if ("level" in v && v.less !== undefined) opts.log(`trials: of a query pod, on ${node}: ${v.less}`);
  }
  return opts.nodes.map(({ metadata: { name } }) => ({
    node: name,
    runtimeClass: QUERY_POD,
    requirement: QUERY_PROOF,
    ...(faults.get(name) ?? verdicts.get(name) ?? unread("the Trial gave no result")),
  }));
}

/** The clause of the limits that is of the cluster, in a namespace of its own at Pod Security `restricted`. */
async function nodePrivilegeOf(kube: TrialKube, opts: { context?: string } & PollOpts): Promise<Fault | undefined> {
  const on = { ...ctxOf(opts.context), ...pollOpts(opts) };
  return await withTrialNamespace(
    kube,
    { trial: "limits", labels: asInstance("restricted"), ctx: ctxOf(opts.context) },
    async (namespace) => {
      const first = await nodePrivilegeFault(kube, { ...on, namespace });
      return first?.cause === "unread" ? await nodePrivilegeFault(kube, { ...on, namespace }) : first;
    },
  );
}

/** The Trials of one RuntimeClass on the nodes where a pod on it can run. */
async function tryClass(
  kube: TrialKube,
  opts: RunOpts & {
    runtimeClass: string;
    rc: RuntimeClassObject | undefined;
    /** The clause of the limits that is of the cluster: why it does not hold. */
    nodePrivilege: Fault | undefined;
    /** What the cluster said of a privileged container on each named RuntimeClass. */
    privilege: ReadonlyMap<string, Fault | undefined>;
    privilegedNamespace: string | undefined;
  },
): Promise<TrialResult[]> {
  const { nodes, runtimeClass, tried, images } = opts;
  const results: TrialResult[] = [];
  const put = (n: NodeObject, requirement: ProofKey, verdict: Verdict) =>
    results.push({ node: n.metadata.name, runtimeClass, requirement, ...verdict });
  const names = (of: readonly NodeObject[]) => of.map((n) => n.metadata.name);
  const on = { runtimeClass, ...ctxOf(opts.context), ...pollOpts(opts) };
  opts.log(`trials: on ${names(nodes).join(", ")}, with ${saidClass(runtimeClass)}`);

  const guests = await withRetry(
    nodes,
    async (of) => {
      const pods = await runGuestTrial(kube, { ...on, nodes: names(of), image: images.operator });
      return new Map(
        of.map(({ metadata: { name }, status }) => [
          name,
          judgeGuest(pods.get(name), runtimeClass, status?.nodeInfo?.kernelVersion),
        ]),
      );
    },
    (g) => g === undefined || isUnread(g.kernel) || isUnread(g.limits),
    (why) => ({ kernel: unread(why), limits: unread(why) }),
    (first, second) => ({
      kernel: first === undefined || isUnread(first.kernel) ? second.kernel : first.kernel,
      limits: first === undefined || isUnread(first.limits) ? second.limits : first.limits,
    }),
  );
  const guestOf = (n: NodeObject) => guests.get(n.metadata.name)!;
  /** Why no privileged container may run on this RuntimeClass, or undefined where one may. */
  const privilegeFault: Fault | undefined =
    runtimeClass === NO_RUNTIME_CLASS
      ? { cause: "broken", why: "Docker access needs a RuntimeClass with a name (ADR-0089)" }
      : opts.privilege.get(runtimeClass);
  const privileged =
    privilegeFault === undefined && opts.privilegedNamespace !== undefined
      ? { namespace: opts.privilegedNamespace }
      : { why: privilegeFault?.why ?? "the command made no namespace for one" };
  if ("namespace" in privileged) {
    const proven = nodes.filter((n) => "level" in guestOf(n).kernel);
    const wrote = await recordProofs(kube, {
      nodes: proven,
      results: proven.map((n) => ({ node: n.metadata.name, runtimeClass, requirement: "kernel", level: "own" })),
      record: opts.record,
      at: opts.at,
      ...ctxOf(opts.context),
    });
    // The node is not the one that the pods ran on, so they tell nothing of it.
    for (const r of wrote) if ("why" in r) guests.set(r.node, { kernel: unread(r.why), limits: unread(r.why) });
  }
  // A node whose kernel is not known gives no result of the kernel. Each other Trial there would wait for the same cause,
  // or would not know which kernel it judges.
  const started = nodes.filter((n) => !isUnread(guestOf(n).kernel));
  const own = started.filter((n) => "level" in guestOf(n).kernel);
  const ownNames = new Set(names(own));

  // One Trial that gives a verdict for each node.
  const each = (of: readonly NodeObject[], run: (on: { nodes: string[] }) => Promise<Map<string, Verdict>>) =>
    withRetry<Verdict>(of, (some) => run({ nodes: names(some) }), isUnread, unread);
  const [reach, work, docker] = await Promise.all([
    withRetry<VsockIsolationResult>(
      tried.has("node-reach") ? started : [],
      (of) =>
        trialVsock(kube, {
          ...on,
          nodes: of,
          kernelOf: (node) => (ownNames.has(node) ? "own" : "node"),
          image: images.operator,
          privileged,
        }),
      (r) => r?.isolated === undefined,
      (why) => ({ why }),
    ),
    each(tried.has("work") ? started : [], (some) => trialWork(kube, { ...on, ...some, image: images.operator })),
    each(tried.has("docker") && "namespace" in privileged ? own : [], (some) =>
      trialDocker(kube, {
        ...on,
        ...some,
        image: images.operator,
        namespace: (privileged as { namespace: string }).namespace,
      }),
    ),
  ]);
  const fence = await each(tried.has("fence") ? started : [], (some) =>
    trialFence(kube, {
      ...on,
      nodes: started.filter((n) => some.nodes.includes(n.metadata.name)),
      image: images.harness,
      namespace: OPERATOR_NAMESPACE,
      instance: NO_INSTANCE,
      ownPolicy: true,
    }),
  );

  const noOwnKernel: Fault = {
    cause: "broken",
    why: "no Trial proved a kernel of its own there, which a privileged container needs",
  };
  for (const n of nodes) {
    const { name } = n.metadata;
    const guest = guestOf(n);
    const keys: ReadonlySet<ProofKey> = ownNames.has(name) ? tried : new Set([...tried, ...ON_OWN_KERNEL]);
    if (!started.includes(n)) {
      for (const r of keys) put(n, r, withFix(opts.rc, guest.kernel, "start"));
      continue;
    }
    const said = (of: ReadonlyMap<string, Verdict>) => of.get(name) ?? unread("the Trial gave no result");
    const unprivileged = reach.get(name)?.unprivileged;
    const verdicts: Record<Exclude<ProofKey, typeof QUERY_PROOF>, () => Verdict> = {
      fence: () => said(fence),
      kernel: () => guest.kernel,
      "node-reach": () =>
        judgeNodeReach(reach.get(name) ?? { why: "the vsock Trial gave no result" }, opts.reads.get(name)),
      limits: () =>
        "level" in guest.limits ? (opts.nodePrivilege ?? guest.limits) : withFix(opts.rc, guest.limits, "guest"),
      privilege: () => {
        if (!ownNames.has(name)) return noOwnKernel;
        if (privilegeFault !== undefined) return privilegeFault;
        // The reach was not tried with each right there.
        return unprivileged === undefined ? { level: "full" } : noPrivileged(unprivileged);
      },
      work: () => said(work),
      docker: () => (!ownNames.has(name) ? noOwnKernel : (privilegeFault ?? said(docker))),
    };
    for (const r of keys) if (r !== QUERY_PROOF) put(n, r, verdicts[r]());
    // The reach was not tried with each right there, so no Sandbox with a privileged container may land on the node, also
    // by a Proof that an earlier Trial gave.
    if (!keys.has("privilege") && unprivileged !== undefined) put(n, "privilege", noPrivileged(unprivileged));
  }
  return results;
}

/** What the Proofs on the nodes state for a query pod, with no Trial. */
export const provenQueryStates = (nodes: readonly NodeObject[]): NodeState[] =>
  nodes.map((n) => ({
    node: n.metadata.name,
    runtimeClass: QUERY_POD,
    proofs: proofsOf(n as ProofNode).get(QUERY_POD) ?? new Map(),
    faults: new Map(),
  }));

/** What the Proofs on the nodes state for each RuntimeClass of the record, with no Trial: `jr2 up` with
 * `operator.manage: false` reads this alone. */
export async function provenStates(
  kube: Pick<KubeAdmin, "listJson">,
  opts: { nodes: readonly NodeObject[]; record: ClusterRecord; context?: string },
): Promise<NodeState[]> {
  if (opts.nodes.length === 0) return [];
  const classes = await kube.listJson<RuntimeClassObject>({ kind: "runtimeclass", ...ctxOf(opts.context) });
  return runtimeClassesOf(opts.record).flatMap((runtimeClass) =>
    opts.nodes.map((n): NodeState => {
      const why = absentBecause(runtimeClass, n, classes);
      return {
        node: n.metadata.name,
        runtimeClass,
        proofs: why === undefined ? (proofsOf(n as ProofNode).get(runtimeClass) ?? new Map()) : new Map(),
        faults: why === undefined ? new Map() : new Map(PROOF_KEYS.map((r) => [r, { cause: "absent", why }])),
      };
    }),
  );
}

/** The change of each node's Proofs that `results` give (ADR-0089): a Proof for each Level that a Trial proved, and none
 * for each other one. A Proof of a RuntimeClass that the record does not name goes too: no Sandbox may use that class.
 * `at` is the time of the Trials. A node with no uid or no kernel version has no Proof that counts, so it has no
 * change. */
export function proofChanges(
  nodes: readonly NodeObject[],
  results: readonly TrialResult[],
  record: ClusterRecord,
  at: string,
): ProofChange[] {
  const named = runtimeClassesOf(record);
  return nodes.flatMap((n) => {
    const node = n as ProofNode;
    const { uid, name } = node.metadata;
    const kernel = node.status?.nodeInfo?.kernelVersion;
    if (!uid || !kernel) return [];
    const mine = results.filter((r) => r.node === name);
    return [
      {
        node: name,
        uid,
        kernel,
        proven: mine.flatMap((r) =>
          "level" in r ? [{ runtimeClass: r.runtimeClass, requirement: r.requirement, level: r.level, at }] : [],
        ),
        taken: [
          ...mine.flatMap((r) => ("level" in r ? [] : [{ runtimeClass: r.runtimeClass, requirement: r.requirement }])),
          ...proofsNotOf(node, named),
        ],
      },
    ];
  });
}

/**
 * Write the Proofs that `results` give, one write for each node. A node that went, or that has another uid or kernel
 * version than the Trials saw, has no Proof of them: each of its results becomes a failure with that cause. So does each
 * result of a RuntimeClass that the cluster's record does not name now; `record` is what the Trials ran for.
 *
 * A removal (`jr2 cluster remove`, `jr2 down --all`) writes the record and then takes the Proofs off the nodes. This
 * function writes the nodes and then reads the record. So in each order one of the two sees the other: a name that left
 * the record during the writes is read here, and its Proofs go from each node that was written, also when a write failed.
 * Gives the results as they hold on the nodes now.
 */
export async function recordProofs(
  kube: Pick<KubeAdmin, "listJson" | "patchMeta">,
  opts: {
    nodes: readonly NodeObject[];
    results: readonly TrialResult[];
    record: ClusterRecord;
    at: string;
    context?: string;
  },
): Promise<TrialResult[]> {
  const ctx = ctxOf(opts.context);
  const lost = new Map<string, string>();
  const unnamed = (record: ClusterRecord, results: readonly TrialResult[]) => {
    const named = runtimeClassesOf(record);
    return results.map((r): TrialResult => {
      // The Proof of a query pod is of no RuntimeClass, so no record names it.
      if (r.runtimeClass === QUERY_POD || named.includes(r.runtimeClass) || "cause" in r) return r;
      const why = `the cluster's record does not name ${saidClass(r.runtimeClass)} now, so the node gets no Proof for it`;
      return { node: r.node, runtimeClass: r.runtimeClass, requirement: r.requirement, cause: "unread", why };
    });
  };
  const now = await readClusterRecord(kube, ctx);
  let results = unnamed(now, opts.results);
  const written = new Set<string>();
  try {
    for (const change of proofChanges(opts.nodes, results, now, opts.at)) {
      if (change.proven.length > 0) written.add(change.node);
      const wrote = await writeProofs(kube, change, ctx);
      if (wrote === "gone") lost.set(change.node, "the node went before jr2 wrote its Proofs");
      if (wrote === "changed") {
        lost.set(
          change.node,
          "the node has another uid or kernel version than when the Trials ran, so they proved nothing",
        );
      }
    }
  } finally {
    if (written.size > 0) {
      const end = await readClusterRecord(kube, ctx);
      const kept = runtimeClassesOf(end);
      if (results.some((r) => "level" in r && r.runtimeClass !== QUERY_POD && !kept.includes(r.runtimeClass))) {
        await takeProofs(kube, { nodes: opts.nodes.filter((n) => written.has(n.metadata.name)), kept, ...ctx });
        results = unnamed(end, results);
      }
    }
  }
  return results.map((r) => {
    const why = lost.get(r.node);
    // Where no Trial ran, none proved a thing, and its own cause stays.
    if (why === undefined || ("cause" in r && (r.cause === "absent" || r.cause === "untried"))) return r;
    return { node: r.node, runtimeClass: r.runtimeClass, requirement: r.requirement, cause: "unread", why };
  });
}

/** Take off each of the nodes each Proof of a RuntimeClass that `kept` does not name ({@link dropProofs}): a RuntimeClass
 * leaves them, and the Proofs of one that the cluster's record does not name go with it. The Proof of a query pod goes only
 * with `queryPod`. Each node is read at its turn:
 * another command can have written a Proof since the list of `nodes` was read. */
export async function takeProofs(
  kube: Pick<KubeAdmin, "listJson" | "patchMeta">,
  opts: { nodes: readonly NodeObject[]; kept: readonly string[]; queryPod?: boolean; context?: string },
): Promise<void> {
  const { kept, queryPod = false } = opts;
  for (const n of opts.nodes) {
    await dropProofs(kube, { node: n.metadata.name, kept, queryPod, ...ctxOf(opts.context) });
  }
}
