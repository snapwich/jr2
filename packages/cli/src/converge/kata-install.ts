// The kernel boundary of a Sandbox (ADR-0085): `jr2 cluster init` installs Kata Containers with jr2's handler on each
// Sandbox node that has KVM, after it asks, and `jr2 cluster remove` removes the Kata that jr2 installed. `jr2 up`
// changes no node: it finds the Isolation case at each converge from what the cluster has, and prints it.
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
//                 and `kitRegistry` re-homes it (ADR-0044).
//   the read      before the question, from the API only: jr2's RuntimeClass, each RuntimeClass of Kata, the
//                 label that kata-deploy puts on each node where it installs (`katacontainers.io/kata-runtime`),
//                 the runtime handlers that each node's status lists, and jr2's record of the nodes
//                 (`jr2-system/jr2-kata-nodes`: the facts of each node that a node read answered, by its uid, with
//                 the time of the read). A Kata of another owner with no RuntimeClass `kata-jr2` is refused here,
//                 before anything is applied.
//   the node read after the question, a short pod in `jr2-system` on each Sandbox node (`/manager node-read` of the
//                 operator image), on the node's network with the node's /dev read-only and no privilege: whether
//                 the node has KVM, the vsock listeners of the node's network namespace, and the size of its
//                 /dev/shm. It ends after the read, and jr2 deletes it; jr2 writes the facts of each node in its
//                 record. `jr2 cluster init` makes it at each run that does not refuse or abort, also with nothing
//                 to install; `jr2 up` at each converge, unless `operator.manage: false`. Then `jr2 up` makes no pod
//                 and writes no object in `jr2-system`: the facts of each Sandbox node come from the record alone,
//                 a Sandbox node with no entry of its own is not read (named, with `jr2 cluster init`, and never
//                 taken for a node with no KVM), and with no Sandbox node read `jr2 up` refuses.
//   the install   on each Sandbox node with KVM and no Kata, and on each node of jr2's Kata whose containerd lists no
//                 handler `kata-jr2` (a run of the node's provisioning wrote containerd's configuration again): the
//                 manifest, with the node list of this command. Only `jr2 cluster init` installs. A node with KVM
//                 that has no label of jr2's Kata after its install is a refusal; in `jr2 up` such a node is left out
//                 of the case, and the line names `jr2 cluster init`.
//   the trial     a short pod on jr2's RuntimeClass on each node where jr2's Kata is (`/manager guest-read`), in the
//                 Instance's namespace in `jr2 up` (it meets Pod Security `restricted`) and in `jr2-system` in
//                 `jr2 cluster init`, which has no Instance. The next command deletes a trial pod that an interrupted
//                 one left there (`SHORT_POD_LEFT_MS`), and `jr2 down` removes the Instance's namespace. It must
//                 start, run on a kernel other than the node's, have the seccomp mode 2, and see its emptyDir as a
//                 block device of the guest. It checks no Landlock: no code of jr2's confines with it in a Sandbox
//                 (ADR-0076). A node where it cannot start is a node with KVM where Kata cannot run: a refusal, with
//                 the node, the cause and the fix.
//
// The Isolation case is the Kata case when at least one Sandbox node has jr2's Kata, and the node's-kernel case when
// none has jr2's Kata. A node with no KVM is named, and recorded, so that a later read does not ask again for it.

import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { SANDBOX_VSOCK_DEFAULT, SANDBOX_VSOCK_VALUES, type SandboxVsock } from "@jr2/orchestrator/internal";
import { KIT_POD_SIZES, OPERATOR_NAMESPACE } from "./deploy.ts";
import { failedSandbox, NAMESPACE_SA_WAIT_MS, readConfigMap, type KubeAdmin, type KubeObject } from "../kube.ts";
import { KATA_NODE_LABEL, VSOCK_NODE_LABEL_PREFIX, vsockNodeLabel, type NodeObject } from "./nodes.ts";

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
/** jr2's record of the facts of each node that a node read answered (`NodeFacts`, by node name): a later converge
 * does not ask to install Kata for a node with no KVM again, and `jr2 up` with `operator.manage: false` reads the facts
 * of each Sandbox node from it alone. In `jr2-system`; `jr2 down --all` removes it with the namespace. */
export const KATA_RECORD = "jr2-kata-nodes";
/** The start of the node read's result line (`packages/operator/internal/nodefacts`). */
export const NODE_READ_PREFIX = "jr2.node-read ";
/** The `app` label of the node read's pods, the Kata trial pods, and the vsock-isolation trial pods. */
export const NODE_READ_APP = "jr2-node-read";
export const KATA_TRIAL_APP = "jr2-kata-trial";
export const VSOCK_LISTEN_APP = "jr2-vsock-listen";
export const VSOCK_DIAL_APP = "jr2-vsock-dial";
export const VSOCK_CONTROL_APP = "jr2-vsock-control";
/** The start of the vsock-isolation trial's output lines (`packages/operator/internal/nodefacts`). */
export const VSOCK_LISTEN_PREFIX = "jr2.vsock-listen ";
export const VSOCK_DIAL_PREFIX = "jr2.vsock-dial ";
export const VSOCK_CONTROL_PREFIX = "jr2.vsock-control ";
/** Where Kata's runtime keeps the mount information of each block-plain emptyDir on the node (ADR-0085). Kata 4.3.1
 * does not remove a folder there when its pod ends, so the folders stay until the node restarts, also after `jr2 down
 * --all`. jr2 does not delete files that Kata owns. */
export const KATA_DIRECT_VOLUMES = "/run/kata-containers/shared/direct-volumes";
/** What Kata's runtime keeps in {@link KATA_DIRECT_VOLUMES}: the same words in the question and in `jr2 down --all`. */
export const KATA_DIRECT_VOLUME_FOLDERS =
  `one folder of about 4 KiB for each block-plain emptyDir of each pod that ran on ${KATA_RUNTIME_CLASS} ` +
  "(two to five for each Sandbox and one for the trial pod of each converge), which Kata's runtime keeps until the " +
  "node restarts";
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
/** How long a node read or a trial pod may take to end. */
const POD_WAIT_MS = 180_000;
/** How long a pod may wait before the kubelet's reason for it counts. */
const POD_GRACE_MS = 20_000;
const POLL_MS = 2_000;
/** How long the listener of the vsock-isolation trial serves after it is ready (ADR-0085). It must outlive the guest's
 * dial and the control after it, each a short pod that may take {@link POD_WAIT_MS}, and the polls between them: with a
 * life no longer than the dialer's bound, a dialer that started late met no listener, and its refusal read as proof.
 * The listener ends at its control, so the normal trial does not wait for this bound. */
const VSOCK_LISTEN_LIFE_MS = 3 * POD_WAIT_MS;
/** The deadline of the listener's pod: its own start, which the trial waits for up to {@link POD_WAIT_MS}, and its
 * life. */
const VSOCK_LISTEN_DEADLINE_MS = POD_WAIT_MS + VSOCK_LISTEN_LIFE_MS;
/** The API's refusal of a pod in a namespace that has no ServiceAccount `default` yet. */
const NO_SERVICE_ACCOUNT = /error looking up service account [^\s:]+\/default: serviceaccount "default" not found/;
/** How many times the install reads the dispatcher again after another converge changed it. */
const INSTALL_ROUNDS = 6;
/** How long a deleted dispatcher may take to go. */
const GONE_WAIT_MS = 60_000;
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
const KATA_CUSTOM_CONFIGS = "kata-deploy-custom-configs";

type Json = Record<string, unknown>;
type Ctx = { context?: string };
const ctxOf = (context?: string): Ctx => (context !== undefined ? { context } : {});
const firstLine = (err: unknown): string => (err instanceof Error ? err.message : String(err)).split("\n")[0]!.trim();
type ReadOpts = Ctx & { pollMs?: number; now?: () => number };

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
  /** The `customRuntimes` values of jr2's handler, as the owner of another Kata adds them. */
  customRuntimes: string;
  install: Json[];
  cleanup: Json[];
};

/** The memory that jr2's handler adds to each VM for the guest's own use (`overhead_memory` of its drop-in, in
 * MiB), in bytes: the VM of a pod holds the pod's memory limit plus this. */
export function kataGuestOverheadBytes(m: KataManifest): number {
  for (const o of m.install) {
    const data = (o as { data?: Record<string, string> }).data ?? {};
    const mib = /overhead_memory\s*=\s*(\d+)/.exec(data[`dropin-${KATA_RUNTIME_CLASS}.toml`] ?? "")?.[1];
    if (mib !== undefined) return Number(mib) * 2 ** 20;
  }
  return 0;
}

/** The `overhead.podFixed` of the cluster's RuntimeClass `kata-jr2` (ADR-0085): what each Sandbox pod on it holds on
 * its node on top of its Size, as the scheduler counts it. It reads the live object, not the shipped manifest, because
 * a Kata of another owner states its own overhead. No RuntimeClass, or none on it, gives {}. */
export async function kataPodOverhead(
  kube: Pick<KubeAdmin, "getJson">,
  opts: { context?: string } = {},
): Promise<{ memory?: string; cpu?: string }> {
  const rc = await kube.getJson<RuntimeClassObject>({
    kind: "runtimeclass",
    name: KATA_RUNTIME_CLASS,
    ...ctxOf(opts.context),
  });
  const fixed = rc?.overhead?.podFixed ?? {};
  return { ...(fixed.memory ? { memory: fixed.memory } : {}), ...(fixed.cpu ? { cpu: fixed.cpu } : {}) };
}

/** The shipped kata-deploy manifest. */
export async function kataManifest(files = FILES): Promise<KataManifest> {
  const m = JSON.parse(await readFile(`${files}kata-deploy.json`, "utf8")) as KataManifest;
  if (!m.version || !Array.isArray(m.install) || !Array.isArray(m.cleanup)) {
    throw new Error("kata: the shipped kata-deploy manifest has no version, install or cleanup");
  }
  return m;
}

/** An image of the manifest, at its home or re-homed onto a `kitRegistry` mirror by the last part of its name, at
 * the same tag and digest (ADR-0044). */
export function kataImageRef(image: KataImage, kitRegistry?: string): string {
  const home = kitRegistry ? `${kitRegistry.replace(/\/+$/, "")}/${image.repo.split("/").pop()}` : image.repo;
  return `${home}:${image.tag}@${image.digest}`;
}

