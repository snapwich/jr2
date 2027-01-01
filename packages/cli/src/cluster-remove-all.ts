// `jr2 cluster remove` with no `-l` and no `--runtime-class` (ADR-0019, ADR-0085, ADR-0089): remove each part of jr2 that
// belongs to the cluster and not to one Instance. It reads no Instance, as each `jr2 cluster` command, so it also cleans a
// cluster where `jr2 cluster init` ran and no Instance was deployed, and one whose last Instance is gone.
//
// Before it asks, it reads the cluster, and refuses, with nothing changed:
//
//   - while a namespace has the Instance label: what it removes is what each Instance needs, and the delete of jr2's CRDs
//     deletes each Workspace;
//   - when a part is newer than this Kit: a newer Kit can have installed an object that this one does not know;
//   - while a pod uses the RuntimeClass of jr2's Kata, whoever owns it, when Kata goes.
//
// A part of another owner stays, and the plan names it: a Kata or an agent-sandbox that jr2 did not install, and an
// operator that the cluster's admin runs (`operator.manage: false`). What such an operator needs stays with it: its CRDs,
// its namespace, the policy that bounds its writes (ADR-0001), and the PriorityClass that its pod names (ADR-0060).
//
// The order: the record and then the Proofs, as each removal does (cluster-remove.ts), so that no Proof stays which the
// admission policy of Docker access would read. Then the objects of the cluster. Kata is the last part, because its cleanup
// restarts containerd on the nodes: a step that fails there leaves Kata alone. Each step deletes what is there and takes
// "not found" for done, and no step needs an Instance, so a second run does what a first one left.

import { PRIORITY_CLASS_CONTROL, PRIORITY_CLASS_SANDBOX, SANDBOX_PRIVILEGED_POLICY } from "@jr2/orchestrator/internal";
import { awaitKataPodsGone, kataPodsRefusal, LATER_JR2, newerKataThan, removeKata } from "./cluster-remove.ts";
import {
  AGENT_SANDBOX_NAMESPACE,
  agentSandboxManifest,
  compareReleases,
  deployedAgentSandbox,
  uninstallAgentSandbox,
} from "./converge/agent-sandbox-install.ts";
import { CLUSTER_RECORD, RECORD_OBJECT } from "./converge/cluster-record.ts";
import {
  compareVersions,
  INSTANCE_NAMESPACE_SELECTOR,
  KIT_VERSION,
  LABEL_INSTANCE,
  LABEL_VERSION,
  OPERATOR_DEPLOYMENT,
  OPERATOR_NAMESPACE,
  operatorManifest,
} from "./converge/deploy.ts";
import { removeDockerGuard } from "./converge/docker-guard.ts";
import {
  KATA_ANNOTATION,
  KATA_CUSTOM_CONFIGS,
  KATA_NAMESPACE,
  KATA_NODE_LABEL,
  KATA_RUNTIME_CLASS,
  KATA_STAYS,
  kataManifest,
} from "./converge/kata-install.ts";
import { KATA_RECORD } from "./converge/node-read.ts";
import type { NodeObject, RuntimeClassObject } from "./converge/nodes.ts";
import { OPERATOR_BOUNDARY, removeOperatorBoundary } from "./converge/operator-boundary.ts";
import { proofLabel, QUERY_POD, QUERY_PROOF } from "./converge/proofs.ts";
import { SANDBOX_POLICY_NAMES } from "./converge/sandbox-policies.ts";
import { ctxOf, firstLine, pollOpts, type PollOpts } from "./converge/short-pods.ts";
import { deleteTrialNamespaces } from "./converge/trial-namespace.ts";
import { takeProofs } from "./converge/trials.ts";
import type { KubeAdmin } from "./kube.ts";

type Labeled = { metadata: { name: string; labels?: Record<string, string>; annotations?: Record<string, string> } };
type Kube = Pick<
  KubeAdmin,
  | "apply"
  | "create"
  | "createObject"
  | "replace"
  | "getJson"
  | "listJson"
  | "deleteObject"
  | "deleteManifest"
  | "logs"
  | "patchMeta"
