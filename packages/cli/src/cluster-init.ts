// `jr2 cluster init` (ADR-0089, ADR-0085, ADR-0019): prepare a cluster for jr2. It is the one command of jr2 that
// installs on a node. It prints its steps as a plan, asks one time when it installs, and then runs them:
//
//   1. the nodes        each node of its label selector that is not cordoned, whatever its taints, and what each has
//   2. the runtime      Kata Containers with jr2's handler on each node with KVM that has none (kata-install.ts), or the
//                       Kata that is there. With `--runtime-class`, nothing: each RuntimeClass that the admin names must be
//                       on the cluster, and the Trials judge it, also one of a Kata of another owner
//   3. the policies     the admission policies of the operator's bound (ADR-0001) and of the rule for privilege (ADR-0085)
//   4. the record       each RuntimeClass of step 2, named in the cluster's record: the ones of the admin first, in their
//                       order, which is the order of preference
//   5. the Trials       what `jr2 cluster prove` does
//   6. the lower Levels a question for each Requirement that failed and that has one. With no person at the keyboard it
//                       accepts nothing, and names `jr2 cluster accept`
//
// The command has no Instance: it reads no `jr2.config.ts`, so it cannot know which nodes an Instance's
// `sandbox.tolerations` let in (ADR-0052). So a tainted pool of Sandbox nodes gets Kata too. A node with the taint of the
// control plane gets none unless the label selector selects it: the install restarts containerd. It gets its Trials in
// each case. A second run with nothing to install asks nothing, and does each other step again.
//
// When the node record names a node with no KVM, the run reads each node first and plans from that read: KVM can have come
// to the node after the entry (ADR-0085). A node whose read did not answer is left out of the install and named, never taken
// for a node with no KVM; the Trials then name it too, and it gets no Proof.

import { acceptLevel, acceptQuestion } from "./cluster-accept.ts";
import { clusterNodes } from "./cluster-images.ts";
import {
  excludedLines,
  nodeReadNotice,
  outcomeLines,
  proveNodes,
  proveOutcome,
  type ClusterProveOpts,
  type ProveKube,
} from "./cluster-prove.ts";
import {
  NO_RUNTIME_CLASS,
  readClusterRecord,
  RECORD_OBJECT,
  updateClusterRecord,
  type ClusterRecord,
} from "./converge/cluster-record.ts";
import { OPERATOR_NAMESPACE } from "./converge/deploy.ts";
import { applyDockerGuard } from "./converge/docker-guard.ts";
import {
  convergeKataInstall,
  describeKataInstall,
  KATA_NODE_LABEL,
  KATA_RUNTIME_CLASS,
  kataManifest,
  notInstalledLines,
  planKata,
  type KataManifest,
  type KataPlan,
} from "./converge/kata-install.ts";
import type { Vmm } from "./converge/kata-vmm.ts";
import { recordNodes, type NodeRead } from "./converge/node-read.ts";
import type { Excluded, NodeObject, RuntimeClassObject } from "./converge/nodes.ts";
import { applyOperatorBoundary } from "./converge/operator-boundary.ts";
import { afterAccept, type Offer } from "./converge/requirements.ts";
import { ctxOf, pollOpts } from "./converge/short-pods.ts";
import type { KubeAdmin } from "./kube.ts";

/** What step 2 does. `named`: the admin named the RuntimeClasses. `none`: no node has KVM, and the cluster's record states
 * how a Sandbox runs without jr2's Kata. */
export type RuntimeStep = "named" | "install" | "keep" | "foreign" | "none";

/** What the command does, from the API's facts: its plan, or a refusal. */
export type ClusterInitPlan =
  | { kind: "run"; runtime: RuntimeStep; lines: string[] }
  /** Its lines, exit 1. The policies are applied, and nothing else. */
  | { kind: "refuse"; lines: string[] };

/** The facts that the plan reads. */
export type ClusterInitFacts = {
  nodes: readonly string[];
  /** The RuntimeClasses that the admin named, each on the cluster; or what the cluster has of Kata, over those nodes
   * (`planKata`). */
  runtime:
    | { named: readonly string[] }
    | {
        kata: Pick<
          KataPlan,
          "owner" | "current" | "kataNodes" | "noHandler" | "unread" | "noKvm" | "controlPlane" | "asks"
        >;
      };
  record: ClusterRecord;
  /** The nodes of jr2's Kata that the label selector leaves out. */
  otherKata: readonly string[];
  /** The nodes that the command leaves out, each with why: cordoned. */
  excluded: readonly Excluded[];
  /** The list of the install (`describeKataInstall`), when the plan asks. */
  install?: readonly string[];
  /** Whether a person can answer a question about a lower Level. */
  person: boolean;
};