/** The objects of one phase, as one List: the node list put in, and each image re-homed. */
export function kataObjects(
  m: KataManifest,
  phase: "install" | "cleanup",
  opts: { nodes?: readonly string[]; kitRegistry?: string } = {},
): string {
  let text = JSON.stringify({ apiVersion: "v1", kind: "List", items: m[phase] });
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

type RuntimeClassObject = KubeObject & { handler?: string; overhead?: { podFixed?: Record<string, string> } };

/** Whether the node's status lists its runtime handlers and `kata-jr2` is not among them. A container runtime that
 * lists none (one older than the field) gives false: jr2 then cannot see it, and the trial on the node does. */
export function lacksKataHandler(n: NodeObject): boolean {
  const hs = (n.status as { runtimeHandlers?: Array<{ name?: string }> } | undefined)?.runtimeHandlers;
  if (!Array.isArray(hs) || hs.length === 0) return false;
  return !hs.some((h) => h.name === KATA_RUNTIME_CLASS);
}

/** What the cluster has, read before the question. */
export type KataPlan = {
  /** `none`: no Kata. `jr2`: the Kata that jr2 installed. `foreign`: a Kata of another owner with a RuntimeClass
   * `kata-jr2`, which jr2 uses as it is. */
  owner: "none" | "jr2" | "foreign";
  /** jr2's install is of this manifest's version. */
  current: boolean;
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
export function foreignKataRefusal(m: KataManifest, what: string): Error {
  return new Error(
    [
      `kata: the cluster has a Kata Containers that jr2 did not install (${what}), and no RuntimeClass ` +
        `${KATA_RUNTIME_CLASS}. jr2 never changes a Kata of another owner, and a Sandbox needs jr2's handler: ` +
        "block-plain folders and the pod's seccomp profile in the guest, which the default handler does not give " +
        "(ADR-0085). The owner of that Kata adds these values to its kata-deploy release (helm upgrade … -f " +
        "<file>), then runs `jr2 up` again:",
      "",
      ...m.customRuntimes.trimEnd().split("\n"),
      "",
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
    context?: string;
    /** The plan of `jr2 cluster init`, which installs and asks. Unset (the plan of `jr2 up`), the plan asks
     * nothing: `jr2 up` changes no node (ADR-0085, ADR-0019). */
    install?: boolean;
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
      throw foreignKataRefusal(opts.manifest, what);
    }
    owner = "foreign";
  } else if (ours !== undefined) {
    // A RuntimeClass of that name with no annotation and no other sign of Kata: another owner's.
    owner = "foreign";
  } else owner = "none";

  const record = await readRecord(kube, ctx);
  const read = byNode();
  for (const node of opts.nodes) {
    const entry = factsFor(record, node.metadata.name);
    if (entry !== undefined && isOwnEntry(entry, node)) read[node.metadata.name] = entry;
  }
  const unread: string[] = [];
  const noKvm: KataPlan["noKvm"] = [];
  for (const node of opts.nodes) {
    const name = node.metadata.name;
    if (labeled.includes(name)) continue;
    const entry = read[name];
    if (entry?.kvm === "no") noKvm.push({ node: name, why: entry.kvmWhy ?? "no KVM" });
    else unread.push(name);
  }
  const noHandler = opts.nodes
    .filter((n) => labeled.includes(n.metadata.name) && lacksKataHandler(n))
    .map((n) => n.metadata.name);
  let current = owner === "jr2" && jr2Version === opts.manifest.version;
  // An install of this version ended Complete, and its converge stopped before it named the version (ADR-0085): when
  // its dispatcher lists each node with the label, those nodes have this version, and the converge names it.
  let stamp: string | undefined;
  if (owner === "jr2" && !current && jr2Version!.startsWith(`${KATA_INSTALLING} `)) {
    const job = await readOne<JobObject>(kube, DISPATCHER_REF, ctx);
    const done = finishedNodes(job, opts.manifest.version);
    const token = job?.metadata.annotations?.[KATA_TOKEN_ANNOTATION];
    if (done && token !== undefined && jr2Version === installingWith(token) && labeled.every((n) => done.has(n))) {
      current = true;
      stamp = token;
    }
  }
  const asks =
    opts.install === true &&
    owner !== "foreign" &&
    (unread.length > 0 || (owner === "jr2" && ((!current && labeled.length > 0) || noHandler.length > 0)));
  return {
    owner,
    current,
    kataNodes: labeled,
    noHandler,
    unread,
    noKvm,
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
    `kata: jr2 cluster init ${upgrade ? `updates jr2's Kata to ${m.version} and ` : ""}installs Kata Containers ${m.chart} ` +
      "with jr2's handler, so that each Sandbox runs on a kernel of its own (ADR-0085). It first reads each of " +
      `${nodes.join(", ")} with a short pod (the node's /dev, read-only, its vsock listeners and the size of its ` +
      "/dev/shm, on the node's network; no privilege; on a node whose kernel has vsock, this read and each later " +
      "one load the kernel module vsock_diag where it is not loaded, as `ss` does), and installs on each that has KVM" +
      (again.length > 0
        ? ` (again on ${again.join(", ")}: containerd there lists no runtime handler ${KATA_RUNTIME_CLASS}, because ` +
          "a run of the node's provisioning wrote its configuration again and removed kata-deploy's imports line)"
        : "") +
      ":",
    `  - in the namespace ${KATA_NAMESPACE}: the dispatcher Job ${KATA_INSTALL_DISPATCHER}, a ServiceAccount, three ` +
      "ConfigMaps, a Role and a RoleBinding; and one privileged Job on each such node, which runs once;",
    "  - a Role and a RoleBinding in the namespace default (the dispatcher writes node Events there), and a " +
      "ClusterRole and a ClusterRoleBinding;",
    `  - the RuntimeClass ${KATA_RUNTIME_CLASS}, whose overhead the scheduler adds to each Sandbox, and the node ` +
      `labels ${KATA_NODE_LABEL}, kata-deploy.katacontainers.io/default and kata-deploy-job-dispatcher/result, ` +
      "and the node annotation kata-deploy-job-dispatcher/finished-at; and jr2's node labels " +
      `${VSOCK_NODE_LABEL_PREFIX}isolated, no-listeners and warn, on each node that passes jr2's trials and meets ` +
      "that value of sandbox.vsock, and each of them on a kind node that passes, because jr2 does not hold " +
      "sandbox.vsock on kind: a Sandbox is placed only on a node with the label of its Instance's value;",
    "  - on each such node: /opt/kata, an imports line in containerd's config.toml and a drop-in, files in " +
      "/etc/modules-load.d and the kernel modules vhost, vhost_net and vhost_vsock, an empty /etc/crio and " +
      "/run/lock where the node has none, and the empty lock file /run/lock/kata-deploy.lock. kata-deploy restarts " +
      `containerd on each such node. Kata's runtime makes the folders /run/kata and /run/kata-containers at the ` +
      `first pod on ${KATA_RUNTIME_CLASS} (the trial pod of this command), and it writes, in ` +
      `${KATA_DIRECT_VOLUMES}, ${KATA_DIRECT_VOLUME_FOLDERS}.`,
    "  jr2 up changes no node but jr2's labels, and uses this Kata as it is. A later jr2 cluster init asks before it changes it. " +
      "jr2 cluster remove removes it and jr2's labels, and restarts containerd on each " +
      "such node once more; it leaves an empty imports = [] line in config.toml, the empty folders /opt/kata and " +
      `/etc/crio, /run/lock with the empty file kata-deploy.lock, the empty folder /run/kata, the folders in ` +
      `${KATA_DIRECT_VOLUMES} (in /run, until the node restarts), and the loaded modules vhost, vhost_net and ` +
      "vhost_vsock, and vsock_diag, which the read loads.",
  ];
}

// ---- the node read -----------------------------------------------------------------------------------

export type VsockListener = { cid: number; port: number; type: string };
/** What the node read of one node answered. */
export type NodeRead = {
  kvm: "yes" | "no" | "unknown";
  kvmWhy?: string;
  vsock?: VsockListener[];
  vsockOk: boolean;
  vsockWhy?: string;
  /** Whether the vsock-isolation trial proved a guest on jr2's RuntimeClass cannot reach a host AF_VSOCK listener
   * (ADR-0085). Undefined when the trial has not run or did not answer. */
  vsockIsolated?: boolean;
  /** What the vsock-isolation trial observed (or why it could not prove isolation). */
  vsockIsolatedWhy?: string;
  /** The size of the node's /dev/shm, absent when the read failed (`shmWhy`). */
  shmBytes?: number;
  shmWhy?: string;
};

/** jr2's record of one node (`KATA_RECORD`), as a node read answered it: the node's uid and kernel version, its KVM
 * (`yes` or `no`, never unknown: a read that did not answer is not recorded), its vsock facts with the time of the
 * vsock-isolation trial (`vsockIsolatedAt`), the size of its /dev/shm, and the time of the read (RFC 3339). An entry of
 * another form names no node, and an entry whose uid or kernel version is not the node's is of another node, or of the
 * node before a change of its kernel: in each case the node is not read (ADR-0085). The entry is not bound to the
 * node's boot: a restart on the same kernel keeps it. */
export type NodeFacts = Omit<NodeRead, "kvm"> & {
  uid?: string;
  kernel?: string;
  kvm: "yes" | "no";
  at: string;
  vsockIsolatedAt?: string;
};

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
    optional(e.vsockIsolated, (v) => typeof v === "boolean") &&
    optional(e.vsockIsolatedWhy, isString) &&
    optional(e.vsockIsolatedAt, isTime) &&
    optional(e.kernel, isString) &&
    optional(e.shmWhy, isString) &&
    optional(e.shmBytes, (v) => Number.isSafeInteger(v) && (v as number) >= 0) &&
    optional(e.vsock, (v) => Array.isArray(v) && v.every(isListener));
  return ok ? (e as unknown as NodeFacts) : undefined;
}

/** An empty map of node names to facts, with no prototype: a node name such as `constructor`, and a record key such as
 * `__proto__`, are keys of their own, never a property that each object has (ADR-0085: jr2 never takes a node that it
 * did not read for a node that it read). */
const byNode = (): Record<string, NodeFacts> => Object.create(null) as Record<string, NodeFacts>;

/** The facts of the node `node` in `facts`, only when `facts` has an entry of its own of that name. */
const factsFor = (facts: Readonly<Record<string, NodeFacts>>, node: string): NodeFacts | undefined =>
  Object.hasOwn(facts, node) ? facts[node] : undefined;

const uidOf = (n: NodeObject): string | undefined => (n.metadata as { uid?: string }).uid;
const kernelOf = (n: NodeObject): string | undefined => n.status?.nodeInfo?.kernelVersion;

/** Whether a record entry is of this node as it is now: its uid and its kernel version (ADR-0085). The entry of a
 * node object that was made again, or of a node before its kernel changed, states facts that may not hold now. An
 * entry with no uid or no kernel names no node. The boot is not part of it: a restart on the same kernel keeps the
 * facts that the node read and the trial measure. */
const isOwnEntry = (entry: NodeFacts, n: NodeObject): boolean =>
  entry.uid !== undefined && entry.uid === uidOf(n) && entry.kernel !== undefined && entry.kernel === kernelOf(n);

/** The facts of one node that a node read answered, for jr2's record. */
function factsOf(node: NodeObject, read: NodeRead & { vsockIsolatedAt?: string }, at: string): NodeFacts | undefined {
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
async function readRecord(kube: Pick<KubeAdmin, "listJson">, ctx: Ctx): Promise<Record<string, NodeFacts>> {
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

/** A short, stable part of a pod name for a node: node names can be 253 characters long. */
const nodeKey = (node: string): string => createHash("sha256").update(node).digest("hex").slice(0, 10);

type ShortPod = {
  metadata?: { name?: string; deletionTimestamp?: string };
  spec?: { nodeName?: string };
  status?: {
    phase?: string;
    containerStatuses?: Array<{
      state?: {
        terminated?: { message?: string; exitCode?: number; reason?: string };
        waiting?: { reason?: string; message?: string };
      };
      /** The uid of the container's first process, as the kubelet reports it (ADR-0085). */
      user?: { linux?: { uid?: number } };
    }>;
  };
};

/** The result line in a pod's termination message, parsed, or undefined. */
export function nodeReadOf(pod: ShortPod | undefined): NodeRead | undefined {
  const message = pod?.status?.containerStatuses?.[0]?.state?.terminated?.message ?? "";
  const at = message.lastIndexOf(NODE_READ_PREFIX);
  if (at < 0) return undefined;
  try {
    const r = JSON.parse(message.slice(at + NODE_READ_PREFIX.length).split("\n")[0]!) as NodeRead;
    return r.kvm === "yes" || r.kvm === "no" || r.kvm === "unknown" ? r : undefined;
  } catch {
    return undefined;
  }
}

const restricted = {
  readOnlyRootFilesystem: true,
  allowPrivilegeEscalation: false,
  capabilities: { drop: ["ALL"] },
};
const USER = 65532;

/** The node read's pod of one node: on the node's network, with the node's /dev read-only, and no privilege. */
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
      // Each node, also a tainted one: it reads any Sandbox node.
      tolerations: [{ operator: "Exists" }],
      securityContext: {
        runAsUser: USER,
        runAsGroup: USER,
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
          securityContext: restricted,
          // Read-only with each mount under it (/dev/shm, /dev/pts, …) where the container runtime can make a
          // recursive read-only mount; a runtime that cannot makes /dev itself read-only.
          volumeMounts: [{ name: "dev", mountPath: "/host/dev", readOnly: true, recursiveReadOnly: "IfPossible" }],
        },
      ],
      volumes: [{ name: "dev", hostPath: { path: "/dev", type: "Directory" } }],
    },
  };
}

/** The start of the trial pod's result line (`/manager guest-read`, `packages/operator/internal/nodefacts`). */
export const KATA_TRIAL_PREFIX = "jr2.kata-trial ";
/** Where the trial pod mounts its emptyDir, whose file system it reads. */
const TRIAL_EMPTYDIR = "/scratch";

/** The trial pod of one node: on jr2's RuntimeClass, as a Sandbox, with no privilege. `/manager guest-read` prints
 * its kernel, its seccomp mode and the mount of its emptyDir. It meets Pod Security `restricted`, so it runs in the
 * namespace of an Instance (`jr2 up`) as in `jr2-system` (`jr2 cluster init`, which has no Instance). Its labels are
 * not those of a Sandbox or of a pod of the Instance (`app` alone), so nothing takes it for one of them. */
export function kataTrialPod(opts: { name: string; node: string; image: string; namespace: string }): Json {
  const size = KIT_POD_SIZES.kataTrial;
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: opts.name,
      namespace: opts.namespace,
      labels: { app: KATA_TRIAL_APP, "app.kubernetes.io/managed-by": "jr2" },
      annotations: { "jr2.dev/node": opts.node },
    },
    spec: {
      nodeName: opts.node,
      runtimeClassName: KATA_RUNTIME_CLASS,
      restartPolicy: "Never",
      activeDeadlineSeconds: POD_WAIT_MS / 1000,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      tolerations: [{ operator: "Exists" }],
      securityContext: {
        runAsUser: USER,
        runAsGroup: USER,
        runAsNonRoot: true,
        fsGroup: USER,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [
        {
          name: "trial",
          image: opts.image,
          imagePullPolicy: "IfNotPresent",
          command: ["/manager", "guest-read", "--emptydir", TRIAL_EMPTYDIR],
          terminationMessagePolicy: "FallbackToLogsOnError",
          resources: { requests: { ...size.requests }, limits: { ...size.limits } },
          securityContext: restricted,
          volumeMounts: [{ name: "scratch", mountPath: TRIAL_EMPTYDIR }],
        },
      ],
      volumes: [{ name: "scratch", emptyDir: {} }],
    },
  };
}

/** The host-side listener pod of the vsock-isolation trial (ADR-0085): non-root, no capabilities, `Unconfined`
 * seccomp so `socket(AF_VSOCK)` is permitted, on the node's network in `jr2-system`. It serves its vsock port, and its
 * control on the node's loopback, until the control comes or {@link VSOCK_LISTEN_LIFE_MS}. */
export function vsockListenPod(opts: { name: string; node: string; image: string; token: string }): Json {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: opts.name,
      namespace: OPERATOR_NAMESPACE,
      labels: { app: VSOCK_LISTEN_APP, "app.kubernetes.io/managed-by": "jr2" },
      annotations: { "jr2.dev/node": opts.node },
    },
    spec: {
      nodeName: opts.node,
      restartPolicy: "Never",
      activeDeadlineSeconds: VSOCK_LISTEN_DEADLINE_MS / 1000,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      hostNetwork: true,
      tolerations: [{ operator: "Exists" }],
      securityContext: {
        runAsUser: USER,
        runAsGroup: USER,
        runAsNonRoot: true,
        seccompProfile: { type: "Unconfined" },
      },
      containers: [
        {
          name: "listen",
          image: opts.image,
          imagePullPolicy: "IfNotPresent",
          command: ["/manager", "vsock-listen", "--token", opts.token, "--timeout", `${VSOCK_LISTEN_LIFE_MS / 1000}s`],
          terminationMessagePolicy: "FallbackToLogsOnError",
          resources: { requests: { cpu: "10m", memory: "16Mi" }, limits: { memory: "32Mi" } },
          securityContext: restricted,
        },
      ],
    },
  };
}

/** The guest-side dialer pod of the vsock-isolation trial (ADR-0085): on jr2's RuntimeClass in `jr2-system`,
 * non-root, no capabilities, `Unconfined` seccomp so any refusal comes from VMM/host isolation rather than guest
 * seccomp. */
export function vsockDialPod(opts: { name: string; node: string; image: string; port: number; token: string }): Json {
  const size = KIT_POD_SIZES.kataTrial;
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: opts.name,
      namespace: OPERATOR_NAMESPACE,
      labels: { app: VSOCK_DIAL_APP, "app.kubernetes.io/managed-by": "jr2" },
      annotations: { "jr2.dev/node": opts.node },
    },
    spec: {
      nodeName: opts.node,
      runtimeClassName: KATA_RUNTIME_CLASS,
      restartPolicy: "Never",
      activeDeadlineSeconds: POD_WAIT_MS / 1000,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      tolerations: [{ operator: "Exists" }],
      securityContext: {
        runAsUser: USER,
        runAsGroup: USER,
        runAsNonRoot: true,
        seccompProfile: { type: "Unconfined" },
      },
      containers: [
        {
          name: "dial",
          image: opts.image,
          imagePullPolicy: "IfNotPresent",
          command: ["/manager", "vsock-dial", "--port", String(opts.port), "--token", opts.token, "--timeout", "5s"],
          terminationMessagePolicy: "FallbackToLogsOnError",
          resources: { requests: { ...size.requests }, limits: { ...size.limits } },
          securityContext: restricted,
        },
      ],
    },
  };
}

/** The control pod of the vsock-isolation trial (ADR-0085), after the guest's dial: on the node's network in
 * `jr2-system`, it asks the listener on the node's loopback whether its vsock socket still listens and what it accepted.
 * Non-root, no capabilities, the runtime's seccomp profile: it makes a TCP connection alone. */
