// The kernel boundary (ADR-0085): the shipped kata-deploy manifest, what `jr2 up` reads before it asks, the question,
// the node read and the trial pods, the install, the Isolation case and its lines, the refusals, and the removal.
// Through a fake API.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  caseLines,
  convergeKata,
  describeKataInstall,
  KATA_ANNOTATION,
  KATA_INSTALLING,
  KATA_NODES_ANNOTATION,
  KATA_TOKEN_ANNOTATION,
  KATA_TRIAL_APP,
  KATA_INSTALL_DISPATCHER,
  KATA_NODE_LABEL,
  KATA_RECORD,
  KATA_RUNTIME_CLASS,
  kataTrialPod,
  kataGapOf,
  kataGuestOverheadBytes,
  kataRefusal,
  installKata,
  KATA_DIRECT_VOLUME_FOLDERS,
  kataImageRef,
  kataManifest,
  kataObjects,
  KIND_CONFIG_URL,
  SHORT_POD_LEFT_MS,
  NODE_READ_APP,
  nodeFactsOf,
  nodeReadPod,
  notReadRefusal,
  planKata,
  trialVsockIsolation,
  uninstallKata,
  VSOCK_CONTROL_APP,
  VSOCK_DIAL_APP,
  VSOCK_LISTEN_APP,
  vsockControlPod,
  vsockDialPod,
  vsockIsolationOf,
  vsockKindLine,
  vsockLines,
  vsockNodeLabelsOf,
  vsockListenPod,
  vsockRefusal,
  type KataManifest,
  type NodeRead,
} from "../src/converge/kata-install.ts";
import type { KubeAdmin, KubeObject } from "../src/kube.ts";
import { restrictedViolations, type PodLike } from "../src/converge/pod-security.ts";
import { vsockNodeLabel, type NodeObject } from "../src/converge/nodes.ts";

const ISOLATED = vsockNodeLabel("isolated");
const NO_LISTENERS = vsockNodeLabel("no-listeners");
const WARN = vsockNodeLabel("warn");

const m: KataManifest = await kataManifest();

type Json = Record<string, any>;

/** A node as a kubelet reports it: with its kernel version, which the trial of jr2's Kata compares with the guest's
 * (ADR-0085). A fixture that sets none gets a kernel of the node, never the guest kernel of the scripted trial. */
function asReported<N extends { status?: { nodeInfo?: object } }>(n: N): N {
  const info = (n.status?.nodeInfo ?? {}) as { kernelVersion?: string };
  if (info.kernelVersion !== undefined) return n;
  return { ...n, status: { ...n.status, nodeInfo: { ...info, kernelVersion: "6.6.87" } } };
}

/** A cluster with nodes, RuntimeClasses, jr2's record, and scripted results of the node read and the trial pods. */
class FakeKata {
  nodes: NodeObject[];
  classes: Json[] = [];
  record?: Record<string, string>;
  reads: Record<string, Partial<NodeRead> | "stuck"> = {};
  checks: Record<string, string> = {};
  /** Scripted vsock-listen log or termination message per node; unset -> Running with port 41234. */
  vsockListens: Record<string, string | { terminated: string }> = {};
  /** Scripted vsock-dial termination message per node; unset -> a refused dial in a VM with seccomp 0. */
  vsockDials: Record<string, string> = {};
  /** Scripted vsock-control termination message per node; unset -> the listener of port 41234 listens and accepted
   * nothing. */
  vsockControls: Record<string, string> = {};
  /** The order of the trial pods of each node, as they were applied. */
  trialOrder: string[] = [];
  podLogs = new Map<string, string>();
  installFails = false;
  applied: string[] = [];
  /** Each object that `create` made or found, as its manifest. */
  created: string[] = [];
  deleted: string[] = [];
  /** Runs before each `deleteIf` and each `create`: another converge acts between this one's read and its write. */
  beforeDeleteIf?: () => void;
  beforeCreate?: () => void;
  /** By kind, the next reads that fail, as kubectl fails while kata-deploy restarts containerd: `getJson` gives
   * undefined for each, and a list throws. */
  readFails: Record<string, number> = {};
  /** Runs at each read of jr2's RuntimeClass: another converge changes it while this one waits. */
  onClassRead?: () => void;
  /** The nodes where the install's Job ends Complete and kata-deploy puts no label. */
  noLabel: string[] = [];
  /** kata-deploy's cleanup ends Failed. */
  cleanupFails = false;
  /** An apply or a delete of a manifest that this answers true for throws, as kubectl does on a refusal. */
  refuse?: (manifest: string) => boolean;
  /** Each object that `replace` wrote, as `<kind>/<name>`. */
  replaced: string[] = [];
  private jobUid = 0;
  deletedManifests: string[] = [];
  pods = new Map<string, Json>();
  /** Each request about a short pod (apply, read, list of its events, delete), as `<verb> <namespace>/<app or name>`. */
  podRequests: string[] = [];
  /** The pods that a list by `app` gives: pods that an interrupted command left, with their creationTimestamp. */
  leftPods: Json[] = [];
  /** The trial pods whose first sandbox failed, with the reads of the pod left before it passes. */
  late = new Map<string, number>();
  jobs = new Map<string, Json>();
  /** The namespaces of the cluster. Unset, each namespace is there. Set, an apply of an object in another namespace
   * throws as the API does, and `create` of a Namespace adds it. */
  namespaces?: Set<string>;
  /** Each Namespace that `create` was asked for, made or found. */
  createdNamespaces: string[] = [];
  constructor(nodes: Array<string | NodeObject>) {
    this.nodes = nodes.map((n) => asReported(typeof n === "string" ? { metadata: { name: n, labels: {} } } : n));
  }
  async apply(opts: { manifest: string }): Promise<void> {
    if (this.refuse?.(opts.manifest)) throw new Error('error: jobs.batch "x" is forbidden: exceeded quota');
    this.applied.push(opts.manifest);
    const doc = JSON.parse(opts.manifest) as Json;
    const items: Json[] = doc.kind === "List" ? doc.items : [doc];
    for (const o of items) {
      const ns = o.metadata?.namespace as string | undefined;
      if (this.namespaces && ns !== undefined && !this.namespaces.has(ns)) {
        throw new Error(
          `kubectl apply -f - exited (1): Error from server (NotFound): error when creating "STDIN": namespaces "${ns}" not found`,
        );
      }
    }
    for (const o of items) {
      if (o.kind === "ConfigMap" && o.metadata.name === KATA_RECORD) this.record = o.data;
      if (o.kind === "Pod") this.podRequests.push(`apply ${o.metadata.namespace}/${o.metadata.labels?.app}`);
      if (o.kind === "Pod" && o.metadata.labels?.app === NODE_READ_APP) {
        const node = o.spec.nodeName as string;
        const r = this.reads[node] ?? { kvm: "yes", vsock: [], vsockOk: true, shmBytes: 32 * 2 ** 30 };
        this.pods.set(
          o.metadata.name,
          r === "stuck"
            ? { status: { phase: "Pending" } }
            : {
                status: {
                  phase: "Succeeded",
                  containerStatuses: [{ state: { terminated: { message: `jr2.node-read ${JSON.stringify(r)}\n` } } }],
                },
              },
        );
      }
      if (o.kind === "Pod" && o.metadata.labels?.app === VSOCK_LISTEN_APP) {
        const node = o.spec.nodeName as string;
        const scripted = this.vsockListens[node];
        if (typeof scripted === "object" && "terminated" in scripted) {
          this.pods.set(o.metadata.name, {
            metadata: { name: o.metadata.name },
            status: {
              phase: "Succeeded",
              containerStatuses: [{ state: { terminated: { message: scripted.terminated } } }],
            },
          });
        } else {
          this.pods.set(o.metadata.name, {
            metadata: { name: o.metadata.name },
            status: { phase: "Running" },
          });
          this.podLogs.set(o.metadata.name, scripted ?? 'jr2.vsock-listen {"port":41234,"control":40001}\n');
        }
      }
      if (o.kind === "Pod" && o.metadata.labels?.app === VSOCK_DIAL_APP) {
        const node = o.spec.nodeName as string;
        const said =
          this.vsockDials[node] ??
          'jr2.vsock-dial {"kernel":"6.18.56","seccomp":"0","outcome":"refused","why":"connect refused (ECONNREFUSED)"}';
        this.trialOrder.push(`dial ${node}`);
        this.pods.set(o.metadata.name, {
          metadata: { name: o.metadata.name },
          status: {
            phase: "Succeeded",
            containerStatuses: [{ state: { terminated: { message: said } } }],
          },
        });
      }
      if (o.kind === "Pod" && o.metadata.labels?.app === VSOCK_CONTROL_APP) {
        const node = o.spec.nodeName as string;
        const said = this.vsockControls[node] ?? 'jr2.vsock-control {"port":41234,"listening":true,"accepted":0}';
        this.trialOrder.push(`control ${node}`);
        this.pods.set(o.metadata.name, {
          metadata: { name: o.metadata.name },
          status: { phase: "Succeeded", containerStatuses: [{ state: { terminated: { message: said } } }] },
        });
      }
      if (o.kind === "Pod" && o.metadata.labels?.app === KATA_TRIAL_APP) {
        const node = o.spec.nodeName as string;
        const said =
          this.checks[node] ??
          'jr2.kata-trial {"kernel":"6.18.56","seccomp":"2","landlock":7,"emptyDirFs":"ext4","emptyDirSource":"/dev/sda"}';
        if (said === "late") {
          // A guest that did not answer in time once (ADR-0085): one FailedCreatePodSandBox, then the kubelet makes the
          // sandbox again and the trial passes.
          this.late.set(o.metadata.name, 3);
          this.pods.set(o.metadata.name, {
            metadata: { name: o.metadata.name },
            status: { phase: "Pending", containerStatuses: [{ state: { waiting: { reason: "ContainerCreating" } } }] },
          });
          continue;
        }
        this.pods.set(
          o.metadata.name,
          said === "stuck"
            ? // As the kubelet shows a pod whose sandbox the runtime cannot make: its container waits in ContainerCreating.
              {
                metadata: { name: o.metadata.name },
                status: {
                  phase: "Pending",
                  containerStatuses: [{ state: { waiting: { reason: "ContainerCreating" } } }],
                },
              }
            : {
                status: {
                  phase: "Succeeded",
                  // The kubelet reports the uid of the trial container (ADR-0085).
                  containerStatuses: [{ state: { terminated: { message: said } }, user: { linux: { uid: 1000 } } }],
                },
              },
        );
      }
      if (o.kind === "Job" && o.metadata.name === KATA_INSTALL_DISPATCHER) {
        throw new Error("the install's dispatcher is created, never applied");
      }
      if (o.kind === "Job" && o.metadata.name !== KATA_INSTALL_DISPATCHER) {
        this.jobs.set(o.metadata.name, {
          metadata: { name: o.metadata.name },
          status: { conditions: [{ type: this.cleanupFails ? "Failed" : "Complete", status: "True" }] },
        });
      }
      if (o.kind === "RuntimeClass") {
        // As the API does: an apply that changes the object gives it a new resourceVersion, and one that changes
        // nothing keeps it.
        const have = this.classes.find((c) => c.metadata.name === o.metadata.name);
        const rv = have?.metadata.resourceVersion as string | undefined;
        const same =
          have !== undefined &&
          JSON.stringify({ ...have, metadata: { ...have.metadata, resourceVersion: undefined } }) ===
            JSON.stringify({ ...o, metadata: { ...o.metadata, resourceVersion: undefined } });
        const next = same ? have : { ...o, metadata: { ...o.metadata, resourceVersion: `${Number(rv ?? 0) + 1}` } };
        this.classes = [...this.classes.filter((c) => c.metadata.name !== o.metadata.name), next];
      }
    }
  }
  /** The dispatcher as kata-deploy runs it: it ends at once, and labels each node of its list where the install
   * passes; a node whose status lists runtime handlers then lists kata-jr2. */
  dispatch(o: Json, ended = true): void {
    const nodes = (o.spec.template.spec.containers[0].command as string[])
      .find((a) => a.startsWith("--nodes="))!
      .slice("--nodes=".length)
      .split(",");
    if (!this.installFails) {
      for (const n of this.nodes.filter(
        (n) => nodes.includes(n.metadata.name) && !this.noLabel.includes(n.metadata.name),
      )) {
        n.metadata.labels = { ...n.metadata.labels, [KATA_NODE_LABEL]: "true" };
        const status = n.status as Json | undefined;
        if (status?.runtimeHandlers && !status.runtimeHandlers.some((h: Json) => h.name === KATA_RUNTIME_CLASS)) {
          status.runtimeHandlers = [...status.runtimeHandlers, { name: KATA_RUNTIME_CLASS }];
        }
      }
    }
    this.jobs.set(o.metadata.name, {
      metadata: {
        name: o.metadata.name,
        uid: `job-${++this.jobUid}`,
        resourceVersion: "1",
        annotations: o.metadata.annotations,
      },
      spec: o.spec,
      status: ended ? { conditions: [{ type: this.installFails ? "Failed" : "Complete", status: "True" }] } : {},
    });
  }
  async create(opts: { manifest: string }): Promise<"created" | "exists"> {
    const o = JSON.parse(opts.manifest) as Json;
    if (o.kind === "Namespace") {
      this.createdNamespaces.push(o.metadata.name);
      if (this.namespaces === undefined || this.namespaces.has(o.metadata.name)) return "exists";
      this.namespaces.add(o.metadata.name);
      return "created";
    }
    if (o.kind === "ConfigMap" && o.metadata.name === KATA_RECORD) {
      if (this.record !== undefined) return "exists";
      this.record = o.data;
      this.recordVersion++;
      this.recordWrites.push(o.data);
      return "created";
    }
    this.beforeCreate?.();
    this.created.push(opts.manifest);
    if (this.jobs.has(o.metadata.name)) return "exists";
    if (o.kind === "Job" && o.metadata.name === KATA_INSTALL_DISPATCHER) this.dispatch(o);
    return "created";
  }
  async deleteIf(opts: { apiPath: string; uid: string; resourceVersion: string }): Promise<"deleted" | "changed"> {
    this.beforeDeleteIf?.();
    const name = opts.apiPath.split("/").pop()!;
    assert.equal(opts.apiPath, `/apis/batch/v1/namespaces/kube-system/jobs/${name}`);
    const job = this.jobs.get(name);
    if (!job || job.metadata.uid !== opts.uid || job.metadata.resourceVersion !== opts.resourceVersion)
      return "changed";
    this.jobs.delete(name);
    this.deleted.push(`job/${name}`);
    return "deleted";
  }
  /** Runs before each `replace`: another converge acts between this one's read and its write. */
  beforeReplace?: () => void;
  /** Runs before each conditional write of jr2's record: another command writes it between this one's read and write. */
  beforeRecordReplace?: () => void;
  /** The version of jr2's record, which each write of it moves on. */
  recordVersion = 1;
  /** The data of each write of jr2's record. */
  recordWrites: Array<Record<string, string>> = [];
  /** A write on the condition of the version that was read. */
  async replace(opts: { manifest: string }): Promise<"replaced" | "changed"> {
    const o = JSON.parse(opts.manifest) as Json;
    if (o.kind === "ConfigMap" && o.metadata.name === KATA_RECORD) {
      this.beforeRecordReplace?.();
      if (this.record === undefined || o.metadata.resourceVersion !== String(this.recordVersion)) return "changed";
      this.record = o.data;
      this.recordVersion++;
      this.recordWrites.push(o.data);
      return "replaced";
    }
    this.beforeReplace?.();
    assert.equal(o.kind ?? "RuntimeClass", "RuntimeClass", "only jr2's RuntimeClass is replaced");
    const have = this.classes.find((c) => c.metadata.name === o.metadata.name);
    if (!have || have.metadata.resourceVersion !== o.metadata.resourceVersion) return "changed";
    const next = {
      ...o,
      metadata: { ...o.metadata, resourceVersion: `${Number(have.metadata.resourceVersion ?? 0) + 1}` },
    };
    this.classes = this.classes.map((c) => (c === have ? next : c));
    this.replaced.push(`runtimeclass/${o.metadata.name}`);
    return "replaced";
  }
  async getJson<T>(opts: { kind: string; name: string; namespace?: string }): Promise<T | undefined> {
    if (opts.kind === "runtimeclass") this.onClassRead?.();
    if ((this.readFails[opts.kind] ?? 0) > 0) return undefined;
    if (opts.kind === "pod") {
      this.podRequests.push(`get ${opts.namespace}/${opts.name.split("-").slice(0, 3).join("-")}`);
      const left = this.late.get(opts.name);
      if (left !== undefined) {
        this.late.set(opts.name, left - 1);
        if (left <= 1) {
          this.late.delete(opts.name);
          this.pods.set(opts.name, {
            status: {
              phase: "Succeeded",
              containerStatuses: [
                {
                  state: {
                    terminated: {
                      message:
                        'jr2.kata-trial {"kernel":"6.18.56","seccomp":"2","landlock":7,"emptyDirFs":"ext4","emptyDirSource":"/dev/sda"}',
                    },
                  },
                  user: { linux: { uid: 1000 } },
                },
              ],
            },
          });
        }
      }
      return this.pods.get(opts.name) as T | undefined;
    }
    if (opts.kind === "job") return this.jobs.get(opts.name) as T | undefined;
    if (opts.kind === "runtimeclass") return this.classes.find((c) => c.metadata.name === opts.name) as T | undefined;
    return undefined;
  }
  async listJson<T>(opts: { kind: string; fieldSelector?: string; namespace?: string }): Promise<T[]> {
    if ((this.readFails[opts.kind] ?? 0) > 0) {
      this.readFails[opts.kind]!--;
      throw new Error("Unable to connect to the server: dial tcp 172.18.0.2:6443: connect: connection refused");
    }
    if (opts.kind === "runtimeclass") return this.classes as T[];
    if (opts.kind === "node") return this.nodes.map(asReported) as T[];
    if (opts.kind === "configmap")
      return (
        this.record
          ? [{ metadata: { name: KATA_RECORD, resourceVersion: String(this.recordVersion) }, data: this.record }]
          : []
      ) as T[];
    if (opts.kind === "pod") {
      this.podRequests.push(`list ${opts.namespace}/${(opts as { selector?: string }).selector}`);
      return this.leftPods.filter(
        (p) => `app=${p.metadata.labels?.app}` === (opts as { selector?: string }).selector,
      ) as T[];
    }
    if (opts.kind === "event") {
      const name = opts.fieldSelector?.split("=")[1] ?? "";
      this.podRequests.push(`events ${opts.namespace}/${name.split("-").slice(0, 3).join("-")}`);
      if (this.late.has(name)) {
        return [{ reason: "FailedCreatePodSandBox", message: "vsock: failed to connect within 30s", count: 1 }] as T[];
      }
      return (
        this.pods.get(name)?.status?.phase === "Pending"
          ? [{ reason: "FailedCreatePodSandBox", message: "systemd dbus error: No such file or directory", count: 2 }]
          : []
      ) as T[];
    }
    return [];
  }
  async deleteObject(opts: { kind: string; name: string; namespace?: string }): Promise<void> {
    this.deleted.push(`${opts.kind}/${opts.name}`);
    if (opts.kind === "pod") this.podRequests.push(`delete ${opts.namespace}/${opts.name}`);
    if (opts.kind === "pod") this.pods.delete(opts.name);
    if (opts.kind === "job") this.jobs.delete(opts.name);
  }
  async deleteManifest(opts: { manifest: string }): Promise<void> {
    if (this.refuse?.(opts.manifest))
      throw new Error("error: the server has asked for the client to provide credentials");
    this.deletedManifests.push(opts.manifest);
  }
  /** Each `kubectl label` of a node, as `<node> <key>=<value>` or `<node> <key>-`. */
  labeled: string[] = [];
  /** A label of a node that this answers true for throws, as kubectl does with no `patch` on nodes. */
  labelFails?: (node: string) => boolean;
  async label(opts: { kind: string; name: string; labels: Record<string, string | null> }): Promise<void> {
    if (opts.kind !== "node") throw new Error(`label of a ${opts.kind}`);
    if (this.labelFails?.(opts.name)) throw new Error('nodes "x" is forbidden: cannot patch resource "nodes"');
    const node = this.nodes.find((n) => n.metadata.name === opts.name);
    if (!node) throw new Error(`nodes "${opts.name}" not found`);
    const labels = { ...node.metadata.labels };
    for (const [k, v] of Object.entries(opts.labels)) {
      this.labeled.push(v === null ? `${opts.name} ${k}-` : `${opts.name} ${k}=${v}`);
      if (v === null) delete labels[k];
      else labels[k] = v;
    }
    node.metadata.labels = labels;
  }
  async logs(opts?: { pod?: string }): Promise<string> {
    return opts?.pod ? (this.podLogs.get(opts.pod) ?? "") : "";
  }
}