/** Whether the record gives a Sandbox a place with no Kata of jr2's: another RuntimeClass, or the node's kernel. */
const servesWithoutKata = (record: ClusterRecord): boolean =>
  record.accepted.kernel?.level === "node" || record.runtimeClasses.some((c) => c !== KATA_RUNTIME_CLASS);

/** The names of the record after step 4: those of the admin first, in their order, and then the others that it had. */
const recordNames = (record: ClusterRecord, named: readonly string[]): string[] => [
  ...named,
  ...record.runtimeClasses.filter((c) => !named.includes(c)),
];

/** The refusal of a name that is no RuntimeClass of the cluster. jr2 installs no runtime for such a name. The entry
 * {@link NO_RUNTIME_CLASS} is the cluster's default runtime, so it has no RuntimeClass to look for. */
async function checkNamed(kube: ProveKube, named: readonly string[], ctx: { context?: string }): Promise<void> {
  const have = (await kube.listJson<RuntimeClassObject>({ kind: "runtimeclass", ...ctx })).map((c) => c.metadata.name);
  const absent = named.filter((n) => n !== NO_RUNTIME_CLASS && !have.includes(n));
  if (absent.length === 0) return;
  throw new Error(
    `cluster init: the cluster has no RuntimeClass ${absent.join(", ")}. It has ${have.join(", ") || "none"}. With ` +
      "--runtime-class, jr2 installs no runtime: install it on the nodes and make its RuntimeClass first. With no " +
      "--runtime-class, jr2 cluster init installs jr2's Kata (ADR-0089). Nothing was applied.",
  );
}

/** The runtimes that the admin named, as the plan says them. */
function saidRuntimes(named: readonly string[]): string {
  const classes = named.filter((n) => n !== NO_RUNTIME_CLASS);
  return [
    ...(classes.length > 0
      ? [`the RuntimeClass${classes.length === 1 ? "" : "es"} ${classes.join(", ")} of the cluster`]
      : []),
    ...(classes.length < named.length ? [`the cluster's default runtime (${NO_RUNTIME_CLASS})`] : []),
  ].join(" and ");
}

/** The refusal of a cluster where no node has KVM (ADR-0085). */
export function noKvmLines(nodes: ReadonlyArray<{ node: string; why: string }>): string[] {
  return [
    "cluster init: no node has KVM, so jr2 cannot give a Sandbox a kernel of its own in a VM, and it installs nothing " +
      "(ADR-0085):",
    ...nodes.map((n) => `  ${n.node}: ${n.why}`),
    "For a kernel of its own, give a node KVM (a /dev/kvm that is the KVM device, 10:232), then run jr2 cluster init " +
      "again.",
    "To run each Sandbox on the kernel of its node, with no kernel boundary and no Docker access, the cluster's admin " +
      "runs jr2 cluster accept kernel node and jr2 cluster accept node-reach open, then jr2 cluster prove (ADR-0089).",
  ];
}

/** Why the install leaves a control-plane node out, and the flag that takes it in. */
const CONTROL_PLANE_LEFT_OUT =
  "a control-plane node, with its taint. The install restarts containerd, so jr2 installs there only when -l selects " +
  "the node (ADR-0085)";

/** The refusal of a cluster where only tainted control-plane nodes could get Kata, and no label selector named one. */
const controlPlaneLines = (kata: Pick<KataPlan, "noKvm" | "controlPlane">): string[] => [
  "cluster init: no node can get jr2's Kata, and it installs nothing:",
  ...kata.noKvm.map((n) => `  ${n.node}: ${n.why}`),
  ...kata.controlPlane.map((n) => `  ${n}: ${CONTROL_PLANE_LEFT_OUT}`),
  "Name the nodes, such as jr2 cluster init -l kubernetes.io/hostname=<node>, or add a node that is not of the control " +
    "plane and run the command again.",
];