export function vsockControlPod(opts: {
  name: string;
  node: string;
  image: string;
  port: number;
  token: string;
}): Json {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: opts.name,
      namespace: OPERATOR_NAMESPACE,
      labels: { app: VSOCK_CONTROL_APP, "app.kubernetes.io/managed-by": "jr2" },
      annotations: { "jr2.dev/node": opts.node },
    },
    spec: {
      nodeName: opts.node,
      restartPolicy: "Never",
      activeDeadlineSeconds: POD_WAIT_MS / 1000,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      // The listener's control is on the node's loopback.
      hostNetwork: true,
      tolerations: [{ operator: "Exists" }],
      securityContext: {
        runAsUser: USER,
        runAsGroup: USER,
        runAsNonRoot: true,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [
        {
          name: "control",
          image: opts.image,
          imagePullPolicy: "IfNotPresent",
          command: ["/manager", "vsock-control", "--port", String(opts.port), "--token", opts.token],
          terminationMessagePolicy: "FallbackToLogsOnError",
          resources: { requests: { cpu: "10m", memory: "16Mi" }, limits: { memory: "32Mi" } },
          securityContext: restricted,
        },
      ],
    },
  };
}

/** What `/manager vsock-listen` wrote: its vsock port and the TCP port of its control. */
export type VsockListenRead = { port?: number; control?: number; noVsock?: boolean; why?: string; error?: string };

/** Parse the last `jr2.vsock-listen` line in `text`. */
export function vsockListenOf(text: string | undefined): VsockListenRead | undefined {
  const s = text ?? "";
  const at = s.lastIndexOf(VSOCK_LISTEN_PREFIX);
  if (at < 0) return undefined;
  try {
    return JSON.parse(s.slice(at + VSOCK_LISTEN_PREFIX.length).split("\n")[0]!) as VsockListenRead;
  } catch {
    return undefined;
  }
}

/** What `/manager vsock-dial` wrote. */
export type VsockDialRead = { kernel?: string; seccomp?: string; outcome?: string; matched?: boolean; why?: string };

/** Parse the last `jr2.vsock-dial` line in `text`. */
export function vsockDialOf(text: string | undefined): VsockDialRead | undefined {
  const s = text ?? "";
  const at = s.lastIndexOf(VSOCK_DIAL_PREFIX);
  if (at < 0) return undefined;
  try {
    return JSON.parse(s.slice(at + VSOCK_DIAL_PREFIX.length).split("\n")[0]!) as VsockDialRead;
  } catch {
    return undefined;
  }
}

/** What the listener answered to the control after the guest's dial (`/manager vsock-control`). */
export type VsockControlRead = {
  port?: number;
  listening?: boolean;
  accepted?: number;
  peers?: number[];
  error?: string;
};

/** Parse the last `jr2.vsock-control` line in `text`. */
export function vsockControlOf(text: string | undefined): VsockControlRead | undefined {
  const s = text ?? "";
  const at = s.lastIndexOf(VSOCK_CONTROL_PREFIX);
  if (at < 0) return undefined;
  try {
    return JSON.parse(s.slice(at + VSOCK_CONTROL_PREFIX.length).split("\n")[0]!) as VsockControlRead;
  } catch {
    return undefined;
  }
}

/** The CID of a host: a connection from a CID above it is of a guest (VMADDR_CID_HOST). */
const VSOCK_CID_HOST = 2;

/** What the vsock-isolation trial concluded for one node. `isolated` is undefined when isolation could not be
 * judged (never taken for isolated). */
export type VsockIsolationResult = { isolated?: boolean; why: string };

/**
 * Judge one node's trial (ADR-0085). The dialer must have run in a VM (`kernel !== nodeKernel`) with seccomp mode 0
 * (`Unconfined`), so that a refusal is not of guest seccomp. A connected dial is `isolated: false`. A refused dial is
 * `isolated: true` only with the control of the listener after it: the listener answered, its vsock socket still
 * listened, it had the port that the guest dialed, and it accepted nothing from a guest. The errno alone is never the
 * proof: a host that isolates its guests and a port with no listener both answer with a reset. Each other result
 * (no answer in the dial's bound among them) is no result, which is never taken for isolated.
 */
export function vsockIsolationOf(
  ended: { pod?: ShortPod; stuck?: string } | undefined,
  nodeKernel: string | undefined,
  control?: { ended?: { pod?: ShortPod; stuck?: string }; port: number },
): VsockIsolationResult {
  if (ended?.stuck) return { why: `the vsock dialer pod could not start: ${ended.stuck}` };
  const t = ended?.pod?.status?.containerStatuses?.[0]?.state?.terminated;
  const d = vsockDialOf(t?.message);
  if (!d) {
    return {
      why: `the vsock dialer pod ended with no result (${t?.reason ?? ended?.pod?.status?.phase ?? "unknown"}): ${(t?.message ?? "").trim().slice(-300)}`,
    };
  }
  if (!nodeKernel || !d.kernel) {
    return { why: "kernel version missing, so the trial cannot prove the dialer ran in a VM" };
  }
  if (d.kernel === nodeKernel) {
    return { why: `the vsock dialer ran on the node's kernel ${d.kernel}, not in a VM` };
  }
  if (d.seccomp !== "0") {
    return {
      why: `the vsock dialer had seccomp mode ${d.seccomp || "unknown"}, not 0 (Unconfined), so a blocked socket would not prove VMM/host isolation`,
    };
  }
  if (d.outcome === "connected") {
    return { isolated: false, why: d.why ?? "guest reached the host vsock listener" };
  }
  if (d.outcome !== "refused") {
    return { why: d.why ?? "vsock dial failed with an unexpected error" };
  }
  const refused = d.why ?? "connect to host vsock listener was refused";
  const noControl = (cause: string): VsockIsolationResult => ({
    why: `${refused}, and ${cause}: a refusal proves nothing when no listener is there`,
  });
  if (control === undefined) return noControl("the listener had no control after the dial");
  if (control.ended?.stuck) return noControl(`the control pod after the dial could not start (${control.ended.stuck})`);
  const ct = control.ended?.pod?.status?.containerStatuses?.[0]?.state?.terminated;
  const c = vsockControlOf(ct?.message);
  if (c === undefined) {
    return noControl(
      `the control pod after the dial ended with no result (${ct?.reason ?? control.ended?.pod?.status?.phase ?? "unknown"})`,
    );
  }
  if (c.error !== undefined) return noControl(`the listener did not answer the control after the dial (${c.error})`);
  if (c.port !== control.port) {
    return noControl(`the listener that answered the control had the port ${c.port ?? "none"}, not ${control.port}`);
  }
  if (c.listening !== true)
    return noControl("the listener's vsock socket did not listen at the control after the dial");
  const guests = (c.peers ?? []).filter((cid) => cid > VSOCK_CID_HOST);
  if (guests.length > 0) {
    return {
      isolated: false,
      why: `the host vsock listener on port ${control.port} accepted a connection from the guest cid ${guests.join(", ")}`,
    };
  }
  if ((c.accepted ?? 0) > 0) {
    return { why: `${refused}, and the listener accepted ${c.accepted} connection(s) during the trial` };
  }
  return { isolated: true, why: `${refused}; the listener answered the control after the dial and accepted nothing` };
}

/** What the trial pod read in its guest (`/manager guest-read`). */
export type GuestRead = {
  kernel?: string;
  seccomp?: string;
  emptyDirFs?: string;
  emptyDirSource?: string;
};

/** The guest read in a trial pod's termination message, when it has one. */
export function guestReadOf(message: string | undefined): GuestRead | undefined {
  const text = message ?? "";
  const at = text.lastIndexOf(KATA_TRIAL_PREFIX);
  if (at < 0) return undefined;
  try {
    return JSON.parse(text.slice(at + KATA_TRIAL_PREFIX.length).split("\n")[0]!) as GuestRead;
  } catch {
    return undefined;
  }
}

type EventObject = { reason?: string; message?: string; count?: number; lastTimestamp?: string };

/** How old a short pod must be before a later command deletes it as one that an interrupted command left: twice the
 * time that a command waits for its own pod, so no command still waits for it. */
export const SHORT_POD_LEFT_MS = 2 * POD_WAIT_MS;

/** Delete each short pod of this `app` in the namespace that an interrupted command left (older than
 * {@link SHORT_POD_LEFT_MS}). The pod ends at its `activeDeadlineSeconds`, and its object stays until a delete: in the
 * namespace of an Instance, this delete at the next converge, or the removal of the namespace by `jr2 down`. A read
 * or a delete that fails leaves the pods for the next command: it stops no command. */
async function deleteLeftPods(
  kube: Pick<KubeAdmin, "listJson" | "deleteObject">,
  opts: { app: string; namespace: string; now: () => number; leftMs?: number },
  ctx: Ctx,
): Promise<void> {
  const pods = await kube
    .listJson<{ metadata: { name: string; creationTimestamp?: string } }>({
      kind: "pod",
      selector: `app=${opts.app}`,
      namespace: opts.namespace,
      ...ctx,
    })
    .catch(() => []);
  for (const p of pods) {
    const born = Date.parse(p.metadata.creationTimestamp ?? "");
    if (Number.isNaN(born) || opts.now() - born < (opts.leftMs ?? SHORT_POD_LEFT_MS)) continue;
    await kube
      .deleteObject({ kind: "pod", name: p.metadata.name, namespace: opts.namespace, wait: false, ...ctx })
      .catch(() => {});
  }
}

/**
 * Apply one short pod on each node in `namespace`, wait for each to end, and give each node's pod as it ended (or the
 * kubelet's reason when it cannot start). The pods go in every case. First it deletes the pods of the same `app` that
 * an interrupted command left there.
 */
async function runShortPods(
  kube: Pick<KubeAdmin, "apply" | "getJson" | "listJson" | "deleteObject">,
  opts: {
    nodes: readonly string[];
    pod: (name: string, node: string) => Json;
    prefix: string;
    namespace: string;
    context?: string;
    pollMs?: number;
    now?: () => number;
  },
): Promise<Map<string, { pod?: ShortPod; stuck?: string }>> {
  const ctx = ctxOf(opts.context);
  const now = opts.now ?? Date.now;
  const tag = randomBytes(3).toString("hex");
  const names = new Map(opts.nodes.map((n) => [n, `${opts.prefix}-${nodeKey(n)}-${tag}`]));
  const out = new Map<string, { pod?: ShortPod; stuck?: string }>();
  if (opts.nodes.length === 0) return out;
  // The wall clock: a pod's creationTimestamp is the API server's time, not the poll clock of this command.
  await deleteLeftPods(kube, { app: opts.prefix, namespace: opts.namespace, now: Date.now }, ctx);
  const manifest = JSON.stringify({
    apiVersion: "v1",
    kind: "List",
    items: [...names].map(([node, name]) => opts.pod(name, node)),
  });
  // The API refuses each pod of a namespace until the cluster's controller manager makes its ServiceAccount
  // `default`, and the first converge of an Instance makes its namespace only just before. The apply is made again
  // while the API gives that refusal, so the command reads no ServiceAccount, and its user needs no right on them.
  const applyEnd = now() + NAMESPACE_SA_WAIT_MS;
  for (;;) {
    try {
      await kube.apply({ manifest, ...ctx });
      break;
    } catch (err) {
      if (!NO_SERVICE_ACCOUNT.test(err instanceof Error ? err.message : String(err)) || now() >= applyEnd) throw err;
      await sleep(opts.pollMs ?? POLL_MS);
    }
  }
  try {
    const started = now();
    while (out.size < names.size) {
      for (const [node, name] of names) {
        if (out.has(node)) continue;
        const pod = await kube.getJson<ShortPod>({ kind: "pod", name, namespace: opts.namespace, ...ctx });
        const phase = pod?.status?.phase;
        if (phase === "Succeeded" || phase === "Failed") {
          out.set(node, { pod: pod! });
          continue;
        }
        const waited = now() - started;
        const creating = pod?.status?.containerStatuses?.[0]?.state?.waiting;
        if (waited >= POD_GRACE_MS && (creating === undefined || creating.reason === "ContainerCreating")) {
          // A pod that cannot start says why only in its events: the runtime's (FailedCreatePodSandBox), a volume's
          // (FailedMount), or the kubelet's admission. Its container waits in ContainerCreating meanwhile. The kubelet
          // makes a failed sandbox again, and one failure can be a guest that did not start in time, so the runtime's
          // reason counts from its second failure (`failedSandbox`).
          const events = await kube
            .listJson<EventObject>({
              kind: "event",
              fieldSelector: `involvedObject.name=${name}`,
              namespace: opts.namespace,
              ...ctx,
            })
            .catch(() => [] as EventObject[]);
          const sandbox = failedSandbox(events);
          if (sandbox) {
            out.set(node, {
              stuck: `FailedCreatePodSandBox (${sandbox.tries} tries): ${sandbox.message.slice(0, 600)}`,
            });
            continue;
          }
          const failed = events
            .filter((e) => ["FailedMount", "UnexpectedAdmissionError"].includes(e.reason ?? ""))
            .pop();
          if (failed) {
            out.set(node, { stuck: `${failed.reason}: ${(failed.message ?? "").trim().slice(0, 600)}` });
            continue;
          }
        }
        const waiting = pod?.status?.containerStatuses?.[0]?.state?.waiting;
        if (
          waiting?.reason &&
          /ImagePullBackOff|ErrImagePull|CreateContainerConfigError|InvalidImageName/.test(waiting.reason)
        ) {
          if (waited >= POD_GRACE_MS) out.set(node, { stuck: `${waiting.reason}: ${waiting.message ?? ""}`.trim() });
          continue;
        }
        if (waited >= POD_WAIT_MS) {
          out.set(node, {
            stuck: `the pod did not end in ${POD_WAIT_MS / 1000} s (${waiting?.reason ?? phase ?? "no pod"})`,
          });
        }
      }
      if (out.size < names.size) await sleep(opts.pollMs ?? POLL_MS);
    }
  } finally {
    for (const name of names.values()) {
      // No wait for the pod to go: a pod on a node whose kubelet does not answer stays Terminating, and the command
      // would wait for it with no end. The next command deletes a pod that stays (`deleteLeftPods`).
      await kube.deleteObject({ kind: "pod", name, namespace: opts.namespace, wait: false, ...ctx }).catch(() => {});
    }
  }
  return out;
}

/**
 * Read each node with the node read's pod in `jr2-system`. The read makes that namespace when the cluster has none: no
 * `jr2 cluster init` ran there, and the first converge of `jr2 up` makes the read before it applies the operator
 * (ADR-0085). It is a create that takes "exists" for done, with no label (the namespace is the cluster's, not an
 * Instance's), and no read of a ServiceAccount: the apply of the pods is made again while the new namespace has no
 * ServiceAccount `default`. A node whose pod did not answer has `kvm: "unknown"`, with the cause: never `no`.
 */
