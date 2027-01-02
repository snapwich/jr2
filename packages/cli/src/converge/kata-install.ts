// jr2's Kata (ADR-0085): the means that `jr2 cluster init` can install to give a Sandbox a kernel of its own. It installs
// Kata Containers with jr2's handler on each node that has KVM, after it asks, and `jr2 cluster remove` removes the Kata
// that jr2 installed. `jr2 up` changes no node. This file knows Kata alone: what a Sandbox needs of a cluster, whatever
// gives it, is in requirements.ts, and the Trials judge jr2's Kata as they judge each other runtime.
//
//   the manifest  kata-deploy 4.3.1, rendered by `just kata-manifest` (packages/cli/manifests-src/kata/) into
//                 `manifests/kata/kata-deploy.json`: the objects of the install (in `kube-system`, a ClusterRole, a
//                 Role in `default`, jr2's RuntimeClass `kata-jr2`, and the dispatcher Job that runs one Job on each
//                 node of its list) and the cleanup dispatcher Job. Each object has the annotation `jr2.dev/kata`
//                 (`KATA_ANNOTATION`), whose value is the chart's version and a digest of the install, so jr2 knows
//                 the Kata that it installed, and an install of other values. On jr2's RuntimeClass the value names
//                 a version only after an install of that version ended Complete: an install that changes the
//                 version applies it with `installing <token>`, and puts the version on it after its dispatcher
//                 Job ended Complete; the dispatcher lists its nodes and the token, so a later converge names the
//                 version when the converge of that install stopped first. Each image is pinned to its digest,
//                 and `kitRegistry` re-homes it (ADR-0044). The VMM of a node follows from its architecture
//                 (kata-vmm.ts), and kata-deploy has one drop-in file for one handler name. So the manifest has the
//                 handler's configuration, the template of the node Jobs and the dispatcher Job one time for each VMM,
//                 and a cluster with two VMMs gets two dispatchers, one after the other.
//   the read      before the question, from the API only: jr2's RuntimeClass, each RuntimeClass of Kata, the
//                 label that kata-deploy puts on each node where it installs (`katacontainers.io/kata-runtime`),
//                 the runtime handlers that each node's status lists, and jr2's record of the nodes
//                 (`jr2-system/jr2-kata-nodes`: the facts of each node that a node read answered, by its uid, with
//                 the time of the read). A Kata of another owner with no RuntimeClass `kata-jr2` is refused here,
//                 before anything is applied.
//   the install   on each node of the command with KVM and no Kata, and on each node of jr2's Kata whose containerd lists
//                 no handler `kata-jr2` (a run of the node's provisioning wrote containerd's configuration again): the
//                 manifest, with the node list of this command. A node with KVM that has no label of jr2's Kata after its
//                 install is a refusal.
//   the removal   kata-deploy's cleanup on each node with its label, or on the nodes that a label selector names. The
//                 objects of the install go with the last node.
//
// Before the install, the node read (node-read.ts) tells which nodes have KVM.

import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  chosenVmm,
  forcedVmm,
  installVersion,
  KATA_VMM_ANNOTATION,
  type Vmm,
  vmmLine,
  vmmName,
  vmmOf,
  VMMS,
} from "./kata-vmm.ts";
import { byNode, factsFor, isOwnEntry, readRecord, type NodeFacts, type NodeRead } from "./node-read.ts";
import {
  isTaintedControlPlane,
  KATA_NODE_LABEL,
  lacksHandler,
  type NodeObject,
  type RuntimeClassObject,
} from "./nodes.ts";
import {
  ctxOf,
  firstLine,
  POLL_MS,
  pollOpts,
  type Ctx,
  type Json,
  type PollOpts,
  type ShortPod,
} from "./short-pods.ts";
import type { KubeAdmin, KubeObject } from "../kube.ts";

/** The annotation of each object that jr2's Kata install applies: the version of the shipped manifest. On jr2's
 * RuntimeClass it names the version of the last install that ended Complete, or it is `installing <token>`
 * ({@link KATA_INSTALLING}). */
export const KATA_ANNOTATION = "jr2.dev/kata";
/** jr2's RuntimeClass and handler (ADR-0085): a custom runtime of kata-deploy. */
export const KATA_RUNTIME_CLASS = "kata-jr2";
export { KATA_NODE_LABEL } from "./nodes.ts";
/** The namespace of the kata-deploy objects, as the chart renders them. */
export const KATA_NAMESPACE = "kube-system";
export const KATA_INSTALL_DISPATCHER = "kata-deploy-install-dispatcher";
export const KATA_CLEANUP_DISPATCHER = "kata-deploy-cleanup-dispatcher";
/** Where Kata's runtime keeps the mount information of each block-plain emptyDir on the node (ADR-0085). Kata 4.3.1
 * does not remove a folder there when its pod ends, so the folders stay until the node restarts, also after `jr2 down
 * --all`. jr2 does not delete files that Kata owns. */
export const KATA_DIRECT_VOLUMES = "/run/kata-containers/shared/direct-volumes";
/** What Kata's runtime keeps in {@link KATA_DIRECT_VOLUMES}: the same words in the question and in `jr2 cluster remove`. */
export const KATA_DIRECT_VOLUME_FOLDERS =
  `one folder of about 4 KiB for each block-plain emptyDir of each pod that ran on ${KATA_RUNTIME_CLASS} ` +
  "(one to three for each Sandbox and one for each pod of a Trial), which Kata's runtime keeps until the " +
  "node restarts";
/** What Kata's runtime keeps in /run/kata (ADR-0085): the same words in the question and in `jr2 cluster remove`. With Cloud
 * Hypervisor alone, the cleanup of Kata 4.3.1 at the end of a pod reads the configuration of QEMU, does not find QEMU,
 * and keeps the pod's folder. No process of the VM stays. With QEMU the folder goes. */
export const KATA_RUN_FOLDERS = `the folder /run/kata (with Cloud Hypervisor, at most one folder of about 12 KiB in it for each pod that ran on ${KATA_RUNTIME_CLASS})`;
/** The section of the install page that gives the kind config file (ADR-0085). */
export const KIND_CONFIG_URL = "https://snapwich.github.io/jr2/get-started/install.html#make-the-kind-cluster";
/** The section of the move guide on Kata. */
export const KATA_GUIDE_URL =
  "https://snapwich.github.io/jr2/guides/move-from-kind-to-a-shared-cluster.html#kata-on-the-sandbox-nodes";

const FILES = fileURLToPath(new URL("../../manifests/kata/", import.meta.url));
/** How long the install may take on all its nodes: the image pull and the copy of /opt/kata. */
const INSTALL_WAIT_MS = 900_000;
/** How long the removal may take. */
const CLEANUP_WAIT_MS = 600_000;
/** How many times the install reads the dispatcher again after another converge changed it. */
const INSTALL_ROUNDS = 6;
/** How long a deleted dispatcher may take to go. */
const GONE_WAIT_MS = 60_000;
/** How long a removal waits for the Jobs and the pods of an install that it stopped. */
const STOP_WAIT_MS = 120_000;
/** How long the kubelet may take to list the new handler in the node's status: it writes the status each 10 s, and first
 * asks the container runtime, which the install restarted. */
const HANDLER_WAIT_MS = 60_000;
/** How long a read of the API may fail before the step stops: kata-deploy restarts containerd on each node where it
 * installs or removes Kata, and on a cluster of one node the API server can then fail a read for some seconds. */
const READ_RETRY_MS = 60_000;
/** The start of the value of `jr2.dev/kata` on jr2's RuntimeClass while an install that changes the version runs:
 * `installing <token>`, with a token of that install. It names no version, so an install that fails is asked for again
 * at the next converge (ADR-0085). The token makes the apply of each install change the RuntimeClass, so that the
 * conditional write of the version (`stampVersion`) fails when another install started after its read. */
export const KATA_INSTALLING = "installing";
/** The annotations that the install writes on its dispatcher Job: the nodes of its list, and the token that it put on
 * jr2's RuntimeClass. A dispatcher of this version that ended Complete tells which nodes have this version, and lets
 * a later converge name the version when the converge of that install stopped before it did. */
export const KATA_NODES_ANNOTATION = "jr2.dev/kata-nodes";
export const KATA_TOKEN_ANNOTATION = "jr2.dev/kata-install";
const installingWith = (token: string): string => `${KATA_INSTALLING} ${token}`;
/** The ConfigMap of jr2's handler, which also tells that jr2 installed the Kata. */
export const KATA_CUSTOM_CONFIGS = "kata-deploy-custom-configs";

type ReadOpts = Ctx & PollOpts;

/**
 * One object by its name, or undefined only when the API says that there is none. `getJson` gives undefined also for
 * a read that failed, so an undefined from it is read again as a list with a field selector, which throws when it
 * fails. A read that fails is tried again for {@link READ_RETRY_MS}, then it throws with kubectl's cause: a Job that
 * cannot be read is never taken for a Job that went.
 */