/** The plan of the command: what it does, or a refusal. */
export function clusterInitPlan(facts: ClusterInitFacts): ClusterInitPlan {
  const out = excludedLines(facts.excluded);
  if (facts.nodes.length === 0) {
    return { kind: "refuse", lines: ["cluster init: each node is cordoned, so there is no node to read", ...out] };
  }
  if ("named" in facts.runtime) {
    const { named } = facts.runtime;
    const said = `runtime: installs nothing. Uses ${saidRuntimes(named)} as it is, and the Trials judge it`;
    const same = recordNames(facts.record, named).join() === facts.record.runtimeClasses.join();
    return runPlan(facts, "named", [said], same ? undefined : recordNames(facts.record, named));
  }
  const { kata } = facts.runtime;
  if (kata.owner === "jr2" && !kata.current && kata.asks && facts.otherKata.length > 0) {
    return {
      kind: "refuse",
      lines: [
        "cluster init: jr2's Kata on the cluster is of another version or VMM than this run, and its RuntimeClass is one for " +
          `the whole cluster, so an update is for each node of jr2's Kata at once. The label selector leaves out ` +
          `${facts.otherKata.join(", ")}. Run jr2 cluster init with no label selector (ADR-0085).`,
      ],
    };
  }
  const noKvm = [
    ...kata.noKvm.map((n) => `     left out: ${n.node}: ${n.why}`),
    ...kata.controlPlane.map((n) => `     left out: ${n}: ${CONTROL_PLANE_LEFT_OUT}`),
  ];
  let runtime: RuntimeStep;
  let said: string[];
  if (kata.owner === "foreign") {
    runtime = "foreign";
    said = [
      `runtime: installs nothing. The cluster has a Kata Containers of another owner with the RuntimeClass ` +
        `${KATA_RUNTIME_CLASS}; jr2 never changes it, and tries it as it is`,
    ];
  } else if (kata.asks) {
    runtime = "install";
    said = ["runtime:", ...(facts.install ?? []).map((l) => `     ${l}`), ...noKvm];
  } else if (kata.kataNodes.length > 0) {
    runtime = "keep";
    said = [`runtime: installs nothing. jr2's Kata is on ${kata.kataNodes.join(", ")}`, ...noKvm];
  } else if (servesWithoutKata(facts.record)) {
    runtime = "none";
    const why = kata.controlPlane.length > 0 ? "No node gets jr2's Kata" : "No node has KVM";
    said = [`runtime: installs nothing. ${why}, and the cluster's record names what a Sandbox uses`, ...noKvm];
  } else if (kata.controlPlane.length > 0) {
    return { kind: "refuse", lines: [...controlPlaneLines(kata), ...out] };
  } else {
    return { kind: "refuse", lines: [...noKvmLines(kata.noKvm), ...out] };
  }
  const named = facts.record.runtimeClasses.includes(KATA_RUNTIME_CLASS);
  return runPlan(
    facts,
    runtime,
    said,
    runtime === "none" || named ? undefined : [...facts.record.runtimeClasses, KATA_RUNTIME_CLASS],
  );
}

/** The six steps, with the lines of step 2 and the names that step 4 gives the record, when it changes it. */
function runPlan(
  facts: ClusterInitFacts,
  runtime: RuntimeStep,
  said: string[],
  names: readonly string[] | undefined,
): ClusterInitPlan {
  const steps: string[][] = [
    [`nodes: ${facts.nodes.join(", ")}`, ...excludedLines(facts.excluded).map((l) => `   ${l}`)],
    said,
    [
      "policies: applies the admission policies of the operator's bound (ADR-0001) and of the rule for privilege (ADR-0085)",
    ],
    [
      names === undefined
        ? `record: ${RECORD_OBJECT} needs no new RuntimeClass`
        : `record: names the RuntimeClass${names.length === 1 ? "" : "es"} ${names.join(", ")} in ${RECORD_OBJECT}` +
          (names.length === 1 ? "" : ", the preferred one first"),
    ],
    ["Trials: runs each Trial on each node, and writes the Proofs on it, as jr2 cluster prove does"],
    [
      facts.person
        ? "lower Levels: when no node can serve a Sandbox, asks for each Requirement that failed and has one"
        : "lower Levels: accepts none, and names the command for each Requirement that failed and has one",
    ],
  ];
  return {
    kind: "run",
    runtime,
    lines: ["cluster init: the plan:", ...steps.flatMap(([first, ...more], i) => [`  ${i + 1}. ${first}`, ...more])],
  };
}