export async function readNodes(
  kube: Pick<KubeAdmin, "apply" | "create" | "getJson" | "listJson" | "deleteObject">,
  opts: { nodes: readonly string[]; image: string; context?: string; pollMs?: number; now?: () => number },
): Promise<Map<string, NodeRead>> {
  if (opts.nodes.length > 0) {
    await kube.create({
      manifest: JSON.stringify({ apiVersion: "v1", kind: "Namespace", metadata: { name: OPERATOR_NAMESPACE } }),
      ...ctxOf(opts.context),
    });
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
    const t = e?.pod?.status?.containerStatuses?.[0]?.state?.terminated;
    const why =
      e?.stuck ??
      `the pod ended with no result (${t?.reason ?? e?.pod?.status?.phase ?? "unknown"}): ${(t?.message ?? "").trim().slice(-300)}`;
    reads.set(node, { kvm: "unknown", kvmWhy: `jr2's read of the node failed: ${why}`, vsockOk: false, vsockWhy: why });
  }
  return reads;
}

/** How many times a write of jr2's record is tried, when another command changes it between the read and the write.
 * Commands that run at once on one cluster (the converges of some Instances) write it at the same moment, and one write
 * is taken in each round, so a try waits a random time first: with no wait they stay in step, and the last one of six
 * is refused. More tries than this is a loop that a refusal stops. */
const RECORD_WRITE_ROUNDS = 8;
/** The longest wait before the second try, in ms; before each later try it is longer by this much again. */
const RECORD_WRITE_WAIT_MS = 200;

/**
 * Write the entries of `entries` in jr2's record, and keep each other entry as the record has it at the write (M-10).
 * The write names the `resourceVersion` that it read (a create when the record is absent), so another command's write
 * between the read and the write is never lost: the write reads the record again and puts its entries on that one.
 */
async function writeRecord(
  kube: Pick<KubeAdmin, "listJson" | "create" | "replace">,
  entries: Readonly<Record<string, NodeFacts>>,
  ctx: Ctx,
): Promise<void> {
  for (let round = 0; round < RECORD_WRITE_ROUNDS; round++) {
    if (round > 0) await sleep(Math.random() * RECORD_WRITE_WAIT_MS * round);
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
      `${RECORD_WRITE_ROUNDS} times between jr2's read of it and its write, so jr2 did not write it. Another command ` +
      "writes it at the same time: run this command again when that one has ended (ADR-0085).",
  );
}

/**
 * Read each node with the node read's pod in `jr2-system`, and write the facts of each node in jr2's record, with the
 * time of the read; the entries of the nodes that are not in the list stay. A node whose read did not answer is a
 * refusal, and the record is not written: jr2 never takes a node that it cannot read for a node with no KVM
 * (ADR-0085). The read changes no node, so `jr2 cluster init` makes it also when it has nothing to install.
 */
export async function recordNodes(
  kube: Pick<KubeAdmin, "apply" | "create" | "replace" | "getJson" | "listJson" | "deleteObject">,
  plan: Pick<KataPlan, "record">,
  opts: { nodes: readonly NodeObject[]; image: string; context?: string; pollMs?: number; now?: () => number },
): Promise<Map<string, NodeRead>> {
  const ctx = ctxOf(opts.context);
  const names = opts.nodes.map((n) => n.metadata.name);
  const reads = await readNodes(kube, { ...opts, nodes: names });
  const unknown = names.filter((n) => reads.get(n)?.kvm === "unknown");
  if (unknown.length > 0) {
    throw new Error(
      [
        `kata: jr2 cannot read whether ${unknown.length === 1 ? "a Sandbox node has" : `${unknown.length} Sandbox nodes have`} ` +
          "KVM, and it never takes a node that it cannot read for a node with no KVM (ADR-0085):",
        ...unknown.map((n) => `  ${n}: ${reads.get(n)?.kvmWhy ?? "no read"}`),
        `The read is a short pod in ${OPERATOR_NAMESPACE} on the node's network, with the node's /dev read-only. A ` +
          `policy of the cluster that refuses such a pod in ${OPERATOR_NAMESPACE} stops it. Then run the command again.`,
      ].join("\n"),
    );
  }
  const at = new Date((opts.now ?? Date.now)()).toISOString();
  const record = byNode();
  for (const n of opts.nodes) {
    const read = reads.get(n.metadata.name)!;
    // The result of an earlier vsock-isolation trial stays until a fresh trial overwrites it, so a converge with
    // `sandbox.vsock: "warn"` does not erase what `jr2 cluster init` proved for `operator.manage: false`. It is carried
    // only from the node's own entry (its uid and its kernel version: an entry with neither carries nothing), and it
    // keeps the time of its trial, never the time of this read (M-1).
    const prior = factsFor(plan.record, n.metadata.name);
    const merged: NodeRead & { vsockIsolatedAt?: string } =
      read.vsockIsolated === undefined &&
      prior !== undefined &&
      isOwnEntry(prior, n) &&
      prior.vsockIsolated !== undefined
        ? {
            ...read,
            vsockIsolated: prior.vsockIsolated,
            ...(prior.vsockIsolatedWhy !== undefined ? { vsockIsolatedWhy: prior.vsockIsolatedWhy } : {}),
            vsockIsolatedAt: prior.vsockIsolatedAt ?? prior.at,
          }
        : read;
    reads.set(n.metadata.name, merged);
    const facts = factsOf(n, merged, at);
    if (facts !== undefined) record[n.metadata.name] = facts;
  }
  await writeRecord(kube, record, ctx);
  return reads;
}

/**
 * Run the vsock-isolation trial on each Kata node in `jr2-system` (ADR-0085): a non-root host-network listener binds
 * an ephemeral AF_VSOCK port, a non-root unconfined dialer on `kata-jr2` tries `connect(AF_VSOCK, CID=2, port)`, and
 * after the dial a control pod on the node's network asks the listener whether it still listens and what it accepted
 * ({@link vsockIsolationOf}). Each node's trial goes on its own: its dialer starts when its own listener is ready, so a
 * slow node holds back no other node, and the listener outlives the dialer's bound ({@link VSOCK_LISTEN_LIFE_MS}).
 */
export async function trialVsockIsolation(
  kube: Pick<KubeAdmin, "apply" | "create" | "getJson" | "listJson" | "deleteObject" | "logs">,
  opts: {
    nodes: readonly NodeObject[];
    image: string;
    context?: string;
    pollMs?: number;
    now?: () => number;
  },
): Promise<Map<string, VsockIsolationResult>> {
  const results = new Map<string, VsockIsolationResult>();
  if (opts.nodes.length === 0) return results;
  const ctx = ctxOf(opts.context);
  const now = opts.now ?? Date.now;
  await kube.create({
    manifest: JSON.stringify({ apiVersion: "v1", kind: "Namespace", metadata: { name: OPERATOR_NAMESPACE } }),
    ...ctx,
  });
  // A listener lives longer than other short pods, so only one older than twice its deadline was left.
  await deleteLeftPods(
    kube,
    { app: VSOCK_LISTEN_APP, namespace: OPERATOR_NAMESPACE, now: Date.now, leftMs: 2 * VSOCK_LISTEN_DEADLINE_MS },
    ctx,
  );

  const suffix = randomBytes(4).toString("hex");
  const listenNames = new Map(
    opts.nodes.map((n) => [n.metadata.name, `${VSOCK_LISTEN_APP}-${nodeKey(n.metadata.name)}-${suffix}`] as const),
  );
  const tokens = new Map(opts.nodes.map((n) => [n.metadata.name, randomBytes(16).toString("hex")] as const));
  const manifest = JSON.stringify({
    apiVersion: "v1",
    kind: "List",
    items: opts.nodes.map((n) =>
      vsockListenPod({
        name: listenNames.get(n.metadata.name)!,
        node: n.metadata.name,
        image: opts.image,
        token: tokens.get(n.metadata.name)!,
      }),
    ),
  });
  const applyEnd = now() + NAMESPACE_SA_WAIT_MS;
  for (;;) {
    try {
      await kube.apply({ manifest, ...ctx });
      break;
    } catch (err) {
      if (!NO_SERVICE_ACCOUNT.test(err instanceof Error ? err.message : String(err)) || now() >= applyEnd) throw err;
      await sleep(opts.pollMs ?? POLL_MS);
    }
  }

  /** Wait for the listener of one node: its ports, or the result of a listener that cannot serve. */
  const listenerOf = async (node: string): Promise<{ port: number; control: number } | VsockIsolationResult> => {
    const name = listenNames.get(node)!;
    const started = now();
    for (;;) {
      const pod = await kube.getJson<ShortPod>({ kind: "pod", name, namespace: OPERATOR_NAMESPACE, ...ctx });
      const phase = pod?.status?.phase;
      if (phase === "Succeeded" || phase === "Failed") {
        const t = pod?.status?.containerStatuses?.[0]?.state?.terminated;
        const parsed =
          vsockListenOf(t?.message) ??
          vsockListenOf(await kube.logs({ pod: name, namespace: OPERATOR_NAMESPACE, ...ctx }).catch(() => ""));
        if (parsed?.noVsock) return { isolated: true, why: parsed.why ?? "node kernel has no AF_VSOCK" };
        return {
          why:
            parsed?.error ??
            `the vsock listener pod ended before listening (${t?.reason ?? phase}): ${(t?.message ?? "").trim().slice(-300)}`,
        };
      }
      if (phase === "Running") {
        const parsed = vsockListenOf(
          await kube.logs({ pod: name, namespace: OPERATOR_NAMESPACE, ...ctx }).catch(() => ""),
        );
        if (parsed?.port && parsed.port > 0) {
          if (!parsed.control || parsed.control <= 0) {
            return { why: "the vsock listener reported no port of its control, so no refusal can be proven" };
          }
          return { port: parsed.port, control: parsed.control };
        }
        if (parsed?.noVsock) return { isolated: true, why: parsed.why ?? "node kernel has no AF_VSOCK" };
        if (parsed?.error) return { why: parsed.error };
      }
      const waited = now() - started;
      const waiting = pod?.status?.containerStatuses?.[0]?.state?.waiting;
      if (
        waiting?.reason &&
        /ImagePullBackOff|ErrImagePull|CreateContainerConfigError|InvalidImageName/.test(waiting.reason) &&
        waited >= POD_GRACE_MS
      ) {
        return { why: `the vsock listener pod could not start: ${waiting.reason}: ${waiting.message ?? ""}`.trim() };
      }
      if (waited >= POD_WAIT_MS) {
        return {
          why: `the vsock listener pod did not become ready in ${POD_WAIT_MS / 1000} s (${waiting?.reason ?? phase ?? "no pod"})`,
        };
      }
      await sleep(opts.pollMs ?? POLL_MS);
    }
  };

  /** The whole trial of one node: its listener, its dialer, and the control after the dial. */
  const trialOf = async (n: NodeObject): Promise<VsockIsolationResult> => {
    const node = n.metadata.name;
    const listener = await listenerOf(node);
    if (!("port" in listener)) return listener;
    const token = tokens.get(node)!;
    const one = async (prefix: string, pod: (name: string) => Json) =>
      (
        await runShortPods(kube, {
          nodes: [node],
          prefix,
          namespace: OPERATOR_NAMESPACE,
          pod: (name) => pod(name),
          ...ctx,
          ...pollOpts(opts),
        })
      ).get(node);
    const dialed = await one(VSOCK_DIAL_APP, (name) =>
      vsockDialPod({ name, node, image: opts.image, port: listener.port, token }),
    );
    const nodeKernel = (n.status as { nodeInfo?: { kernelVersion?: string } } | undefined)?.nodeInfo?.kernelVersion;
    const judged = vsockIsolationOf(dialed, nodeKernel);
    // Only a refusal needs the control: a connected dial is its own proof, and each other result is no result.
    if (
      judged.isolated !== undefined ||
      vsockDialOf(dialed?.pod?.status?.containerStatuses?.[0]?.state?.terminated?.message)?.outcome !== "refused"
    ) {
      return judged;
    }
    const controlled = await one(VSOCK_CONTROL_APP, (name) =>
      vsockControlPod({ name, node, image: opts.image, port: listener.control, token }),
    );
    return vsockIsolationOf(dialed, nodeKernel, { ended: controlled, port: listener.port });
  };

  try {
    const judged = await Promise.all(opts.nodes.map(async (n) => [n.metadata.name, await trialOf(n)] as const));
    for (const [node, result] of judged) results.set(node, result);
  } finally {
    for (const name of listenNames.values()) {
      // No wait, as for each short pod: a listener on a node whose kubelet does not answer stays Terminating.
      await kube
        .deleteObject({ kind: "pod", name, namespace: OPERATOR_NAMESPACE, wait: false, ...ctx })
        .catch(() => {});
    }
  }
  return results;
}

/** Merge vsock-isolation trial results into `reads` and persist them in `jr2-system/jr2-kata-nodes`. */
export async function recordVsockIsolation(
  kube: Pick<KubeAdmin, "listJson" | "create" | "replace">,
  plan: Pick<KataPlan, "record">,
  reads: Map<string, NodeRead & { at?: string }>,
  nodes: readonly NodeObject[],
  results: ReadonlyMap<string, VsockIsolationResult>,
  opts: { context?: string; now?: () => number },
): Promise<void> {
  const ctx = ctxOf(opts.context);
  const at = new Date((opts.now ?? Date.now)()).toISOString();
  const record = byNode();
  for (const n of nodes) {
    const name = n.metadata.name;
    const read = reads.get(name);
    const res = results.get(name);
    if (!read) continue;
    // A trial's result has the time of the trial; no result removes the earlier one and its time.
    const updated: NodeRead & { at?: string; vsockIsolatedAt?: string } = res
      ? {
          ...read,
          ...(res.isolated !== undefined ? { vsockIsolated: res.isolated, vsockIsolatedAt: at } : {}),
          vsockIsolatedWhy: res.why,
        }
      : read;
    if (res && res.isolated === undefined) {
      delete updated.vsockIsolated;
      delete updated.vsockIsolatedAt;
    }
    reads.set(name, updated);
    const facts = factsOf(n, updated, at);
    if (facts !== undefined) record[name] = facts;
  }
  await writeRecord(kube, record, ctx);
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
 * resourceVersion). Each install applies the RuntimeClass with a token of its own, after it deleted the dispatcher
 * that it read, so that apply always changes the RuntimeClass: when another install started after this read, the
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

