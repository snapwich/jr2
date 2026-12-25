// `jr2 cluster init` (ADR-0085, ADR-0019): the one command of jr2 that changes a node. It installs Kata Containers with
// jr2's handler on each node that has KVM and no Kata of jr2's, after it asks, and it creates jr2's RuntimeClass
// `kata-jr2` with it. Each run that does not refuse or abort reads each node of its list with a short pod in
// `jr2-system`, which changes no node, and records the facts of each node (KVM, vsock, the size of /dev/shm) in the
// ConfigMap `jr2-system/jr2-kata-nodes`: `jr2 up` with `operator.manage: false` reads them from there alone. When the
// record names a node with no KVM, the run reads each node first and plans from that read, so a refusal and a node
// that is left out come from a fresh read, never from the record of an earlier one alone. `jr2 up`
// changes no node: it uses what the cluster has, and finds the Isolation case at each converge. `jr2 cluster remove`
// removes what this command installed. Each run that does not abort also applies the admission policy
// `jr2-operator-boundary` with its binding (ADR-0001), which `jr2 up` with `operator.manage: false` reads.
//
// The command has no Instance: it reads no `jr2.config.ts`, so it cannot know which nodes an Instance's
// `sandbox.tolerations` let in (ADR-0052). Its nodes are each node that is not cordoned, with or without a taint, so
// that a tainted pool of Sandbox nodes gets Kata too. Its short pods (the node read, the trial) and kata-deploy's Jobs
// tolerate each taint. A cordoned node is named and left out. The cases, by the facts of the nodes:
//
//   the VM case     a node has KVM: Kata goes on each node with KVM and no Kata of jr2's, and a trial pod on
//                   `kata-jr2` checks each node that has it. A second run with nothing to install asks nothing,
//                   reads each node again into the record, tries jr2's runtime on each node of jr2's Kata, puts
//                   jr2's labels of sandbox.vsock on the nodes that pass (`trialAndLabelKataNodes`), and says so;
//                   it installs nothing on a node.
//   no KVM          no node has KVM: a refusal that names each node and why, and says what `jr2 up` finds there:
//                   the node's-kernel case, where a Sandbox shares the node's kernel (ADR-0085).
//   unknown KVM     a node whose KVM jr2 cannot read: a refusal, because a fact that jr2 cannot read is never
//                   taken for "no KVM".
//   another owner   a Kata of another owner with jr2's RuntimeClass: jr2 never changes it, and uses it as it is;
//                   with no RuntimeClass `kata-jr2` it is a refusal that names the values its owner adds.
//
// The plan is pure (`clusterInitPlan`, `clusterInitOutcome`), so a test gives it the facts of the nodes with no
// cluster. The run reads the cluster through the same steps that `jr2 up` reads it with (`planKata`,
// `convergeKata` with `install`).

import {
  choosePlatforms,
  detectKitCheckout,
  imageDelivery,
  kitImageRefs,
  publishedKitRefs,
  type BuildPort,
} from "./converge/build.ts";
import { OPERATOR_NAMESPACE } from "./converge/deploy.ts";
import {
  convergeKata,
  trialAndLabelKataNodes,
  describeKataInstall,
  KATA_RECORD,
  KATA_RUNTIME_CLASS,
  kataManifest,
  planKata,
  recordNodes,
  recordVsockIsolation,
  trialVsockIsolation,
  vsockLines,
  type IsolationCase,
  type KataManifest,
  type KataPlan,
  type NodeRead,
} from "./converge/kata-install.ts";
import { ensureNamespace, type KubeAdmin } from "./kube.ts";
import { applyOperatorBoundary } from "./converge/operator-boundary.ts";
import { sandboxNodes, type Excluded, type NodeObject, type SandboxNodes } from "./converge/nodes.ts";
import { kindCluster } from "./converge/sweep.ts";

/** What the command does before it reads a node, from the API's facts alone. */
export type ClusterInitPlan =
  /** Nothing to install: the read of each node into the record, then one line, exit 0. */
  | { kind: "done"; lines: string[] }
  /** A refusal: its lines, exit 1, and nothing applied. */
  | { kind: "refuse"; lines: string[] }
  /** The question, and then the install: the lines that the question lists. */
  | { kind: "ask"; lines: string[] };