async function readOne<T extends KubeObject>(
  kube: Pick<KubeAdmin, "getJson" | "listJson">,
  what: { kind: string; name: string; namespace?: string },
  opts: ReadOpts,
): Promise<T | undefined> {
  const now = opts.now ?? Date.now;
  const started = now();
  const where = { ...(what.namespace !== undefined ? { namespace: what.namespace } : {}), ...ctxOf(opts.context) };
  for (;;) {
    try {
      const got = await kube.getJson<T>({ kind: what.kind, name: what.name, ...where });
      if (got !== undefined) return got;
      const listed = await kube.listJson<T>({ kind: what.kind, fieldSelector: `metadata.name=${what.name}`, ...where });
      return listed.find((o) => o.metadata.name === what.name);
    } catch (err) {
      if (now() - started >= READ_RETRY_MS) {
        throw new Error(
          `kata: jr2 cannot read the ${what.kind} ${what.namespace ? `${what.namespace}/` : ""}${what.name} ` +
            `(${firstLine(err)})`,
        );
      }
    }
    await sleep(opts.pollMs ?? POLL_MS);
  }
}

// ---- the manifest ------------------------------------------------------------------------------------

export type KataImage = { repo: string; tag: string; digest: string };
export type KataManifest = {
  chart: string;
  version: string;
  /** The placeholder of the node list in the install. */
  nodes: string;
  images: KataImage[];
  /** The objects of the install that are the same for each VMM, jr2's RuntimeClass among them. */
  install: Json[];
  vmms: Record<Vmm, KataVmmInstall>;
  cleanup: Json[];
};
/** What the install has for one VMM alone. */
export type KataVmmInstall = {
  /** The architectures where kata-deploy installs this handler. */
  arches: string[];
  /** The `customRuntimes` values of jr2's handler, as the owner of another Kata adds them. */
  customRuntimes: string;
  /** The handler's configuration, the template of the node Jobs, and the dispatcher Job last. */
  install: Json[];
};

/** The memory that jr2's handler with QEMU adds to each VM for the guest's own use (`overhead_memory` of its drop-in, in
 * MiB), in bytes: the VM of a pod holds the pod's memory limit plus this. */
export function kataGuestOverheadBytes(m: KataManifest): number {
  for (const o of m.vmms.qemu.install) {
    const data = (o as { data?: Record<string, string> }).data ?? {};
    const mib = /overhead_memory\s*=\s*(\d+)/.exec(data[`dropin-${KATA_RUNTIME_CLASS}.toml`] ?? "")?.[1];
    if (mib !== undefined) return Number(mib) * 2 ** 20;
  }
  return 0;
}

/** The shipped kata-deploy manifest. */
export async function kataManifest(files = FILES): Promise<KataManifest> {
  const m = JSON.parse(await readFile(`${files}kata-deploy.json`, "utf8")) as KataManifest;
  if (!m.version || ![m.install, m.cleanup, ...VMMS.map((v) => m.vmms?.[v]?.install)].every(Array.isArray)) {
    throw new Error("kata: the shipped kata-deploy manifest has no version, no cleanup, or no install of a VMM");
  }
  return m;
}

/** An image of the manifest, at its home or re-homed onto a `kitRegistry` mirror by the last part of its name, at
 * the same tag and digest (ADR-0044). */
export function kataImageRef(image: KataImage, kitRegistry?: string): string {
  const home = kitRegistry ? `${kitRegistry.replace(/\/+$/, "")}/${image.repo.split("/").pop()}` : image.repo;
  return `${home}:${image.tag}@${image.digest}`;
}

/** How the shipped cleanup selects its nodes: each node with kata-deploy's label. The dispatcher takes a list of names in
 * its place. */
const CLEANUP_SELECTOR = `--node-selector=${KATA_NODE_LABEL}`;

/** The objects of one phase, as one List: the node list put in, and each image re-homed. An install is of one VMM, and its
 * dispatcher Job is the last object. A cleanup with no list is on each node with kata-deploy's label. A cleanup starts with
 * QEMU's configuration of the handler and QEMU's template of the node Jobs: they are for each architecture, those of Cloud
 * Hypervisor are not, and kata-deploy refuses to clean a node for which its configuration has no runtime. */
export function kataObjects(
  m: KataManifest,
  phase: "install" | "cleanup",
  opts: { vmm?: Vmm; nodes?: readonly string[]; kitRegistry?: string } = {},
): string {
  const items =
    phase === "install"
      ? [...m.install, ...m.vmms[opts.vmm ?? "qemu"].install]
      : [...m.vmms.qemu.install.filter((o) => o.kind === "ConfigMap"), ...m.cleanup];
  let text = JSON.stringify({ apiVersion: "v1", kind: "List", items });
  if (phase === "cleanup" && opts.nodes !== undefined) {
    if (opts.nodes.length === 0) throw new Error("kata: a cleanup with no node");
    if (text.split(CLEANUP_SELECTOR).length !== 2) {
      throw new Error(`kata: the shipped cleanup has no single argument ${CLEANUP_SELECTOR}`);
    }
    text = text.split(CLEANUP_SELECTOR).join(`--nodes=${opts.nodes.join(",")}`);
  }
  if (phase === "install") {
    if (!opts.nodes?.length) throw new Error("kata: an install with no node");
    text = text.split(m.nodes).join(opts.nodes.join(","));
  }
  if (opts.kitRegistry) {
    for (const image of m.images) text = text.split(kataImageRef(image)).join(kataImageRef(image, opts.kitRegistry));
  }
  return text;
}

// ---- the read before the question --------------------------------------------------------------------

/** Whether the node's status lists its runtime handlers and `kata-jr2` is not among them. */
export const lacksKataHandler = (n: NodeObject): boolean => lacksHandler(n, KATA_RUNTIME_CLASS);

/** Whether a RuntimeClass runs its pods with jr2's handler of Kata: the one that jr2 installed, or one that the owner of
 * another Kata gave that handler. */
export const onKataHandler = (rc: RuntimeClassObject): boolean => rc.handler === KATA_RUNTIME_CLASS;

/** What the cluster has, read before the question. */
export type KataPlan = {
  /** `none`: no Kata. `jr2`: the Kata that jr2 installed. `foreign`: a Kata of another owner with a RuntimeClass
   * `kata-jr2`, which jr2 uses as it is. */
  owner: "none" | "jr2" | "foreign";
  /** jr2's install is of this manifest's version, with the VMM of this run. */
  current: boolean;
  /** The VMM that this run gives each node. Absent: the architecture of each node decides. */
  forced?: "qemu";
  /** The VMM of jr2's Kata on each node of the run. */
  vmms: Record<string, Vmm>;
  /** The Sandbox nodes with Kata (kata-deploy's label). */
  kataNodes: string[];
  /** The Sandbox nodes with kata-deploy's label whose status lists no runtime handler `kata-jr2`: a run of the
   * node's provisioning wrote containerd's configuration again and removed kata-deploy's imports line. On jr2's
   * Kata the converge installs again there, after it asks. */
  noHandler: string[];
  /** The Sandbox nodes with no Kata that jr2's record does not name as nodes with no KVM: the converge reads them,
   * and installs on each one that has KVM. */
  unread: string[];
  /** The Sandbox nodes with no Kata that jr2's record names as nodes with no KVM. */
  noKvm: Array<{ node: string; why: string }>;
  /** The tainted control-plane nodes with no Kata, when no label selector names the nodes: the install leaves them out,
   * because it restarts containerd (ADR-0085). */
  controlPlane: string[];
  /** The record as read: each entry of the record's form (the node read writes it again). */
  record: Record<string, NodeFacts>;
  /** The facts of each Sandbox node whose record entry is its own (the node's uid and kernel version). A Sandbox node
   * with none is not read. */
  read: Record<string, NodeFacts>;
  /** `jr2 cluster init` installs or changes Kata, so it asks. Always false in the plan of `jr2 up`. */
  asks: boolean;
  /** The token of an install of this version that ended Complete on each node with kata-deploy's label, whose
   * converge stopped before it named the version on jr2's RuntimeClass: the converge names it, and `current` is true. */
  stamp?: string;
};