>;

/** The label of an object that jr2 made and that has no other mark of its owner. */
const MANAGED_BY = "app.kubernetes.io/managed-by";

/** Who owns a part: jr2, with the version that its mark names; another owner; or nobody, because it is not there. */
type Part = { owner: "jr2"; version: string } | { owner: "other" } | { owner: "none" };

/** What the cluster has of jr2. */
export type ClusterParts = {
  operator: Part;
  agentSandbox: Part;
  kata: Part;
  /** The nodes with kata-deploy's label. */
  kataNodes: string[];
  /** The nodes with a Proof. */
  proven: string[];
  /** jr2's admission policies on the cluster, with the Kit version of each. */
  policies: Array<{ name: string; version?: string }>;
  /** The PriorityClasses that `jr2 up` made. */
  priorityClasses: string[];
  /** The namespace `jr2-system` is there. */
  system: boolean;
};

const partOf = (object: Labeled | undefined, mark: string | undefined): Part =>
  object === undefined ? { owner: "none" } : mark === undefined ? { owner: "other" } : { owner: "jr2", version: mark };

/** Read what the cluster has of jr2. Each read throws when it fails: a part that reads as absent when the API did not
 * answer would stay with no word of it. */
export async function readClusterParts(kube: Pick<KubeAdmin, "listJson">, ctx: { context?: string }) {
  const named = async (kind: string, name: string, namespace?: string): Promise<Labeled | undefined> =>
    (
      await kube.listJson<Labeled>({
        kind,
        fieldSelector: `metadata.name=${name}`,
        ...(namespace !== undefined ? { namespace } : {}),
        ...ctx,
      })
    ).find((o) => o.metadata.name === name);
  const operator = await named("deployment", OPERATOR_DEPLOYMENT, OPERATOR_NAMESPACE);
  const agentSandbox = await deployedAgentSandbox(kube, ctx);
  const kata = (await kube.listJson<RuntimeClassObject>({ kind: "runtimeclass", ...ctx })).find(
    (c) => c.metadata.name === KATA_RUNTIME_CLASS,
  );
  // An earlier removal can have ended between the two: the RuntimeClass is gone, and other objects of the install stay.
  const config = kata === undefined ? await named("configmap", KATA_CUSTOM_CONFIGS, KATA_NAMESPACE) : undefined;
  const left = config?.metadata.annotations?.[KATA_ANNOTATION];
  const nodes = await kube.listJson<NodeObject>({ kind: "node", ...ctx });
  const ours: readonly string[] = [OPERATOR_BOUNDARY, SANDBOX_PRIVILEGED_POLICY, ...SANDBOX_POLICY_NAMES];
  const policies = (await kube.listJson<Labeled>({ kind: "validatingadmissionpolicy", ...ctx })).filter((p) =>
    ours.includes(p.metadata.name),
  );
  const classes = await kube.listJson<Labeled>({ kind: "priorityclass", ...ctx });
  const parts: ClusterParts = {
    operator: partOf(operator, operator?.metadata.labels?.[LABEL_VERSION]),
    agentSandbox:
      agentSandbox === undefined
        ? { owner: "none" }
        : agentSandbox.version === undefined
          ? { owner: "other" }
          : { owner: "jr2", version: agentSandbox.version },
    kata:
      left !== undefined
        ? { owner: "jr2", version: left }
        : partOf(kata as Labeled | undefined, kata?.metadata.annotations?.[KATA_ANNOTATION]),
    kataNodes: nodes.filter((n) => n.metadata.labels?.[KATA_NODE_LABEL] === "true").map((n) => n.metadata.name),
    proven: nodes
      .filter((n) => Object.keys(n.metadata.labels ?? {}).some((l) => l.includes(".proof.jr2.dev.")))
      .map((n) => n.metadata.name),
    policies: policies.map((p) => {
      const version = p.metadata.labels?.[LABEL_VERSION];
      return { name: p.metadata.name, ...(version !== undefined ? { version } : {}) };
    }),
    priorityClasses: classes
      .filter(
        (c) =>
          [PRIORITY_CLASS_CONTROL, PRIORITY_CLASS_SANDBOX].includes(c.metadata.name) &&
          c.metadata.labels?.[MANAGED_BY] === "jr2",
      )
      .map((c) => c.metadata.name),
    system: (await named("namespace", OPERATOR_NAMESPACE)) !== undefined,
  };
  return parts;
}