/** The facts that the plan reads. */
export type ClusterInitFacts = {
  /** What the cluster has of Kata, over the nodes that are not cordoned (`planKata` with `install`). */
  kata: Pick<KataPlan, "owner" | "current" | "kataNodes" | "noHandler" | "unread" | "noKvm" | "asks">;
  /** The nodes that the command leaves out, each with why: cordoned. */
  excluded: readonly Excluded[];
  /** The question's list of the install (`describeKataInstall`), when the plan asks. */
  install?: readonly string[];
};

function excludedLines(excluded: readonly Excluded[]): string[] {
  return excluded.map((e) => `  left out: ${e.name} (${e.reason})`);
}

/** The refusal of a cluster where no node has KVM (ADR-0085). */
export function noKvmLines(nodes: ReadonlyArray<{ node: string; why: string }>): string[] {
  return [
    `cluster init: no node has KVM, so jr2 cannot give a Sandbox a kernel of its own in a VM, and it installs nothing ` +
      "(ADR-0085):",
    ...nodes.map((n) => `  ${n.node}: ${n.why}`),
    "jr2 up finds the node's-kernel case, where each Sandbox shares the kernel of its node, with no kernel boundary.",
    "For the VM case, give a node KVM (a /dev/kvm that is the KVM device, 10:232), then run jr2 cluster init again.",
  ];
}

/** The nodes of the command: each node that is not cordoned, whatever its taints. An Instance can tolerate any taint
 * (`sandbox.tolerations`, ADR-0052), and this command reads no Instance, so it tolerates each taint, as its pods do.
 * The reason of a left-out node names no setting of an Instance. */
export function clusterNodes(all: readonly NodeObject[]): SandboxNodes {
  return sandboxNodes(all, { tolerations: [{ operator: "Exists" }] });
}

/** What the command does before it reads a node. */
export function clusterInitPlan(facts: ClusterInitFacts): ClusterInitPlan {
  const { kata } = facts;
  if (kata.owner === "foreign") {
    return {
      kind: "done",
      lines: [
        `cluster init: nothing to change — the cluster has a Kata Containers of another owner with the RuntimeClass ` +
          `${KATA_RUNTIME_CLASS}; jr2 never changes it, and jr2 up uses it as it is (ADR-0085)`,
        ...excludedLines(facts.excluded),
      ],
    };
  }
  if (kata.asks) {
    return {
      kind: "ask",
      lines: [...(facts.install ?? []), ...excludedLines(facts.excluded)],
    };
  }
  if (kata.kataNodes.length > 0) {
    return {
      kind: "done",
      lines: [
        `cluster init: nothing to change — jr2's Kata is on ${kata.kataNodes.join(", ")}, with the RuntimeClass ` +
          `${KATA_RUNTIME_CLASS}`,
        ...kata.noKvm.map((n) => `  left out: ${n.node} (${n.why})`),
        ...excludedLines(facts.excluded),
      ],
    };
  }
  // No node with Kata, and no node to read: each node is one that this run's read found with no KVM.
  if (kata.noKvm.length > 0) {
    return { kind: "refuse", lines: [...noKvmLines(kata.noKvm), ...excludedLines(facts.excluded)] };
  }
  return {
    kind: "refuse",
    lines: [
      "cluster init: each node of the cluster is cordoned, so there is no node to read or to change",
      ...excludedLines(facts.excluded),
    ],
  };
}

/** The end of the command, from the case that the install and the trial found: exit 0 for the VM case, 1 when no
 * node has KVM. */
export function clusterInitOutcome(found: IsolationCase): { code: 0 | 1; lines: string[] } {
  if (found.case === "kata") {
    return {
      code: 0,
      lines: [
        `cluster init: the VM case — jr2's Kata, with the RuntimeClass ${KATA_RUNTIME_CLASS}, on ` +
          `${found.nodes.join(", ")}. jr2 up finds it at the next converge; jr2 cluster remove removes it`,
      ],
    };
  }
  return { code: 1, lines: noKvmLines(found.nodes) };
}

/** The seams of the run. */
export type ClusterInitOpts = {
  context?: string;
  /** The registry of kata-deploy's images (ADR-0044). */
  kitRegistry?: string;
  /** The operator image of the node read and of the trial pods, for the nodes of the list
   * ({@link operatorImageSource}). Called only before a pod that runs it. */
  operatorImage: (nodes: readonly NodeObject[]) => Promise<string>;
  /** Ask the question; true is yes. */
  confirm: (question: string, lines: readonly string[]) => Promise<boolean>;
  log: (line: string) => void;
  manifest?: KataManifest;
  pollMs?: number;
  now?: () => number;
};