/** The refusal of a Kata of another owner with no handler of jr2's (ADR-0085). */
export function foreignKataRefusal(m: KataManifest, what: string, nodes: readonly NodeObject[]): Error {
  const vmms = VMMS.filter((vmm) => nodes.some((n) => vmmOf(n, undefined) === vmm));
  return new Error(
    [
      `kata: the cluster has a Kata Containers that jr2 did not install (${what}), and no RuntimeClass ` +
        `${KATA_RUNTIME_CLASS}. jr2 never changes a Kata of another owner, and installs none beside it (ADR-0085). To ` +
        "use a RuntimeClass of that Kata as it is, run `jr2 cluster init --runtime-class <name>`: jr2's Trials judge it " +
        "(ADR-0089). The default handler of Kata does not pass them: it gives no block-plain folders and no seccomp " +
        "profile of the pod in the guest. The owner of that Kata can add jr2's handler with these values in its " +
        "kata-deploy release (helm upgrade … -f <file>); then run this command again. The values:",
      "",
      ...vmms.flatMap((vmm) => [
        ...(vmms.length > 1 ? [`# ${vmmName(vmm)}, on ${m.vmms[vmm].arches.join(", ")}:`] : []),
        ...m.vmms[vmm].customRuntimes.trimEnd().split("\n"),
        "",
      ]),
      `See ${KATA_GUIDE_URL}. Nothing was applied.`,
    ].join("\n"),
  );
}

/**
 * Read what the cluster has of Kata, and refuse a Kata of another owner with no RuntimeClass `kata-jr2`. Changes
 * nothing. Each read throws when it fails: a Kata that reads as absent when the API could not be read would be
 * installed over a Kata that is there.
 */
export async function planKata(
  kube: Pick<KubeAdmin, "getJson" | "listJson">,
  opts: {
    nodes: readonly NodeObject[];
    manifest: KataManifest;
    /** The VMM of `--vmm`. */
    vmm?: Vmm;
    /** A label selector named the nodes, so a tainted control-plane node among them gets Kata too. */
    selected?: boolean;
    context?: string;
  },
): Promise<KataPlan> {
  const ctx = ctxOf(opts.context);
  const classes = await kube.listJson<RuntimeClassObject>({ kind: "runtimeclass", ...ctx });
  const ours = classes.find((c) => c.metadata.name === KATA_RUNTIME_CLASS);
  const foreignClasses = classes.filter(
    (c) => /^kata/.test(c.handler ?? "") && c.metadata.annotations?.[KATA_ANNOTATION] === undefined,
  );
  const jr2Version = ours?.metadata.annotations?.[KATA_ANNOTATION];
  const labeled = opts.nodes.filter((n) => n.metadata.labels?.[KATA_NODE_LABEL] === "true").map((n) => n.metadata.name);
  let owner: KataPlan["owner"];
  if (jr2Version !== undefined) owner = "jr2";
  else if (foreignClasses.length > 0 || labeled.length > 0) {
    if (ours === undefined) {
      const what =
        foreignClasses.length > 0
          ? `the RuntimeClass${foreignClasses.length === 1 ? "" : "es"} ${foreignClasses.map((c) => c.metadata.name).join(", ")}`
          : `the label ${KATA_NODE_LABEL} on ${labeled.join(", ")}`;
      throw foreignKataRefusal(opts.manifest, what, opts.nodes);
    }
    owner = "foreign";
  } else if (ours !== undefined) {
    // A RuntimeClass of that name with no annotation and no other sign of Kata: another owner's.
    owner = "foreign";
  } else owner = "none";
  if (owner === "foreign" && opts.vmm !== undefined) {
    throw new Error(
      `cluster init: --vmm chooses the VMM of the Kata that jr2 installs, and the RuntimeClass ${KATA_RUNTIME_CLASS} of ` +
        "this cluster is of another owner, whose Kata jr2 never changes (ADR-0085). Nothing was applied.",
    );
  }
  const forced = owner === "foreign" ? undefined : chosenVmm(opts.vmm, ours, opts.nodes);
  const version = installVersion(opts.manifest.version, forced);

  const record = await readRecord(kube, ctx);
  const read = byNode();
  for (const node of opts.nodes) {
    const entry = factsFor(record, node.metadata.name);
    if (entry !== undefined && isOwnEntry(entry, node)) read[node.metadata.name] = entry;
  }
  const unread: string[] = [];
  const noKvm: KataPlan["noKvm"] = [];
  const controlPlane: string[] = [];
  for (const node of opts.nodes) {
    const name = node.metadata.name;
    if (labeled.includes(name)) continue;
    if (opts.selected !== true && isTaintedControlPlane(node)) {
      controlPlane.push(name);
      continue;
    }
    const entry = read[name];
    if (entry?.kvm === "no") noKvm.push({ node: name, why: entry.kvmWhy ?? "no KVM" });
    else unread.push(name);
  }
  const noHandler = opts.nodes
    .filter((n) => labeled.includes(n.metadata.name) && lacksKataHandler(n))
    .map((n) => n.metadata.name);
  let current = owner === "jr2" && jr2Version === version;
  // An install of this version ended Complete, and its converge stopped before it named the version (ADR-0085): when
  // its dispatcher lists each node with the label, those nodes have this version, and the converge names it.
  let stamp: string | undefined;
  if (owner === "jr2" && !current && jr2Version!.startsWith(`${KATA_INSTALLING} `)) {
    const job = await readOne<JobObject>(kube, DISPATCHER_REF, ctx);
    const done = finishedNodes(job, version);
    const token = job?.metadata.annotations?.[KATA_TOKEN_ANNOTATION];
    if (done && token !== undefined && jr2Version === installingWith(token) && labeled.every((n) => done.has(n))) {
      current = true;
      stamp = token;
    }
  }
  const asks =
    owner !== "foreign" &&
    (unread.length > 0 || (owner === "jr2" && ((!current && labeled.length > 0) || noHandler.length > 0)));
  return {
    owner,
    current,
    ...(forced ? { forced } : {}),
    vmms: Object.assign(byNode<Vmm>(), Object.fromEntries(opts.nodes.map((n) => [n.metadata.name, vmmOf(n, forced)]))),
    kataNodes: labeled,
    noHandler,
    unread,
    noKvm,
    controlPlane,
    record,
    read,
    asks,
    ...(stamp ? { stamp } : {}),
  };
}

/** What the install puts on the cluster and on each node, as the question lists it. Undefined when it asks
 * nothing. */
export function describeKataInstall(plan: KataPlan, m: KataManifest): string[] | undefined {
  if (!plan.asks) return undefined;
  const upgrade = plan.owner === "jr2" && !plan.current && plan.kataNodes.length > 0;
  const again = upgrade || plan.owner !== "jr2" ? [] : plan.noHandler;
  const nodes = upgrade ? [...plan.kataNodes, ...plan.unread] : [...again, ...plan.unread];
  return [
    `kata: jr2 cluster init ${upgrade ? `updates jr2's Kata to ${installVersion(m.version, plan.forced)} and ` : ""}installs Kata Containers ${m.chart} ` +
      "with jr2's handler, so that each Sandbox runs on a kernel of its own (ADR-0085). It first reads each of " +
      `${nodes.join(", ")} with a short pod (the node's /dev, read-only, its vsock listeners and the size of its ` +
      "/dev/shm, on the node's network; no privilege; on a node whose kernel has vsock, this read and each later " +
      "one load the kernel module vsock_diag where it is not loaded, as `ss` does), and installs on each that has KVM" +
      (again.length > 0
        ? ` (again on ${again.join(", ")}: containerd there lists no runtime handler ${KATA_RUNTIME_CLASS}, because ` +
          "a run of the node's provisioning wrote its configuration again and removed kata-deploy's imports line)"
        : "") +
      `. The virtual machine monitor is ${vmmLine(nodes, plan.vmms)}` +
      (plan.forced === undefined ? " (by the architecture of the node)" : " (--vmm, or an earlier run with it)") +
      ":",
    `  - in the namespace ${KATA_NAMESPACE}: the dispatcher Job ${KATA_INSTALL_DISPATCHER}, a ServiceAccount, three ` +
      "ConfigMaps, a Role and a RoleBinding; and one privileged Job on each such node, which runs once;",
    "  - a Role and a RoleBinding in the namespace default (the dispatcher writes node Events there), and a " +
      "ClusterRole and a ClusterRoleBinding;",
    `  - the RuntimeClass ${KATA_RUNTIME_CLASS}, whose overhead the scheduler adds to each Sandbox, and the node ` +
      `labels ${KATA_NODE_LABEL}, kata-deploy.katacontainers.io/default and kata-deploy-job-dispatcher/result, ` +
      "and the node annotation kata-deploy-job-dispatcher/finished-at;",
    "  - on each such node: /opt/kata, an imports line in containerd's config.toml and a drop-in, files in " +
      "/etc/modules-load.d and the kernel modules vhost, vhost_net and vhost_vsock, an empty /etc/crio and " +
      "/run/lock where the node has none, and the empty lock file /run/lock/kata-deploy.lock. kata-deploy restarts " +
      `containerd on each such node. Kata's runtime makes the folders /run/kata and /run/kata-containers at the ` +
      `first pod on ${KATA_RUNTIME_CLASS} (a pod of this command's Trials), and it writes, in ` +
      `${KATA_DIRECT_VOLUMES}, ${KATA_DIRECT_VOLUME_FOLDERS}.`,
    "  jr2 up changes no node but jr2's Proofs, and uses this Kata as it is. A later jr2 cluster init asks before it changes it. " +
      "jr2 cluster remove removes it and jr2's Proofs of it, and restarts containerd on each " +
      "such node once more; it leaves an empty imports = [] line in config.toml, the empty folders /opt/kata and " +
      `/etc/crio, /run/lock with the empty file kata-deploy.lock, ${KATA_RUN_FOLDERS}, the folders in ` +
      `${KATA_DIRECT_VOLUMES} (in /run, until the node restarts), and the loaded modules vhost, vhost_net and ` +
      "vhost_vsock, and vsock_diag, which the read loads.",
  ];
}