/** Whether the cluster has a part that the command removes. */
const hasPart = (p: ClusterParts, keepKata: boolean): boolean =>
  p.operator.owner === "jr2" ||
  p.agentSandbox.owner === "jr2" ||
  (p.kata.owner === "jr2" && !keepKata) ||
  p.proven.length > 0 ||
  p.policies.length > 0 ||
  p.priorityClasses.length > 0 ||
  (p.system && p.operator.owner === "none");

/** Why a part of the cluster is newer than this Kit knows, or undefined. */
function newerPart(p: ClusterParts, pinned: { kata: string; agentSandbox: string }, keepKata: boolean) {
  const kit = [
    ...(p.operator.owner === "jr2" ? [{ what: "the operator", version: p.operator.version }] : []),
    ...p.policies.flatMap((a) =>
      a.version !== undefined ? [{ what: `the admission policy ${a.name}`, version: a.version }] : [],
    ),
  ].find((a) => compareVersions(a.version, KIT_VERSION) > 0);
  if (kit !== undefined) {
    return (
      `${kit.what} is of jr2 v${kit.version}, and this jr2 is v${KIT_VERSION}. A newer jr2 can have installed a part that ` +
      `this one does not know. Run the command of that version: npx @jr2/cli@${kit.version} cluster remove`
    );
  }
  const kata = p.kata.owner === "jr2" && !keepKata ? newerKataThan(p.kata.version, pinned.kata) : undefined;
  if (kata !== undefined) return kata;
  if (p.agentSandbox.owner === "jr2" && compareReleases(p.agentSandbox.version, pinned.agentSandbox) > 0) {
    return `the agent-sandbox that jr2 installed is ${p.agentSandbox.version}, and this jr2 knows ${pinned.agentSandbox}. ${LATER_JR2}`;
  }
  return undefined;
}

/** What the command removes and what it keeps, a line for each part. */
export function clusterRemovePlan(p: ClusterParts, keepKata: boolean): string[] {
  const admins = p.operator.owner === "other";
  const gone = p.policies.map((a) => a.name).filter((n) => !admins || n !== OPERATOR_BOUNDARY);
  const classes = p.priorityClasses.filter((n) => !admins || n !== PRIORITY_CLASS_CONTROL);
  const kept = [
    ...(admins
      ? [
          `the operator, which jr2 did not install (its Deployment has no label ${LABEL_VERSION}), with what it needs: its ` +
            `CRDs, the namespace ${OPERATOR_NAMESPACE}, the admission policy ${OPERATOR_BOUNDARY} that bounds its writes, ` +
            `and the PriorityClass ${PRIORITY_CLASS_CONTROL}`,
        ]
      : []),
    ...(p.agentSandbox.owner === "other" ? ["the agent-sandbox, which jr2 did not install"] : []),
    ...(p.kata.owner === "other" ? ["the Kata Containers, which jr2 did not install"] : []),
    ...(p.kata.owner === "jr2" && keepKata
      ? ["jr2's Kata Containers (--keep-kata): the next jr2 cluster init finds it, and restarts no containerd"]
      : []),
  ];
  const removed = [
    `the cluster's record ${RECORD_OBJECT} (the names of its RuntimeClasses and each lower Level that its admin accepted)` +
      `, and each Proof on each node${p.proven.length > 0 ? ` (${p.proven.join(", ")})` : ""}, so each node needs its ` +
      "Trials again (ADR-0089)",
    ...(gone.length > 0 ? [`the admission polic${gone.length === 1 ? "y" : "ies"} ${gone.join(", ")}`] : []),
    ...(p.agentSandbox.owner === "jr2"
      ? [
          `the agent-sandbox ${p.agentSandbox.version} that jr2 installed: the namespace ${AGENT_SANDBOX_NAMESPACE} and ` +
            "its CRD; while the cluster has a Sandbox of another owner, the CRD and the controller stay, with a warning",
        ]
      : []),
    ...(!admins
      ? [
          `the namespace ${OPERATOR_NAMESPACE}${p.operator.owner === "jr2" ? `, the operator v${p.operator.version}` : ""} and ` +
            "jr2's CRDs workspaces.jr2.dev, commands.jr2.dev and functions.jr2.dev, which deletes each Workspace, Command " +
            "and Function object of the cluster",
        ]
      : []),
    ...(classes.length > 0 ? [`the PriorityClass${classes.length === 1 ? "" : "es"} ${classes.join(", ")}`] : []),
    ...(p.kata.owner === "jr2" && !keepKata
      ? [
          `the Kata Containers that jr2 cluster init installed${p.kataNodes.length > 0 ? ` on ${p.kataNodes.join(", ")}` : ""}` +
            `, by kata-deploy's cleanup, which restarts containerd on each such node. ${KATA_STAYS}`,
        ]
      : []),
    "the images of jr2 that nothing uses then, as jr2 down does (ADR-0039)",
  ];
  return [
    "cluster remove: the plan:",
    ...removed.map((l, i) => `  ${i + 1}. removes ${l}`),
    ...kept.map((l) => `  keeps ${l}`),
  ];
}