/**
 * Apply the install on `nodes`, and wait for it. The dispatcher Job is the claim of the install: converges of several
 * Instances at once (as the @kind tier runs them) each read it. A dispatcher of another converge that still runs is
 * waited for. A finished one must go, because a finished Job cannot be applied again with a changed node list, so
 * this converge deletes the one that it read, on the condition that it is still that Job (its uid and version). The
 * new dispatcher is created, not applied: when another converge created one first, the create fails, and this
 * converge waits for that one and reads again. After each wait, a node where another converge installed this version
 * is not installed on again, because each install restarts containerd there. `again` names the nodes with
 * kata-deploy's label where this converge installs again, because their containerd lists no handler `kata-jr2`.
 *
 * jr2's RuntimeClass names a version only after an install of that version ended Complete (ADR-0085). So an install
 * that changes the version applies the RuntimeClass with `installing <token>` ({@link KATA_INSTALLING}), and puts
 * the version on it only after its dispatcher ended Complete (`stampVersion`). An install that fails leaves a value
 * that names no version: the next converge asks, and installs again. The dispatcher lists its nodes and the token
 * (`KATA_NODES_ANNOTATION`, `KATA_TOKEN_ANNOTATION`), so a converge that finds a dispatcher of this version that ended
 * Complete does not install on its nodes again, and names the version when that dispatcher's converge stopped first.
 */
export async function installKata(
  kube: Pick<KubeAdmin, "apply" | "create" | "replace" | "getJson" | "listJson" | "deleteIf" | "logs">,
  opts: {
    manifest: KataManifest;
    nodes: readonly string[];
    again?: readonly string[];
    kitRegistry?: string;
    context?: string;
    log: (line: string) => void;
    pollMs?: number;
    now?: () => number;
  },
): Promise<void> {
  const ctx = ctxOf(opts.context);
  const read: ReadOpts = { ...ctx, ...pollOpts(opts) };
  const version = opts.manifest.version;
  const again = new Set(opts.again ?? []);
  const token = randomBytes(6).toString("hex");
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
        // The converge of that install names the version after it, and can have stopped first: this converge names it
        // too, on the token of that install, or on its own token from an earlier round.
        if (!current) {
          await stampVersion(kube, {
            ...read,
            tokens: [was?.metadata.annotations?.[KATA_TOKEN_ANNOTATION], token],
            version,
            log: opts.log,
          });
        }
        opts.log(`kata: another converge installed Kata on ${opts.nodes.join(", ")}`);
        return;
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
    const applied = items
      .filter((o) => o !== dispatcher)
      .map((o) => {
        if (current || o.kind !== "RuntimeClass") return o;
        const meta = o.metadata as { annotations?: Record<string, string> };
        return {
          ...o,
          metadata: { ...meta, annotations: { ...meta.annotations, [KATA_ANNOTATION]: installingWith(token) } },
        };
      });
    opts.log(`kata: installing Kata Containers ${opts.manifest.chart} with jr2's handler on ${nodes.join(", ")}`);
    await kube.apply({ manifest: JSON.stringify({ apiVersion: "v1", kind: "List", items: applied }), ...ctx });
    const meta = dispatcher.metadata as { annotations?: Record<string, string> };
    // The chart's Job goes 600 s after it ends (`ttlSecondsAfterFinished`). jr2's stays: it is the record that this
    // install ended Complete on its nodes, which a later converge reads, and the next install or `jr2 down --all`
    // deletes it.
    const { ttlSecondsAfterFinished: _ttl, ...spec } = (dispatcher.spec ?? {}) as Record<string, unknown>;
    const claim = {
      ...dispatcher,
      metadata: {
        ...meta,
        annotations: { ...meta.annotations, [KATA_NODES_ANNOTATION]: nodes.join(","), [KATA_TOKEN_ANNOTATION]: token },
      },
      spec,
    };
    if ((await kube.create({ manifest: JSON.stringify(claim), ...ctx })) === "exists") {
      opts.log("kata: another converge started an install first; waiting for it, then reading again");
      continue;
    }
    const mine = await awaitJob(kube, KATA_INSTALL_DISPATCHER, { ...read, waitMs: INSTALL_WAIT_MS });
    if (mine.ended === "Complete") {
      if (!current) await stampVersion(kube, { ...read, tokens: [token], version, log: opts.log });
      opts.log("kata: installed");
      return;
    }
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

const pollOpts = (o: { pollMs?: number; now?: () => number }) => ({
  ...(o.pollMs !== undefined ? { pollMs: o.pollMs } : {}),
  ...(o.now ? { now: o.now } : {}),
});

// ---- the trial of jr2's Kata -------------------------------------------------------------------------

/** A Sandbox node that jr2's Kata cannot serve, and why. `cause`: the trial pod did not start, gave no result, or ran
 * on the node's kernel (`trial`, the default); the trial pod ran in a VM whose guest lacks a fact that a Sandbox needs:
 * the seccomp mode 2, or an emptyDir on a block device (`guest`); the node's /dev/shm cannot
 * hold one VM (`shm`); the node has Kata and no KVM (`no-kvm`); the node has the label of a Kata of another owner, and
 * its containerd lists no handler `kata-jr2` (`no-handler`); the node has KVM and no label of jr2's Kata after the
 * install (`not-installed`); the node has KVM, and no Sandbox node has the Kata of another owner (`no-kata`). */
export type KataGap = {
  node: string;
  why: string;
  cause?: "trial" | "guest" | "shm" | "no-kvm" | "no-handler" | "not-installed" | "no-kata";
};

const MIB = 2 ** 20;
const mib = (bytes: number): string =>
  bytes >= 1024 * MIB && bytes % (1024 * MIB) === 0 ? `${bytes / (1024 * MIB)} GiB` : `${Math.round(bytes / MIB)} MiB`;

/** How a node leaves the Sandbox nodes (ADR-0052). A Node class has a selection of its own, so the line names both. */
const KEEP_OUT = "sandbox.nodeSelector (or the nodeSelector of its Node class) or a taint (ADR-0052)";

/** The fix of a node where Kata cannot run. */
function kataFix(kind: boolean): string {
  return kind
    ? "The node is a kind node. Kata needs two settings of a kind node: the host's /dev/shm, where the VM keeps " +
        "its memory, and the cgroupfs driver, so that the node needs no D-Bus. Make the cluster again with jr2's " +
        `kind config file: kind delete cluster --name <name>, then kind create cluster --config <file> (see ` +
        `${KIND_CONFIG_URL}). Then run \`jr2 up\` again.`
    : "The node has KVM, so Sandboxes there must run on a kernel of their own (ADR-0085). The common causes: a " +
        "/dev/shm too small for the VM's memory; a container runtime with the systemd cgroup driver and no D-Bus; a node whose containerd configuration a run " +
        "of its provisioning wrote again, which removes kata-deploy's imports line, on a container runtime that " +
        `lists no runtime handlers in the node's status (jr2 cluster init installs again where the status lists them ` +
        `and not ${KATA_RUNTIME_CLASS}; elsewhere, remove the label with kubectl label node <node> ` +
        `${KATA_NODE_LABEL}-, and jr2 cluster init asks to install there again); or a kernel without the ` +
        "vhost_vsock module. Fix the node, or keep it " +
        `out of the Sandbox nodes with ${KEEP_OUT}. Then run \`jr2 up\` again.`;
}

/** The fix of a node where jr2's Kata runs a VM, and the guest lacks a fact that a Sandbox needs. The node's own
 * settings do not cause it, so the fix is the same on kind: the handler's configuration, or the guest kernel. */
function guestFix(): string {
  return (
    "The VM runs, so the node's KVM and the kind node's settings are not the cause. The guest kernel and the " +
    `configuration of the handler ${KATA_RUNTIME_CLASS} decide these facts. With a Kata of another owner, its owner ` +
    'sets disable_guest_seccomp = false under [runtime] and emptydir_mode = "block-plain" in the drop-in of that ' +
    "handler. With the Kata that jr2 " +
    "installed, a file of the handler on the node changed: remove the label with kubectl label node <node> " +
    `${KATA_NODE_LABEL}-, and jr2 cluster init asks to install there again. Or keep the node out of the Sandbox nodes with ` +
    `${KEEP_OUT}. Then run \`jr2 up\` again.`
  );
}

/** The fix of a node whose /dev/shm cannot hold a VM. */
function shmFix(kind: boolean): string {
  return kind
    ? "The node is a kind node: its /dev/shm is 64 MiB unless jr2's kind config file mounts the host's /dev/shm " +
        `there (see ${KIND_CONFIG_URL}). With that file, the host's /dev/shm holds the memory of each VM that runs ` +
        "at once: see its size with `df -h /dev/shm` on the host (on WSL2 or Docker Desktop, in their VM). Make the " +
        "cluster again with the file, or give the host's /dev/shm more room, or state a smaller Size. Then run " +
        "`jr2 up` again."
    : "/dev/shm on the node is a tmpfs, and its size is an option of its mount (size=). Make it larger on the node, " +
        `state a smaller Size, or keep the node out of the Sandbox nodes with ${KEEP_OUT}. ` +
        "Then run `jr2 up` again.";
}

/** The refusal of the Sandbox nodes that jr2's Kata cannot serve (ADR-0085): one part for each cause, with its
 * nodes and its fix. */
export function kataRefusal(gaps: readonly KataGap[], kindNodes: ReadonlySet<string>): Error {
  const lines: string[] = [];
  const part = (cause: NonNullable<KataGap["cause"]>, head: (n: number) => string, fix: (kind: boolean) => string) => {
    const these = gaps.filter((g) => (g.cause ?? "trial") === cause);
    if (these.length === 0) return;
    if (lines.length > 0) lines.push("");
    lines.push(
      head(these.length),
      ...these.map((g) => `  ${g.node}: ${g.why}`),
      fix(these.some((g) => kindNodes.has(g.node))),
    );
  };
  const nodes = (n: number, one: string, more: string) =>
    n === 1 ? `a Sandbox node ${one}` : `${n} Sandbox nodes ${more}`;
  part(
    "trial",
    (n) => `kata: ${nodes(n, "has", "have")} KVM, and jr2's Kata cannot run a pod there (ADR-0085):`,
    kataFix,
  );
  part(
    "guest",
    (n) =>
      `kata: ${nodes(n, "runs", "run")} jr2's Kata, and its guest lacks what a Sandbox needs (ADR-0085, ADR-0077):`,
    guestFix,
  );
  part(
    "shm",
    (n) =>
      `kata: ${nodes(n, "has", "have")} KVM, and a /dev/shm too small for the memory of one Sandbox's VM: jr2's ` +
      "Kata keeps the memory of each VM in a file there (ADR-0085):",
    shmFix,
  );
  part(
    "no-kvm",
    (n) =>
      `kata: ${nodes(n, "has", "have")} Kata and no KVM, so the RuntimeClass ${KATA_RUNTIME_CLASS} places ` +
      "Sandboxes where they cannot start (ADR-0085):",
    () =>
      "The owner of that Kata removes it from the node, or the node leaves the Sandbox nodes by " +
      `${KEEP_OUT}. Then run \`jr2 up\` again.`,
  );
  part(
    "no-handler",
    (n) =>
      `kata: ${nodes(n, "has", "have")} the label ${KATA_NODE_LABEL} of a Kata that jr2 did not install, and its ` +
      `containerd lists no runtime handler ${KATA_RUNTIME_CLASS} (ADR-0085):`,
    () =>
      "A run of the node's provisioning that writes containerd's configuration again removes kata-deploy's imports " +
      "line. jr2 never changes a Kata of another owner: its owner installs it again on the node (its kata-deploy), " +
      `or the node leaves the Sandbox nodes by ${KEEP_OUT}. Then run \`jr2 up\` again.`,
  );
  part(
    "not-installed",
    (n) =>
      `kata: ${nodes(n, "has", "have")} KVM and no Kata with jr2's handler after the install, and the node's-kernel ` +
      "case is only for a node with no KVM (ADR-0085):",
    () =>
      `kata-deploy puts the label ${KATA_NODE_LABEL} on each node where its install passed. See its Jobs in ` +
      `${KATA_NAMESPACE} (kubectl -n ${KATA_NAMESPACE} get jobs; kata-deploy deletes each one 10 minutes after it ` +
      "ends) and their logs. Fix the cause, then run `jr2 cluster init` again: it asks, and installs Kata on the node " +
      "again. Or " +
      `keep the node out of the Sandbox nodes with ${KEEP_OUT}.`,
  );
  part(
    "no-kata",
    (n) =>
      `kata: ${nodes(n, "has", "have")} KVM and no Kata, and no Sandbox node has the Kata that jr2 did not install; ` +
      "the node's-kernel case is only for a node with no KVM (ADR-0085):",
    () =>
      "jr2 never changes a Kata of another owner. Its owner installs that Kata on the node (its kata-deploy), or the " +
      `node leaves the Sandbox nodes by ${KEEP_OUT}. Then run \`jr2 up\` again.`,
  );
  return new Error(lines.join("\n"));
}

/** The result of one trial pod: a gap, or undefined when it passed. The guest must run on a kernel other than the
 * node's, with the seccomp mode 2, and its emptyDir on a block device (ADR-0085). */
export function kataGapOf(
  node: string,
  ended: { pod?: ShortPod; stuck?: string } | undefined,
  nodeKernel: string | undefined,
): KataGap | undefined {
  if (ended?.stuck)
    return { node, why: `a pod on the RuntimeClass ${KATA_RUNTIME_CLASS} cannot start: ${ended.stuck}` };
  const t = ended?.pod?.status?.containerStatuses?.[0]?.state?.terminated;
  const g = guestReadOf(t?.message);
  const on = `a pod on the RuntimeClass ${KATA_RUNTIME_CLASS}`;
  if (!g?.kernel) {
    return {
      node,
      why: `the trial pod on the RuntimeClass ${KATA_RUNTIME_CLASS} ended with no result (${t?.reason ?? ended?.pod?.status?.phase ?? "unknown"}): ${(t?.message ?? "").trim().slice(-300)}`,
    };
  }
  // The kernel is the one fact of the trial that tells a VM from the node's runtime: the node's runtime passes each
  // other check. So a node that reports no kernel version is a gap, never a pass (ADR-0085).
  if (!nodeKernel) {
    return { node, why: "the node reports no kernel version, so the trial cannot tell that the pod runs in a VM" };
  }
  if (g.kernel === nodeKernel) {
    return { node, why: `${on} runs on the node's kernel ${g.kernel}, not in a VM` };
  }
  if (g.seccomp !== "2") {
    return {
      node,
      cause: "guest",
      why:
        `${on} has the seccomp mode ${g.seccomp || "unknown"}, not 2: the ` +
        "handler does not apply the pod's seccomp profile in the guest (disable_guest_seccomp = false under " +
        "[runtime] of its configuration)",
    };
  }
  if (g.emptyDirFs === undefined || g.emptyDirFs === "virtiofs" || !(g.emptyDirSource ?? "").startsWith("/dev/")) {
    return {
      node,
      cause: "guest",
      why:
        `an emptyDir of ${on} is ${g.emptyDirFs ?? "not mounted"} from ${g.emptyDirSource ?? "nothing"}, not a block ` +
        'device of the guest: the handler does not set emptydir_mode = "block-plain" (ADR-0085)',
    };
  }
  return undefined;
}

/** Run the trial pod on each node, in `namespace`, and return each node that fails it. */
export async function trialKata(
  kube: Pick<KubeAdmin, "apply" | "getJson" | "listJson" | "deleteObject">,
  opts: {
    nodes: readonly NodeObject[];
    image: string;
    /** The namespace of the trial pods: the Instance's in `jr2 up`, `jr2-system` in `jr2 cluster init`. */
    namespace: string;
    context?: string;
    pollMs?: number;
    now?: () => number;
  },
): Promise<{ gaps: KataGap[]; kernels: Map<string, string> }> {
  const ended = await runShortPods(kube, {
    ...opts,
    nodes: opts.nodes.map((n) => n.metadata.name),
    prefix: KATA_TRIAL_APP,
    pod: (name, node) => kataTrialPod({ name, node, image: opts.image, namespace: opts.namespace }),
  });
  const gaps: KataGap[] = [];
  const kernels = new Map<string, string>();
  for (const node of opts.nodes) {
    const name = node.metadata.name;
    const e = ended.get(name);
    const gap = kataGapOf(
      name,
      e,
      (node.status as { nodeInfo?: { kernelVersion?: string } } | undefined)?.nodeInfo?.kernelVersion,
    );
    if (gap) gaps.push(gap);
    const k = guestReadOf(e?.pod?.status?.containerStatuses?.[0]?.state?.terminated?.message)?.kernel;
    if (k) kernels.set(name, k);
  }
  return { gaps, kernels };
}

// ---- the converge's step -----------------------------------------------------------------------------

/** The Isolation case of the Instance, as this converge found it. */
export type IsolationCase =
  | {
      case: "kata";
      runtimeClass: string;
      nodes: string[];
      left: Array<{ node: string; why: string }>;
    }
  | {
      case: "node";
      nodes: Array<{ node: string; why: string }>;
      /** The nodes with jr2's Kata that are not Sandbox nodes now (cordoned, or a taint), and why: the Kata case comes
       * back at the next converge after one of them is a Sandbox node again. */
      outside?: Array<{ node: string; why: string }>;
    };

const isKind = (n: NodeObject): boolean =>
  ((n.spec as { providerID?: string } | undefined)?.providerID ?? "").startsWith("kind://");

/**
 * The vsock lines of the Kata case: for each Sandbox node with Kata, the listeners that the read saw in the node's
 * network namespace, and that those in each other network namespace of the node's kernel are unknown. The kernel lists
 * only the sockets of the reader's network namespace, and a guest reaches a listener in any of them, so no line says
 * that a node has no listener.
 */
export function vsockLines(
  nodes: readonly NodeObject[],
  reads: ReadonlyMap<string, NodeRead & { at?: string }>,
): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    const name = n.metadata.name;
    const r = reads.get(name);
    const listed = (r?.vsock ?? []).map((l) => `${l.port}${l.cid === 0xffffffff ? "" : ` (cid ${l.cid})`}`);
    // The facts of jr2's record carry the time of their read (`jr2 up` with operator.manage: false).
    const where = `vsock: ${name}${r?.at !== undefined ? ` (read at ${r.at})` : ""}:`;
    const seen = listed.length > 0 ? `port ${listed.join(", ")}` : "none";
    if (r === undefined) {
      out.push(`${where} not read — jr2's record has no entry of the node; \`jr2 cluster init\` reads it`);
    } else if (r.vsockIsolated === true) {
      out.push(
        `${where} isolated — a guest on ${KATA_RUNTIME_CLASS} cannot reach a host AF_VSOCK listener` +
          `${r.vsockIsolatedWhy ? ` (${r.vsockIsolatedWhy})` : ""} (ADR-0085)`,
      );
    } else if (!r.vsockOk) {
      out.push(`${where} unknown — jr2 cannot read the node's vsock listeners (${r?.vsockWhy ?? "no read"})`);
    } else if (isKind(n)) {
      out.push(
        `${where} unknown — a kind node is a container on the host's kernel. In the node's network namespace: ` +
          `${seen}. The listeners of the host and of each other container and pod are unknown. A Sandbox there can ` +
          "connect to each vsock listener of the host's kernel, and the Fence does not see vsock (ADR-0085)",
      );
    } else {
      out.push(
        `${where} in the node's network namespace: ${seen}. The listeners in the network namespace of each pod and ` +
          "container on the node are unknown. A Sandbox on this node can connect to each vsock listener of the " +
          "node's kernel, and the Fence does not see vsock (ADR-0085)",
      );
    }
  }
  return out;
}

