// `jr2 cluster remove` (ADR-0085, ADR-0089). It has three forms:
//
//   with no `-l`                 remove each part of jr2 that belongs to the cluster (cluster-remove-all.ts). Kata is one of
//                                them, and goes by {@link removeKata}.
//   `-l <selector>`              remove the Kata Containers that `jr2 cluster init` installed from the nodes of the
//                                selector, with kata-deploy's cleanup, and nothing else. The objects of the install, the
//                                RuntimeClass and its name in the cluster's record stay while a node keeps Kata.
//   `--runtime-class <name>`     take the RuntimeClass out of the cluster's record. jr2 removes no runtime and no
//                                RuntimeClass.
//
// The name leaves the record first, and then the Proofs of the RuntimeClass go from each node. The admission policy
// `jr2-sandbox-privileged` reads the Proofs alone, so a Proof that stays would admit a privileged container on a
// RuntimeClass that no Trial tries again. A command that writes Proofs reads the record after its writes, and takes off what
// the record does not name (`recordProofs`). So when the two run at the same time, the later one sees the other.
//
// Before its question, each removal of Kata refuses while a pod uses it ({@link awaitKataPodsGone}).
//
// The removal of Kata also takes the Proofs off its nodes before it removes the runtime, so that no new Sandbox lands on a
// node while its runtime goes. While another node keeps Kata, the record keeps the name, so a command that writes Proofs
// does not find it gone. So the removal takes the Proofs off each node that lost Kata one more time, after the cleanup.

import {
  NO_RUNTIME_CLASS,
  readClusterRecord,
  runtimeClassesOf,
  updateClusterRecord,
} from "./converge/cluster-record.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { compareVersions } from "./converge/deploy.ts";
import {
  KATA_ANNOTATION,
  KATA_NODE_LABEL,
  KATA_RUNTIME_CLASS,
  kataManifest,
  uninstallKata,
} from "./converge/kata-install.ts";
import type { NodeObject, RuntimeClassObject } from "./converge/nodes.ts";
import { labelledClasses, type ProofNode } from "./converge/proofs.ts";
import { ctxOf, firstLine, POLL_MS, pollOpts, type PollOpts } from "./converge/short-pods.ts";
import { takeProofs } from "./converge/trials.ts";
import type { KubeAdmin } from "./kube.ts";

type Ctx = { context?: string };
type RecordKube = Pick<KubeAdmin, "create" | "replace" | "listJson" | "patchMeta">;

const eachNode = async (kube: RecordKube, ctx: Ctx) => await kube.listJson<NodeObject>({ kind: "node", ...ctx });

/** Take `names` out of the record, and then their Proofs off each node of the cluster, also a cordoned one. Gives whether
 * the record named one, and what it says now. */
async function forget(kube: RecordKube, names: readonly string[], ctx: Ctx): Promise<{ named: boolean; now: string }> {
  let named = false;
  const record = await updateClusterRecord(
    kube,
    (r) => {
      named = r.runtimeClasses.some((n) => names.includes(n));
      return { ...r, runtimeClasses: r.runtimeClasses.filter((n) => !names.includes(n)) };
    },
    ctx,
  );
  await takeProofs(kube, { nodes: await eachNode(kube, ctx), kept: runtimeClassesOf(record), ...ctx });
  const now =
    record.runtimeClasses.length > 0
      ? `names ${record.runtimeClasses.join(", ")} now`
      : "names no RuntimeClass now, so a Sandbox uses the cluster's default runtime";
  return { named, now: `the cluster's record ${now}` };
}

/** Run `jr2 cluster remove --runtime-class`, after its question. A name that neither the record nor a Proof on a node has is
 * refused before anything is changed. Returns the exit code. */