const asKube = (k: FakeKata) => k as unknown as KubeAdmin;
/** A clock that moves 30 s at each read, so a pod that never starts gives its reason at once. */
const fastClock = () => {
  let t = 0;
  return () => (t += 30_000);
};
/** The trial pods of a converge are in the namespace of its Instance; the tests that are not about it use
 * `jr2-system`, the namespace of `jr2 cluster init`'s trial. */
const quiet = { pollMs: 0, now: fastClock(), trialNamespace: "jr2-system" };

test("the shipped manifest: each object carries jr2's annotation, each image is pinned to its digest, and the node list is a placeholder", () => {
  for (const o of [...m.install, ...m.cleanup] as Json[]) {
    assert.equal(o.metadata.annotations?.[KATA_ANNOTATION], m.version, `${o.kind}/${o.metadata.name}`);
    assert.ok(!Object.keys(o.metadata.annotations ?? {}).some((k) => k.startsWith("helm.sh/")));
  }
  assert.match(m.version, /^4\.3\.1-[0-9a-f]{12}$/);
  assert.ok(m.images.length >= 3);
  const text = JSON.stringify(m);
  for (const image of m.images) assert.match(image.digest, /^sha256:[0-9a-f]{64}$/);
  // No image of a tag alone: each one has its digest.
  const objects = JSON.stringify([m.install, m.cleanup]);
  for (const ref of objects.match(/(?:quay\.io|ghcr\.io)\/kata-containers\/[^\s"\\]+/g) ?? []) {
    assert.match(ref, /@sha256:[0-9a-f]{64}$/, ref);
  }
  assert.ok(text.includes(`--nodes=${m.nodes}`));
  const rc = (m.install as Json[]).find((o) => o.kind === "RuntimeClass")!;
  assert.equal(rc.metadata.name, KATA_RUNTIME_CLASS);
  assert.equal(rc.handler, KATA_RUNTIME_CLASS);
  assert.equal(rc.scheduling.nodeSelector[KATA_NODE_LABEL], "true");
  assert.ok(rc.overhead.podFixed.memory && rc.overhead.podFixed.cpu);
  // The drop-in of jr2's handler: the keys in their sections.
  const dropIn = (m.install as Json[]).find((o) => o.metadata.name === "kata-deploy-custom-configs")!.data[
    `dropin-${KATA_RUNTIME_CLASS}.toml`
  ] as string;
  assert.match(dropIn, /\[runtime\][^[]*disable_guest_seccomp = false/);
  assert.match(dropIn, /\[runtime\][^[]*emptydir_mode = "block-plain"/);
  assert.match(dropIn, /\[hypervisor\.qemu\][^[]*overhead_memory = \d+/);
  // The guest's time service does not run: its DNS queries would count as refusals of the Sandbox (ADR-0085). The
  // value replaces the base's, so the base's two parameters are in it.
  assert.match(
    dropIn,
    /\[hypervisor\.qemu\][^[]*kernel_params = "cgroup_no_v1=all systemd\.unified_cgroup_hierarchy=1 systemd\.mask=chrony\.service"/,
  );
  // The cleanup is the pre-delete dispatcher alone; the install ends with its dispatcher.
  assert.deepEqual(
    (m.cleanup as Json[]).map((o) => o.metadata.name),
    ["kata-deploy-cleanup-dispatcher"],
  );
  assert.equal((m.install as Json[]).at(-1)!.metadata.name, KATA_INSTALL_DISPATCHER);
});

test("kataObjects puts in the node list, and kitRegistry re-homes each image at the same tag and digest", () => {
  const text = kataObjects(m, "install", { nodes: ["a", "b"], kitRegistry: "registry.example.com/jr2/" });
  assert.ok(text.includes("--nodes=a,b"));
  assert.ok(!text.includes(m.nodes));
  for (const image of m.images) {
    assert.ok(!text.includes(kataImageRef(image)), "no image at its home");
    const last = image.repo.split("/").pop();
    assert.equal(
      kataImageRef(image, "registry.example.com/jr2/"),
      `registry.example.com/jr2/${last}:${image.tag}@${image.digest}`,
    );
  }
  assert.throws(() => kataObjects(m, "install", { nodes: [] }), /no node/);
});

test("the plan: a cluster with no Kata reads each Sandbox node and asks; the question lists each part", async () => {
  const k = new FakeKata(["a", "b"]);
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
  assert.equal(plan.owner, "none");
  assert.deepEqual(plan.unread, ["a", "b"]);
  assert.equal(plan.asks, true);
  const said = describeKataInstall(plan, m)!.join("\n");
  for (const part of [
    "kube-system",
    KATA_INSTALL_DISPATCHER,
    "namespace default",
    "ClusterRole",
    KATA_RUNTIME_CLASS,
    KATA_NODE_LABEL,
    "/opt/kata",
    "imports",
    "/etc/modules-load.d",
    "vhost_vsock",
    "/etc/crio",
    "/run/lock",
    "/run/lock/kata-deploy.lock",
    "/run/kata and /run/kata-containers",
    "/run/kata-containers/shared/direct-volumes",
    "for each block-plain emptyDir of each pod that ran on kata-jr2",
    "two to five for each Sandbox and one for the trial pod of each converge",
    "which Kata's runtime keeps until the node restarts",
    "kata-deploy-job-dispatcher/finished-at",
    "restarts containerd",
    "imports = []",
    "/dev/shm",
    "vsock_diag",
  ]) {
    assert.ok(said.includes(part), part);
  }
});

/** An entry of jr2's record, as a node read of `at` wrote it, of a node on the kernel that `asReported` gives. */
const factsEntry = (uid: string, kvm: "yes" | "no", more: Json = {}) =>
  JSON.stringify({
    uid,
    kernel: "6.6.87",
    kvm,
    vsockOk: true,
    vsock: [],
    shmBytes: 2 ** 30,
    at: "2026-12-01T10:00:00.000Z",
    ...more,
  });

test("the plan: a node that jr2 read with no KVM, by its uid, is not asked for again; another uid, or an entry of another form, is not read", async () => {
  const k = new FakeKata([
    { metadata: { name: "a", uid: "u1" } } as NodeObject,
    { metadata: { name: "b", uid: "u2" } } as NodeObject,
    { metadata: { name: "c", uid: "u3" } } as NodeObject,
  ]);
  k.record = {
    a: factsEntry("u1", "no", { kvmWhy: "the node has no /dev/kvm" }),
    b: factsEntry("old", "no", { kvmWhy: "x" }),
    // The form of the record before it held each read node's facts: it names no node.
    c: JSON.stringify({ uid: "u3", why: "the node has no /dev/kvm" }),
  };
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
  assert.deepEqual(plan.noKvm, [{ node: "a", why: "the node has no /dev/kvm" }]);
  assert.deepEqual(plan.unread, ["b", "c"]);
  assert.deepEqual(Object.keys(plan.read), ["a"], "only an entry of the record's form, with the node's uid, is a read");
  assert.deepEqual(Object.keys(plan.record), ["a", "b"]);
  // An entry whose KVM is unknown, or with no time of its read, is not of the record's form.
  for (const bad of [
    factsEntry("u2", "no").replace('"kvm":"no"', '"kvm":"unknown"'),
    JSON.stringify({ uid: "u2", kvm: "no", vsockOk: true }),
    factsEntry("u2", "no", { shmBytes: "1G" }),
    "[]",
  ]) {
    k.record.b = bad;
    assert.deepEqual((await planKata(asKube(k), { nodes: k.nodes, manifest: m })).read.b, undefined, bad);
  }
  k.record.b = factsEntry("u2", "no", { kvmWhy: "y" });
  k.record.c = factsEntry("u3", "no", { kvmWhy: "y" });
  assert.equal((await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true })).asks, false);
});

test("an entry of the record whose time of read is not an RFC 3339 time is not of the record's form", () => {
  for (const at of ["foo 1", "Tue 2026 junk 5", "2026-12-01", "2026-12-01 10:00:00Z", "2026-13-01T10:00:00Z"]) {
    assert.equal(nodeFactsOf(factsEntry("u", "yes", { at })), undefined, at);
  }
  for (const at of ["2026-12-01T10:00:00.000Z", "2026-12-01T10:00:00Z", "2026-12-01t10:00:00+01:00"]) {
    assert.equal(nodeFactsOf(factsEntry("u", "yes", { at }))?.at, at, at);
  }
});

test("a node whose name is also the name of a property of each object (constructor, toString) is read only when the record has an entry of its own (ADR-0085)", async () => {
  const names = ["constructor", "toString", "valueOf"];
  for (const name of names) {
    // A node with no uid, so that an inherited value with no uid is not told apart by its uid.
    const k = new FakeKata([{ metadata: { name } } as NodeObject]);
    k.classes = [jr2Class()];
    const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
    assert.equal(Object.hasOwn(plan.read, name), false, name);
    assert.equal(plan.read[name], undefined, name);
    assert.ok(notReadRefusal(plan, [name]), `${name}: no Sandbox node is read`);
    await assert.rejects(
      convergeKata(asKube(k), plan, {
        manifest: m,
        nodes: k.nodes,
        image: "op",
        log: () => {},
        ...quiet,
        fromRecord: true,
      }),
      /jr2 has read no Sandbox node/,
    );
  }
  // A record key `__proto__` (a ConfigMap key may have underscores) is an entry of no node, and changes no lookup:
  // a node named `kvm` is not read from the fields of that entry.
  const k = new FakeKata([{ metadata: { name: "kvm" } } as NodeObject]);
  k.record = JSON.parse(`{"__proto__": ${JSON.stringify(factsEntry("x", "no"))}}`) as Record<string, string>;
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
  assert.equal(plan.read.kvm, undefined);
  assert.ok(notReadRefusal(plan, ["kvm"]));
});

test("a record that jr2 cannot read is a refusal that names the ConfigMap and the right that the cluster's admin grants", async () => {
  const k = new FakeKata(["a"]);
  const list = k.listJson.bind(k);
  k.listJson = (async (opts: { kind: string }) => {
    if (opts.kind === "configmap") {
      throw new Error(
        'configmaps is forbidden: User "dev" cannot list resource "configmaps" in the namespace "jr2-system"',
      );
    }
    return list(opts as never);
  }) as typeof k.listJson;
  await assert.rejects(planKata(asKube(k), { nodes: k.nodes, manifest: m }), (err: Error) => {
    assert.match(err.message, /cannot read its record of the nodes, the ConfigMap jr2-system\/jr2-kata-nodes/);
    assert.match(err.message, /grants the user of this command `list` on ConfigMaps in jr2-system/);
    return true;
  });
});

test("the plan: jr2's Kata of this version asks nothing; of another version, it asks", async () => {
  const k = new FakeKata([{ metadata: { name: "a", labels: { [KATA_NODE_LABEL]: "true" } } }]);
  k.classes = [
    {
      metadata: { name: KATA_RUNTIME_CLASS, annotations: { [KATA_ANNOTATION]: m.version } },
      handler: KATA_RUNTIME_CLASS,
    },
  ];
  const now = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
  assert.equal(now.owner, "jr2");
  assert.equal(now.asks, false);
  assert.equal(describeKataInstall(now, m), undefined);
  k.classes[0]!.metadata.annotations[KATA_ANNOTATION] = "4.3.1-000000000000";
  const old = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
  assert.equal(old.asks, true);
  assert.match(describeKataInstall(old, m)![0]!, /updates jr2's Kata/);
});

test("a Kata of another owner with no RuntimeClass kata-jr2 is refused, with the values that its owner adds", async () => {
  const k = new FakeKata([{ metadata: { name: "a", labels: { [KATA_NODE_LABEL]: "true" } } }]);
  k.classes = [{ metadata: { name: "kata-qemu" }, handler: "kata-qemu" }];
  await assert.rejects(planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true }), (err: Error) => {
    assert.match(err.message, /did not install \(the RuntimeClass kata-qemu\)/);
    assert.match(err.message, /customRuntimes:/);
    assert.match(err.message, /disable_guest_seccomp = false/);
    assert.match(err.message, /Nothing was applied/);
    return true;
  });
  // With the RuntimeClass kata-jr2 of its own, that Kata is used as it is: nothing to install, nothing asked.
  k.classes.push({ metadata: { name: KATA_RUNTIME_CLASS }, handler: KATA_RUNTIME_CLASS });
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
  assert.equal(plan.owner, "foreign");
  assert.equal(plan.asks, false);
});

test("the node read's pod: the node's network and /dev read-only, no privilege; the trial pod is on jr2's RuntimeClass", () => {
  const read = nodeReadPod({ name: "r", node: "a", image: "op" }) as Json;
  assert.equal(read.spec.hostNetwork, true);
  assert.equal(read.spec.hostPID, undefined);
  assert.deepEqual(read.spec.volumes, [{ name: "dev", hostPath: { path: "/dev", type: "Directory" } }]);
  const c = read.spec.containers[0];
  assert.equal(c.volumeMounts[0].readOnly, true);
  // Each mount under the node's /dev (/dev/shm, /dev/pts, …) read-only too, where the runtime can.
  assert.equal(c.volumeMounts[0].recursiveReadOnly, "IfPossible");
  assert.equal(c.securityContext.privileged, undefined);
  assert.deepEqual(c.securityContext.capabilities, { drop: ["ALL"] });
  assert.equal(read.spec.securityContext.runAsNonRoot, true);
  assert.deepEqual(c.command, ["/manager", "node-read", "--dev", "/host/dev"]);
  const check = kataTrialPod({ name: "c", node: "a", image: "op", namespace: "myinst" }) as Json;
  assert.equal(check.spec.runtimeClassName, KATA_RUNTIME_CLASS);
  assert.equal(check.spec.nodeName, "a");
  assert.equal(check.spec.securityContext.seccompProfile.type, "RuntimeDefault");
});

test("the node read makes jr2-system on a cluster where no jr2 cluster init ran, and the converge finds the node's-kernel case (ADR-0085)", async () => {
  const k = new FakeKata([{ metadata: { name: "a", uid: "ua" } } as NodeObject]);
  k.namespaces = new Set(["default", "kube-system", "myinst"]);
  k.reads.a = { kvm: "no", kvmWhy: "the node has no /dev/kvm", vsock: [], vsockOk: true };
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
  const found = await convergeKata(asKube(k), plan, {
    manifest: m,
    nodes: k.nodes,
    image: "op",
    log: () => {},
    ...quiet,
    trialNamespace: "myinst",
  });
  assert.deepEqual(found, { case: "node", nodes: [{ node: "a", why: "the node has no /dev/kvm" }] });
  assert.ok(k.namespaces.has("jr2-system"), "the node read made the namespace of its pods");
  assert.equal(JSON.parse(k.record!.a!).kvm, "no", "the record is written in jr2-system");
  assert.deepEqual(k.createdNamespaces, ["jr2-system"]);
});

test("the converge: Kata goes on the node with KVM, the node with none is recorded and left out, and the case is printed", async () => {
  const k = new FakeKata([
    { metadata: { name: "a", uid: "ua" }, spec: { providerID: "kind://docker/jr2/a" } } as unknown as NodeObject,
    { metadata: { name: "b", uid: "ub" } } as NodeObject,
  ]);
  k.reads.a = { kvm: "yes", vsock: [{ cid: 4294967295, port: 1, type: "stream" }], vsockOk: true };
  k.reads.b = { kvm: "no", kvmWhy: "the node has no /dev/kvm", vsock: [], vsockOk: true };
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
  const lines: string[] = [];
  const found = await convergeKata(asKube(k), plan, {
    manifest: m,
    nodes: k.nodes,
    image: "op",
    install: true,
    log: (l) => lines.push(l),
    ...quiet,
  });
  assert.deepEqual(found, {
    case: "kata",
    runtimeClass: KATA_RUNTIME_CLASS,
    nodes: ["a"],
    left: [{ node: "b", why: "the node has no /dev/kvm" }],
  });
  const install = k.created.find((a) => a.includes(KATA_INSTALL_DISPATCHER))!;
  assert.ok(install.includes('--nodes=a"'), "only the node with KVM");
  // The record holds the facts of each node that the read answered, with the time of the read.
  const at = (e: string) => JSON.parse(e).at as string;
  assert.ok(!Number.isNaN(Date.parse(at(k.record!.a!))));
  // Each entry is bound to the node's uid and kernel version (ADR-0085), and a trial's result has the time of the trial.
  assert.deepEqual(JSON.parse(k.record!.b!), {
    uid: "ub",
    kernel: "6.6.87",
    kvm: "no",
    kvmWhy: "the node has no /dev/kvm",
    vsock: [],
    vsockOk: true,
    at: at(k.record!.b!),
  });
  assert.deepEqual(JSON.parse(k.record!.a!), {
    uid: "ua",
    kernel: "6.6.87",
    kvm: "yes",
    vsockIsolatedAt: at(k.record!.a!),
    vsock: [{ cid: 4294967295, port: 1, type: "stream" }],
    vsockOk: true,
    vsockIsolated: true,
    vsockIsolatedWhy:
      "connect refused (ECONNREFUSED); the listener answered the control after the dial and accepted nothing",
    at: at(k.record!.a!),
  });
  const text = lines.join("\n");
  assert.match(
    text,
    /isolation: a kernel of its own — each Sandbox runs on jr2's RuntimeClass kata-jr2, on the Sandbox node a/,
  );
  assert.match(text, /left out: b \(the node has no \/dev\/kvm\)/);
  assert.match(text, /vsock: a: isolated — a guest on kata-jr2 cannot reach a host AF_VSOCK listener/);
  // Each short pod went again.
  assert.equal(k.pods.size, 0);
  // The second converge asks nothing and installs nothing.
  const again = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
  assert.equal(again.asks, false);
  k.created = [];
  await convergeKata(asKube(k), again, {
    manifest: m,
    nodes: k.nodes,
    image: "op",
    install: true,
    log: () => {},
    ...quiet,
  });
  assert.ok(!k.created.some((a) => a.includes(KATA_INSTALL_DISPATCHER)));
});

test("jr2 up installs nothing on a node: its plan asks nothing, and a node with KVM and no Kata is left out with a line that names jr2 cluster init (ADR-0085)", async () => {
  const k = new FakeKata([
    { metadata: { name: "a", uid: "ua" } } as NodeObject,
    { metadata: { name: "b", uid: "ub" } } as NodeObject,
  ]);
  k.reads.a = { kvm: "yes", vsock: [], vsockOk: true };
  k.reads.b = { kvm: "no", kvmWhy: "the node has no /dev/kvm", vsock: [], vsockOk: true };
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
  assert.equal(plan.asks, false, "jr2 up asks nothing about Kata");
  assert.equal(describeKataInstall(plan, m), undefined);
  const lines: string[] = [];
  const found = await convergeKata(asKube(k), plan, {
    manifest: m,
    nodes: k.nodes,
    image: "op",
    log: (l) => lines.push(l),
    ...quiet,
  });
  assert.deepEqual(found, {
    case: "node",
    nodes: [
      { node: "a", why: "KVM and no Kata with jr2's handler: `jr2 cluster init` installs it" },
      { node: "b", why: "the node has no /dev/kvm" },
    ],
  });
  assert.ok(!k.created.some((a) => a.includes(KATA_INSTALL_DISPATCHER)), "no install");
  assert.ok(!k.applied.some((a) => a.includes(KATA_RUNTIME_CLASS)), "no RuntimeClass");
  assert.ok(!k.applied.some((a) => a.includes(KATA_TRIAL_APP)), "no trial");
  assert.match(lines.join("\n"), /a: KVM and no Kata with jr2's handler: `jr2 cluster init` installs it/);
});

test("the converge: no Sandbox node with KVM is the node's-kernel case, a warning that names each node", async () => {
  const k = new FakeKata(["a"]);
  k.reads.a = { kvm: "no", kvmWhy: "/dev/kvm on the node is the device 1:3, not KVM (10:232)", vsockOk: true };
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
  const lines: string[] = [];
  const found = await convergeKata(asKube(k), plan, {
    manifest: m,
    nodes: k.nodes,
    image: "op",
    install: true,
    log: (l) => lines.push(l),
    ...quiet,
  });
  assert.equal(found.case, "node");
  assert.match(
    lines[0]!,
    /^warning: isolation: the node's kernel — no Sandbox node has Kata with jr2's handler, .*`jr2 cluster init` gives each Sandbox a kernel of its own on a node with KVM/,
  );
  assert.match(lines[1]!, /a: \/dev\/kvm on the node is the device 1:3/);
  assert.ok(!k.created.some((a) => a.includes(KATA_INSTALL_DISPATCHER)), "no install");
  assert.ok(!k.applied.some((a) => a.includes(KATA_TRIAL_APP)), "no trial");
});

test("the node's-kernel case names each node of jr2's Kata that is not a Sandbox node now, and why", async () => {
  // b has jr2's Kata and is cordoned, so the one Sandbox node is a, with no KVM.
  const k = new FakeKata(["a"]);
  k.classes = [
    {
      metadata: { name: KATA_RUNTIME_CLASS, annotations: { [KATA_ANNOTATION]: m.version } },
      handler: KATA_RUNTIME_CLASS,
    },
  ];
  k.reads.a = { kvm: "no", kvmWhy: "/dev/kvm on the node is not a character device", vsockOk: true };
  const b: NodeObject = {
    metadata: { name: "b", labels: { [KATA_NODE_LABEL]: "true" } },
    spec: { unschedulable: true },
  };
  const c: NodeObject = { metadata: { name: "c", labels: {} }, spec: { unschedulable: true } };
  const others = [
    { node: b, why: "cordoned (spec.unschedulable)" },
    { node: c, why: "cordoned (spec.unschedulable)" },
  ];
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
  const lines: string[] = [];
  const found = await convergeKata(asKube(k), plan, {
    manifest: m,
    nodes: k.nodes,
    others,
    image: "op",
    install: true,
    log: (l) => lines.push(l),
    ...quiet,
  });
  assert.equal(found.case, "node");
  assert.deepEqual(lines.slice(1), [
    "  a: /dev/kvm on the node is not a character device",
    "  b: has jr2's Kata, and is not a Sandbox node now: cordoned (spec.unschedulable)",
    "  The Kata case comes back at the next `jr2 up` after this node is a Sandbox node again.",
  ]);
  // With no RuntimeClass kata-jr2, a label alone names no node of jr2's Kata.
  const none = new FakeKata(["a"]);
  none.reads.a = k.reads.a;
  const bare = await convergeKata(
    asKube(none),
    await planKata(asKube(none), { nodes: none.nodes, manifest: m, install: true }),
    {
      manifest: m,
      nodes: none.nodes,
      others: [{ node: c, why: "cordoned (spec.unschedulable)" }],
      image: "op",
      install: true,
      log: () => {},
      ...quiet,
    },
  );
  assert.deepEqual(bare, {
    case: "node",
    nodes: [{ node: "a", why: "/dev/kvm on the node is not a character device" }],
  });
});

test("the converge refuses a node that it cannot read, and never takes it for a node with no KVM", async () => {
  const k = new FakeKata(["a"]);
  k.reads.a = "stuck";
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
  await assert.rejects(
    convergeKata(asKube(k), plan, { manifest: m, nodes: k.nodes, image: "op", install: true, log: () => {}, ...quiet }),
    /cannot read whether a Sandbox node has KVM[\s\S]*a: jr2's read of the node failed/,
  );
  assert.equal(k.record, undefined);
});

test("a node with KVM where Kata cannot run is refused with the node, the cause and the fix; a kind node gets the kind config", async () => {
  const k = new FakeKata([
    { metadata: { name: "a" }, spec: { providerID: "kind://docker/jr2/a" } } as unknown as NodeObject,
  ]);
  k.checks.a = "stuck";
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
  await assert.rejects(
    convergeKata(asKube(k), plan, { manifest: m, nodes: k.nodes, image: "op", install: true, log: () => {}, ...quiet }),
    (err: Error) => {
      assert.match(err.message, /a Sandbox node has KVM, and jr2's Kata cannot run a pod there/);
      assert.match(
        err.message,
        /a: a pod on the RuntimeClass kata-jr2 cannot start: FailedCreatePodSandBox \(2 tries\): systemd dbus error/,
      );
      assert.ok(err.message.includes(KIND_CONFIG_URL));
      return true;
    },
  );
});

test("a trial pod whose first sandbox fails passes at the kubelet's next try, and its node is not refused", async () => {
  const k = new FakeKata(["a"]);
  k.checks.a = "late";
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
  const found = await convergeKata(asKube(k), plan, {
    manifest: m,
    nodes: k.nodes,
    image: "op",
    trialNamespace: "jr2-system",
    install: true,
    log: () => {},
    pollMs: 0,
    now: fastClock(),
  });
  assert.equal(found.case, "kata");
  assert.deepEqual(found.case === "kata" ? found.nodes : [], ["a"]);
  assert.equal(k.late.size, 0, "the converge waited past the first failure until the trial pod passed");
});

test("the trial: a pod on the node's kernel, with no guest seccomp or no block device, is a gap; Landlock is no fact of it (ADR-0085)", () => {
  const ended = (message: string) => ({
    pod: { status: { phase: "Succeeded", containerStatuses: [{ state: { terminated: { message } } }] } },
  });
  const read = (g: Record<string, unknown>) =>
    "jr2.kata-trial " +
    JSON.stringify({
      kernel: "6.18.56",
      seccomp: "2",
      landlock: 7,
      emptyDirFs: "ext4",
      emptyDirSource: "/dev/sda",
      ...g,
    });
  assert.equal(kataGapOf("a", ended(read({})), "6.6.87"), undefined);
  assert.match(kataGapOf("a", ended(read({ kernel: "6.6.87" })), "6.6.87")!.why, /node's kernel/);
  assert.match(kataGapOf("a", ended(read({ seccomp: "0" })), "6.6.87")!.why, /seccomp mode 0, not 2/);
  // ADR-0085's trial checks no Landlock, and no code of jr2's confines with it in a Sandbox (ADR-0076): a guest
  // kernel with no Landlock, or an old ABI, passes.
  assert.equal(
    kataGapOf("a", ended(read({ landlock: 0, landlockWhy: "the kernel has no Landlock (ENOSYS)" })), "6.6.87"),
    undefined,
  );
  assert.equal(kataGapOf("a", ended(read({ landlock: 2 })), "6.6.87"), undefined);
  assert.match(
    kataGapOf("a", ended(read({ emptyDirFs: "virtiofs", emptyDirSource: "none" })), "6.6.87")!.why,
    /virtiofs from none, not a block device.*block-plain/,
  );
  assert.match(kataGapOf("a", ended("no line"), "6.6.87")!.why, /no result/);
  // The kernel is the one check that the pod runs in a VM: a node that reports none is a trial gap, not a pass.
  for (const nodeKernel of [undefined, ""]) {
    const gap = kataGapOf("a", ended(read({})), nodeKernel);
    assert.match(gap!.why, /the node reports no kernel version, so the trial cannot tell that the pod runs in a VM/);
    assert.equal(gap!.cause, undefined);
  }
  // A VM that runs and lacks a fact of the guest is a gap of the guest; a pod that never ran in a VM is a trial gap.
  for (const g of [{ seccomp: "0" }, { emptyDirFs: "virtiofs", emptyDirSource: "none" }]) {
    assert.equal(kataGapOf("a", ended(read(g)), "6.6.87")!.cause, "guest");
  }
  assert.equal(kataGapOf("a", ended(read({ kernel: "6.6.87" })), "6.6.87")!.cause, undefined);
  assert.equal(kataGapOf("a", ended("no line"), "6.6.87")!.cause, undefined);
});

test("a gap of the guest gets the fix of the handler or the guest kernel, not the kind config, also on a kind node", () => {
  const guest = kataGapOf(
    "a",
    {
      pod: {
        status: {
          phase: "Succeeded",
          containerStatuses: [
            {
              state: {
                terminated: {
                  message:
                    "jr2.kata-trial " +
                    JSON.stringify({
                      kernel: "6.18.56",
                      seccomp: "1",
                      emptyDirFs: "ext4",
                      emptyDirSource: "/dev/sda",
                    }),
                },
              },
            },
          ],
        },
      },
    },
    "6.6.87",
  )!;
  const msg = kataRefusal([guest], new Set(["a"])).message;
  assert.match(msg, /^kata: a Sandbox node runs jr2's Kata, and its guest lacks what a Sandbox needs/);
  assert.match(msg, /  a: a pod on the RuntimeClass kata-jr2 has the seccomp mode 1, not 2/);
  assert.match(msg, /disable_guest_seccomp = false/);
  assert.doesNotMatch(msg, /Landlock/);
  assert.match(msg, /emptydir_mode = "block-plain"/);
  assert.match(msg, /sandbox\.nodeSelector \(or the nodeSelector of its Node class\) or a taint/);
  assert.doesNotMatch(msg, /kind config file/);
  // A trial gap on a kind node keeps the kind fix.
  const trial = kataRefusal([{ node: "a", why: "cannot start" }], new Set(["a"])).message;
  assert.match(trial, /kind config file/);
});

test("the trial pod reads its guest with /manager guest-read, on jr2's RuntimeClass, with an emptyDir", () => {
  const pod = kataTrialPod({ name: "t", node: "n", image: "op", namespace: "myinst" }) as {
    spec: {
      runtimeClassName: string;
      containers: Array<{ command: string[]; volumeMounts: Array<{ mountPath: string }> }>;
      volumes: Array<{ emptyDir?: unknown }>;
    };
  };
  assert.equal(pod.spec.runtimeClassName, KATA_RUNTIME_CLASS);
  assert.deepEqual(pod.spec.containers[0]!.command, ["/manager", "guest-read", "--emptydir", "/scratch"]);
  assert.equal(pod.spec.containers[0]!.volumeMounts[0]!.mountPath, "/scratch");
  assert.ok(pod.spec.volumes[0]!.emptyDir);
});

test("the trial pod is in the namespace that the converge names and meets Pod Security restricted; the node read stays in jr2-system (ADR-0085)", async () => {
  const pod = kataTrialPod({ name: "t", node: "n", image: "op", namespace: "myinst" }) as Json;
  assert.equal(pod.metadata.namespace, "myinst");
  assert.deepEqual(restrictedViolations(pod as PodLike), [], "the namespace of an Instance admits it");
  // Not a pod of a Sandbox or of the Instance: no role, no pair, no owner, no label of the Instance.
  assert.deepEqual(Object.keys(pod.metadata.labels).sort(), ["app", "app.kubernetes.io/managed-by"]);
  assert.equal(pod.metadata.ownerReferences, undefined);

  const k = new FakeKata([{ metadata: { name: "a", labels: { [KATA_NODE_LABEL]: "true" } } }]);
  k.classes = [jr2Class()];
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
  const found = await convergeKata(asKube(k), plan, {
    manifest: m,
    nodes: k.nodes,
    image: "op",
    log: () => {},
    ...quiet,
    trialNamespace: "myinst",
  });
  assert.equal(found.case, "kata");
  const of = (app: string) => k.podRequests.filter((r) => r.includes(app));
  assert.ok(of(NODE_READ_APP).length > 0 && of(NODE_READ_APP).every((r) => r.includes(" jr2-system/")));
  assert.ok(of(KATA_TRIAL_APP).length > 0);
  for (const r of of(KATA_TRIAL_APP)) assert.match(r, / myinst\//, r);
});

test("a short pod that an interrupted command left is deleted by the next one; a young one, which a command may still wait for, stays (ADR-0085)", async () => {
  const k = new FakeKata([{ metadata: { name: "a", labels: { [KATA_NODE_LABEL]: "true" } } }]);
  k.classes = [jr2Class()];
  const old = new Date(Date.now() - SHORT_POD_LEFT_MS - 60_000).toISOString();
  const young = new Date(Date.now() - 60_000).toISOString();
  k.leftPods = [
    { metadata: { name: "jr2-kata-trial-old", creationTimestamp: old, labels: { app: KATA_TRIAL_APP } } },
    { metadata: { name: "jr2-kata-trial-young", creationTimestamp: young, labels: { app: KATA_TRIAL_APP } } },
    { metadata: { name: "jr2-node-read-old", creationTimestamp: old, labels: { app: NODE_READ_APP } } },
  ];
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
  await convergeKata(asKube(k), plan, {
    manifest: m,
    nodes: k.nodes,
    image: "op",
    log: () => {},
    ...quiet,
    trialNamespace: "myinst",
  });
  const deletes = k.podRequests.filter((r) => r.startsWith("delete ") && /-(old|young)$/.test(r));
  assert.deepEqual(deletes, ["delete jr2-system/jr2-node-read-old", "delete myinst/jr2-kata-trial-old"]);
});

test("from the record alone (operator.manage: false): no Sandbox node read is a refusal that names the nodes and jr2 cluster init, with no pod and no node's-kernel case (ADR-0085)", async () => {
  for (const record of [undefined, { a: factsEntry("old", "no", { kvmWhy: "no /dev/kvm" }) }]) {
    const k = new FakeKata([
      { metadata: { name: "a", uid: "ua" } } as NodeObject,
      { metadata: { name: "b", uid: "ub", labels: { [KATA_NODE_LABEL]: "true" } } } as NodeObject,
    ]);
    k.classes = [jr2Class()];
    if (record) k.record = record;
    const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
    await assert.rejects(
      convergeKata(asKube(k), plan, {
        manifest: m,
        nodes: k.nodes,
        image: "op",
        log: () => {},
        ...quiet,
        fromRecord: true,
      }),
      (err: Error) => {
        assert.match(
          err.message,
          /jr2 has read no Sandbox node: its record jr2-system\/jr2-kata-nodes has no entry of a, b/,
        );
        assert.match(err.message, /The cluster's admin runs `jr2 cluster init`/);
        assert.match(err.message, /Nothing of the Instance was applied/);
        return true;
      },
    );
    assert.deepEqual(k.applied, [], "no pod, and no write of the record");
  }
});

test("from the record alone (operator.manage: false): a Sandbox node that is not read is named, tried when it has Kata, left out when it has none, never taken for a node with no KVM, and its /dev/shm is not judged (ADR-0085)", async () => {
  const k = new FakeKata([
    // jr2's label of sandbox.vsock "warn", as `jr2 cluster init` put it on each (ADR-0085).
    { metadata: { name: "a", uid: "ua", labels: { [KATA_NODE_LABEL]: "true", [WARN]: "true" } } } as NodeObject,
    { metadata: { name: "b", uid: "ub", labels: { [KATA_NODE_LABEL]: "true", [WARN]: "true" } } } as NodeObject,
    { metadata: { name: "c", uid: "uc" } } as NodeObject,
  ]);
  k.classes = [jr2Class()];
  k.record = {
    a: factsEntry("ua", "yes", { vsock: [{ cid: 4294967295, port: 1024, type: "stream" }], shmBytes: 2 ** 42 }),
    // Of another node of that name: not read.
    c: factsEntry("old", "no", { kvmWhy: "no /dev/kvm" }),
  };
  const before = { ...k.record };
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
  const lines: string[] = [];
  const found = await convergeKata(asKube(k), plan, {
    manifest: m,
    nodes: k.nodes,
    image: "op",
    log: (l) => lines.push(l),
    ...quiet,
    trialNamespace: "myinst",
    // A Size that the /dev/shm of a, as the read measured it, holds; b's is not known, and not judged.
    sandboxMemoryBytes: new Map([["b", 2 ** 40]]),
    fromRecord: true,
    vsock: "warn",
  });
  assert.deepEqual(found, {
    case: "kata",
    runtimeClass: KATA_RUNTIME_CLASS,
    nodes: ["a", "b"],
    left: [
      {
        node: "c",
        why: "not read: jr2's record jr2-system/jr2-kata-nodes has no entry of the node; `jr2 cluster init` reads it",
      },
    ],
  });
  // No node read, no write of the record: no pod and no object in jr2-system.
  assert.ok(!k.podRequests.some((r) => r.includes(NODE_READ_APP)), k.podRequests.join("\n"));
  assert.ok(!k.podRequests.some((r) => r.includes(" jr2-system/")), k.podRequests.join("\n"));
  assert.deepEqual(k.record, before);
  // No label: with operator.manage: false, `jr2 cluster init` writes jr2's labels, never `jr2 up`.
  assert.deepEqual(k.labeled, []);
  // The trial tries the node of Kata that is not read, as each other.
  assert.equal(k.podRequests.filter((r) => r === `apply myinst/${KATA_TRIAL_APP}`).length, 2);
  const text = lines.join("\n");
  assert.match(
    text,
    /^kata: not read — jr2's record jr2-system\/jr2-kata-nodes has no entry of the Sandbox nodes b, c\./m,
  );
  assert.match(text, /runs `jr2 cluster init`, which reads each node/);
  assert.match(text, /^vsock: a \(read at 2026-12-01T10:00:00\.000Z\): in the node's network namespace: port 1024\./m);
  assert.match(text, /^vsock: b: not read — jr2's record has no entry of the node/m);
  assert.match(text, /^ {2}left out: c \(not read: /m);
  assert.doesNotMatch(text, /no \/dev\/kvm/, "the entry of another uid is never used");

  // With no node of Kata, a node that is not read is in the node's-kernel case's list as not read, never as no KVM.
  const n = new FakeKata([
    { metadata: { name: "a", uid: "ua" } } as NodeObject,
    { metadata: { name: "c", uid: "uc" } } as NodeObject,
  ]);
  n.record = { a: factsEntry("ua", "no", { kvmWhy: "the node has no /dev/kvm" }) };
  const nodePlan = await planKata(asKube(n), { nodes: n.nodes, manifest: m });
  const nodeCase = await convergeKata(asKube(n), nodePlan, {
    manifest: m,
    nodes: n.nodes,
    image: "op",
    log: () => {},
    ...quiet,
    fromRecord: true,
  });
  assert.deepEqual(nodeCase, {
    case: "node",
    nodes: [
      { node: "a", why: "the node has no /dev/kvm" },
      {
        node: "c",
        why: "not read: jr2's record jr2-system/jr2-kata-nodes has no entry of the node; `jr2 cluster init` reads it",
      },
    ],
  });
  assert.deepEqual(n.applied, [], "no pod and no write");
});

test("a node that the record names, and that has KVM now, is not installed on without the question", async () => {
  const k = new FakeKata([{ metadata: { name: "a", uid: "u" } } as NodeObject]);
  k.record = { a: factsEntry("u", "no", { kvmWhy: "no /dev/kvm" }) };
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
  assert.equal(plan.asks, false);
  await assert.rejects(
    convergeKata(asKube(k), plan, { manifest: m, nodes: k.nodes, image: "op", install: true, log: () => {}, ...quiet }),
    /has KVM now, and no Kata\. jr2 asks before it installs Kata on a node: run `jr2 cluster init` again/,
  );
});

test("a node that another converge installed this version on since the read is not installed on again", async () => {
  const k = new FakeKata(["a"]);
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
  assert.deepEqual(plan.unread, ["a"]);
  // Another converge's install ends between this converge's read and its install.
  k.nodes[0]!.metadata.labels = { [KATA_NODE_LABEL]: "true" };
  k.classes.push({ metadata: { name: "kata-jr2", annotations: { "jr2.dev/kata": m.version } } });
  const lines: string[] = [];
  const found = await convergeKata(asKube(k), plan, {
    manifest: m,
    nodes: k.nodes,
    image: "op",
    install: true,
    log: (l) => lines.push(l),
    ...quiet,
  });
  assert.equal(found.case, "kata");
  assert.ok(!k.created.some((a) => a.includes(KATA_INSTALL_DISPATCHER)), "no second install");
  assert.ok(lines.includes("kata: another converge installed Kata on a"));
});

test("a failed install names the step that failed", async () => {
  const k = new FakeKata(["a"]);
  k.installFails = true;
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
  await assert.rejects(
    convergeKata(asKube(k), plan, { manifest: m, nodes: k.nodes, image: "op", install: true, log: () => {}, ...quiet }),
    /the install of Kata failed[\s\S]*jr2 cluster remove` removes it/,
  );
});

test("vsock lines: the listeners of the node's network namespace, never 'no listener', and a read that failed", () => {
  const nodes = [
    { metadata: { name: "a" } },
    { metadata: { name: "b" } },
    { metadata: { name: "c" } },
    { metadata: { name: "d" }, spec: { providerID: "kind://docker/jr2/d" } },
  ] as NodeObject[];
  const reads = new Map<string, NodeRead>([
    [
      "a",
      {
        kvm: "yes",
        vsockOk: true,
        vsock: [
          { cid: 4294967295, port: 1024, type: "stream" },
          { cid: 2, port: 9, type: "stream" },
        ],
      },
    ],
    ["b", { kvm: "yes", vsockOk: true, vsock: [] }],
    ["c", { kvm: "yes", vsockOk: false, vsockWhy: "the node's kernel lists no vsock socket (ENOENT)" }],
    ["d", { kvm: "yes", vsockOk: true, vsock: [{ cid: 4294967295, port: 50561, type: "stream" }] }],
  ]);
  const lines = vsockLines(nodes, reads);
  assert.deepEqual(lines, [
    "vsock: a: in the node's network namespace: port 1024, 9 (cid 2). The listeners in the network namespace of each pod and container on the node are unknown. A Sandbox on this node can connect to each vsock listener of the node's kernel, and the Fence does not see vsock (ADR-0085)",
    "vsock: b: in the node's network namespace: none. The listeners in the network namespace of each pod and container on the node are unknown. A Sandbox on this node can connect to each vsock listener of the node's kernel, and the Fence does not see vsock (ADR-0085)",
    "vsock: c: unknown — jr2 cannot read the node's vsock listeners (the node's kernel lists no vsock socket (ENOENT))",
    "vsock: d: unknown — a kind node is a container on the host's kernel. In the node's network namespace: port 50561. The listeners of the host and of each other container and pod are unknown. A Sandbox there can connect to each vsock listener of the host's kernel, and the Fence does not see vsock (ADR-0085)",
  ]);
  // The read sees one network namespace: no line says that a node has no listener, and none sends a person to `ss`.
  for (const line of lines) {
    assert.doesNotMatch(line, /no listener/);
    assert.doesNotMatch(line, /\bss\b/);
  }
});

test("the removal: jr2's Kata goes by kata-deploy's cleanup, then the objects and jr2's node labels; a Kata of another owner stays", async () => {
  const k = new FakeKata([
    "a",
    { metadata: { name: "b", labels: { [WARN]: "true", [ISOLATED]: "true", other: "x" } } } as NodeObject,
  ]);
  k.classes = [
    {
      metadata: { name: KATA_RUNTIME_CLASS, annotations: { [KATA_ANNOTATION]: m.version } },
      handler: KATA_RUNTIME_CLASS,
    },
  ];
  const lines: string[] = [];
  await uninstallKata(asKube(k), { log: (l) => lines.push(l), ...quiet });
  assert.ok(k.applied[0]!.includes("kata-deploy-cleanup-dispatcher"));
  assert.equal(k.deletedManifests.length, 2);
  assert.ok(k.deletedManifests[1]!.includes(KATA_INSTALL_DISPATCHER));
  assert.match(lines.at(-1)!, /imports = \[\]/);
  assert.match(lines.at(-1)!, /\/run\/lock with the empty file kata-deploy\.lock/);
  assert.match(lines.at(-1)!, /the empty folder \/run\/kata, \/run\/kata-containers\/shared\/direct-volumes with /);
  assert.ok(lines.at(-1)!.includes(KATA_DIRECT_VOLUME_FOLDERS));
  assert.match(lines.at(-1)!, /vhost_vsock, and vsock_diag, which jr2's read of each node loads/);
  // jr2's labels of the sandbox.vsock values go with its Kata (ADR-0085); a label of another owner stays.
  assert.deepEqual([...k.labeled].sort(), [`b ${ISOLATED}-`, `b ${WARN}-`]);
  assert.deepEqual(k.nodes[1]!.metadata.labels, { other: "x" });
  const other = new FakeKata(["a"]);
  other.classes = [{ metadata: { name: KATA_RUNTIME_CLASS }, handler: KATA_RUNTIME_CLASS }];
  await uninstallKata(asKube(other), { log: () => {}, ...quiet });
  assert.deepEqual(other.applied, []);
  assert.deepEqual(other.deletedManifests, []);
});

const jr2Class = () => ({
  metadata: { name: KATA_RUNTIME_CLASS, annotations: { [KATA_ANNOTATION]: m.version } },
  handler: KATA_RUNTIME_CLASS,
});
const handlers = (...names: string[]) => ({ runtimeHandlers: names.map((name) => ({ name })) });

test("a node of jr2's Kata whose containerd lists no handler kata-jr2 is asked for, installed on again, and tried", async () => {
  const k = new FakeKata([
    { metadata: { name: "a", labels: { [KATA_NODE_LABEL]: "true" } }, status: handlers("", "runc") } as NodeObject,
    {
      metadata: { name: "b", labels: { [KATA_NODE_LABEL]: "true" } },
      status: handlers("", KATA_RUNTIME_CLASS, "runc"),
    } as NodeObject,
    // A container runtime that lists no handler: jr2 cannot see it, and the trial does.
    { metadata: { name: "c", labels: { [KATA_NODE_LABEL]: "true" } } } as NodeObject,
  ]);
  k.classes = [jr2Class()];
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
  assert.deepEqual(plan.noHandler, ["a"]);
  assert.equal(plan.asks, true);
  const said = describeKataInstall(plan, m)!.join("\n");
  assert.match(said, /reads each of a with a short pod/);
  assert.match(said, /again on a: containerd there lists no runtime handler kata-jr2/);
  assert.doesNotMatch(said, /updates jr2's Kata/);
  const lines: string[] = [];
  const found = await convergeKata(asKube(k), plan, {
    manifest: m,
    nodes: k.nodes,
    image: "op",
    install: true,
    log: (l) => lines.push(l),
    ...quiet,
  });
  assert.equal(found.case, "kata");
  assert.deepEqual(
    k.created.filter((c) => c.includes(KATA_INSTALL_DISPATCHER)).map((c) => /--nodes=([^"]+)"/.exec(c)![1]),
    ["a"],
  );
  assert.ok(lines.includes("kata: installed"));
  // The next converge finds the handler, and asks nothing.
  assert.equal((await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true })).asks, false);
});

test("a Kata of another owner on a node with no KVM is refused for that cause, and not tried there", async () => {
  const k = new FakeKata([
    { metadata: { name: "a", labels: { [KATA_NODE_LABEL]: "true" } } } as NodeObject,
    { metadata: { name: "b", labels: { [KATA_NODE_LABEL]: "true" } } } as NodeObject,
  ]);
  k.classes = [{ metadata: { name: KATA_RUNTIME_CLASS }, handler: KATA_RUNTIME_CLASS }];
  k.reads.b = { kvm: "no", kvmWhy: "/dev/kvm on the node is not a character device", vsockOk: true };
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
  assert.equal(plan.owner, "foreign");
  await assert.rejects(
    convergeKata(asKube(k), plan, { manifest: m, nodes: k.nodes, image: "op", install: true, log: () => {}, ...quiet }),
    (err: Error) => {
      assert.match(
        err.message,
        /^kata: a Sandbox node has Kata and no KVM, so the RuntimeClass kata-jr2 places Sandboxes where they cannot start/,
      );
      assert.match(err.message, /\n {2}b: \/dev\/kvm on the node is not a character device\n/);
      assert.match(
        err.message,
        /The owner of that Kata removes it from the node, or the node leaves the Sandbox nodes/,
      );
      assert.doesNotMatch(err.message, /has KVM/);
      assert.ok(!err.message.includes(KIND_CONFIG_URL));
      return true;
    },
  );
  const tried = [...k.applied].filter((a) => a.includes(KATA_TRIAL_APP)).join("\n");
  assert.ok(tried.includes('"nodeName":"a"') && !tried.includes('"nodeName":"b"'), "the trial on a only");
  assert.equal(k.created.length, 0, "nothing installed");
});

test("a Kata of another owner whose containerd lists no handler kata-jr2 is refused for that cause, and never changed", async () => {
  const k = new FakeKata([
    { metadata: { name: "a", labels: { [KATA_NODE_LABEL]: "true" } }, status: handlers("", "runc") } as NodeObject,
  ]);
  k.classes = [{ metadata: { name: KATA_RUNTIME_CLASS }, handler: KATA_RUNTIME_CLASS }];
  k.checks.a = "stuck";
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
  assert.equal(plan.asks, false);
  await assert.rejects(
    convergeKata(asKube(k), plan, { manifest: m, nodes: k.nodes, image: "op", install: true, log: () => {}, ...quiet }),
    (err: Error) => {
      assert.match(
        err.message,
        /has the label katacontainers\.io\/kata-runtime of a Kata that jr2 did not install, and its containerd lists no runtime handler kata-jr2/,
      );
      assert.match(err.message, /its owner installs it again on the node/);
      return true;
    },
  );
  assert.equal(k.created.length, 0, "jr2 never changes a Kata of another owner");
});

test("a node with KVM whose /dev/shm cannot hold one VM of the largest Size is refused before the install", async () => {
  const k = new FakeKata([
    { metadata: { name: "a" }, spec: { providerID: "kind://docker/jr2/a" } } as unknown as NodeObject,
  ]);
  k.reads.a = { kvm: "yes", vsock: [], vsockOk: true, shmBytes: 64 * 2 ** 20 };
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
  const overhead = kataGuestOverheadBytes(m);
  assert.ok(overhead > 0);
  await assert.rejects(
    convergeKata(asKube(k), plan, {
      manifest: m,
      nodes: k.nodes,
      image: "op",
      install: true,
      sandboxMemoryBytes: new Map([["a", 2 * 2 ** 30]]),
      log: () => {},
      ...quiet,
    }),
    (err: Error) => {
      assert.match(
        err.message,
        /a Sandbox node has KVM, and a \/dev\/shm too small for the memory of one Sandbox's VM/,
      );
      assert.ok(
        err.message.includes(
          `a: /dev/shm holds 64 MiB, and the VM of a Sandbox of the largest Size that can run there needs ${2048 + overhead / 2 ** 20} MiB (2 GiB and ${overhead / 2 ** 20} MiB for the guest's own use)`,
        ),
        err.message,
      );
      assert.match(err.message, /df -h \/dev\/shm/);
      return true;
    },
  );
  assert.equal(k.created.length, 0, "nothing installed");
  // Room for the VM, or a size that the read could not measure: the converge goes on.
  for (const shm of [3 * 2 ** 30, undefined]) {
    const ok = new FakeKata(["a"]);
    ok.reads.a = { kvm: "yes", vsock: [], vsockOk: true, ...(shm !== undefined ? { shmBytes: shm } : {}) };
    const p = await planKata(asKube(ok), { nodes: ok.nodes, manifest: m, install: true });
    const found = await convergeKata(asKube(ok), p, {
      manifest: m,
      nodes: ok.nodes,
      image: "op",
      install: true,
      sandboxMemoryBytes: new Map([["a", 2 * 2 ** 30]]),
      log: () => {},
      ...quiet,
    });
    assert.equal(found.case, "kata");
  }
});

test("the install deletes only the finished dispatcher that it read: another converge's new one stays, and its nodes are not installed again", async () => {
  const k = new FakeKata(["a"]);
  // An earlier install's finished dispatcher.
  k.dispatch(JSON.parse(kataObjects(m, "install", { nodes: ["x"] })).items.at(-1));
  const old = k.jobs.get(KATA_INSTALL_DISPATCHER)!.metadata.uid;
  // Between this converge's read and its delete, another converge deletes that one and installs on a.
  k.beforeDeleteIf = () => {
    k.beforeDeleteIf = undefined;
    k.jobs.delete(KATA_INSTALL_DISPATCHER);
    k.classes = [jr2Class()];
    k.dispatch(JSON.parse(kataObjects(m, "install", { nodes: ["a"] })).items.at(-1));
  };
  const lines: string[] = [];
  await installKata(asKube(k), { manifest: m, nodes: ["a"], log: (l) => lines.push(l), ...quiet });
  const now = k.jobs.get(KATA_INSTALL_DISPATCHER)!;
  assert.notEqual(now.metadata.uid, old);
  assert.ok(!k.deleted.includes(`job/${KATA_INSTALL_DISPATCHER}`), "the other converge's dispatcher stays");
  assert.equal(k.created.length, 0, "no second install");
  assert.ok(lines.includes("kata: another converge installed Kata on a"));
});

test("the install creates its dispatcher: when another converge created one first, it waits for that one and reads again", async () => {
  const k = new FakeKata(["a"]);
  // The other converge's install ends, and that converge puts the version on jr2's RuntimeClass.
  k.beforeCreate = () => {
    k.beforeCreate = undefined;
    k.dispatch(JSON.parse(kataObjects(m, "install", { nodes: ["a"] })).items.at(-1));
    k.classes = [jr2Class()];
  };
  const lines: string[] = [];
  await installKata(asKube(k), { manifest: m, nodes: ["a"], log: (l) => lines.push(l), ...quiet });
  assert.equal(k.created.length, 1, "one create, which found the other converge's dispatcher");
  assert.equal(k.jobs.get(KATA_INSTALL_DISPATCHER)!.metadata.uid, "job-1");
  assert.ok(lines.includes("kata: another converge started an install first; waiting for it, then reading again"));
  assert.ok(lines.includes("kata: another converge installed Kata on a"));
  // With the earlier dispatcher finished and this converge alone, it deletes that one by its uid and creates its own.
  const alone = new FakeKata(["b"]);
  alone.dispatch(JSON.parse(kataObjects(m, "install", { nodes: ["x"] })).items.at(-1));
  await installKata(asKube(alone), { manifest: m, nodes: ["b"], log: () => {}, ...quiet });
  assert.deepEqual(alone.deleted, [`job/${KATA_INSTALL_DISPATCHER}`]);
  assert.equal(alone.jobs.get(KATA_INSTALL_DISPATCHER)!.metadata.uid, "job-2");
  assert.equal(alone.nodes[0]!.metadata.labels?.[KATA_NODE_LABEL], "true");
});

test("caseLines of the Kata case name each node left out", () => {
  assert.deepEqual(caseLines({ case: "kata", runtimeClass: KATA_RUNTIME_CLASS, nodes: ["a", "b"], left: [] }), [
    "isolation: a kernel of its own — each Sandbox runs on jr2's RuntimeClass kata-jr2, on the Sandbox nodes a, b",
  ]);
});

/** The install's dispatcher Job of the shipped manifest, for a node list. */
const dispatcherFor = (nodes: string[]): Json => JSON.parse(kataObjects(m, "install", { nodes })).items.at(-1);
const versionOf = (k: FakeKata) =>
  k.classes.find((c) => c.metadata.name === KATA_RUNTIME_CLASS)?.metadata.annotations?.[KATA_ANNOTATION];

test("a Sandbox node with KVM is never the node's-kernel case: with a Kata of another owner on no Sandbox node, the converge refuses and names the node", async () => {
  const k = new FakeKata(["a"]);
  k.classes = [{ metadata: { name: KATA_RUNTIME_CLASS }, handler: KATA_RUNTIME_CLASS }];
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
  assert.equal(plan.owner, "foreign");
  const lines: string[] = [];
  await assert.rejects(
    convergeKata(asKube(k), plan, {
      manifest: m,
      nodes: k.nodes,
      image: "op",
      install: true,
      log: (l) => lines.push(l),
      ...quiet,
    }),
    (err: Error) => {
      assert.match(
        err.message,
        /^kata: a Sandbox node has KVM and no Kata, and no Sandbox node has the Kata that jr2 did not install; the node's-kernel case is only for a node with no KVM \(ADR-0085\):\n {2}a: the node has no label katacontainers\.io\/kata-runtime of the Kata that jr2 did not install\n/,
      );
      assert.match(err.message, /Its owner installs that Kata on the node/);
      return true;
    },
  );
  assert.ok(
    !lines.some((l) => /no Sandbox node has Kata with jr2's handler/.test(l)),
    "no false line of the node's-kernel case",
  );
  assert.equal(k.created.length, 0, "jr2 never installs over a Kata of another owner");
  // With that Kata on another Sandbox node, the case is the Kata case, and the node is left out with its cause.
  const two = new FakeKata([{ metadata: { name: "b", labels: { [KATA_NODE_LABEL]: "true" } } } as NodeObject, "a"]);
  two.classes = k.classes;
  const found = await convergeKata(
    asKube(two),
    await planKata(asKube(two), { nodes: two.nodes, manifest: m, install: true }),
    {
      manifest: m,
      nodes: two.nodes,
      image: "op",
      install: true,
      log: () => {},
      ...quiet,
    },
  );
  assert.deepEqual(found, {
    case: "kata",
    runtimeClass: KATA_RUNTIME_CLASS,
    nodes: ["b"],
    left: [{ node: "a", why: "no Kata on the node" }],
  });
});

test("a node with KVM that has no label of jr2's Kata after the install is refused, also beside a node where the install passed", async () => {
  for (const nodes of [["a"], ["b", "a"]]) {
    const k = new FakeKata(nodes);
    k.noLabel = ["a"];
    const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
    const lines: string[] = [];
    await assert.rejects(
      convergeKata(asKube(k), plan, {
        manifest: m,
        nodes: k.nodes,
        image: "op",
        install: true,
        log: (l) => lines.push(l),
        ...quiet,
      }),
      (err: Error) => {
        assert.match(
          err.message,
          /^kata: a Sandbox node has KVM and no Kata with jr2's handler after the install, and the node's-kernel case is only for a node with no KVM \(ADR-0085\):\n {2}a: the install of this converge ended, and the node has no label katacontainers\.io\/kata-runtime\n/,
        );
        assert.match(err.message, /run `jr2 cluster init` again: it asks, and installs Kata on the node again/);
        return true;
      },
    );
    assert.ok(!lines.some((l) => /^(warning: )?isolation:/.test(l)), `no case is printed (${nodes.join(",")})`);
  }
});

test("an upgrade whose install fails leaves jr2's RuntimeClass naming no version: the next converge asks, and a converge after it installs again", async () => {
  const k = new FakeKata([{ metadata: { name: "a", labels: { [KATA_NODE_LABEL]: "true" } } } as NodeObject]);
  k.classes = [
    {
      metadata: { name: KATA_RUNTIME_CLASS, annotations: { [KATA_ANNOTATION]: "4.3.1-000000000000" } },
      handler: KATA_RUNTIME_CLASS,
    },
  ];
  k.installFails = true;
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
  assert.equal(plan.current, false);
  await assert.rejects(
    convergeKata(asKube(k), plan, { manifest: m, nodes: k.nodes, image: "op", install: true, log: () => {}, ...quiet }),
    /the install of Kata failed[\s\S]*it asks, and applies the install again/,
  );
  assert.match(
    versionOf(k),
    /^installing [0-9a-f]{12}$/,
    "the RuntimeClass names no version while the install has not passed",
  );
  const next = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
  assert.equal(next.current, false);
  assert.equal(next.asks, true);
  assert.match(describeKataInstall(next, m)![0]!, /updates jr2's Kata/);
  // A converge that reads the cluster now, as one that waited for the failed install does, does not take node a for
  // a node of this version: it installs there, and then the RuntimeClass names the version.
  k.installFails = false;
  const lines: string[] = [];
  await installKata(asKube(k), { manifest: m, nodes: ["a"], log: (l) => lines.push(l), ...quiet });
  assert.ok(!lines.some((l) => l.startsWith("kata: another converge installed")));
  assert.ok(lines.includes("kata: installed"));
  assert.equal(k.created.filter((c) => c.includes(KATA_INSTALL_DISPATCHER)).length, 2);
  const applied = JSON.parse(k.applied.at(-1)!) as { items: Json[] };
  assert.match(
    applied.items.find((o) => o.kind === "RuntimeClass")!.metadata.annotations[KATA_ANNOTATION],
    /^installing [0-9a-f]{12}$/,
    "the apply before the dispatcher names no version",
  );
  // The dispatcher lists its nodes and the token of its install.
  const claim = JSON.parse(k.created.at(-1)!) as Json;
  assert.equal(claim.metadata.annotations[KATA_NODES_ANNOTATION], "a");
  // It stays after it ends: the record of a Complete install for a later converge, which the chart's TTL would delete.
  assert.ok(claim.spec.template, "the dispatcher keeps its pod template");
  assert.ok(!("ttlSecondsAfterFinished" in claim.spec), "the dispatcher has no TTL");
  assert.equal(
    `${KATA_INSTALLING} ${claim.metadata.annotations[KATA_TOKEN_ANNOTATION]}`,
    applied.items.find((o) => o.kind === "RuntimeClass")!.metadata.annotations[KATA_ANNOTATION],
  );
  assert.equal(versionOf(k), m.version, "the version, after the dispatcher ended Complete");
  assert.equal((await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true })).asks, false);
});

test("an install of this version keeps the version on jr2's RuntimeClass: it only adds nodes", async () => {
  const k = new FakeKata([{ metadata: { name: "b", labels: { [KATA_NODE_LABEL]: "true" } } } as NodeObject, "a"]);
  k.classes = [jr2Class()];
  await installKata(asKube(k), { manifest: m, nodes: ["a"], log: () => {}, ...quiet });
  const applied = JSON.parse(k.applied.at(-1)!) as { items: Json[] };
  assert.equal(applied.items.find((o) => o.kind === "RuntimeClass")!.metadata.annotations[KATA_ANNOTATION], m.version);
  assert.deepEqual(k.replaced, [], "no stamp");
});

/** The world after an install of this version on `nodes` ended Complete, and its converge stopped before it named
 * the version: the dispatcher lists its nodes and token "t1", and jr2's RuntimeClass says `installing t1`. */
function stoppedAfterInstall(k: FakeKata, nodes: string[]): void {
  const job = dispatcherFor(nodes);
  job.metadata.annotations = {
    ...job.metadata.annotations,
    [KATA_NODES_ANNOTATION]: nodes.join(","),
    [KATA_TOKEN_ANNOTATION]: "t1",
  };
  k.dispatch(job);
  k.classes = [
    {
      metadata: { name: KATA_RUNTIME_CLASS, resourceVersion: "4", annotations: { [KATA_ANNOTATION]: "installing t1" } },
      handler: KATA_RUNTIME_CLASS,
    },
  ];
}

test("an install of this version that ended Complete, whose converge stopped before it named the version: the next jr2 up asks nothing, names it, and installs on no node again", async () => {
  const k = new FakeKata(["a"]);
  stoppedAfterInstall(k, ["a"]);
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m, install: true });
  assert.equal(plan.current, true);
  assert.equal(plan.stamp, "t1");
  assert.equal(plan.asks, false);
  assert.equal(describeKataInstall(plan, m), undefined, "no question to update to the version that is installed");
  const lines: string[] = [];
  const found = await convergeKata(asKube(k), plan, {
    manifest: m,
    nodes: k.nodes,
    image: "op",
    install: true,
    log: (l) => lines.push(l),
    ...quiet,
  });
  assert.equal(found.case, "kata");
  assert.equal(k.created.length, 0, "no install again");
  assert.equal(versionOf(k), m.version);
  assert.ok(lines.some((l) => /^kata: the install of .* ended Complete .*; this converge named it$/.test(l)));
  // A dispatcher whose list leaves out a node with the label proves nothing for that node: the converge asks.
  const part = new FakeKata([{ metadata: { name: "b", labels: { [KATA_NODE_LABEL]: "true" } } } as NodeObject, "a"]);
  stoppedAfterInstall(part, ["a"]);
  const asked = await planKata(asKube(part), { nodes: part.nodes, manifest: m, install: true });
  assert.equal(asked.current, false);
  assert.equal(asked.stamp, undefined);
  // A token that is not the RuntimeClass's (another install applied it since) names nothing.
  const other = new FakeKata(["a"]);
  stoppedAfterInstall(other, ["a"]);
  other.classes[0]!.metadata.annotations[KATA_ANNOTATION] = "installing t2";
  assert.equal((await planKata(asKube(other), { nodes: other.nodes, manifest: m, install: true })).current, false);
});

test("the install does not install again on the nodes of a dispatcher of this version that ended Complete: it names the version when they are all its nodes, and installs on the others", async () => {
  const k = new FakeKata(["a"]);
  stoppedAfterInstall(k, ["a"]);
  const lines: string[] = [];
  await installKata(asKube(k), { manifest: m, nodes: ["a"], log: (l) => lines.push(l), ...quiet });
  assert.equal(k.created.length, 0, "no second install");
  assert.ok(lines.includes("kata: another converge installed Kata on a"));
  assert.equal(versionOf(k), m.version);
  // Node b has the label of an older version, and is not in the list of that dispatcher: the install is on b alone.
  const part = new FakeKata([{ metadata: { name: "b", labels: { [KATA_NODE_LABEL]: "true" } } } as NodeObject, "a"]);
  stoppedAfterInstall(part, ["a"]);
  await installKata(asKube(part), { manifest: m, nodes: ["a", "b"], log: () => {}, ...quiet });
  assert.deepEqual(
    part.created.map((c) => /--nodes=([^"]+)"/.exec(c)![1]),
    ["b"],
  );
  assert.equal(versionOf(part), m.version);
});

test("an install whose RuntimeClass another install applied after this one's read does not name its version (ADR-0085)", async () => {
  const k = new FakeKata([{ metadata: { name: "a", labels: { [KATA_NODE_LABEL]: "true" } } } as NodeObject]);
  k.classes = [
    {
      metadata: { name: KATA_RUNTIME_CLASS, annotations: { [KATA_ANNOTATION]: "4.3.1-000000000000" } },
      handler: KATA_RUNTIME_CLASS,
    },
  ];
  // After this install's dispatcher ended and before its write of the version, the install of an older Kit deletes
  // that dispatcher and applies the RuntimeClass with its own token.
  k.beforeReplace = () => {
    k.beforeReplace = undefined;
    k.jobs.delete(KATA_INSTALL_DISPATCHER);
    const items = (JSON.parse(kataObjects(m, "install", { nodes: ["a"] })) as { items: Json[] }).items;
    const rc = items.find((o) => o.kind === "RuntimeClass")!;
    rc.metadata.annotations[KATA_ANNOTATION] = "installing old";
    void k.apply({ manifest: JSON.stringify(rc) });
  };
  const lines: string[] = [];
  await installKata(asKube(k), { manifest: m, nodes: ["a"], log: (l) => lines.push(l), ...quiet });
  assert.equal(versionOf(k), "installing old", "the RuntimeClass keeps the value of the later install");
  assert.ok(lines.some((l) => l.startsWith("kata: another install changed jr2's RuntimeClass kata-jr2")));
});

test("a read of the dispatcher that fails while kata-deploy restarts containerd is read again, never taken for a Job that went", async () => {
  const k = new FakeKata(["a"]);
  k.beforeCreate = () => {
    k.readFails.job = 1;
  };
  const lines: string[] = [];
  await installKata(asKube(k), { manifest: m, nodes: ["a"], log: (l) => lines.push(l), ...quiet });
  assert.ok(lines.includes("kata: installed"));
  // A read that fails for each try stops the install with kubectl's cause.
  const down = new FakeKata(["a"]);
  down.beforeCreate = () => {
    down.readFails.job = 99;
  };
  await assert.rejects(
    installKata(asKube(down), { manifest: m, nodes: ["a"], log: () => {}, ...quiet }),
    /^Error: kata: jr2 cannot read the job kube-system\/kata-deploy-install-dispatcher \(Unable to connect to the server/,
  );
});

test("an install of another converge that does not end stops this converge after one wait, with the Job to read", async () => {
  const k = new FakeKata(["a"]);
  k.dispatch(dispatcherFor(["x"]), false);
  await assert.rejects(
    installKata(asKube(k), { manifest: m, nodes: ["a"], log: () => {}, ...quiet }),
    /^Error: kata: the install of another converge, the Job kube-system\/kata-deploy-install-dispatcher, did not end in 900 s/,
  );
  assert.equal(k.created.length, 0);
});

test("the removal waits through a read that fails, and never stops jr2 down --all: each step that fails is a warning, and the objects of the install stay until the cleanup passed", async () => {
  const jr2s = () => {
    const k = new FakeKata(["a"]);
    k.classes = [jr2Class()];
    return k;
  };
  // A read of the cleanup's Job that fails once: the removal waits for the cleanup, then removes the objects.
  const blip = jr2s();
  blip.readFails.job = 1;
  const lines: string[] = [];
  await uninstallKata(asKube(blip), { log: (l) => lines.push(l), ...quiet });
  assert.ok(!lines.some((l) => l.startsWith("warning:")), lines.join("\n"));
  assert.equal(blip.deletedManifests.length, 2);
  assert.match(lines.at(-1)!, /^kata: removed\./);

  // The cleanup cannot be applied, or it fails: a warning, and the objects of the install stay.
  for (const [what, set, said] of [
    [
      "apply",
      (k: FakeKata) => (k.refuse = (s) => s.includes("kata-deploy-cleanup-dispatcher")),
      /did not run to its end \(error: jobs\.batch "x" is forbidden/,
    ],
    ["failed", (k: FakeKata) => (k.cleanupFails = true), /^warning: kata-deploy's cleanup failed\./],
  ] as const) {
    const k = jr2s();
    set(k);
    const out: string[] = [];
    await uninstallKata(asKube(k), { log: (l) => out.push(l), ...quiet });
    const warning = out.find((l) => l.startsWith("warning:")) ?? "";
    assert.match(warning, said, what);
    assert.match(warning, /jr2 keeps the objects of its Kata install, with the RuntimeClass kata-jr2/, what);
    assert.match(warning, /a later `jr2 down --all` on this cluster runs the cleanup again/, what);
    assert.deepEqual(k.deletedManifests, [], what);
    assert.ok(!out.some((l) => l.startsWith("kata: removed")), what);
  }

  // A delete of the install's objects that fails: a warning that names each object to delete.
  const kept = jr2s();
  kept.refuse = (s) => s.includes(KATA_INSTALL_DISPATCHER);
  const out: string[] = [];
  await uninstallKata(asKube(kept), { log: (l) => out.push(l), ...quiet });
  assert.match(
    out.find((l) => l.startsWith("warning:")) ?? "",
    /^warning: jr2 could not delete each object of kata-deploy's install \(error: the server has asked[^)]*\); delete those that stay with kubectl: .*RuntimeClass kata-jr2/,
  );
  assert.ok(!out.some((l) => l.startsWith("kata: removed")));

  // A read of jr2's RuntimeClass that fails for each try: nothing is removed, and the warning says so.
  const blind = jr2s();
  blind.readFails.runtimeclass = 99;
  const said: string[] = [];
  await uninstallKata(asKube(blind), { log: (l) => said.push(l), ...quiet });
  assert.match(
    said[0]!,
    /^warning: jr2 cannot read whether it installed Kata Containers \(kata: jr2 cannot read the runtimeclass kata-jr2/,
  );
  assert.deepEqual(blind.applied, []);
});

test("vsockIsolationOf judges the dialer pod strictly: must run in a VM with seccomp 0 (ADR-0085)", () => {
  const mk = (msg: string) => ({
    pod: { status: { phase: "Succeeded", containerStatuses: [{ state: { terminated: { message: msg } } }] } },
  });
  const listening = { ended: mk('jr2.vsock-control {"port":41234,"listening":true,"accepted":0}'), port: 41234 };
  assert.deepEqual(
    vsockIsolationOf(
      mk('jr2.vsock-dial {"kernel":"6.18.56","seccomp":"0","outcome":"refused","why":"refused"}'),
      "6.6.87",
      listening,
    ),
    { isolated: true, why: "refused; the listener answered the control after the dial and accepted nothing" },
  );
  assert.deepEqual(
    vsockIsolationOf(
      mk('jr2.vsock-dial {"kernel":"6.18.56","seccomp":"0","outcome":"connected","matched":true,"why":"reached host"}'),
      "6.6.87",
    ),
    { isolated: false, why: "reached host" },
  );
  // Same kernel as node: did not prove VM isolation.
  assert.equal(
    vsockIsolationOf(mk('jr2.vsock-dial {"kernel":"6.6.87","seccomp":"0","outcome":"refused"}'), "6.6.87", listening)
      .isolated,
    undefined,
  );
  // Seccomp mode 2 (filtered): refusal could be guest seccomp, not VMM/host isolation.
  assert.equal(
    vsockIsolationOf(mk('jr2.vsock-dial {"kernel":"6.18.56","seccomp":"2","outcome":"refused"}'), "6.6.87", listening)
      .isolated,
    undefined,
  );
  // Error outcome (EPERM, or a connect with no answer in its bound): never taken for isolated.
  for (const why of ["EPERM", "connect to host vsock cid 2 port 41234 got no answer in 5s"]) {
    assert.equal(
      vsockIsolationOf(
        mk(`jr2.vsock-dial {"kernel":"6.18.56","seccomp":"0","outcome":"error","why":"${why}"}`),
        "6.6.87",
        listening,
      ).isolated,
      undefined,
    );
  }
  // The outcome of an older dialer ("isolated", from the errno alone) is no result.
  assert.equal(
    vsockIsolationOf(mk('jr2.vsock-dial {"kernel":"6.18.56","seccomp":"0","outcome":"isolated"}'), "6.6.87", listening)
      .isolated,
    undefined,
  );
});

// Red team v0.12.0, H-10 and D-1: an isolated host and a port with no listener both answer a guest's connect with a
// reset. A refusal is the proof only with the control of the listener after the dial (ADR-0085).
test("vsockIsolationOf: a refused dial is isolated only when the listener answered the control after it", () => {
  const mk = (msg: string) => ({
    pod: { status: { phase: "Succeeded", containerStatuses: [{ state: { terminated: { message: msg } } }] } },
  });
  const refused = mk(
    'jr2.vsock-dial {"kernel":"6.18.56","seccomp":"0","outcome":"refused","why":"connect to host vsock cid 2 port 41234 refused (connection reset by peer)"}',
  );
  const judge = (control?: Parameters<typeof vsockIsolationOf>[2]) => vsockIsolationOf(refused, "6.6.87", control);
  const control = (line: string, port = 41234) => ({ ended: mk(line), port });
  const cases: Array<[string, ReturnType<typeof vsockIsolationOf>]> = [
    ["no control", judge()],
    ["a control pod that could not start", judge({ ended: { stuck: "FailedMount: x" }, port: 41234 })],
    ["a control with no result", judge(control("nothing"))],
    [
      "a listener that is gone",
      judge(control('jr2.vsock-control {"listening":false,"accepted":0,"error":"connect: connection refused"}')),
    ],
    [
      "a socket that does not listen",
      judge(control('jr2.vsock-control {"port":41234,"listening":false,"accepted":0}')),
    ],
    ["another listener's port", judge(control('jr2.vsock-control {"port":9,"listening":true,"accepted":0}'))],
    [
      "a listener that accepted from the host",
      judge(control('jr2.vsock-control {"port":41234,"listening":true,"accepted":1,"peers":[1]}')),
    ],
  ];
  for (const [what, got] of cases) {
    assert.equal(got.isolated, undefined, `${what}: ${JSON.stringify(got)}`);
    assert.match(got.why, /connection reset by peer/, what);
  }
  assert.deepEqual(judge(control('jr2.vsock-control {"port":41234,"listening":true,"accepted":1,"peers":[3]}')), {
    isolated: false,
    why: "the host vsock listener on port 41234 accepted a connection from the guest cid 3",
  });
  assert.equal(judge(control('jr2.vsock-control {"port":41234,"listening":true,"accepted":0}')).isolated, true);
});

test("vsockListenPod, vsockDialPod and vsockControlPod are non-root with zero capabilities in jr2-system (ADR-0085)", () => {
  const listen = vsockListenPod({ name: "l", node: "a", image: "op", token: "tok" }) as Json;
  assert.equal(listen.metadata.namespace, "jr2-system");
  assert.equal(listen.spec.hostNetwork, true);
  assert.equal(listen.spec.securityContext.runAsNonRoot, true);
  assert.equal(listen.spec.securityContext.seccompProfile.type, "Unconfined");
  assert.deepEqual(listen.spec.containers[0].securityContext.capabilities.drop, ["ALL"]);
  const dial = vsockDialPod({ name: "d", node: "a", image: "op", port: 41234, token: "tok" }) as Json;
  // The listener outlives the dialer's bound and the control's after it.
  const life = Number(String(listen.spec.containers[0].command.at(-1)).replace(/s$/, ""));
  assert.ok(life > dial.spec.activeDeadlineSeconds * 2, `the listener serves ${life} s`);
  assert.ok(listen.spec.activeDeadlineSeconds > life);
  assert.equal(dial.metadata.namespace, "jr2-system");
  assert.equal(dial.spec.runtimeClassName, KATA_RUNTIME_CLASS);
  assert.equal(dial.spec.hostNetwork, undefined);
  assert.equal(dial.spec.securityContext.runAsNonRoot, true);
  assert.equal(dial.spec.securityContext.seccompProfile.type, "Unconfined");
  assert.deepEqual(dial.spec.containers[0].securityContext.capabilities.drop, ["ALL"]);
  const control = vsockControlPod({ name: "c", node: "a", image: "op", port: 40001, token: "tok" }) as Json;
  assert.equal(control.metadata.namespace, "jr2-system");
  assert.equal(control.spec.hostNetwork, true);
  assert.equal(control.spec.runtimeClassName, undefined);
  assert.equal(control.spec.securityContext.seccompProfile.type, "RuntimeDefault");
  assert.deepEqual(control.spec.containers[0].securityContext.capabilities.drop, ["ALL"]);
  assert.deepEqual(control.spec.containers[0].command, [
    "/manager",
    "vsock-control",
    "--port",
    "40001",
    "--token",
    "tok",
  ]);
});

test("trialVsockIsolation handles isolated dial, connected guest, and host kernels with no AF_VSOCK (ADR-0085)", async () => {
  const k = new FakeKata([
    { metadata: { name: "clh" }, status: { nodeInfo: { kernelVersion: "6.6.87" } } } as NodeObject,
    { metadata: { name: "qemu" }, status: { nodeInfo: { kernelVersion: "6.6.87" } } } as NodeObject,
    { metadata: { name: "novsock" }, status: { nodeInfo: { kernelVersion: "6.6.87" } } } as NodeObject,
  ]);
  k.vsockDials.clh = 'jr2.vsock-dial {"kernel":"6.18.56","seccomp":"0","outcome":"refused","why":"ECONNREFUSED"}';
  k.vsockDials.qemu =
    'jr2.vsock-dial {"kernel":"6.18.56","seccomp":"0","outcome":"connected","matched":true,"why":"reached host"}';
  k.vsockListens.novsock = { terminated: 'jr2.vsock-listen {"noVsock":true,"why":"EAFNOSUPPORT"}' };
  const results = await trialVsockIsolation(asKube(k), { nodes: k.nodes, image: "op", pollMs: 0, now: fastClock() });
  assert.deepEqual(results.get("clh"), {
    isolated: true,
    why: "ECONNREFUSED; the listener answered the control after the dial and accepted nothing",
  });
  assert.deepEqual(results.get("qemu"), { isolated: false, why: "reached host" });
  assert.deepEqual(results.get("novsock"), { isolated: true, why: "EAFNOSUPPORT" });
  // The control comes after the dial of its node, and only after a refusal.
  assert.deepEqual(
    k.trialOrder.filter((l) => l.endsWith(" clh")),
    ["dial clh", "control clh"],
  );
  assert.deepEqual(
    k.trialOrder.filter((l) => l.endsWith(" qemu")),
    ["dial qemu"],
  );
  assert.equal(k.pods.size, 0, "all trial pods deleted");
});

// Red team v0.12.0, H-10: the listener of one node is slow (its kubelet does not answer). Each other node's trial goes
// on with its own listener, and the slow node gets no result.
test("trialVsockIsolation: a slow node holds back no other node, and gets no result", async () => {
  const k = new FakeKata([
    { metadata: { name: "fast" }, status: { nodeInfo: { kernelVersion: "6.6.87" } } } as NodeObject,
    { metadata: { name: "slow" }, status: { nodeInfo: { kernelVersion: "6.6.87" } } } as NodeObject,
  ]);
  k.vsockListens.slow = "";
  k.vsockDials.fast =
    'jr2.vsock-dial {"kernel":"6.18.56","seccomp":"0","outcome":"connected","matched":true,"why":"reached host"}';
  const results = await trialVsockIsolation(asKube(k), { nodes: k.nodes, image: "op", pollMs: 0, now: fastClock() });
  assert.deepEqual(results.get("fast"), { isolated: false, why: "reached host" });
  assert.equal(results.get("slow")?.isolated, undefined);
  assert.match(results.get("slow")!.why, /did not become ready/);
  assert.deepEqual(k.trialOrder, ["dial fast"]);
});

// Red team v0.12.0, H-10: the listener ended before the dial, so the control finds no listener. The guest's refusal is
// no result.
test("trialVsockIsolation: a refusal with a listener that did not answer the control is no result", async () => {
  const k = new FakeKata([
    { metadata: { name: "a" }, status: { nodeInfo: { kernelVersion: "6.6.87" } } } as NodeObject,
  ]);
  k.vsockControls.a =
    'jr2.vsock-control {"listening":false,"accepted":0,"error":"connect to the listener control at 127.0.0.1:40001 failed: connection refused"}';
  const results = await trialVsockIsolation(asKube(k), { nodes: k.nodes, image: "op", pollMs: 0, now: fastClock() });
  assert.equal(results.get("a")?.isolated, undefined);
  assert.match(results.get("a")!.why, /did not answer the control/);
});

test("vsockRefusal and vsockLines enforce sandbox.vsock policies (isolated, no-listeners, warn) (ADR-0085)", () => {
  const linux = { metadata: { name: "a" } } as NodeObject;
  const kind = { metadata: { name: "k" }, spec: { providerID: "kind://docker/jr2/k" } } as unknown as NodeObject;
  const isolated = new Map<string, NodeRead>([
    [
      "a",
      {
        kvm: "yes",
        vsockOk: true,
        vsock: [{ cid: 4294967295, port: 9, type: "stream" }],
        vsockIsolated: true,
        vsockIsolatedWhy: "ECONNREFUSED",
      },
    ],
  ]);
  const exposedClean = new Map<string, NodeRead>([
    ["a", { kvm: "yes", vsockOk: true, vsock: [], vsockIsolated: false, vsockIsolatedWhy: "reached host" }],
  ]);
  const exposedOpen = new Map<string, NodeRead>([
    [
      "a",
      { kvm: "yes", vsockOk: true, vsock: [{ cid: 4294967295, port: 1024, type: "stream" }], vsockIsolated: false },
    ],
  ]);
  const exposedKind = new Map<string, NodeRead>([
    ["k", { kvm: "yes", vsockOk: true, vsock: [], vsockIsolated: false }],
  ]);

  // isolated: passes when proven isolated (even with host listeners), refuses when exposed or unknown.
  assert.equal(vsockRefusal("isolated", [linux], isolated), undefined);
  assert.match(
    vsockLines([linux], isolated)[0]!,
    /^vsock: a: isolated — a guest on kata-jr2 cannot reach a host AF_VSOCK listener/,
  );
  assert.match(
    vsockRefusal("isolated", [linux], exposedClean)!.message,
    /sandbox\.vsock is "isolated"[\s\S]*reached the host vsock listener/,
  );
  assert.match(vsockRefusal("isolated", [linux], new Map(), { fromRecord: true })!.message, /jr2 cluster init/);

  // no-listeners: passes if isolated OR non-kind with 0 listeners; refuses open listeners.
  assert.equal(vsockRefusal("no-listeners", [linux], isolated), undefined);
  assert.equal(vsockRefusal("no-listeners", [linux], exposedClean), undefined);
  assert.match(vsockRefusal("no-listeners", [linux], exposedOpen)!.message, /open vsock listener\(s\).*port 1024/);

  // warn: never refuses.
  assert.equal(vsockRefusal("warn", [linux], exposedOpen), undefined);
  assert.equal(vsockRefusal("warn", [kind], exposedKind), undefined);

  // On a kind node jr2 does not hold sandbox.vsock: no value refuses it, read or not, from the record or not, and the
  // warning names the value and the node. A node that is not of kind beside it is judged as before.
  for (const policy of ["isolated", "no-listeners"] as const) {
    assert.equal(vsockRefusal(policy, [kind], exposedKind), undefined, policy);
    assert.equal(vsockRefusal(policy, [kind], new Map(), { fromRecord: true }), undefined, policy);
    assert.equal(
      vsockKindLine(policy, [kind], exposedKind),
      `warning: vsock: sandbox.vsock is "${policy}", and jr2 does not hold it on the kind node k: kind is a cluster ` +
        "for development, and a kind node is a container on the host's kernel, so a Sandbox there can connect to " +
        "each vsock listener of the host's kernel. On each other cluster, jr2 up refuses a Sandbox node that does " +
        "not meet the value (ADR-0085)",
    );
    const both = new Map([...exposedKind, ...exposedOpen]);
    assert.match(vsockRefusal(policy, [kind, linux], both)!.message, /^vsock: sandbox\.vsock is .*\n  a: [^\n]*$/m);
    assert.doesNotMatch(vsockRefusal(policy, [kind, linux], both)!.message, /^  k:/m);
    assert.match(vsockKindLine(policy, [kind, linux], both)!, /on the kind node k:/);
  }
  // No line for "warn", for a node that is not of kind, or for a kind node that passed the vsock-isolation trial.
  assert.equal(vsockKindLine("warn", [kind], exposedKind), undefined);
  assert.equal(vsockKindLine("isolated", [linux], exposedOpen), undefined);
  const kindIsolated = new Map<string, NodeRead>([
    ["k", { kvm: "yes", vsockOk: true, vsock: [], vsockIsolated: true }],
  ]);
  assert.equal(vsockKindLine("isolated", [kind], kindIsolated), undefined);
  assert.equal(vsockKindLine("no-listeners", [kind], kindIsolated), undefined);
  const two = [
    kind,
    { metadata: { name: "k2" }, spec: { providerID: "kind://docker/jr2/k2" } } as unknown as NodeObject,
  ];
  assert.match(vsockKindLine("isolated", two, new Map())!, /on the kind nodes k, k2:/);

  // jr2's labels: a kind node that passed the trial of the runtime gets the label of each value; a node that is not
  // of kind gets the label of each value that it meets; a node that was not tried gets none.
  const ON = { [ISOLATED]: "true", [NO_LISTENERS]: "true", [WARN]: "true" };
  assert.deepEqual(vsockNodeLabelsOf(kind, exposedKind.get("k"), true), ON);
  assert.deepEqual(vsockNodeLabelsOf(kind, undefined, true), ON);
  assert.deepEqual(vsockNodeLabelsOf(kind, exposedKind.get("k"), false), {
    [ISOLATED]: null,
    [NO_LISTENERS]: null,
    [WARN]: null,
  });
  assert.deepEqual(vsockNodeLabelsOf(linux, exposedOpen.get("a"), true), {
    [ISOLATED]: null,
    [NO_LISTENERS]: null,
    [WARN]: "true",
  });
  assert.deepEqual(vsockNodeLabelsOf(linux, exposedClean.get("a"), true), {
    [ISOLATED]: null,
    [NO_LISTENERS]: "true",
    [WARN]: "true",
  });
  assert.deepEqual(vsockNodeLabelsOf(linux, isolated.get("a"), true), ON);
});

test("convergeKata enforces sandbox.vsock default (isolated), no-listeners, and warn (ADR-0085)", async () => {
  const mkNode = (kind: boolean) => {
    const k = new FakeKata([
      {
        metadata: { name: "a", uid: "ua", labels: { [KATA_NODE_LABEL]: "true" } },
        ...(kind ? { spec: { providerID: "kind://docker/jr2/a" } } : {}),
        status: { nodeInfo: { kernelVersion: "6.6.87" } },
      } as unknown as NodeObject,
    ]);
    k.classes = [
      {
        metadata: { name: KATA_RUNTIME_CLASS, annotations: { [KATA_ANNOTATION]: m.version } },
        handler: KATA_RUNTIME_CLASS,
      },
    ];
    k.reads.a = { kvm: "yes", vsock: [], vsockOk: true, shmBytes: 32 * 2 ** 30 };
    k.vsockDials.a =
      'jr2.vsock-dial {"kernel":"6.18.56","seccomp":"0","outcome":"connected","matched":true,"why":"reached host"}';
    return k;
  };

  // Default ("isolated") refuses an unisolated node.
  const k1 = mkNode(false);
  const p1 = await planKata(asKube(k1), { nodes: k1.nodes, manifest: m });
  await assert.rejects(
    convergeKata(asKube(k1), p1, { manifest: m, nodes: k1.nodes, image: "op", log: () => {}, ...quiet }),
    /sandbox\.vsock is "isolated"[\s\S]*reached the host vsock listener/,
  );

  // "no-listeners" passes on a non-kind node with 0 listeners without spawning vsock trial pods.
  const k2 = mkNode(false);
  const p2 = await planKata(asKube(k2), { nodes: k2.nodes, manifest: m });
  await convergeKata(asKube(k2), p2, {
    manifest: m,
    nodes: k2.nodes,
    image: "op",
    log: () => {},
    vsock: "no-listeners",
    ...quiet,
  });
  assert.ok(
    !k2.podRequests.some((r) => r.includes(VSOCK_LISTEN_APP)),
    "no extra vsock trial needed for clean non-kind node",
  );

  // "no-listeners" does not refuse a kind node: the trial runs (its record has no result), sees connected, and the
  // converge warns and goes on.
  const k3 = mkNode(true);
  const p3 = await planKata(asKube(k3), { nodes: k3.nodes, manifest: m });
  const l3: string[] = [];
  await convergeKata(asKube(k3), p3, {
    manifest: m,
    nodes: k3.nodes,
    image: "op",
    log: (l) => l3.push(l),
    vsock: "no-listeners",
    ...quiet,
  });
  assert.ok(
    k3.podRequests.some((r) => r.includes(VSOCK_LISTEN_APP)),
    "the trial gives the vsock line",
  );
  assert.ok(
    l3.some((l) => /^vsock: a: unknown — a kind node is a container on the host's kernel/.test(l)),
    l3.join("\n"),
  );
  assert.ok(
    l3.some((l) =>
      l.startsWith('warning: vsock: sandbox.vsock is "no-listeners", and jr2 does not hold it on the kind node a:'),
    ),
    l3.join("\n"),
  );

  // The default ("isolated") does not refuse a kind node either. Its own record entry gives the result of an earlier
  // trial, so the converge runs no vsock-isolation trial again, and warns.
  const k5 = mkNode(true);
  k5.record = { a: factsEntry("ua", "yes", { vsockIsolated: false, vsockIsolatedWhy: "reached host" }) };
  const p5 = await planKata(asKube(k5), { nodes: k5.nodes, manifest: m });
  const l5: string[] = [];
  const f5 = await convergeKata(asKube(k5), p5, {
    manifest: m,
    nodes: k5.nodes,
    image: "op",
    log: (l) => l5.push(l),
    ...quiet,
  });
  assert.equal(f5.case, "kata");
  assert.ok(!k5.podRequests.some((r) => r.includes(VSOCK_LISTEN_APP)), "the record gives the result: no trial");
  assert.ok(
    l5.some((l) =>
      l.startsWith('warning: vsock: sandbox.vsock is "isolated", and jr2 does not hold it on the kind node a:'),
    ),
    l5.join("\n"),
  );

  // A kind node whose record proves isolation gets no warning.
  const k6 = mkNode(true);
  k6.record = { a: factsEntry("ua", "yes", { vsockIsolated: true }) };
  const p6 = await planKata(asKube(k6), { nodes: k6.nodes, manifest: m });
  const l6: string[] = [];
  await convergeKata(asKube(k6), p6, { manifest: m, nodes: k6.nodes, image: "op", log: (l) => l6.push(l), ...quiet });
  assert.ok(
    l6.some((l) => /^vsock: a: isolated/.test(l)),
    l6.join("\n"),
  );
  assert.ok(!l6.some((l) => l.startsWith("warning: vsock:")), l6.join("\n"));

  // "warn" skips the vsock trial and succeeds on an unisolated kind node.
  const k4 = mkNode(true);
  const p4 = await planKata(asKube(k4), { nodes: k4.nodes, manifest: m });
  await convergeKata(asKube(k4), p4, {
    manifest: m,
    nodes: k4.nodes,
    image: "op",
    log: () => {},
    vsock: "warn",
    ...quiet,
  });
  assert.ok(!k4.podRequests.some((r) => r.includes(VSOCK_LISTEN_APP)), "warn skips vsock trial");

  // jr2's labels (ADR-0085), put before the refusal: the node that the guest reached the host from meets "no-listeners"
  // by its read (not of kind, no listener) and "warn", never "isolated"; a kind node gets the label of each value,
  // because jr2 does not hold sandbox.vsock there.
  assert.deepEqual(k1.labeled, [`a ${NO_LISTENERS}=true`, `a ${WARN}=true`]);
  assert.deepEqual(k2.labeled, [`a ${NO_LISTENERS}=true`, `a ${WARN}=true`]);
  for (const k of [k3, k4, k5])
    assert.deepEqual(k.labeled, [`a ${ISOLATED}=true`, `a ${NO_LISTENERS}=true`, `a ${WARN}=true`]);
});

test("M-10: a Sandbox is placed only on a node with jr2's label of its sandbox.vsock, which the converge puts on each node that passed its trials and takes off each node that no longer does (ADR-0085)", async () => {
  const node = (name: string, labels: Record<string, string>) =>
    ({
      metadata: { name, uid: `u${name}`, labels: { [KATA_NODE_LABEL]: "true", ...labels } },
      status: { nodeInfo: { kernelVersion: "6.6.87" } },
    }) as unknown as NodeObject;
  const fake = (nodes: NodeObject[]) => {
    const k = new FakeKata(nodes);
    k.classes = [jr2Class()];
    for (const n of nodes) k.reads[n.metadata.name] = { kvm: "yes", vsock: [], vsockOk: true, shmBytes: 32 * 2 ** 30 };
    return k;
  };
  const converge = async (k: FakeKata, extra: Partial<Parameters<typeof convergeKata>[2]> = {}) => {
    const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
    const lines: string[] = [];
    const found = await convergeKata(asKube(k), plan, {
      manifest: m,
      nodes: k.nodes,
      image: "op",
      log: (l) => lines.push(l),
      ...quiet,
      ...extra,
    });
    return { found, lines };
  };
  const labelsOf = (k: FakeKata, name: string) =>
    Object.keys(k.nodes.find((n) => n.metadata.name === name)!.metadata.labels ?? {})
      .filter((l) => l.startsWith("sandbox-vsock.jr2.dev/"))
      .sort();

  // A node whose guest the trial refused gets each label; a node from a Kata of another time with a stale "isolated"
  // label, whose guest reached the host now, loses it before the refusal.
  const k = fake([node("a", {}), node("b", { [ISOLATED]: "true", [NO_LISTENERS]: "true", [WARN]: "true" })]);
  k.vsockDials.b =
    'jr2.vsock-dial {"kernel":"6.18.56","seccomp":"0","outcome":"connected","matched":true,"why":"reached host"}';
  await assert.rejects(converge(k), /sandbox\.vsock is "isolated"/);
  assert.deepEqual(labelsOf(k, "a"), [ISOLATED, NO_LISTENERS, WARN]);
  assert.deepEqual(labelsOf(k, "b"), [NO_LISTENERS, WARN]);
  assert.deepEqual(k.labeled, [`a ${ISOLATED}=true`, `a ${NO_LISTENERS}=true`, `a ${WARN}=true`, `b ${ISOLATED}-`]);

  // A converge whose labels are right writes none.
  const same = fake([node("a", { [ISOLATED]: "true", [NO_LISTENERS]: "true", [WARN]: "true" })]);
  const ran = await converge(same);
  assert.equal(ran.found.case, "kata");
  assert.deepEqual(same.labeled, []);

  // A node that fails the trial of the runtime loses each label, before the refusal.
  const failed = fake([node("a", { [ISOLATED]: "true", [NO_LISTENERS]: "true", [WARN]: "true" })]);
  failed.checks.a = 'jr2.kata-trial {"kernel":"6.6.87","seccomp":"2","emptyDirFs":"ext4","emptyDirSource":"/dev/sda"}';
  await assert.rejects(converge(failed), /jr2's Kata cannot run a pod there/);
  assert.deepEqual(labelsOf(failed, "a"), []);

  // A Sandbox node with no Kata now loses each label: kata-deploy's label went, and jr2's label goes with it.
  const gone = fake([node("a", {}), node("b", { [WARN]: "true" })]);
  delete gone.nodes[1]!.metadata.labels![KATA_NODE_LABEL];
  await converge(gone);
  assert.deepEqual(labelsOf(gone, "b"), []);
  assert.deepEqual(labelsOf(gone, "a"), [ISOLATED, NO_LISTENERS, WARN]);

  // A label that jr2 cannot write is a refusal that names the node and the right.
  const denied = fake([node("a", {})]);
  denied.labelFails = () => true;
  await assert.rejects(
    converge(denied),
    /kata: jr2 cannot label the node a \(.*forbidden.*\)[\s\S]*needs `patch` on nodes/,
  );
});

test("M-10: with operator.manage: false, jr2 up writes no label; a node of jr2's Kata with no label of the Instance's sandbox.vsock is left out and named, and with none left the converge refuses (ADR-0085)", async () => {
  const node = (name: string, labels: Record<string, string>) =>
    ({
      metadata: { name, uid: `u${name}`, labels: { [KATA_NODE_LABEL]: "true", ...labels } },
      status: { nodeInfo: { kernelVersion: "6.6.87" } },
    }) as unknown as NodeObject;
  const k = new FakeKata([node("a", { [WARN]: "true", [ISOLATED]: "true" }), node("b", { [WARN]: "true" })]);
  k.classes = [jr2Class()];
  k.record = {
    a: factsEntry("ua", "yes", { vsockIsolated: true }),
    b: factsEntry("ub", "yes", { vsockIsolated: false, vsockWhy: "guest reached the host" }),
  };
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
  const lines: string[] = [];
  const found = await convergeKata(asKube(k), plan, {
    manifest: m,
    nodes: k.nodes,
    image: "op",
    log: (l) => lines.push(l),
    ...quiet,
    trialNamespace: "myinst",
    fromRecord: true,
  });
  assert.equal(found.case, "kata");
  assert.deepEqual(found.case === "kata" ? found.nodes : [], ["a"]);
  assert.deepEqual(found.case === "kata" ? found.left : [], [
    {
      node: "b",
      why:
        `no label ${ISOLATED}: \`jr2 cluster init\` puts it on a node that passed jr2's trials and meets this ` +
        "sandbox.vsock, or is a kind node",
    },
  ]);
  assert.deepEqual(k.labeled, []);
  // The trial of the runtime runs on the labeled node alone.
  const tried = k.applied.filter((a) => a.includes(KATA_TRIAL_APP)).join("\n");
  assert.ok(tried.includes('"nodeName":"a"') && !tried.includes('"nodeName":"b"'), tried);

  const none = new FakeKata([node("b", { [WARN]: "true" })]);
  none.classes = [jr2Class()];
  none.record = { b: factsEntry("ub", "yes", {}) };
  const p2 = await planKata(asKube(none), { nodes: none.nodes, manifest: m });
  await assert.rejects(
    convergeKata(asKube(none), p2, {
      manifest: m,
      nodes: none.nodes,
      image: "op",
      log: () => {},
      ...quiet,
      trialNamespace: "myinst",
      fromRecord: true,
      vsock: "no-listeners",
    }),
    (err: Error) => {
      assert.match(
        err.message,
        /no Sandbox node of jr2's Kata has the label sandbox-vsock\.jr2\.dev\/no-listeners \(b\)/,
      );
      assert.match(err.message, /The cluster's admin runs `jr2 cluster init`\. Then run `jr2 up` again\./);
      return true;
    },
  );
  assert.ok(!none.applied.some((a) => a.includes(KATA_TRIAL_APP)), "no trial, no pod");

  // A kind node that `jr2 cluster init` labeled for each value, whose record says that a guest reached the host: the
  // converge from the record does not refuse it, writes no label, and warns.
  const kind = new FakeKata([
    {
      ...node("k", { [ISOLATED]: "true", [NO_LISTENERS]: "true", [WARN]: "true" }),
      spec: { providerID: "kind://docker/jr2/k" },
    } as unknown as NodeObject,
  ]);
  kind.classes = [jr2Class()];
  kind.record = { k: factsEntry("uk", "yes", { vsockIsolated: false, vsockIsolatedWhy: "reached host" }) };
  const pk = await planKata(asKube(kind), { nodes: kind.nodes, manifest: m });
  const lk: string[] = [];
  const fk = await convergeKata(asKube(kind), pk, {
    manifest: m,
    nodes: kind.nodes,
    image: "op",
    log: (l) => lk.push(l),
    ...quiet,
    trialNamespace: "myinst",
    fromRecord: true,
  });
  assert.deepEqual(fk.case === "kata" ? fk.nodes : [], ["k"]);
  assert.deepEqual(kind.labeled, []);
  assert.ok(!kind.podRequests.some((r) => r.includes(VSOCK_LISTEN_APP)), "no vsock trial from the record");
  assert.ok(
    lk.some((l) =>
      l.startsWith('warning: vsock: sandbox.vsock is "isolated", and jr2 does not hold it on the kind node k:'),
    ),
    lk.join("\n"),
  );
});

void (null as unknown as KubeObject);