/** What a node read does, said before each read that no question came before: the read asks nothing, and the one thing
 * that it leaves on a node is the kernel module `vsock_diag` (ADR-0085). */
export const NODE_READ_NOTICE =
  `cluster init: reads each node with a short pod in ${OPERATOR_NAMESPACE} (on the node's network, with the node's ` +
  `/dev read-only), and records what it reads in ${OPERATOR_NAMESPACE}/${KATA_RECORD}. On a node whose kernel has ` +
  "vsock, the read loads the kernel module vsock_diag where it is not loaded, as `ss -A vsock` does; the module " +
  "stays until the node restarts. The read changes nothing else on a node (ADR-0085).";

/**
 * Where the operator image of the command's short pods comes from: the node read and the trial pods run it (ADR-0085).
 * It is the rule of `jr2 up` (ADR-0038). Installed from npm, it is the published tag of the Kit version, re-homed by
 * `kitRegistry` (ADR-0044). In a kit checkout, that tag is not published until its release, and a published tag of the
 * same version is not the checkout's code. So the image is built from the checkout, at the address of its sources and
 * of the nodes' platform, and delivered by the path that `jr2 up` delivers it by ({@link imageDelivery}). The command
 * reads no `jr2.config.ts`, so it has no `registry`: in a checkout it delivers to a kind cluster only, and refuses
 * another context before it changes anything. The build happens once, at the first pod that runs the image.
 */
export async function operatorImageSource(opts: {
  build: BuildPort;
  /** Where the checkout detection starts (`Io.kitDir`). */
  kitDir?: string;
  /** The name of the kube context. */
  context: string;
  kitRegistry?: string;
  log: (line: string) => void;
}): Promise<(nodes: readonly NodeObject[]) => Promise<string>> {
  const kitRoot = await detectKitCheckout(opts.kitDir);
  if (!kitRoot) {
    const ref = publishedKitRefs(opts.kitRegistry).operator;
    return async () => ref;
  }
  const cluster = kindCluster(opts.context);
  if (!cluster) throw checkoutNotKind(opts.context);
  let built: Promise<string> | undefined;
  return (nodes) =>
    (built ??= (async () => {
      const { platforms } = choosePlatforms({
        nodeArches: nodes.map((n) => n.status?.nodeInfo?.architecture ?? "").filter(Boolean),
      });
      const ref = (await kitImageRefs(kitRoot, { platforms })).operator;
      opts.log(`images: kit checkout at ${kitRoot} — building the Kit image operator from source`);
      const delivery = imageDelivery(opts.build, {
        platforms,
        cluster,
        undeliverable: () => checkoutNotKind(opts.context),
        log: opts.log,
      });
      await delivery.kitImage(kitRoot, "operator", ref);
      return ref;
    })());
}

/** The refusal of `jr2 cluster init` in a kit checkout against a context that is not a kind cluster. */
function checkoutNotKind(context: string): Error {
  return new Error(
    `context ${context} is not a kind cluster — in a kit checkout, jr2 cluster init builds the operator image of its ` +
      "node read and its trial pods, and delivers it by kind load only: it reads no jr2.config.ts, so it has no " +
      "`registry` to push to. Run it against a kind cluster, or run the jr2 CLI installed from npm, which uses the " +
      "published image (ADR-0038)",
  );
}