export async function clusterForget(
  kube: RecordKube,
  opts: { runtimeClasses: readonly string[]; context?: string; log: (line: string) => void },
): Promise<number> {
  const ctx = ctxOf(opts.context);
  const { runtimeClasses } = await readClusterRecord(kube, ctx);
  const known = new Set([
    ...runtimeClasses,
    ...(await eachNode(kube, ctx)).flatMap((n) => labelledClasses(n as ProofNode)),
  ]);
  const unknown = opts.runtimeClasses.filter((n) => !known.has(n));
  if (unknown.length > 0) {
    throw new Error(
      `cluster remove: neither the cluster's record nor a Proof on a node names ${unknown.join(", ")}. The record names ` +
        `${runtimeClasses.join(", ") || "none"}. Nothing was changed (ADR-0089).`,
    );
  }
  // A record that names nothing means the default runtime, so to take its entry away as the last one changes nothing.
  if (opts.runtimeClasses.includes(NO_RUNTIME_CLASS) && runtimeClasses.every((n) => opts.runtimeClasses.includes(n))) {
    throw new Error(
      `cluster remove: the cluster's record would name nothing then, and a Sandbox uses the cluster's default runtime ` +
        `(${NO_RUNTIME_CLASS}) where the record names nothing. Name another RuntimeClass first, with jr2 cluster init ` +
        "--runtime-class <name>. Nothing was changed (ADR-0089).",
    );
  }
  const { now } = await forget(kube, opts.runtimeClasses, ctx);
  opts.log(
    `cluster remove: ${now}, and each Proof of ${opts.runtimeClasses.join(", ")} is off each node. jr2 removed no ` +
      "runtime and no RuntimeClass",
  );
  return 0;
}

/** A pod on the RuntimeClass of jr2's Kata that has not ended. */
type KataPod = {
  metadata: { name: string; namespace?: string; deletionTimestamp?: string };
  spec?: { nodeName?: string; runtimeClassName?: string };
  status?: { phase?: string };
};

/** How long a removal waits for the pods on jr2's Kata that are on their way out, such as those of a Trial that ended. */
const KATA_PODS_WAIT_MS = 60_000;

/**
 * The pods, of each owner, that use the RuntimeClass of jr2's Kata on `nodes`, or on each node, and have not ended. A
 * removal of Kata takes the runtime's files away and restarts containerd under such a pod, so each one is a refusal. A pod
 * that is being deleted is waited for first. A pod with no node yet counts only for the whole cluster.
 */
export async function awaitKataPodsGone(
  kube: Pick<KubeAdmin, "listJson">,
  opts: { nodes?: readonly string[] } & Ctx & PollOpts,
): Promise<string[]> {
  const now = opts.now ?? Date.now;
  for (const end = now() + KATA_PODS_WAIT_MS; ; await sleep(opts.pollMs ?? POLL_MS)) {
    const pods = (await kube.listJson<KataPod>({ kind: "pod", allNamespaces: true, ...ctxOf(opts.context) })).filter(
      ({ spec, status }) =>
        spec?.runtimeClassName === KATA_RUNTIME_CLASS &&
        status?.phase !== "Succeeded" &&
        status?.phase !== "Failed" &&
        (opts.nodes === undefined || opts.nodes.includes(spec.nodeName ?? "")),
    );
    const stay = pods.some((p) => p.metadata.deletionTimestamp === undefined);
    if (pods.length === 0 || stay || now() >= end) {
      return pods.map(
        ({ metadata, spec }) => `${metadata.namespace}/${metadata.name} on ${spec?.nodeName ?? "no node yet"}`,
      );
    }
  }
}

/** Why this Kit cannot remove the Kata of the cluster: a newer Kit installed it, and can have put more on a node.
 * Undefined when it can. */
export async function newerKata(kube: Pick<KubeAdmin, "listJson">, ctx: Ctx): Promise<string | undefined> {
  const rc = (await kube.listJson<RuntimeClassObject>({ kind: "runtimeclass", ...ctx })).find(
    (c) => c.metadata.name === KATA_RUNTIME_CLASS,
  );
  return newerKataThan(rc?.metadata.annotations?.[KATA_ANNOTATION], (await kataManifest()).version);
}

/** {@link newerKata}, from the version that jr2's RuntimeClass names. */
export const newerKataThan = (deployed: string | undefined, known: string): string | undefined =>
  deployed !== undefined && compareVersions(deployed, known) > 0
    ? `jr2's Kata on the cluster is ${deployed}, and this jr2 knows ${known}. ${LATER_JR2}`
    : undefined;

/** What the admin runs when a part is newer than this Kit knows. */
export const LATER_JR2 = "Run jr2 cluster remove of the jr2 version that installed it, or of a later one";

/** The reason of the refusal while a pod uses jr2's Kata. */
export const kataPodsRefusal = (pods: readonly string[]): string =>
  `${pods.length === 1 ? "a pod runs" : `${pods.length} pods run`} on the RuntimeClass ${KATA_RUNTIME_CLASS}, and a removal ` +
  `of Kata takes the runtime away and restarts containerd: ${pods.slice(0, 10).join(", ")}` +
  `${pods.length > 10 ? `, and ${pods.length - 10} more` : ""}. End each one first, such as a Sandbox with jr2 workspace rm`;