// ---- the install -------------------------------------------------------------------------------------

type JobObject = KubeObject & {
  metadata: { uid?: string; resourceVersion?: string };
  status?: {
    succeeded?: number;
    failed?: number;
    active?: number;
    conditions?: Array<{ type?: string; status?: string; message?: string }>;
  };
};

const jobEnded = (j: JobObject | undefined): "Complete" | "Failed" | undefined => {
  for (const c of j?.status?.conditions ?? []) {
    if ((c.type === "Complete" || c.type === "Failed") && c.status === "True") return c.type;
  }
  return undefined;
};

/** What the wait for a dispatcher Job saw: it ended, it went before it ended, or it still runs at the end of the
 * wait (no `ended`, no `gone`). */
type JobWait = { ended?: "Complete" | "Failed"; gone?: true; job?: JobObject };

/** Wait for a dispatcher Job to end. A read that fails is tried again (`readOne`), and never read as a Job that went:
 * kata-deploy restarts containerd on each node, so the API can miss reads while the Job runs. */
async function awaitJob(
  kube: Pick<KubeAdmin, "getJson" | "listJson">,
  name: string,
  opts: ReadOpts & { waitMs: number },
): Promise<JobWait> {
  const now = opts.now ?? Date.now;
  const started = now();
  for (;;) {
    const job = await readOne<JobObject>(kube, { kind: "job", name, namespace: KATA_NAMESPACE }, opts);
    if (job === undefined) return { gone: true };
    const ended = jobEnded(job);
    if (ended) return { ended, job };
    if (now() - started >= opts.waitMs) return { job };
    await sleep(opts.pollMs ?? POLL_MS);
  }
}

/** The node Jobs of a dispatcher that failed, with the end of the log of their pod. */
async function failedNodeJobs(kube: Pick<KubeAdmin, "listJson" | "logs">, prefix: string, ctx: Ctx): Promise<string[]> {
  const jobs = await kube
    .listJson<JobObject & { spec?: { template?: { spec?: { nodeName?: string } } } }>({
      kind: "job",
      namespace: KATA_NAMESPACE,
      ...ctx,
    })
    .catch(() => []);
  const out: string[] = [];
  // The dispatcher's own name starts with the prefix too: it is not a node Job.
  const dispatcher = `${prefix}dispatcher`;
  for (const j of jobs.filter(
    (j) => j.metadata.name.startsWith(prefix) && j.metadata.name !== dispatcher && jobEnded(j) === "Failed",
  )) {
    const pods = await kube
      .listJson<
        ShortPod & {
          status?: {
            initContainerStatuses?: Array<{
              name?: string;
              state?: { terminated?: { message?: string; exitCode?: number } };
            }>;
          };
        }
      >({
        kind: "pod",
        selector: `job-name=${j.metadata.name}`,
        namespace: KATA_NAMESPACE,
        ...ctx,
      })
      .catch(() => []);
    const pod = pods[0];
    const failedInit = pod?.status?.initContainerStatuses?.find((s) => (s.state?.terminated?.exitCode ?? 0) !== 0);
    const log = pod?.metadata?.name
      ? await kube.logs({
          namespace: KATA_NAMESPACE,
          pod: pod.metadata.name,
          ...(failedInit?.name ? { container: failedInit.name } : {}),
          tailLines: 5,
          ...ctx,
        })
      : "";
    const node = j.metadata.name.slice(prefix.length) || "?";
    out.push(
      `${node}: the Job ${j.metadata.name} failed${failedInit?.name ? ` in its step ${failedInit.name}` : ""}: ` +
        `${(failedInit?.state?.terminated?.message ?? log).trim().split("\n").slice(-3).join(" | ").slice(0, 500) || "no log"}`,
    );
  }
  return out;
}

/** The API path of a Job of kata-deploy, for a delete on the condition that it is the Job that was read. */
const jobPath = (name: string): string => `/apis/batch/v1/namespaces/${KATA_NAMESPACE}/jobs/${name}`;

/** Wait until the Job of `uid` is gone (another Job of that name may be there then). */
async function awaitGone(
  kube: Pick<KubeAdmin, "getJson" | "listJson">,
  name: string,
  uid: string,
  opts: ReadOpts,
): Promise<void> {
  const now = opts.now ?? Date.now;
  const started = now();
  for (;;) {
    const job = await readOne<JobObject>(kube, { kind: "job", name, namespace: KATA_NAMESPACE }, opts);
    if (job === undefined || job.metadata.uid !== uid) return;
    if (now() - started >= GONE_WAIT_MS) {
      throw new Error(`kata: the finished Job ${KATA_NAMESPACE}/${name} did not go in ${GONE_WAIT_MS / 1000} s`);
    }
    await sleep(opts.pollMs ?? POLL_MS);
  }
}

/** jr2's RuntimeClass names this version: an install of it ended Complete (`stampVersion`). */
const stampedWith = (rc: RuntimeClassObject | undefined, version: string): boolean =>
  rc?.metadata.annotations?.[KATA_ANNOTATION] === version;

const DISPATCHER_REF = { kind: "job", name: KATA_INSTALL_DISPATCHER, namespace: KATA_NAMESPACE };
const RUNTIME_CLASS_REF = { kind: "runtimeclass", name: KATA_RUNTIME_CLASS };

/** The nodes where a dispatcher Job installed `version`: the nodes of its list, when it is a dispatcher of that
 * version that ended Complete. Undefined otherwise. */
function finishedNodes(job: JobObject | undefined, version: string): Set<string> | undefined {
  if (job === undefined || jobEnded(job) !== "Complete" || job.metadata.annotations?.[KATA_ANNOTATION] !== version) {
    return undefined;
  }
  return new Set((job.metadata.annotations?.[KATA_NODES_ANNOTATION] ?? "").split(",").filter((n) => n !== ""));
}

/**
 * Put `version` on jr2's RuntimeClass after an install of that version ended Complete. The write is on two conditions:
 * the value is `installing <token>` with a token of `tokens`, and the RuntimeClass is still the one that was read (its
 * resourceVersion). Each install writes the RuntimeClass with a token of its own, after it deleted the dispatcher
 * that it read, so that write always changes the RuntimeClass: when another install started after this read, the
 * write fails, and the RuntimeClass keeps the value of that install. True when the RuntimeClass names the version.
 */
async function stampVersion(
  kube: Pick<KubeAdmin, "getJson" | "listJson" | "replace">,
  opts: ReadOpts & { tokens: ReadonlyArray<string | undefined>; version: string; log: (line: string) => void },
): Promise<boolean> {
  const rc = await readOne<RuntimeClassObject>(kube, RUNTIME_CLASS_REF, opts);
  if (stampedWith(rc, opts.version)) return true;
  const value = rc?.metadata.annotations?.[KATA_ANNOTATION];
  if (rc !== undefined && opts.tokens.some((t) => t !== undefined && value === installingWith(t))) {
    const done = await kube.replace({
      manifest: JSON.stringify({
        ...rc,
        metadata: { ...rc.metadata, annotations: { ...rc.metadata.annotations, [KATA_ANNOTATION]: opts.version } },
      }),
      ...ctxOf(opts.context),
    });
    // Another converge can have named the version first.
    if (
      done === "replaced" ||
      stampedWith(await readOne<RuntimeClassObject>(kube, RUNTIME_CLASS_REF, opts), opts.version)
    ) {
      return true;
    }
  }
  opts.log(
    `kata: another install changed jr2's RuntimeClass ${KATA_RUNTIME_CLASS} after this install of ${opts.version} ` +
      "ended, so the RuntimeClass does not name that version; the next `jr2 cluster init` asks, and installs again",
  );
  return false;
}

/** Create jr2's RuntimeClass with the annotations `own`, or replace the one that was read. True when it is written; false
 * when another command wrote it since the read. A `kubectl apply` cannot do this: `kubectl replace` of `stampVersion`
 * puts the resourceVersion in the annotation that `apply` compares with, and the API refuses the next `apply`. */