export type ClusterRemoveOpts = {
  /** The name of the kube context, for the texts. */
  contextName: string;
  context?: string;
  keepKata?: boolean;
  kitRegistry?: string;
  /** Ask the question; true is yes. */
  confirm: (question: string) => Promise<boolean>;
  /** Remove the images that no live root names (ADR-0039), after each other part. */
  sweep: () => Promise<void>;
  log: (line: string) => void;
} & PollOpts;

/** Run `jr2 cluster remove` for the whole cluster. Returns the exit code: 1 when something of jr2's stays. */
export async function clusterRemove(kube: Kube, opts: ClusterRemoveOpts): Promise<number> {
  const ctx = ctxOf(opts.context);
  const { log, contextName } = opts;
  const keepKata = opts.keepKata === true;
  const refuse = (why: string): number => {
    log(`refusing: ${why}. Nothing was changed.`);
    return 1;
  };

  let instances: Labeled[];
  try {
    instances = await kube.listJson<Labeled>({ kind: "namespace", selector: INSTANCE_NAMESPACE_SELECTOR, ...ctx });
  } catch (err) {
    return refuse(
      `jr2 cluster remove cannot list the namespaces of ${contextName} (${firstLine(err)}), so it cannot know that no jr2 ` +
        "Instance is there. Give the user of this context `list` on namespaces",
    );
  }
  if (instances.length > 0) {
    const names = instances.map(
      ({ metadata: { name, labels } }) => `namespace "${name}" (instance "${labels?.[LABEL_INSTANCE] ?? name}")`,
    );
    return refuse(
      `jr2 cluster remove removes the operator, its CRDs and jr2's admission policies, which each jr2 Instance on ` +
        `${contextName} needs, and ${names.length === 1 ? "an Instance is" : "Instances are"} there: ${names.join(", ")}. ` +
        "Remove each of them first with jr2 down in its folder. To remove Kata alone from some nodes, name them with -l",
    );
  }
  const parts = await readClusterParts(kube, ctx);
  const pinned = { kata: (await kataManifest()).version, agentSandbox: (await agentSandboxManifest()).version };
  const newer = newerPart(parts, pinned, keepKata);
  if (newer !== undefined) return refuse(newer);
  if (!hasPart(parts, keepKata)) {
    log(`cluster remove: ${contextName} has no part of jr2 to remove`);
    return 0;
  }
  const removesKata = parts.kata.owner === "jr2" && !keepKata;
  if (removesKata) {
    const using = await awaitKataPodsGone(kube, { ...ctx, ...pollOpts(opts) });
    if (using.length > 0) return refuse(kataPodsRefusal(using));
  }
  for (const line of clusterRemovePlan(parts, keepKata)) log(line);
  const question =
    `run this plan on context ${contextName}? It removes jr2 from the cluster` +
    (removesKata ? `, and restarts containerd on ${parts.kataNodes.join(", ") || "each node with Kata"}` : "");
  if (!(await opts.confirm(question))) {
    log("cluster remove: aborted — nothing was changed");
    return 1;
  }

  // The record, then the Proofs (ADR-0089). The admission policy `jr2-sandbox-privileged` reads the Proofs alone. A command
  // that writes Proofs reads the record after its writes, so one that runs at the same time finds the record gone and takes
  // its own Proofs off, but for the one of a query pod, which goes one more time below.
  const takeEachProof = async () =>
    await takeProofs(kube, {
      nodes: await kube.listJson<NodeObject>({ kind: "node", ...ctx }),
      kept: [],
      queryPod: true,
      ...ctx,
    });
  log(`deleting the cluster's record (${RECORD_OBJECT})`);
  for (const name of [CLUSTER_RECORD, KATA_RECORD]) {
    await kube.deleteObject({ kind: "configmap", name, namespace: OPERATOR_NAMESPACE, ...ctx });
  }
  log("taking each Proof off each node");
  try {
    await takeEachProof();
  } catch (err) {
    throw new Error(
      `${(err as Error).message}\nThe cluster's record is deleted, a node can still have a Proof, and nothing else was ` +
        "removed. Fix the cause, then run jr2 cluster remove again (ADR-0089).",
      { cause: err },
    );
  }

  let code = 0;
  await removeDockerGuard(kube, { ...ctx, log });
  await uninstallAgentSandbox(kube, { ...ctx, log });
  for (const left of await deleteTrialNamespaces(kube, ctx)) {
    log(`deleting namespace "${left}", which a stopped command left of a Trial`);
  }
  const admins = parts.operator.owner === "other";
  if (!admins) {
    log(`uninstalling the operator (${OPERATOR_NAMESPACE})`);
    // The image ref does not matter for a delete by manifest; the names of the objects do.
    await kube.deleteManifest({ manifest: await operatorManifest(`jr2-operator:${KIT_VERSION}`), ...ctx });
    // The policy that bounds the operator's writes (ADR-0001), after the operator: it bounds the operator to the end.
    await removeOperatorBoundary(kube, { ...ctx, log });
  }
  for (const name of parts.priorityClasses) {
    if (admins && name === PRIORITY_CLASS_CONTROL) continue;
    log(`deleting the PriorityClass ${name}`);
    await kube.deleteObject({ kind: "priorityclass", name, ...ctx });
  }
  // The pods of a Trial run in `jr2-system`, so with that namespace gone no Trial of a query pod can pass from here.
  try {
    await takeEachProof();
  } catch (err) {
    log(
      `warning: jr2 could not make sure that the Proof of a query pod is off each node: ${firstLine(err)}\nA jr2 command ` +
        "that ran at the same time can have written it back. To take it off, run: kubectl label nodes --all " +
        `${proofLabel(QUERY_PROOF, QUERY_POD)}- (ADR-0089)`,
    );
    code = 1;
  }
  if (removesKata) {
    const kata = await removeKata(kube, {
      ...(opts.kitRegistry !== undefined ? { kitRegistry: opts.kitRegistry } : {}),
      ...ctx,
      ...pollOpts(opts),
      log,
    });
    if (kata !== 0) code = 1;
  }
  // After each delete: a pod that stands is a live root, and its image would stay (ADR-0039).
  try {
    await opts.sweep();
  } catch (err) {
    log(`image sweep failed (${firstLine(err)}) — the parts of the cluster are still removed`);
  }
  log(code === 0 ? "cluster remove: done" : "cluster remove: ended, and a part of jr2 stays: a warning above names it");
  return code;
}