/** Run `jr2 cluster init`. Returns the exit code. */
export async function clusterInit(
  kube: Pick<
    KubeAdmin,
    "apply" | "create" | "replace" | "getJson" | "listJson" | "deleteObject" | "deleteIf" | "logs" | "label"
  >,
  opts: ClusterInitOpts,
): Promise<number> {
  const ctx = opts.context ? { context: opts.context } : {};
  const all = await kube.listJson<NodeObject>({ kind: "node", ...ctx });
  const { nodes, excluded } = clusterNodes(all);
  const manifest = opts.manifest ?? (await kataManifest());
  const poll = {
    ...(opts.pollMs !== undefined ? { pollMs: opts.pollMs } : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  };
  // A Kata of another owner with no RuntimeClass kata-jr2 throws its refusal here, before anything is applied.
  let kata = await planKata(kube, { nodes, manifest, install: true, ...ctx });
  // A node that the record names with no KVM is not asked for, and with no node of Kata it makes the refusal. The
  // record can be of an earlier read (KVM came to the node after it), and with operator.manage: false only this command
  // reads a node again (ADR-0085). So the run first reads each node again, which changes no node and asks nothing,
  // and plans from that read.
  let recorded: Map<string, NodeRead & { at?: string }> | undefined;
  let imageCache: string | undefined;
  const getImage = async (): Promise<string> => (imageCache ??= await opts.operatorImage(nodes));
  if (kata.owner !== "foreign" && kata.noKvm.length > 0) {
    const image = await getImage();
    opts.log(NODE_READ_NOTICE);
    recorded = await recordNodes(kube, kata, { nodes, image, ...ctx, ...poll });
    kata = await planKata(kube, { nodes, manifest, install: true, ...ctx });
  }
  const install = describeKataInstall(kata, manifest);
  const plan = clusterInitPlan({ kata, excluded, ...(install ? { install } : {}) });
  // The admission policy that holds the operator's writes to the namespaces of the Instances, with its binding
  // (ADR-0001): `jr2 up` with operator.manage: false reads it and does not converge without the one of its Kit, and
  // the cluster's admin, who runs the operator in that mode, runs this command, again after each upgrade of the Kit. It
  // changes no node, so only the install asks first.
  const boundary = () => applyOperatorBoundary(kube, { ...ctx, log: opts.log });
  if (plan.kind === "refuse") {
    await boundary();
    for (const line of plan.lines) opts.log(line);
    return 1;
  }
  if (plan.kind === "done") {
    // Nothing to install, and still a read of each node (and the trials on Kata nodes, and jr2's labels), which install
    // nothing on a node, so it asks nothing: a label is the API's metadata of a node, which the next run corrects; the
    // record of each node's facts is fresh after each run, and `jr2 up` with operator.manage: false reads it alone
    // (ADR-0085).
    const image = await getImage();
    if (!recorded) {
      opts.log(NODE_READ_NOTICE);
      recorded = await recordNodes(kube, kata, { nodes, image, ...ctx, ...poll });
    }
    const kataNodes = nodes.filter((n) => kata.kataNodes.includes(n.metadata.name));
    if (kataNodes.length > 0) {
      const results = await trialVsockIsolation(kube, { nodes: kataNodes, image, ...ctx, ...poll });
      await recordVsockIsolation(kube, kata, recorded, nodes, results, { ...ctx, ...poll });
      for (const line of vsockLines(kataNodes, recorded)) opts.log(line);
    }
    // The boundary before the trial of the runtime, whose failure is a refusal: the run applies it also then.
    await boundary();
    // jr2's labels of the nodes that pass its trials: a Sandbox is placed only on such a node (ADR-0085).
    await trialAndLabelKataNodes(kube, { nodes, kataNodes, reads: recorded, image, ...ctx, ...poll, log: opts.log });
    for (const line of plan.lines) opts.log(line);
    return 0;
  }
  const question =
    `install Kata Containers ${manifest.version} with jr2's handler on each node with KVM in the list above, ` +
    "and restart containerd there?";
  if (!(await opts.confirm(question, plan.lines))) {
    opts.log(
      recorded
        ? "cluster init: aborted — no node was changed; the record of the nodes was written"
        : "cluster init: aborted — nothing was changed",
    );
    return 1;
  }
  await boundary();
  const image = await getImage();
  // The trial pods are short pods in jr2's namespace; the node read makes it too (`readNodes`).
  await ensureNamespace(kube, OPERATOR_NAMESPACE, { ...ctx, ...poll });
  const found = await convergeKata(kube, kata, {
    manifest,
    nodes,
    others: excluded.flatMap((e) => {
      const node = all.find((n) => n.metadata.name === e.name);
      return node ? [{ node, why: e.reason }] : [];
    }),
    image,
    // The command has no Instance: its trial pods are in jr2-system, beside its node read.
    trialNamespace: OPERATOR_NAMESPACE,
    install: true,
    ...(opts.kitRegistry ? { kitRegistry: opts.kitRegistry } : {}),
    ...ctx,
    log: opts.log,
    ...poll,
  });
  const outcome = clusterInitOutcome(found);
  for (const line of outcome.lines) opts.log(line);
  return outcome.code;
}