async function writeRuntimeClass(
  kube: Pick<KubeAdmin, "create" | "replace">,
  manifest: Json,
  own: Record<string, string>,
  read: RuntimeClassObject | undefined,
  ctx: Ctx,
): Promise<boolean> {
  const meta = manifest.metadata as { annotations?: Record<string, string> };
  const metadata = { ...meta, annotations: { ...meta.annotations, ...own } };
  if (read === undefined) {
    return (await kube.create({ manifest: JSON.stringify({ ...manifest, metadata }), ...ctx })) === "created";
  }
  const { resourceVersion } = read.metadata;
  const next = { ...manifest, metadata: { ...metadata, resourceVersion } };
  return (await kube.replace({ manifest: JSON.stringify(next), ...ctx })) === "replaced";
}

/**
 * The spec of the install's dispatcher with no template of a cleanup Job. With one, the dispatcher also removes Kata from
 * each node that has it and that its list does not name. jr2's list names only the nodes that need an install, so each
 * other node of jr2's Kata must stay as it is.
 */
export function withoutNodeCleanup(spec: Json): Json {
  const out = structuredClone(spec) as { template?: { spec?: { containers?: Array<{ command?: string[] }> } } };
  for (const c of out.template?.spec?.containers ?? []) {
    if (c.command) c.command = c.command.filter((arg) => !arg.startsWith("--cleanup-job-template="));
  }
  return out;
}

/** The install that `installKata` does: its version, its token, and the VMM of each node. */
type KataInstallOpts = {
  manifest: KataManifest;
  nodes: readonly string[];
  /** The VMM of each node, and the one that `--vmm` forced (`KataPlan`). */
  vmms: Readonly<Record<string, Vmm>>;
  forced?: "qemu";
  again?: readonly string[];
  kitRegistry?: string;
  context?: string;
  log: (line: string) => void;
  pollMs?: number;
  now?: () => number;
};

/**
 * Apply the install on `nodes`, and wait for it: one dispatcher Job for each VMM of the nodes, one after the other,
 * because kata-deploy has one configuration for one handler name. The version goes on jr2's RuntimeClass after the last
 * one ended Complete ({@link installVmm}, `stampVersion`).
 */
export async function installKata(
  kube: Pick<KubeAdmin, "apply" | "create" | "createObject" | "replace" | "getJson" | "listJson" | "deleteIf" | "logs">,
  opts: KataInstallOpts,
): Promise<void> {
  const version = installVersion(opts.manifest.version, opts.forced);
  const token = randomBytes(6).toString("hex");
  // The tokens of the installs that this command found Complete in place of its own.
  const tokens: Array<string | undefined> = [token];
  const done: string[] = [];
  let named = true;
  let installed = false;
  for (const vmm of VMMS) {
    const nodes = opts.nodes.filter((n) => opts.vmms[n] === vmm);
    if (nodes.length === 0) continue;
    const ended = await installVmm(kube, { ...opts, vmm, nodes, version, token, done });
    named = ended.named;
    installed ||= ended.by === "this";
    if (ended.by === "another") tokens.push(ended.token);
    done.push(...nodes);
  }
  // The converge of another install names the version after it, and can have stopped first: this one names it too.
  if (!named) {
    await stampVersion(kube, { ...ctxOf(opts.context), ...pollOpts(opts), tokens, version, log: opts.log });
  }
  opts.log(installed ? "kata: installed" : `kata: another converge installed Kata on ${opts.nodes.join(", ")}`);
}

/**
 * Apply the install on `nodes`, which all have the VMM `vmm`, and wait for it. The dispatcher Job is the claim of the
 * install: converges of several Instances at once (as the @kind tier runs them) each read it. A dispatcher of another
 * converge that still runs is waited for. A finished one must go, because a finished Job cannot be applied again with
 * a changed node list, so this converge deletes the one that it read, on the condition that it is still that Job (its
 * uid and version). The new dispatcher is created, not applied: when another converge created one first, the create
 * fails, and this converge waits for that one and reads again. After each wait, a node where another converge
 * installed this version is not installed on again, because each install restarts containerd there. `again` names the
 * nodes with kata-deploy's label where this converge installs again, because their containerd lists no handler
 * `kata-jr2`.
 *
 * jr2's RuntimeClass names a version only after an install of that version ended Complete (ADR-0085). So an install
 * that changes the version writes the RuntimeClass with `installing <token>` ({@link KATA_INSTALLING}), and puts
 * the version on it only after its dispatcher ended Complete (`stampVersion`). An install that fails leaves a value
 * that names no version: the next converge asks, and installs again. The dispatcher lists its nodes and the token
 * (`KATA_NODES_ANNOTATION`, `KATA_TOKEN_ANNOTATION`), so a converge that finds a dispatcher of this version that ended
 * Complete does not install on its nodes again, and names the version when that dispatcher's converge stopped first. The
 * list has also the nodes of `done`, where this command installed the version with another VMM before.
 *
 * Gives who installed, the token of another converge's dispatcher, and whether the RuntimeClass names the version.
 */
async function installVmm(
  kube: Pick<KubeAdmin, "apply" | "create" | "createObject" | "replace" | "getJson" | "listJson" | "deleteIf" | "logs">,
  opts: KataInstallOpts & { vmm: Vmm; version: string; token: string; done: readonly string[] },
): Promise<{ by: "this" | "another"; named: boolean; token?: string }> {
  const ctx = ctxOf(opts.context);
  const read: ReadOpts = { ...ctx, ...pollOpts(opts) };
  const { version, token } = opts;
  const again = new Set(opts.again ?? []);
  for (let round = 1; ; round++) {
    if (round > INSTALL_ROUNDS) {
      throw new Error(
        `kata: other converges changed the install's dispatcher Job ${KATA_NAMESPACE}/${KATA_INSTALL_DISPATCHER} ` +
          `${INSTALL_ROUNDS} times while this command waited to install on ${opts.nodes.join(", ")}. Run \`jr2 cluster init\` ` +
          "again when they end.",
      );
    }
    const was = await readOne<JobObject>(kube, DISPATCHER_REF, read);
    if (was !== undefined && jobEnded(was) === undefined) {
      opts.log("kata: an install of another converge runs; waiting for it");
      const other = await awaitJob(kube, KATA_INSTALL_DISPATCHER, { ...read, waitMs: INSTALL_WAIT_MS });
      if (other.ended === undefined && !other.gone) {
        throw new Error(
          `kata: the install of another converge, the Job ${KATA_NAMESPACE}/${KATA_INSTALL_DISPATCHER}, did not end ` +
            `in ${INSTALL_WAIT_MS / 1000} s (ADR-0085). See \`kubectl -n ${KATA_NAMESPACE} logs ` +
            `job/${KATA_INSTALL_DISPATCHER}\`, and run \`jr2 cluster init\` again when it ends.`,
        );
      }
      continue;
    }
    // Another converge may have installed this version on a node since this one read the cluster: on each node with
    // the label when the RuntimeClass names this version, else on each node of a dispatcher of this version that
    // ended Complete.
    const ours = await readOne<RuntimeClassObject>(kube, RUNTIME_CLASS_REF, read);
    const current = stampedWith(ours, version);
    const finished = current ? undefined : finishedNodes(was, version);
    let nodes = opts.nodes;
    if (current || finished) {
      const done = new Set(
        (await kube.listJson<NodeObject>({ kind: "node", ...ctx }))
          .filter(
            (n) =>
              n.metadata.labels?.[KATA_NODE_LABEL] === "true" &&
              (current || finished!.has(n.metadata.name)) &&
              !(again.has(n.metadata.name) && lacksKataHandler(n)),
          )
          .map((n) => n.metadata.name),
      );
      // A node of `again` keeps kata-deploy's label without Kata: only its handler tells that it has Kata again.
      nodes = nodes.filter((n) => !done.has(n));
      if (nodes.length === 0) {
        const theirs = was?.metadata.annotations?.[KATA_TOKEN_ANNOTATION];
        return { by: "another", named: current, ...(theirs !== undefined ? { token: theirs } : {}) };
      }
    }
    if (was !== undefined) {
      const { uid, resourceVersion } = was.metadata;
      if (!uid || !resourceVersion) throw new Error(`kata: the Job ${KATA_INSTALL_DISPATCHER} has no uid or version`);
      const deleted = await kube.deleteIf({
        apiPath: jobPath(KATA_INSTALL_DISPATCHER),
        uid,
        resourceVersion,
        propagationPolicy: "Background",
        ...ctx,
      });
      // Another converge deleted it, or made a new one: read again.
      if (deleted === "changed") continue;
      await awaitGone(kube, KATA_INSTALL_DISPATCHER, uid, read);
    }
    const items = (
      JSON.parse(
        kataObjects(opts.manifest, "install", {
          vmm: opts.vmm,
          nodes,
          ...(opts.kitRegistry ? { kitRegistry: opts.kitRegistry } : {}),
        }),
      ) as { items: Json[] }
    ).items;
    const dispatcher = items.find(
      (o) => o.kind === "Job" && (o.metadata as { name?: string }).name === KATA_INSTALL_DISPATCHER,
    );
    if (!dispatcher) throw new Error(`kata: the shipped manifest has no Job ${KATA_INSTALL_DISPATCHER}`);
    // While the install changes the version, the RuntimeClass names none.
    const own = {
      [KATA_ANNOTATION]: current ? version : installingWith(token),
      ...(opts.forced ? { [KATA_VMM_ANNOTATION]: opts.forced } : {}),
    };
    const rc = items.find((o) => o.kind === "RuntimeClass");
    if (!rc) throw new Error("kata: the shipped manifest has no RuntimeClass");
    if (!(await writeRuntimeClass(kube, rc, own, ours, ctx))) {
      opts.log(`kata: another converge changed jr2's RuntimeClass ${KATA_RUNTIME_CLASS}; reading again`);
      continue;
    }
    const applied = items.filter((o) => o !== dispatcher && o !== rc);
    opts.log(
      `kata: installing Kata Containers ${opts.manifest.chart} with jr2's handler and ${vmmName(opts.vmm)} on ` +
        nodes.join(", "),
    );
    await kube.apply({ manifest: JSON.stringify({ apiVersion: "v1", kind: "List", items: applied }), ...ctx });
    const meta = dispatcher.metadata as { annotations?: Record<string, string> };
    // The chart's Job goes 600 s after it ends (`ttlSecondsAfterFinished`). jr2's stays: it is the record that this
    // install ended Complete on its nodes, which a later converge reads, and the next install or `jr2 cluster remove`
    // deletes it.
    const { ttlSecondsAfterFinished: _ttl, ...jobSpec } = (dispatcher.spec ?? {}) as Record<string, unknown>;
    const spec = withoutNodeCleanup(jobSpec);
    const claim = {
      ...dispatcher,
      metadata: {
        ...meta,
        annotations: {
          ...meta.annotations,
          [KATA_ANNOTATION]: version,
          [KATA_NODES_ANNOTATION]: [...opts.done, ...nodes].join(","),
          [KATA_TOKEN_ANNOTATION]: token,
        },
      },
      spec,
    };
    if ((await kube.create({ manifest: JSON.stringify(claim), ...ctx })) === "exists") {
      opts.log("kata: another converge started an install first; waiting for it, then reading again");
      continue;
    }
    const mine = await awaitJob(kube, KATA_INSTALL_DISPATCHER, { ...read, waitMs: INSTALL_WAIT_MS });
    if (mine.ended === "Complete") return { by: "this", named: current };
    const failed = mine.ended === "Failed" ? await failedNodeJobs(kube, "kata-deploy-install-", ctx) : [];
    throw new Error(
      [
        mine.ended === "Failed"
          ? "kata: the install of Kata failed (ADR-0085):"
          : mine.gone
            ? `kata: the dispatcher Job ${KATA_NAMESPACE}/${KATA_INSTALL_DISPATCHER} of the install went before it ` +
              "ended: a person or a tool deleted it (ADR-0085):"
            : `kata: the install of Kata did not end in ${INSTALL_WAIT_MS / 1000} s (ADR-0085):`,
        ...(failed.length > 0
          ? failed.map((f) => `  ${f}`)
          : mine.gone
            ? [`  see the Jobs in ${KATA_NAMESPACE}: \`kubectl -n ${KATA_NAMESPACE} get jobs\``]
            : [`  see \`kubectl -n ${KATA_NAMESPACE} logs job/${KATA_INSTALL_DISPATCHER}\``]),
        "The install leaves its objects and what it wrote on each node. Fix the cause, then run `jr2 cluster init` " +
          "again: it asks, and applies the install again. `jr2 cluster remove` removes it.",
      ].join("\n"),
    );
  }
}