/** The seams of the run. */
export type ClusterInitOpts = ClusterProveOpts & {
  /** The RuntimeClasses that the admin named, the preferred one first. Absent: jr2's Kata. */
  runtimeClasses?: readonly string[];
  /** The VMM of `--vmm` for jr2's Kata. Absent: the one that the install has, or the one of each node's architecture. */
  vmm?: Vmm;
  /** The registry of kata-deploy's images (ADR-0044). */
  kitRegistry?: string;
  /** Ask the question of the install; true is yes. */
  confirm: (question: string) => Promise<boolean>;
  /** Ask a person whether a lower Level is accepted. Absent: there is no person, and the command accepts nothing. */
  accept?: (question: string, offer: Offer) => Promise<boolean>;
  manifest?: KataManifest;
};

/** Run `jr2 cluster init`. Returns the exit code. */
export async function clusterInit(
  kube: ProveKube & Pick<KubeAdmin, "deleteIf">,
  opts: ClusterInitOpts,
): Promise<number> {
  const ctx = ctxOf(opts.context);
  const poll = pollOpts(opts);
  const { nodes, excluded } = await clusterNodes(kube, opts);
  let record = await readClusterRecord(kube, ctx);
  const vmm = opts.vmm !== undefined ? { vmm: opts.vmm } : {};
  const manifest = opts.manifest ?? (await kataManifest());
  const named = opts.runtimeClasses;
  if (named !== undefined) await checkNamed(kube, named, ctx);
  const policies = async () => {
    // They change no node, so a refusal applies them too: `jr2 up` with operator.manage: false reads them (ADR-0001).
    await applyOperatorBoundary(kube, { ...ctx, log: opts.log });
    await applyDockerGuard(kube, { ...ctx, log: opts.log });
  };
  const read = async (): Promise<Map<string, NodeRead>> =>
    await recordNodes(kube, { nodes, image: (await opts.images(nodes)).operator, ...ctx, ...poll });

  // A Kata of another owner with no RuntimeClass kata-jr2 throws its refusal here, before anything is applied.
  // With RuntimeClasses of the admin, jr2 reads nothing of Kata and installs none.
  const selected = opts.selector !== undefined;
  let kata = named !== undefined ? undefined : await planKata(kube, { nodes, manifest, selected, ...vmm, ...ctx });
  let reads: Map<string, NodeRead> | undefined;
  /** The nodes whose read answered. Each other one is named here, and gets no install. */
  const answered = (): NodeObject[] => {
    const unknown = nodes.filter((n) => reads!.get(n.metadata.name)?.kvm === "unknown");
    for (const { metadata } of unknown) {
      opts.log(`cluster init: installs nothing on ${metadata.name}: ${reads!.get(metadata.name)?.kvmWhy ?? "no read"}`);
    }
    return nodes.filter((n) => !unknown.includes(n));
  };
  const noRead = () => {
    opts.log(
      `cluster init: no node answered jr2's read, a short pod in ${OPERATOR_NAMESPACE} on the node's network, with the ` +
        "node's /dev read-only. A policy of the cluster can refuse such a pod. Then run the command again (ADR-0085)",
    );
  };
  if (kata !== undefined && kata.owner !== "foreign" && kata.noKvm.length > 0) {
    opts.log(nodeReadNotice("cluster init"));
    reads = await read();
    // A node that has jr2's Kata stays in the plan: the plan installs nothing new there.
    const of = answered();
    const known = nodes.filter((n) => of.includes(n) || n.metadata.labels?.[KATA_NODE_LABEL] === "true");
    if (of.length === 0) {
      noRead();
      await policies();
      return 1;
    }
    kata = await planKata(kube, { nodes: known, manifest, selected, ...vmm, ...ctx });
  }
  const otherKata =
    opts.selector === undefined || kata === undefined
      ? []
      : (await kube.listJson<NodeObject>({ kind: "node", selector: `${KATA_NODE_LABEL}=true`, ...ctx }))
          .map((n) => n.metadata.name)
          .filter((n) => !nodes.some((s) => s.metadata.name === n));
  const install = kata && describeKataInstall(kata, manifest);
  const plan = clusterInitPlan({
    nodes: nodes.map((n) => n.metadata.name),
    runtime: kata !== undefined ? { kata } : { named: named! },
    record,
    otherKata,
    excluded,
    ...(install ? { install } : {}),
    person: opts.accept !== undefined,
  });
  for (const line of plan.lines) opts.log(line);
  if (plan.kind === "refuse") {
    await policies();
    return 1;
  }
  if (plan.runtime === "install") {
    // Each node that the install can change: the ones of an update of jr2's Kata, of a second install and of a first one.
    const { owner, current, kataNodes, noHandler, unread } = kata!;
    const of = [...(owner === "jr2" && !current ? kataNodes : noHandler), ...unread];
    const question =
      `run this plan? It installs Kata Containers ${manifest.version} with jr2's handler on each of these nodes that ` +
      `has KVM, and restarts containerd there: ${of.join(", ")}. The command reads no Instance` +
      (selected
        ? ""
        : ", so a sandbox.nodeSelector in jr2.config.ts does not limit it. To name other nodes, answer no and use -l");
    if (!(await opts.confirm(question))) {
      opts.log(
        reads
          ? "cluster init: aborted — no node was changed; the record of the nodes was written"
          : "cluster init: aborted — nothing was changed",
      );
      return 1;
    }
  }
  await policies();
  if (!reads) {
    if (plan.runtime !== "install") opts.log(nodeReadNotice("cluster init"));
    reads = await read();
    if (answered().length === 0) {
      noRead();
      return 1;
    }
  }
  let now: readonly NodeObject[] = nodes;
  if (kata !== undefined && (plan.runtime === "install" || plan.runtime === "keep")) {
    const { nodes: after, missing } = await convergeKataInstall(kube, kata, {
      manifest,
      nodes,
      reads,
      ...(opts.kitRegistry ? { kitRegistry: opts.kitRegistry } : {}),
      ...ctx,
      ...poll,
      log: opts.log,
    });
    now = after;
    // One node with no Kata does not stop the others: the Trials leave it out too, because no pod of jr2's Kata runs there.
    if (missing.length > 0) {
      for (const line of notInstalledLines(missing)) opts.log(line);
      opts.log(`cluster init: leaves out ${missing.map((g) => g.node).join(", ")}, and goes on with the other nodes`);
    }
    if (!now.some((n) => n.metadata.labels?.[KATA_NODE_LABEL] === "true") && !servesWithoutKata(record)) {
      // The plan asked for nodes that no read of jr2's had seen, and the read found no KVM on any.
      const why = (n: NodeObject) => reads!.get(n.metadata.name)?.kvmWhy ?? "no KVM";
      const { controlPlane } = kata;
      const noKvm = nodes
        .filter((n) => !controlPlane.includes(n.metadata.name))
        .map((n) => ({ node: n.metadata.name, why: why(n) }));
      const refusal = controlPlane.length > 0 ? controlPlaneLines({ noKvm, controlPlane }) : noKvmLines(noKvm);
      for (const line of refusal) opts.log(line);
      return 1;
    }
  }
  const onKata = plan.runtime === "foreign" || now.some((n) => n.metadata.labels?.[KATA_NODE_LABEL] === "true");
  const names = (r: ClusterRecord): string[] =>
    named !== undefined
      ? recordNames(r, named)
      : r.runtimeClasses.includes(KATA_RUNTIME_CLASS)
        ? r.runtimeClasses
        : [...r.runtimeClasses, KATA_RUNTIME_CLASS];
  if (named !== undefined || onKata) {
    const next = names(record);
    const alone = record.runtimeClasses.length === 0 && !next.includes(NO_RUNTIME_CLASS);
    if (alone && record.accepted.kernel?.level === "node") {
      opts.log(
        `cluster init: the cluster's record named no RuntimeClass, so a Sandbox used the cluster's default runtime. The ` +
          `record names ${next.join(", ")} alone now, so a node that cannot run it gets no new Sandbox. To keep ` +
          "the default runtime too, run jr2 cluster init " +
          `${[...next, NO_RUNTIME_CLASS].map((n) => `--runtime-class ${n}`).join(" ")} (ADR-0089)`,
      );
    }
    record = await updateClusterRecord(kube, (r) => ({ ...r, runtimeClasses: names(r) }), ctx);
  }
  const images = await opts.images(nodes);
  const proved = await proveNodes(kube, {
    nodes: now,
    excluded,
    reads,
    record,
    images,
    log: opts.log,
    ...ctx,
    ...poll,
  });
  if (opts.accept !== undefined) {
    for (const offer of proveOutcome(proved, record).offers) {
      for (const why of offer.whys) opts.log(`  ${why}`);
      if (!(await opts.accept(acceptQuestion(offer.requirement, offer.level) + afterAccept(offer), offer))) continue;
      record = await acceptLevel(kube, offer.requirement, offer.level, {
        ...ctx,
        ...(opts.now ? { now: opts.now } : {}),
      });
      opts.log(`cluster init: the cluster's record accepts the Level ${offer.level} of ${offer.requirement}`);
    }
  }
  for (const line of outcomeLines("cluster init", proved, record)) opts.log(line);
  return proveOutcome(proved, record).code;
}