/** The setting of Linux 7.0 that isolates vsock for each network namespace, as a refusal names it. jr2 writes no kernel
 * setting on a node. The value can be written once for each boot, so a value set by hand goes at the next restart, and
 * jr2's record keeps the proof of the trial until the node's uid or kernel changes (ADR-0085). */
const CHILD_NS_MODE_PERSISTENT =
  "net.vsock.child_ns_mode = local, set at each boot: a file in /etc/sysctl.d, or a systemd that ships it; " +
  "a value set by hand goes at the next restart";

/** Whether a node already satisfies `sandbox.vsock: "no-listeners"` from its root-netns scan alone (non-kind,
 * read succeeded, zero listeners), without needing the vsock-isolation trial. */
const passesNoListenersScan = (n: NodeObject, r: NodeRead | undefined): boolean =>
  !isKind(n) && r?.vsockOk === true && (r.vsock?.length ?? 0) === 0;

/** Whether a node meets what `sandbox.vsock: <policy>` asks, as jr2 proves it on a node that is not of kind
 * (ADR-0085): `isolated`, the vsock-isolation trial; `no-listeners`, the trial or a read with no listener on a node
 * that is not of kind; `warn`, nothing more. */
const provesVsock = (policy: SandboxVsock, n: NodeObject, r: NodeRead | undefined): boolean =>
  r?.vsockIsolated === true || policy === "warn" || (policy === "no-listeners" && passesNoListenersScan(n, r));

/**
 * Enforce `sandbox.vsock` across the Kata Sandbox nodes (ADR-0085). Returns an Error when any node fails the policy,
 * or undefined when all pass (or when `policy === "warn"`). jr2 does not hold `sandbox.vsock` on a kind node: kind is
 * a cluster for development, and a kind node is a container on the host's kernel, so no value can be proven or held
 * there. {@link vsockKindLine} says so.
 */
export function vsockRefusal(
  policy: SandboxVsock,
  nodes: readonly NodeObject[],
  reads: ReadonlyMap<string, NodeRead & { at?: string }>,
  opts: { fromRecord?: boolean } = {},
): Error | undefined {
  if (policy === "warn" || nodes.length === 0) return undefined;
  const failed: string[] = [];
  for (const n of nodes) {
    const name = n.metadata.name;
    const r = reads.get(name);
    if (isKind(n) || r?.vsockIsolated === true) continue;
    if (policy === "isolated") {
      if (r?.vsockIsolated === false) {
        failed.push(
          `  ${name}: a guest on ${KATA_RUNTIME_CLASS} reached the host vsock listener (${r.vsockIsolatedWhy ?? "not isolated"})`,
        );
      } else if (opts.fromRecord) {
        failed.push(
          `  ${name}: vsock isolation is not proven in jr2's record ${OPERATOR_NAMESPACE}/${KATA_RECORD}` +
            `${r?.vsockIsolatedWhy ? ` (${r.vsockIsolatedWhy})` : " — run `jr2 cluster init` to record it"}`,
        );
      } else {
        failed.push(
          `  ${name}: vsock isolation could not be proven (${r?.vsockIsolatedWhy ?? "trial did not answer"})`,
        );
      }
      continue;
    }
    // policy === "no-listeners"
    if (passesNoListenersScan(n, r)) continue;
    if (r === undefined) {
      failed.push(`  ${name}: not read — jr2's record has no entry of the node; \`jr2 cluster init\` reads it`);
    } else if (!r.vsockOk) {
      failed.push(`  ${name}: vsock listeners unknown (${r.vsockWhy ?? "read failed"})`);
    } else {
      const listed = (r.vsock ?? []).map((l) => `${l.port}${l.cid === 0xffffffff ? "" : ` (cid ${l.cid})`}`);
      failed.push(`  ${name}: open vsock listener(s) in the node's network namespace: port ${listed.join(", ")}`);
    }
  }
  if (failed.length === 0) return undefined;
  const head =
    policy === "isolated"
      ? `vsock: sandbox.vsock is "isolated", and ${failed.length === 1 ? "a Sandbox node is" : `${failed.length} Sandbox nodes are`} not proven to isolate host AF_VSOCK from a ${KATA_RUNTIME_CLASS} guest (ADR-0085):`
      : `vsock: sandbox.vsock is "no-listeners", and ${failed.length === 1 ? "a Sandbox node does" : `${failed.length} Sandbox nodes do`} not meet it (ADR-0085):`;
  const fix =
    policy === "isolated"
      ? [
          'To satisfy "isolated", run kata-jr2 on a runtime whose guest cannot reach host AF_VSOCK listeners ' +
            `(Cloud Hypervisor, Firecracker, or Linux 7.0+ with ${CHILD_NS_MODE_PERSISTENT})` +
            (opts.fromRecord ? " and run `jr2 cluster init` to record it." : "."),
          'Or set `sandbox: { vsock: "no-listeners" }` in jr2.config.ts on a dedicated Linux cluster with no host ' +
            'vsock listeners, or `sandbox: { vsock: "warn" }` on a node whose host has vsock listeners, such as ' +
            "WSL2 (without Docker access, guest seccomp blocks socket(AF_VSOCK), though on x86-64 a 32-bit " +
            "socketcall bypasses it; with Docker access, a privileged or unconfined container bypasses guest " +
            "seccomp completely).",
        ]
      : [
          "Stop the host vsock listeners on those nodes, or use a vsock-isolated runtime (Cloud Hypervisor, " +
            `Firecracker, or Linux 7.0+ with ${CHILD_NS_MODE_PERSISTENT}), or set \`sandbox: { vsock: "warn" }\` ` +
            "in jr2.config.ts (required on WSL2, whose host always has vsock listeners).",
        ];
  return new Error([head, ...failed, ...fix].join("\n"));
}

/** Whether jr2 admits a node for `sandbox.vsock: <policy>` (ADR-0085): a kind node for each value, because jr2 does not
 * hold `sandbox.vsock` on kind, and each other node when it meets what the value asks ({@link provesVsock}). The same
 * rule as {@link vsockRefusal}. */
const admitsVsock = (policy: SandboxVsock, n: NodeObject, r: NodeRead | undefined): boolean =>
  isKind(n) || provesVsock(policy, n, r);

/**
 * The warning of `jr2 up` when jr2 does not hold the Instance's `sandbox.vsock` on a Sandbox node of the Kata case
 * because it is a kind node (ADR-0085): the value is not `warn`, and the node does not meet what the value asks. A
 * kind node that passed the vsock-isolation trial gets no line. Undefined when there is no such node.
 */
export function vsockKindLine(
  policy: SandboxVsock,
  nodes: readonly NodeObject[],
  reads: ReadonlyMap<string, NodeRead>,
): string | undefined {
  if (policy === "warn") return undefined;
  const lax = nodes.filter((n) => isKind(n) && !provesVsock(policy, n, reads.get(n.metadata.name)));
  if (lax.length === 0) return undefined;
  const names = lax.map((n) => n.metadata.name).join(", ");
  return (
    `warning: vsock: sandbox.vsock is "${policy}", and jr2 does not hold it on the kind ` +
    `node${lax.length === 1 ? "" : "s"} ${names}: kind is a cluster for development, and a kind node is a container ` +
    "on the host's kernel, so a Sandbox there can connect to each vsock listener of the host's kernel. On each other " +
    "cluster, jr2 up refuses a Sandbox node that does not meet the value (ADR-0085)"
  );
}

/** jr2's labels of one node (ADR-0085): for each value of `sandbox.vsock`, `true` when the node passed jr2's trial of
 * the runtime (`tried`) and jr2 admits it for that value ({@link admitsVsock}: a kind node for each value, another node
 * when it meets what the value asks), and null (taken off) when not. */
export function vsockNodeLabelsOf(
  n: NodeObject,
  r: NodeRead | undefined,
  tried: boolean,
): Record<string, "true" | null> {
  return Object.fromEntries(
    SANDBOX_VSOCK_VALUES.map((v) => [vsockNodeLabel(v), tried && admitsVsock(v, n, r) ? "true" : null]),
  );
}

/**
 * Put jr2's labels on each node of `tried` (it passed jr2's trial of the runtime in this command) for each value of
 * `sandbox.vsock` that jr2 admits it for, and take each other one off; take each of them off each node of
 * `untried` (ADR-0085). A node whose labels are already right is not written. A label that jr2 cannot write is a
 * refusal that names the node and the right: a Sandbox then could land on a node that no longer meets its Instance's
 * value. Each change is a line.
 */
export async function labelVsockNodes(
  kube: Pick<KubeAdmin, "label">,
  opts: {
    tried: readonly NodeObject[];
    untried: readonly NodeObject[];
    reads: ReadonlyMap<string, NodeRead>;
    context?: string;
    log: (line: string) => void;
  },
): Promise<void> {
  const ctx = ctxOf(opts.context);
  const each = [
    ...opts.tried.map((n) => [n, vsockNodeLabelsOf(n, opts.reads.get(n.metadata.name), true)] as const),
    ...opts.untried.map((n) => [n, vsockNodeLabelsOf(n, undefined, false)] as const),
  ];
  for (const [n, want] of each) {
    const have = n.metadata.labels ?? {};
    const change = Object.fromEntries(
      Object.entries(want).filter(([k, v]) => (v === null ? Object.hasOwn(have, k) : have[k] !== v)),
    );
    if (Object.keys(change).length === 0) continue;
    try {
      await kube.label({ kind: "node", name: n.metadata.name, labels: change, ...ctx });
    } catch (err) {
      throw new Error(
        `kata: jr2 cannot label the node ${n.metadata.name} (${firstLine(err)}). jr2 puts the label ` +
          `${VSOCK_NODE_LABEL_PREFIX}<value> of sandbox.vsock on each node of its Kata that passed its trials, and a ` +
          "Sandbox is placed only on a node with the label of its Instance's value (ADR-0085). The user of this " +
          "command needs `patch` on nodes; then run the command again.",
      );
    }
    const put = Object.keys(change).filter((k) => change[k] !== null);
    const off = Object.keys(change).filter((k) => change[k] === null);
    opts.log(
      `kata: ${n.metadata.name}: ` +
        [
          ...(put.length > 0 ? [`labeled ${put.join(", ")}`] : []),
          ...(off.length > 0 ? [`took off ${off.join(", ")}`] : []),
        ].join("; ") +
        " (the sandbox.vsock values that jr2 admits the node for after its trials, ADR-0085)",
    );
  }
}