/**
 * The step of `jr2 cluster init` that installs jr2's Kata, after the question of its plan and after the node read: name
 * the version of an install that ended with no name, install on each node that needs it, and read the nodes again
 * (kata-deploy labels each one where it installed). It never changes a Kata of another owner. Gives the nodes as they are
 * now, and each node with KVM that has no Kata after the install, with why: the command leaves it out and goes on
 * (ADR-0089). A node that this run did not ask for is a refusal, and so is an install after which no node has Kata.
 */
export async function convergeKataInstall(
  kube: Pick<KubeAdmin, "apply" | "create" | "createObject" | "replace" | "getJson" | "listJson" | "deleteIf" | "logs">,
  plan: KataPlan,
  opts: {
    manifest: KataManifest;
    nodes: readonly NodeObject[];
    reads: ReadonlyMap<string, NodeRead>;
    kitRegistry?: string;
    context?: string;
    log: (line: string) => void;
  } & PollOpts,
): Promise<{ nodes: NodeObject[]; missing: KataGap[] }> {
  const ctx = ctxOf(opts.context);
  if (plan.owner === "foreign") return { nodes: [...opts.nodes], missing: [] };
  await nameKataVersion(kube, plan, opts);
  const withKvm = opts.nodes
    .map((n) => n.metadata.name)
    .filter((n) => opts.reads.get(n)?.kvm === "yes" && !plan.controlPlane.includes(n));
  const upgrade = plan.owner === "jr2" && !plan.current;
  const again = plan.owner === "jr2" && !upgrade ? plan.noHandler.filter((n) => withKvm.includes(n)) : [];
  const targets = withKvm.filter((n) => upgrade || !plan.kataNodes.includes(n) || again.includes(n));
  if (targets.length > 0) {
    // A node that this command did not ask for (the record named it, and it has KVM now) is not installed on without
    // the question.
    const asked = new Set(plan.asks ? [...plan.unread, ...(upgrade ? plan.kataNodes : again)] : []);
    const unasked = targets.filter((n) => !asked.has(n));
    if (unasked.length > 0) {
      throw new Error(
        `kata: the node${unasked.length === 1 ? "" : "s"} ${unasked.join(", ")} ha${unasked.length === 1 ? "s" : "ve"} ` +
          "KVM now, and no Kata. jr2 asks before it installs Kata on a node: run `jr2 cluster init` again, and it asks.",
      );
    }
    await installKata(kube, {
      manifest: opts.manifest,
      nodes: targets,
      vmms: plan.vmms,
      ...(plan.forced ? { forced: plan.forced } : {}),
      ...(again.length > 0 ? { again } : {}),
      ...(opts.kitRegistry ? { kitRegistry: opts.kitRegistry } : {}),
      ...ctx,
      log: opts.log,
      ...pollOpts(opts),
    });
  }
  const hasKata = (n: NodeObject) => n.metadata.labels?.[KATA_NODE_LABEL] === "true";
  const now = opts.now ?? Date.now;
  let nodes: NodeObject[];
  for (const end = now() + HANDLER_WAIT_MS; ; await sleep(opts.pollMs ?? POLL_MS)) {
    const all = await kube.listJson<NodeObject>({ kind: "node", ...ctx });
    const fresh = new Map(all.map((n) => [n.metadata.name, n] as const));
    nodes = opts.nodes.map((n) => fresh.get(n.metadata.name) ?? n);
    // A status from before the install lists the old handlers, and a node with no handler gets no Trial (trials.ts).
    if (!nodes.some((n) => targets.includes(n.metadata.name) && hasKata(n) && lacksKataHandler(n)) || now() >= end)
      break;
  }
  const missing = nodes
    .filter((n) => withKvm.includes(n.metadata.name) && !hasKata(n))
    .map(({ metadata: { name } }) => ({
      node: name,
      why: targets.includes(name)
        ? `the install of this command ended, and the node has no label ${KATA_NODE_LABEL}`
        : `the node had the label ${KATA_NODE_LABEL} when this command read it, and has none now`,
    }));
  if (missing.length > 0 && !nodes.some(hasKata)) throw new Error(notInstalledLines(missing).join("\n"));
  return { nodes, missing };
}

/** Name the version on jr2's RuntimeClass, when an install of it ended Complete and its command stopped before it did
 * (`KataPlan.stamp`). */
export async function nameKataVersion(
  kube: Pick<KubeAdmin, "getJson" | "listJson" | "replace">,
  plan: KataPlan,
  opts: { manifest: KataManifest; log: (line: string) => void } & Ctx & PollOpts,
): Promise<void> {
  if (plan.stamp === undefined) return;
  const version = installVersion(opts.manifest.version, plan.forced);
  const named = await stampVersion(kube, {
    ...ctxOf(opts.context),
    ...pollOpts(opts),
    tokens: [plan.stamp],
    version,
    log: opts.log,
  });
  if (!named) return;
  opts.log(
    `kata: the install of ${version} ended Complete on each node of jr2's Kata, and its converge ` +
      `stopped before it named the version on jr2's RuntimeClass ${KATA_RUNTIME_CLASS}; this converge named it`,
  );
}

// ---- what jr2 tells of a node that jr2's Kata cannot serve -------------------------------------------

/** A node that jr2's Kata cannot serve, and why: its /dev/shm cannot hold one VM, or it has KVM and no label of jr2's Kata
 * after the install. */