/** Remove jr2's Kata, after the question of the command: from the nodes of `selector`, or from each node. Returns the exit
 * code: 1 when something that jr2 installed stays on a node that it was to leave. */
export async function removeKata(
  kube: RecordKube & Pick<KubeAdmin, "apply" | "createObject" | "getJson" | "deleteObject" | "deleteManifest" | "logs">,
  opts: { selector?: string; kitRegistry?: string; context?: string; log: (line: string) => void } & PollOpts,
): Promise<number> {
  const ctx = ctxOf(opts.context);
  // A cordoned node is in the list: the removal is also for a node that takes no new pod.
  const selected = await kube.listJson<NodeObject>({
    kind: "node",
    ...(opts.selector !== undefined ? { selector: opts.selector } : {}),
    ...ctx,
  });
  const hasKata = (n: NodeObject) => n.metadata.labels?.[KATA_NODE_LABEL] === "true";
  const nodes = selected.filter(hasKata);
  const rc = (
    await kube.listJson<{ metadata: { name: string; annotations?: Record<string, string> } }>({
      kind: "runtimeclass",
      ...ctx,
    })
  ).find((c) => c.metadata.name === KATA_RUNTIME_CLASS);
  const takeKatas = async (of: readonly NodeObject[]) => {
    const kept = runtimeClassesOf(await readClusterRecord(kube, ctx)).filter((n) => n !== KATA_RUNTIME_CLASS);
    await takeProofs(kube, { nodes: of, kept, ...ctx });
  };
  // The Proofs of a Kata of another owner stay: jr2 does not remove that Kata. A selected node with no Kata loses its
  // Proofs too: an earlier removal can have ended before it took them, and no pod on the RuntimeClass can run there.
  const takes = rc === undefined || rc.metadata.annotations?.[KATA_ANNOTATION] !== undefined;
  if (takes) await takeKatas(selected);
  if (opts.selector !== undefined && nodes.length === 0) {
    opts.log(
      `cluster remove: the label selector ${JSON.stringify(opts.selector)} selects no node with Kata ` +
        `(${KATA_NODE_LABEL}=true), so jr2 removes no Kata` +
        (takes && selected.length > 0
          ? `. No Proof of ${KATA_RUNTIME_CLASS} is on ${selected.map((n) => n.metadata.name).join(", ")} now`
          : ""),
    );
    return 1;
  }
  const ended = await uninstallKata(kube, {
    ...(opts.selector !== undefined ? { nodes: nodes.map((n) => n.metadata.name) } : {}),
    ...(opts.kitRegistry !== undefined ? { kitRegistry: opts.kitRegistry } : {}),
    ...ctx,
    ...pollOpts(opts),
    log: opts.log,
  });
  if (ended === "none") opts.log("cluster remove: jr2 installed no Kata Containers on this cluster");
  if (nodes.length > 0 && (ended === "partial" || ended === "failed")) {
    // The record keeps the name, for the nodes that keep Kata. A command that ran its Trials before the cleanup can have
    // written a Proof back on a node that lost Kata, so the Proofs of each such node go one more time.
    let lost: readonly NodeObject[] = nodes;
    try {
      const had = new Set(nodes.map((n) => n.metadata.name));
      lost = (await eachNode(kube, ctx)).filter((n) => had.has(n.metadata.name) && !hasKata(n));
      if (lost.length > 0) await takeKatas(lost);
    } catch (err) {
      opts.log(
        `warning: jr2 could not make sure that each Proof of ${KATA_RUNTIME_CLASS} is off ` +
          `${lost.map((n) => n.metadata.name).join(", ")}: ${firstLine(err)}. Run jr2 cluster remove again: it takes ` +
          "them off each node that it selects. On a node that has no Kata now, jr2 cluster prove does it too, when the " +
          "node is not cordoned",
      );
      return 1;
    }
  }
  if (ended === "failed") return 1;
  // An earlier removal can have ended before it wrote the record. So the name goes also when jr2 has no Kata there and the
  // cluster has no RuntimeClass of the name.
  if (ended === "removed" || (ended === "none" && rc === undefined)) {
    try {
      const { named, now } = await forget(kube, [KATA_RUNTIME_CLASS], ctx);
      // With no record, a removal of the whole cluster took it away before.
      if (named) opts.log(`cluster remove: ${now}`);
    } catch (err) {
      opts.log(
        `warning: jr2 could not take the name ${KATA_RUNTIME_CLASS} out of the cluster's record and its Proofs off each ` +
          `node: ${firstLine(err)}. Run jr2 cluster remove again`,
      );
      return 1;
    }
  }
  return 0;
}