/**
 * The labels of `jr2 cluster init` when it has nothing to install (ADR-0085): the trial of jr2's runtime on each node
 * of jr2's Kata, in `jr2-system`, then jr2's labels from `reads` (its node read and its vsock-isolation trial) on each
 * node that passed, and off each other node of `nodes`. A node that fails the trial is a refusal, after its labels are
 * taken off.
 */
export async function trialAndLabelKataNodes(
  kube: Pick<KubeAdmin, "apply" | "getJson" | "listJson" | "deleteObject" | "label">,
  opts: {
    nodes: readonly NodeObject[];
    kataNodes: readonly NodeObject[];
    reads: ReadonlyMap<string, NodeRead>;
    image: string;
    context?: string;
    pollMs?: number;
    now?: () => number;
    log: (line: string) => void;
  },
): Promise<void> {
  const { gaps } = await trialKata(kube, { ...opts, nodes: opts.kataNodes, namespace: OPERATOR_NAMESPACE });
  const failed = new Set(gaps.map((g) => g.node));
  await labelVsockNodes(kube, {
    tried: opts.kataNodes.filter((n) => !failed.has(n.metadata.name)),
    untried: opts.nodes.filter((n) => failed.has(n.metadata.name) || !opts.kataNodes.includes(n)),
    reads: opts.reads,
    ...(opts.context !== undefined ? { context: opts.context } : {}),
    log: opts.log,
  });
  if (gaps.length > 0) throw kataRefusal(gaps, new Set(opts.nodes.filter(isKind).map((n) => n.metadata.name)));
}

/** The line of the case, and of each node that it leaves out. */
export function caseLines(found: IsolationCase): string[] {
  if (found.case === "kata") {
    return [
      `isolation: a kernel of its own — each Sandbox runs on jr2's RuntimeClass ${found.runtimeClass}, on the ` +
        `Sandbox node${found.nodes.length === 1 ? "" : "s"} ${found.nodes.join(", ")}`,
      ...found.left.map((l) => `  left out: ${l.node} (${l.why})`),
    ];
  }
  const outside = found.outside ?? [];
  return [
    "warning: isolation: the node's kernel — no Sandbox node has Kata with jr2's handler, so each Sandbox is a pod " +
      "of regular containers that shares the kernel of its node, with no kernel boundary; the Fence still holds. " +
      "`jr2 cluster init` gives each Sandbox a kernel of its own on a node with KVM (ADR-0085):",
    ...found.nodes.map((l) => `  ${l.node}: ${l.why}`),
    ...outside.map((l) => `  ${l.node}: has jr2's Kata, and is not a Sandbox node now: ${l.why}`),
    ...(outside.length > 0
      ? [
          `  The Kata case comes back at the next \`jr2 up\` after ${outside.length === 1 ? "this node is" : "one of these nodes is"} ` +
            "a Sandbox node again.",
        ]
      : []),
  ];
}

/** Why a Sandbox node that jr2's record has no entry of is left out: it is not read, never a node with no KVM. */
const NOT_READ = `not read: jr2's record ${OPERATOR_NAMESPACE}/${KATA_RECORD} has no entry of the node; \`jr2 cluster init\` reads it`;

/** Why a node of jr2's Kata with no label of the Instance's `sandbox.vsock` is left out, with `operator.manage: false`. */
const unlabeledWhy = (label: string): string =>
  `no label ${label}: \`jr2 cluster init\` puts it on a node that passed jr2's trials and meets this sandbox.vsock, ` +
  "or is a kind node";

/** The refusal of `jr2 up` with `operator.manage: false` when no node of jr2's Kata has the label of the Instance's
 * `sandbox.vsock` (ADR-0085): no Sandbox could be placed, and jr2 never falls to the node's-kernel case for it. */
function unlabeledRefusal(label: string, nodes: readonly NodeObject[]): Error {
  return new Error(
    [
      `kata: no Sandbox node of jr2's Kata has the label ${label} (${nodes.map((n) => n.metadata.name).join(", ")}). ` +
        "A Sandbox is placed only on a node with the label of its Instance's sandbox.vsock, which jr2 puts on each " +
        "node that passed its trials and meets that value, or is a kind node. With operator.manage: false, jr2 up " +
        "writes no label: " +
        "`jr2 cluster init` puts them (ADR-0085).",
      "The cluster's admin runs `jr2 cluster init`. Then run `jr2 up` again.",
    ].join("\n"),
  );
}

/** The line of `jr2 up` with `operator.manage: false` that names each Sandbox node that jr2's record has no entry of. */
export function notReadLine(nodes: readonly string[]): string {
  return (
    `kata: not read — jr2's record ${OPERATOR_NAMESPACE}/${KATA_RECORD} has no entry of the Sandbox ` +
    `node${nodes.length === 1 ? "" : "s"} ${nodes.join(", ")}. With operator.manage: false, jr2 up reads the facts of ` +
    "each Sandbox node from the record alone, and makes no pod in jr2-system. jr2 never takes a node that it did not " +
    "read for a node with no KVM: with Kata, the trial pod tries it; with no Kata, it is left out. The cluster's admin " +
    "runs `jr2 cluster init`, which reads each node and records it (ADR-0085)"
  );
}

/**
 * The refusal of `jr2 up` with `operator.manage: false` when jr2's record has no entry of any Sandbox node: no `jr2
 * cluster init` read them, the record is absent, or each node has another uid or kernel version now. jr2 never falls to the node's-kernel
 * case because it read nothing (ADR-0085). Undefined when at least one Sandbox node is read.
 */
export function notReadRefusal(plan: Pick<KataPlan, "read">, nodes: readonly string[]): Error | undefined {
  if (nodes.length === 0 || nodes.some((n) => factsFor(plan.read, n) !== undefined)) return undefined;
  return new Error(
    [
      `kata: jr2 has read no Sandbox node: its record ${OPERATOR_NAMESPACE}/${KATA_RECORD} has no entry of ` +
        `${nodes.join(", ")} (no \`jr2 cluster init\` read ${nodes.length === 1 ? "it" : "them"}, or a node has ` +
        "another uid or another kernel version now). With operator.manage: false, jr2 up reads the facts of each Sandbox node from the record " +
        "alone, and makes no pod in jr2-system. jr2 never takes a node that it did not read for a node with no KVM, so " +
        "it does not find the Isolation case (ADR-0085).",
      "The cluster's admin runs `jr2 cluster init`, which reads each node and records it. Then run `jr2 up` again. " +
        "Nothing of the Instance was applied.",
    ].join("\n"),
  );
}

/**
 * The step of `jr2 up` and of `jr2 cluster init`, after the question and after the operator image is delivered: read
 * each Sandbox node and record the facts of each in jr2's record ({@link recordNodes}), or with `fromRecord` take the
 * facts from the record alone, with no read and no write; refuse a node with KVM whose /dev/shm cannot hold one VM, with
 * `install` install on the ones with KVM and no Kata (and again on a node of jr2's Kata whose containerd lists no
 * handler `kata-jr2`), try jr2's Kata on each node that has it, and find the case. Throws a refusal on an unknown KVM,
 * a failed install, or a node that jr2's Kata cannot serve.
 */