export type KataGap = { node: string; why: string };

const MIB = 2 ** 20;
const mib = (bytes: number): string =>
  bytes >= 1024 * MIB && bytes % (1024 * MIB) === 0 ? `${bytes / (1024 * MIB)} GiB` : `${Math.round(bytes / MIB)} MiB`;

/** How a node leaves the Sandbox nodes (ADR-0052). A Node class has a selection of its own, so the line names both. */
const KEEP_OUT = "sandbox.nodeSelector (or the nodeSelector of its Node class) or a taint (ADR-0052)";

/** jr2 installed the Kata of this RuntimeClass. */
export const isJr2Kata = (rc: RuntimeClassObject): boolean =>
  rc.metadata.name === KATA_RUNTIME_CLASS && rc.metadata.annotations?.[KATA_ANNOTATION] !== undefined;

/** The nodes where the Kata that jr2 installed runs QEMU: `rc` is a RuntimeClass of the cluster, and the VMM of a node
 * follows from it and from the node's architecture. No node for a RuntimeClass of another owner: jr2 knows nothing of
 * where that Kata keeps the memory of a VM (ADR-0085). `version` is the one of this Kit's manifest. An install of another
 * version, or one in progress, can have QEMU on each node: an earlier Kit gave it to each architecture. */
export function qemuNodesOf(rc: RuntimeClassObject, nodes: readonly NodeObject[], version: string): NodeObject[] {
  if (!isJr2Kata(rc)) return [];
  const forced = forcedVmm(rc);
  const vmm = rc.metadata.annotations![KATA_ANNOTATION] === installVersion(version, forced) ? forced : "qemu";
  return nodes.filter((n) => n.metadata.labels?.[KATA_NODE_LABEL] === "true" && vmmOf(n, vmm) === "qemu");
}

/** The nodes of `sizes` whose /dev/shm cannot hold one VM of the largest Size that can land there (`sizes`, in bytes, by
 * node): QEMU of jr2's Kata keeps the memory of each VM in a file there, the pod's memory limit and the guest's own memory
 * of the handler. Cloud Hypervisor does not, so its nodes are not in `sizes` ({@link qemuNodesOf}).
 * A node whose /dev/shm the read could not measure is one of them, with that cause. A node with no KVM is not judged
 * here. */
export function shmGaps(
  m: KataManifest,
  reads: ReadonlyMap<string, NodeRead>,
  sizes: ReadonlyMap<string, number>,
): KataGap[] {
  const guest = kataGuestOverheadBytes(m);
  return [...sizes].flatMap(([node, size]) => {
    const r = reads.get(node);
    if (r?.kvm !== "yes") return [];
    if (r.shmBytes === undefined) {
      const need = `the VM of a Sandbox of the largest Size that can run there needs ${mib(size + guest)} there`;
      return [{ node, why: `jr2 cannot read the size of /dev/shm (${r.shmWhy ?? "no cause"}), and ${need}` }];
    }
    if (r.shmBytes >= size + guest) return [];
    return [
      {
        node,
        why:
          `/dev/shm holds ${mib(r.shmBytes)}, and the VM of a Sandbox of the largest Size that can run there needs ` +
          `${mib(size + guest)} (${mib(size)} and ${mib(guest)} for ` +
          "the guest's own use)",
      },
    ];
  });
}

/** The fix of a node where a pod on jr2's Kata does not start. */
export const KATA_START_FIX =
  "The common causes: with QEMU, a /dev/shm too small for the VM's memory; a container runtime with the systemd cgroup driver and no " +
  "D-Bus; a node whose containerd configuration a run of its provisioning wrote again, which removes kata-deploy's " +
  "imports line, on a container runtime that lists no runtime handlers in the node's status (jr2 cluster init installs " +
  `again where the status lists them and not ${KATA_RUNTIME_CLASS}; elsewhere, remove the label with kubectl label node ` +
  `<node> ${KATA_NODE_LABEL}-, and jr2 cluster init asks to install there again); or a kernel without the vhost_vsock ` +
  "module. A kind node needs two settings that only its config file gives: the host's /dev/shm, and the cgroupfs driver. " +
  "Make such a cluster again with jr2's kind config file: kind delete cluster --name <name>, then kind create cluster " +
  `--config <file> (see ${KIND_CONFIG_URL}).`;

/** The fix of a node where a pod on jr2's Kata runs, and its guest does not give the pod's limits or its folders. The
 * node's own settings do not cause it: the handler's configuration does, or the guest kernel. */
export const KATA_GUEST_FIX =
  "The VM runs, so the node's KVM and the settings of a kind node are not the cause. The guest kernel and the " +
  `configuration of the handler ${KATA_RUNTIME_CLASS} decide these facts. With a Kata of another owner, its owner sets ` +
  'disable_guest_seccomp = false under [runtime] and emptydir_mode = "block-plain" in the drop-in of that handler. With ' +
  "the Kata that jr2 installed, a file of the handler on the node changed: remove the label with kubectl label node " +
  `<node> ${KATA_NODE_LABEL}-, and jr2 cluster init asks to install there again.`;

/** What the admin can do about a node where a pod on the RuntimeClass `rc` fails: `handler`, the node's status does not
 * list the handler; `start`, the pod did not start; `guest`, it ran and its guest does not give what it must. Undefined for
 * a RuntimeClass with another handler than jr2's: jr2 knows nothing of it. */
export const kataFix = (rc: RuntimeClassObject | undefined, at: "handler" | "start" | "guest"): string | undefined =>
  rc === undefined || !onKataHandler(rc)
    ? undefined
    : {
        handler: "Where jr2 installed that Kata, jr2 cluster init asks to install there again",
        start: KATA_START_FIX,
        guest: KATA_GUEST_FIX,
      }[at];

/** The fix of a node whose /dev/shm cannot hold a VM. */
export const SHM_FIX =
  "/dev/shm on a node is a tmpfs, and its size is an option of its mount (size=). Make it larger on the node, state a " +
  `smaller Size, or keep the node out of the Sandbox nodes with ${KEEP_OUT}. The /dev/shm of a kind node is 64 MiB unless ` +
  `jr2's kind config file mounts the host's /dev/shm there (see ${KIND_CONFIG_URL}). With that file, the host's /dev/shm ` +
  "holds the memory of each VM that runs at once: see its size with `df -h /dev/shm` on the host (on WSL2 or Docker " +
  "Desktop, in their VM). Then run `jr2 up` again.";

/** What `jr2 cluster init` says of the nodes where its install gave no Kata (ADR-0085). */
export const notInstalledLines = (gaps: readonly KataGap[]): string[] => [
  `kata: ${gaps.length === 1 ? "a node has" : `${gaps.length} nodes have`} KVM and no Kata with jr2's handler after ` +
    "the install (ADR-0085):",
  ...gaps.map((g) => `  ${g.node}: ${g.why}`),
  `kata-deploy puts the label ${KATA_NODE_LABEL} on each node where its install passed. See its Jobs in ` +
    `${KATA_NAMESPACE} (kubectl -n ${KATA_NAMESPACE} get jobs; kata-deploy deletes each one 10 minutes after it ` +
    "ends) and their logs. Fix the cause, then run `jr2 cluster init` again: it asks, and installs Kata on the node " +
    "again. Or name other nodes with -l.",
];

// ---- jr2 cluster remove ------------------------------------------------------------------------------

/** Each object of a manifest's List, as `<kind> <namespace>/<name>`, for a warning that tells what stays. */
const objectNames = (list: string): string =>
  (JSON.parse(list) as { items: Json[] }).items
    .map((o) => {
      const meta = o.metadata as { name?: string; namespace?: string };
      return `${String(o.kind)} ${meta.namespace ? `${meta.namespace}/` : ""}${meta.name ?? "?"}`;
    })
    .join(", ");

/** What kata-deploy's cleanup leaves on a node (ADR-0085). */
export const KATA_STAYS =
  "Each node keeps an empty imports = [] line in containerd's config.toml, the empty folders /opt/kata and /etc/crio, " +
  `/run/lock with the empty file kata-deploy.lock, ${KATA_RUN_FOLDERS}, ${KATA_DIRECT_VOLUMES} with ` +
  `${KATA_DIRECT_VOLUME_FOLDERS}, and the modules vhost, vhost_net and vhost_vsock, and vsock_diag, which jr2's read of ` +
  "each node loads, until it restarts";

/** How a removal ended. `none`: jr2 installed no Kata there. `removed`: no node has it, and its objects went. `partial`: it
 * went from the nodes of the selector, and another node keeps it. `failed`: a warning says what stays. */
export type KataRemoval = "none" | "removed" | "partial" | "failed";

/**
 * Stop an install that did not end, such as one whose image the node cannot pull: `jr2 cluster init` stops its wait
 * after {@link INSTALL_WAIT_MS}, and the dispatcher stays. A removal must stop it before the cleanup. If not, the
 * dispatcher can install Kata after the cleanup, with the templates of the cleanup, which are those of QEMU
 * ({@link kataObjects}). The node Jobs have the dispatcher as their owner, so they go with it. The dispatcher labels each
 * node before it starts the node's Job (`--claim-node-pending`), so the cleanup finds a node where the install stopped in
 * the middle.
 */
async function stopInstall(
  kube: Pick<KubeAdmin, "getJson" | "listJson" | "deleteObject">,
  opts: ReadOpts & { log: (line: string) => void },
  ctx: Ctx,
): Promise<void> {
  const was = await readOne<JobObject>(kube, DISPATCHER_REF, opts);
  if (was === undefined || jobEnded(was) !== undefined) return;
  opts.log(`kata: an install did not end; stopping its Job ${KATA_NAMESPACE}/${KATA_INSTALL_DISPATCHER} first`);
  await kube.deleteObject({ ...DISPATCHER_REF, wait: true, ...ctx });
  const now = opts.now ?? Date.now;
  const started = now();
  // A list that fails tells nothing: kata-deploy restarts containerd on the node, so the API can miss reads here.
  const left = async (kind: "pod" | "job"): Promise<boolean> =>
    (await kube.listJson<KubeObject>({ kind, namespace: KATA_NAMESPACE, ...ctx }).catch(() => undefined))?.some((o) =>
      o.metadata.name.startsWith("kata-deploy-install-"),
    ) ?? true;
  // The pods first: the dispatcher's own pod can still make a node Job until it goes.
  while ((await left("pod")) || (await left("job"))) {
    if (now() - started >= STOP_WAIT_MS) {
      throw new Error(`the Jobs and pods of the install did not go in ${STOP_WAIT_MS / 1000} s`);
    }
    await sleep(opts.pollMs ?? POLL_MS);
  }
}

/**
 * Remove the Kata that jr2 installed: kata-deploy's cleanup (a Job on each node with kata-deploy's label, which
 * removes /opt/kata's files, kata-deploy's entry in containerd's configuration and its drop-in, the module files and
 * the node labels, and restarts containerd), then the objects of the install. A Kata of another owner stays.
 *
 * It never throws. A step that fails writes a warning with the step, the cause and what stays (ADR-0085). A read that
 * fails is tried again (`readOne`), and is never taken for "jr2 did not install Kata". When the cleanup does not end
 * Complete, the objects of the install stay, so that the cluster still reads as jr2's Kata (a RuntimeClass `kata-jr2`
 * with jr2's annotation) and a later `jr2 cluster remove` runs the cleanup again: with the RuntimeClass gone and a
 * node's label kept, a later `jr2 cluster init` would refuse that node's Kata as a Kata of another owner.
 */
export async function uninstallKata(
  kube: Pick<KubeAdmin, "apply" | "getJson" | "listJson" | "deleteObject" | "deleteManifest" | "logs">,
  opts: {
    /** The nodes of a label selector: each one with kata-deploy's label. Absent: each node of the cluster with it. */
    nodes?: readonly string[];
    kitRegistry?: string;
    context?: string;
    log: (line: string) => void;
  } & PollOpts,
): Promise<KataRemoval> {
  const ctx = ctxOf(opts.context);
  const read: ReadOpts = { ...ctx, ...pollOpts(opts) };
  try {
    const ours = await readOne<RuntimeClassObject>(kube, RUNTIME_CLASS_REF, read);
    const config = await readOne<KubeObject>(
      kube,
      { kind: "configmap", name: KATA_CUSTOM_CONFIGS, namespace: KATA_NAMESPACE },
      read,
    );
    if (![ours, config].some((o) => o?.metadata.annotations?.[KATA_ANNOTATION] !== undefined)) return "none";
  } catch (err) {
    opts.log(
      `warning: jr2 cannot read whether it installed Kata Containers (${firstLine(err)}), so it removed nothing of ` +
        `Kata. When the RuntimeClass ${KATA_RUNTIME_CLASS} or the ConfigMap ${KATA_NAMESPACE}/${KATA_CUSTOM_CONFIGS} ` +
        `has the annotation ${KATA_ANNOTATION}, jr2 installed that Kata, and it stays: a later \`jr2 cluster remove\` on ` +
        `this cluster removes it (${KATA_GUIDE_URL})`,
    );
    return "failed";
  }
  const reg = opts.kitRegistry ? { kitRegistry: opts.kitRegistry } : {};
  opts.log("removing the Kata Containers that jr2 installed (kata-deploy's cleanup; containerd restarts on each node)");
  let m: KataManifest | undefined;
  let why: string;
  try {
    m = await kataManifest();
    await stopInstall(kube, { ...read, log: opts.log }, ctx);
    await kube.deleteObject({
      kind: "job",
      name: KATA_CLEANUP_DISPATCHER,
      namespace: KATA_NAMESPACE,
      wait: true,
      ...ctx,
    });
    await kube.apply({
      manifest: kataObjects(m, "cleanup", { ...reg, ...(opts.nodes ? { nodes: opts.nodes } : {}) }),
      ...ctx,
    });
    const done = await awaitJob(kube, KATA_CLEANUP_DISPATCHER, { ...read, waitMs: CLEANUP_WAIT_MS });
    if (done.ended === "Complete") why = "";
    else if (done.ended === "Failed") {
      const failed = await failedNodeJobs(kube, "kata-deploy-cleanup-", ctx);
      why = `failed${failed.length ? `: ${failed.join("; ")}` : ""}`;
    } else if (done.gone) why = "went before it ended: a person or a tool deleted its dispatcher Job";
    else why = `did not end in ${CLEANUP_WAIT_MS / 1000} s`;
  } catch (err) {
    why = `did not run to its end (${firstLine(err)})`;
  }
  if (why !== "" || m === undefined) {
    opts.log(
      `warning: kata-deploy's cleanup ${why}. jr2 keeps the objects of its Kata install, with the RuntimeClass ` +
        `${KATA_RUNTIME_CLASS}, and the cleanup's dispatcher Job ${KATA_NAMESPACE}/${KATA_CLEANUP_DISPATCHER} for its ` +
        `log, so that a later \`jr2 cluster remove\` on this cluster runs the cleanup again. A node where the cleanup did ` +
        `not pass keeps /opt/kata, the line of Kata in containerd's configuration and the label ${KATA_NODE_LABEL} ` +
        `(${KATA_GUIDE_URL})`,
    );
    return "failed";
  }
  if (opts.nodes !== undefined) {
    const kept = await kataNodesNow(kube, ctx).catch((err: unknown) => {
      opts.log(`warning: jr2 cannot read which nodes keep Kata (${firstLine(err)}), so it keeps the install's objects`);
      return undefined;
    });
    if (kept === undefined) return "failed";
    const still = kept.filter((n) => opts.nodes!.includes(n));
    if (still.length > 0) {
      opts.log(
        `warning: kata-deploy's cleanup ended, and ${still.join(", ")} still ha${still.length === 1 ? "s" : "ve"} its label`,
      );
      return "failed";
    }
    if (kept.length > 0) {
      opts.log(
        `kata: removed from ${opts.nodes.join(", ")}. ${kept.join(", ")} keep${kept.length === 1 ? "s" : ""} jr2's Kata`,
      );
      return "partial";
    }
  }
  let removed = true;
  for (const [what, list] of [
    ["cleanup", kataObjects(m, "cleanup", reg)],
    ["install", JSON.stringify({ apiVersion: "v1", kind: "List", items: [...m.install, ...m.vmms.qemu.install] })],
  ] as const) {
    try {
      await kube.deleteManifest({ manifest: list, ...ctx });
    } catch (err) {
      removed = false;
      opts.log(
        `warning: jr2 could not delete each object of kata-deploy's ${what} (${firstLine(err)}); delete those that ` +
          `stay with kubectl: ${objectNames(list)}`,
      );
    }
  }
  if (!removed) return "failed";
  opts.log(`kata: removed. ${KATA_STAYS}`);
  return "removed";
}

/** The nodes of the cluster with kata-deploy's label now. */
async function kataNodesNow(kube: Pick<KubeAdmin, "listJson">, ctx: Ctx): Promise<string[]> {
  return (await kube.listJson<NodeObject>({ kind: "node", ...ctx }))
    .filter((n) => n.metadata.labels?.[KATA_NODE_LABEL] === "true")
    .map((n) => n.metadata.name);
}

/** Each image of the manifest, at its home and re-homed onto `target`, for `jr2 kit push`. */
export async function kataMirrorRefs(target: string): Promise<Array<{ name: string; source: string; target: string }>> {
  const m = await kataManifest();
  return m.images.map((image) => ({
    name: `kata/${image.repo.split("/").pop()}`,
    source: kataImageRef(image),
    target: kataImageRef(image, target),
  }));
}