export async function convergeKata(
  kube: Pick<
    KubeAdmin,
    "apply" | "create" | "replace" | "getJson" | "listJson" | "deleteObject" | "deleteIf" | "logs" | "label"
  >,
  plan: KataPlan,
  opts: {
    manifest: KataManifest;
    /** The Sandbox nodes. */
    nodes: readonly NodeObject[];
    /** The other nodes of the cluster, each with the reason that it is not a Sandbox node now. In the node's-kernel
     * case, the warning names each one that has jr2's Kata. */
    others?: ReadonlyArray<{ node: NodeObject; why: string }>;
    image: string;
    /** The namespace of the trial pods: the Instance's in `jr2 up`, which needs no right in `jr2-system` for them;
     * `jr2-system` in `jr2 cluster init`, which has no Instance. The node read is always in `jr2-system`. */
    trialNamespace: string;
    /** For each Sandbox node, by name, the memory of the largest Size that can land on it: with the guest's own
     * memory of jr2's handler, the file of one VM in the node's /dev/shm. A node that is not here, and each node when
     * unset: the size of its /dev/shm is not judged. */
    sandboxMemoryBytes?: ReadonlyMap<string, number>;
    kitRegistry?: string;
    context?: string;
    log: (line: string) => void;
    pollMs?: number;
    now?: () => number;
    /** `jr2 cluster init`: install Kata on each node with KVM that has no Kata of jr2's, after the question of its
     * plan. Unset (`jr2 up`), nothing is installed: such a node is left out of the case, and the line names
     * `jr2 cluster init` (ADR-0085: `jr2 up` changes no node). */
    install?: boolean;
    /** `jr2 up` with `operator.manage: false`: the facts of each Sandbox node come from jr2's record alone
     * (`plan.read`), and the converge makes no node read and writes no record, so it makes no pod and writes no object
     * in `jr2-system`. A Sandbox node with no entry of its own is not read: it is named, with `jr2 cluster init`; it
     * is never taken for a node with no KVM; with Kata it gets the trial, which is its proof, and with no Kata it is
     * left out. With no Sandbox node read, the converge refuses ({@link notReadRefusal}). */
    fromRecord?: boolean;
    /** Host AF_VSOCK reachability policy in the VM case (`sandbox.vsock`, ADR-0085). Default: `"isolated"` when
     * `install` is not set. Ignored for refusal during `jr2 cluster init` (`install: true`), which always runs the
     * vsock-isolation trial and records its result. */
    vsock?: SandboxVsock;
  },
): Promise<IsolationCase> {
  const ctx = ctxOf(opts.context);
  const names = opts.nodes.map((n) => n.metadata.name);
  const kindNodes = new Set(opts.nodes.filter(isKind).map((n) => n.metadata.name));
  let reads: Map<string, NodeRead & { at?: string }>;
  if (opts.fromRecord === true) {
    const refused = notReadRefusal(plan, names);
    if (refused) throw refused;
    reads = new Map(
      names.flatMap((n) => {
        const facts = factsFor(plan.read, n);
        return facts ? [[n, facts] as const] : [];
      }),
    );
    const notRead = names.filter((n) => !reads.has(n));
    if (notRead.length > 0) opts.log(notReadLine(notRead));
  } else {
    reads = await recordNodes(kube, plan, { nodes: opts.nodes, image: opts.image, ...ctx, ...pollOpts(opts) });
  }

  const withKvm = names.filter((n) => reads.get(n)?.kvm === "yes");
  // jr2's Kata keeps the memory of each VM in a file in the node's /dev/shm: the pod's memory limit and the guest's
  // own memory of the handler. A node that cannot hold one VM of the largest Size that can land there is refused before
  // anything is installed. A /dev/shm that the read could not measure is left to the trial pod.
  if (opts.sandboxMemoryBytes !== undefined) {
    const guest = kataGuestOverheadBytes(opts.manifest);
    const small: KataGap[] = withKvm.flatMap((n) => {
      const shm = reads.get(n)?.shmBytes;
      const size = opts.sandboxMemoryBytes!.get(n);
      return shm !== undefined && size !== undefined && shm < size + guest
        ? [
            {
              node: n,
              cause: "shm" as const,
              why:
                `/dev/shm holds ${mib(shm)}, and the VM of a Sandbox of the largest Size that can run there needs ` +
                `${mib(size + guest)} (${mib(size)} and ${mib(guest)} for ` +
                "the guest's own use)",
            },
          ]
        : [];
    });
    if (small.length > 0) throw kataRefusal(small, kindNodes);
  }
  if (
    plan.stamp !== undefined &&
    (await stampVersion(kube, {
      ...ctx,
      ...pollOpts(opts),
      tokens: [plan.stamp],
      version: opts.manifest.version,
      log: opts.log,
    }))
  ) {
    opts.log(
      `kata: the install of ${opts.manifest.version} ended Complete on each node of jr2's Kata, and its converge ` +
        `stopped before it named the version on jr2's RuntimeClass ${KATA_RUNTIME_CLASS}; this converge named it`,
    );
  }
  const upgrade = plan.owner === "jr2" && !plan.current;
  const again = plan.owner === "jr2" && !upgrade ? plan.noHandler.filter((n) => withKvm.includes(n)) : [];
  const targets =
    plan.owner === "foreign" || opts.install !== true
      ? []
      : withKvm.filter((n) => upgrade || !plan.kataNodes.includes(n) || again.includes(n));
  if (opts.install !== true && upgrade && plan.kataNodes.length > 0) {
    opts.log(
      `kata: jr2's Kata on the cluster is not ${opts.manifest.version}, the version of this CLI; it is used as it is, ` +
        "and `jr2 cluster init` updates it (ADR-0085)",
    );
  }
  if (plan.owner !== "foreign") {
    if (targets.length > 0) {
      // A node that this converge did not ask for (the record named it, and it has KVM now) is not installed on
      // without the question.
      const asked = new Set(plan.asks ? [...plan.unread, ...(upgrade ? plan.kataNodes : again)] : []);
      const unasked = targets.filter((n) => !asked.has(n));
      if (unasked.length > 0) {
        throw new Error(
          `kata: the Sandbox node${unasked.length === 1 ? "" : "s"} ${unasked.join(", ")} ha${unasked.length === 1 ? "s" : "ve"} ` +
            "KVM now, and no Kata. jr2 asks before it installs Kata on a node: run `jr2 cluster init` again, and it asks.",
        );
      }
      await installKata(kube, {
        manifest: opts.manifest,
        nodes: targets,
        ...(again.length > 0 ? { again } : {}),
        ...(opts.kitRegistry ? { kitRegistry: opts.kitRegistry } : {}),
        ...ctx,
        log: opts.log,
        ...pollOpts(opts),
      });
    }
  }
  // The nodes with Kata now: kata-deploy labels each node where it installed. Read again after an install.
  const fresh = new Map(
    (await kube.listJson<NodeObject>({ kind: "node", ...ctx })).map((n) => [n.metadata.name, n] as const),
  );
  const current = opts.nodes.map((n) => fresh.get(n.metadata.name) ?? n);
  let kataNodes = current.filter((n) => n.metadata.labels?.[KATA_NODE_LABEL] === "true");
  const vsockPolicy: SandboxVsock = opts.vsock ?? SANDBOX_VSOCK_DEFAULT;
  // jr2's labels follow its trials (ADR-0085): a converge that labels takes them off each Sandbox node that has no Kata
  // now, and off each node that fails a trial, before its refusal. `jr2 up` with operator.manage: false writes none.
  const labels = opts.fromRecord !== true;
  const unlabel = async (names: readonly string[]): Promise<void> => {
    if (!labels || names.length === 0) return;
    await labelVsockNodes(kube, {
      tried: [],
      untried: current.filter((n) => names.includes(n.metadata.name)),
      reads,
      ...ctx,
      log: opts.log,
    });
  };
  const left = opts.nodes
    .filter((n) => !kataNodes.some((k) => k.metadata.name === n.metadata.name))
    .map((n) => {
      const r = reads.get(n.metadata.name);
      return {
        node: n.metadata.name,
        why:
          r === undefined
            ? NOT_READ
            : r.kvm === "no"
              ? (r.kvmWhy ?? "no KVM")
              : opts.install === true
                ? "no Kata on the node"
                : "KVM and no Kata with jr2's handler: `jr2 cluster init` installs it",
      };
    });
  // The node's-kernel case is only for a Sandbox node with no KVM (ADR-0085). A node with KVM and no Kata after the
  // install is a refusal: jr2 installed on it, or it had jr2's Kata when this converge read it. With a Kata of another
  // owner, which jr2 never installs, such a node is left out while another Sandbox node has that Kata, and is a
  // refusal when none has it.
  const kvmNoKata = withKvm.filter((n) => !kataNodes.some((k) => k.metadata.name === n));
  // `jr2 up` installs nothing, so it refuses no node for its lack of Kata: the lower case runs, and its line names
  // `jr2 cluster init` (ADR-0085). A refusal here is only for the nodes that `jr2 cluster init` installed on.
  await unlabel(current.filter((n) => !kataNodes.includes(n)).map((n) => n.metadata.name));
  if (opts.install === true && plan.owner !== "foreign" && kvmNoKata.length > 0) {
    throw kataRefusal(
      kvmNoKata.map((n) => ({
        node: n,
        cause: "not-installed" as const,
        why: targets.includes(n)
          ? `the install of this converge ended, and the node has no label ${KATA_NODE_LABEL}`
          : `the node had the label ${KATA_NODE_LABEL} when this converge read it, and has none now`,
      })),
      kindNodes,
    );
  }
  if (opts.install === true && plan.owner === "foreign" && kataNodes.length === 0 && kvmNoKata.length > 0) {
    throw kataRefusal(
      kvmNoKata.map((n) => ({
        node: n,
        cause: "no-kata" as const,
        why: `the node has no label ${KATA_NODE_LABEL} of the Kata that jr2 did not install`,
      })),
      kindNodes,
    );
  }
  if (kataNodes.length === 0) {
    // A node of jr2's Kata (kata-deploy's label, and a RuntimeClass kata-jr2 in the cluster) that is cordoned or
    // tainted now: the case follows the Sandbox nodes, so the warning names it and why.
    const outside =
      plan.owner === "none"
        ? []
        : (opts.others ?? [])
            .filter((o) => o.node.metadata.labels?.[KATA_NODE_LABEL] === "true")
            .map((o) => ({ node: o.node.metadata.name, why: o.why }));
    const found: IsolationCase = { case: "node", nodes: left, ...(outside.length > 0 ? { outside } : {}) };
    for (const line of caseLines(found)) opts.log(line);
    return found;
  }
  // With operator.manage: false, jr2's labels are those of `jr2 cluster init` (ADR-0085): a node of jr2's Kata with no
  // label of the Instance's sandbox.vsock gets no Sandbox, so it is left out and named; with no such node left, the
  // converge refuses, and never falls to the node's-kernel case.
  if (opts.fromRecord === true) {
    const label = vsockNodeLabel(vsockPolicy);
    const unlabeled = kataNodes.filter((n) => n.metadata.labels?.[label] !== "true");
    if (unlabeled.length === kataNodes.length) throw unlabeledRefusal(label, unlabeled);
    for (const n of unlabeled) left.push({ node: n.metadata.name, why: unlabeledWhy(label) });
    kataNodes = kataNodes.filter((n) => !unlabeled.includes(n));
  }
  // A node with Kata and no KVM (a Kata of another owner there) cannot start a VM: the RuntimeClass would place
  // Sandboxes there.
  const noKvm: KataGap[] = kataNodes
    .filter((n) => reads.get(n.metadata.name)?.kvm === "no")
    .map((n) => ({ node: n.metadata.name, cause: "no-kvm", why: reads.get(n.metadata.name)?.kvmWhy ?? "no KVM" }));
  const { gaps } = await trialKata(kube, {
    nodes: kataNodes.filter((n) => reads.get(n.metadata.name)?.kvm !== "no"),
    image: opts.image,
    namespace: opts.trialNamespace,
    ...ctx,
    ...pollOpts(opts),
  });
  // On a Kata of another owner, a node whose containerd lists no handler kata-jr2 fails the trial for that cause.
  const named = gaps.map((g) =>
    plan.owner === "foreign" && plan.noHandler.includes(g.node)
      ? {
          ...g,
          cause: "no-handler" as const,
          why: `the node's status lists no runtime handler ${KATA_RUNTIME_CLASS}, and ${g.why}`,
        }
      : g,
  );
  if (noKvm.length + named.length > 0) {
    await unlabel([...noKvm, ...named].map((g) => g.node));
    throw kataRefusal([...noKvm, ...named], kindNodes);
  }
  // Run the vsock-isolation trial in `jr2-system` when needed (`jr2 cluster init` always runs it on every Kata node
  // to populate `jr2-kata-nodes`; `jr2 up` with `operator.manage: true` runs it when `sandbox.vsock` needs it;
  // `operator.manage: false` makes no pod in `jr2-system` and reads `vsockIsolated` from the record alone). jr2 does
  // not hold sandbox.vsock on a kind node, so there the trial gives only the vsock line and the warning: `jr2 up` does
  // not run it again on a kind node whose own record entry already gives its result.
  if (opts.fromRecord !== true) {
    const want = (n: NodeObject): boolean =>
      opts.install === true || !isKind(n) || reads.get(n.metadata.name)?.vsockIsolated === undefined;
    const needVsockTrial = (
      opts.install === true || vsockPolicy === "isolated"
        ? kataNodes
        : vsockPolicy === "no-listeners"
          ? kataNodes.filter((n) => !passesNoListenersScan(n, reads.get(n.metadata.name)))
          : []
    ).filter(want);
    if (needVsockTrial.length > 0) {
      const results = await trialVsockIsolation(kube, {
        nodes: needVsockTrial,
        image: opts.image,
        ...ctx,
        ...pollOpts(opts),
      });
      await recordVsockIsolation(kube, plan, reads, opts.nodes, results, { ...ctx, ...pollOpts(opts) });
    }
    // Each node of the case passed the trial of the runtime: its labels follow what its read and its vsock-isolation
    // trial (this converge's, or the one that its own record entry carries) give, before a refusal of sandbox.vsock.
    await labelVsockNodes(kube, { tried: kataNodes, untried: [], reads, ...ctx, log: opts.log });
  }
  const found: IsolationCase = {
    case: "kata",
    runtimeClass: KATA_RUNTIME_CLASS,
    nodes: kataNodes.map((n) => n.metadata.name),
    left,
  };
  for (const line of caseLines(found)) opts.log(line);
  for (const line of vsockLines(kataNodes, reads)) opts.log(line);
  if (opts.install !== true) {
    const lax = vsockKindLine(vsockPolicy, kataNodes, reads);
    if (lax !== undefined) opts.log(lax);
    const refused = vsockRefusal(vsockPolicy, kataNodes, reads, {
      ...(opts.fromRecord !== undefined ? { fromRecord: opts.fromRecord } : {}),
    });
    if (refused) throw refused;
  }
  return found;
}

/** The selector of each Sandbox's pod: the role `sandbox` of a pair (the check pod of the Fence has the role, and no
 * pair). */
export const SANDBOX_POD_SELECTOR = "jr2.dev/role=sandbox,jr2.dev/pair";

/** The live Sandbox pods of a namespace that are not on jr2's RuntimeClass: in the Kata case each one runs on the
 * node's kernel until it ends (ADR-0085). */
export async function sandboxesOffKata(
  kube: Pick<KubeAdmin, "listJson">,
  opts: { namespace: string; context?: string },
): Promise<string[]> {
  const pods = await kube.listJson<{
    metadata: { name: string; deletionTimestamp?: string };
    spec?: { runtimeClassName?: string };
  }>({
    kind: "pod",
    // The pod of a Sandbox, as the operator labels it: the pair's role (packages/operator/internal/workspace names.go).
    selector: SANDBOX_POD_SELECTOR,
    namespace: opts.namespace,
    ...ctxOf(opts.context),
  });
  return pods
    .filter((p) => !p.metadata.deletionTimestamp && p.spec?.runtimeClassName !== KATA_RUNTIME_CLASS)
    .map((p) => p.metadata.name)
    .sort();
}

// ---- jr2 down --all ----------------------------------------------------------------------------------

/** Each object of a manifest's List, as `<kind> <namespace>/<name>`, for a warning that tells what stays. */
const objectNames = (list: string): string =>
  (JSON.parse(list) as { items: Json[] }).items
    .map((o) => {
      const meta = o.metadata as { name?: string; namespace?: string };
      return `${String(o.kind)} ${meta.namespace ? `${meta.namespace}/` : ""}${meta.name ?? "?"}`;
    })
    .join(", ");

/**
 * Remove the Kata that jr2 installed: kata-deploy's cleanup (a Job on each node with kata-deploy's label, which
 * removes /opt/kata's files, kata-deploy's entry in containerd's configuration and its drop-in, the module files and
 * the node labels, and restarts containerd), then the objects of the install. A Kata of another owner stays.
 *
 * It never throws: `jr2 down --all` goes on with its other removals. A step that fails writes a warning with the step,
 * the cause and what stays (ADR-0085). A read that fails is tried again (`readOne`), and is never taken for "jr2 did not
 * install Kata". When the cleanup does not end Complete, the objects of the install stay, so that the cluster still
 * reads as jr2's Kata (a RuntimeClass `kata-jr2` with jr2's annotation) and a later `jr2 down --all` runs the cleanup
 * again: with the RuntimeClass gone and a node's label kept, a later `jr2 up` would refuse that node's Kata as a Kata of
 * another owner.
 */
export async function uninstallKata(
  kube: Pick<KubeAdmin, "apply" | "getJson" | "listJson" | "deleteObject" | "deleteManifest" | "logs" | "label">,
  opts: { kitRegistry?: string; context?: string; log: (line: string) => void; pollMs?: number; now?: () => number },
): Promise<void> {
  const ctx = ctxOf(opts.context);
  const read: ReadOpts = { ...ctx, ...pollOpts(opts) };
  try {
    const ours = await readOne<RuntimeClassObject>(kube, RUNTIME_CLASS_REF, read);
    const config = await readOne<KubeObject>(
      kube,
      { kind: "configmap", name: KATA_CUSTOM_CONFIGS, namespace: KATA_NAMESPACE },
      read,
    );
    if (![ours, config].some((o) => o?.metadata.annotations?.[KATA_ANNOTATION] !== undefined)) return;
  } catch (err) {
    opts.log(
      `warning: jr2 cannot read whether it installed Kata Containers (${firstLine(err)}), so it removed nothing of ` +
        `Kata. When the RuntimeClass ${KATA_RUNTIME_CLASS} or the ConfigMap ${KATA_NAMESPACE}/${KATA_CUSTOM_CONFIGS} ` +
        `has the annotation ${KATA_ANNOTATION}, jr2 installed that Kata, and it stays: a later \`jr2 down --all\` on ` +
        `this cluster removes it (${KATA_GUIDE_URL})`,
    );
    return;
  }
  const reg = opts.kitRegistry ? { kitRegistry: opts.kitRegistry } : {};
  opts.log("removing the Kata Containers that jr2 installed (kata-deploy's cleanup; containerd restarts on each node)");
  let m: KataManifest | undefined;
  let why: string;
  try {
    m = await kataManifest();
    await kube.deleteObject({
      kind: "job",
      name: KATA_CLEANUP_DISPATCHER,
      namespace: KATA_NAMESPACE,
      wait: true,
      ...ctx,
    });
    await kube.apply({ manifest: kataObjects(m, "cleanup", reg), ...ctx });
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
        `log, so that a later \`jr2 down --all\` on this cluster runs the cleanup again. A node where the cleanup did ` +
        `not pass keeps /opt/kata, the line of Kata in containerd's configuration and the label ${KATA_NODE_LABEL} ` +
        `(${KATA_GUIDE_URL})`,
    );
    return;
  }
  let removed = true;
  for (const [what, list] of [
    ["cleanup", kataObjects(m, "cleanup", reg)],
    ["install", JSON.stringify({ apiVersion: "v1", kind: "List", items: m.install })],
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
  if (!removed) return;
  // jr2's labels of the sandbox.vsock values (ADR-0085) go with its Kata: no node of the cluster passes a trial now.
  try {
    for (const n of await kube.listJson<NodeObject>({ kind: "node", ...ctx })) {
      const ours = Object.keys(n.metadata.labels ?? {}).filter((k) => k.startsWith(VSOCK_NODE_LABEL_PREFIX));
      if (ours.length === 0) continue;
      await kube.label({
        kind: "node",
        name: n.metadata.name,
        labels: Object.fromEntries(ours.map((k) => [k, null])),
        ...ctx,
      });
    }
  } catch (err) {
    opts.log(
      `warning: jr2 could not take its labels ${VSOCK_NODE_LABEL_PREFIX}<value> off each node (${firstLine(err)}); ` +
        `take them off with kubectl label node <node> ${VSOCK_NODE_LABEL_PREFIX}isolated- ` +
        `${VSOCK_NODE_LABEL_PREFIX}no-listeners- ${VSOCK_NODE_LABEL_PREFIX}warn-`,
    );
  }
  opts.log(
    "kata: removed. Each node keeps an empty imports = [] line in containerd's config.toml, the empty folders " +
      "/opt/kata and /etc/crio, /run/lock with the empty file kata-deploy.lock, the empty folder /run/kata, " +
      `${KATA_DIRECT_VOLUMES} with ${KATA_DIRECT_VOLUME_FOLDERS}, and the modules vhost, vhost_net and vhost_vsock, ` +
      "and vsock_diag, which jr2's read of each node loads, until it restarts",
  );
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
