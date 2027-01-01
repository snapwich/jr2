// The fake cluster of the tests of jr2's Kata, of the node read and of the Trials: its nodes, RuntimeClasses, jr2's
// records, and a scripted result of each short pod. The app label of a pod tells which one it is.

import assert from "node:assert/strict";
import { CLUSTER_RECORD } from "../src/converge/cluster-record.ts";
import { FENCE_TRIAL_APP, type FenceTarget } from "../src/converge/fence-trial.ts";
import { GUEST_TRIAL_APP } from "../src/converge/guest-trial.ts";
import {
  KATA_ANNOTATION,
  KATA_INSTALL_DISPATCHER,
  KATA_NODE_LABEL,
  KATA_RUNTIME_CLASS,
  kataManifest,
  kataObjects,
  type KataManifest,
} from "../src/converge/kata-install.ts";
import { KATA_RECORD, NODE_READ_APP, type NodeRead } from "../src/converge/node-read.ts";
import type { NodeObject } from "../src/converge/nodes.ts";
import { VSOCK_CONTROL_APP, VSOCK_DIAL_APP, VSOCK_LISTEN_APP } from "../src/converge/vsock-trial.ts";
import type { KubeAdmin } from "../src/kube.ts";
import { KIT_VERSION } from "../src/converge/deploy.ts";
import { SANDBOX_POD_SELECTOR } from "../src/converge/live-sandboxes.ts";
import { execFence, FakeAdmission, guestLine, rejectedByNode, trialPod } from "./_trials.ts";

/** The short word of a Trial's pod in `trialOrder`. */
const ORDER: Record<string, string> = {
  [FENCE_TRIAL_APP]: "fence",
  [VSOCK_DIAL_APP]: "dial",
  [VSOCK_CONTROL_APP]: "control",
};

/** The line of a listener that is ready, on the kernel of a node that {@link asReported} gave one. */
export const LISTENING = 'jr2.vsock-listen {"kernel":"6.6.87","port":41234,"control":40001}\n';

export const m: KataManifest = await kataManifest();

export type Json = Record<string, any>;

/** The address of a node and the port of its kubelet, as a kubelet reports them. */
export const NODE_ADDRESS = {
  addresses: [
    { type: "InternalIP", address: "172.18.0.2" },
    { type: "Hostname", address: "node" },
  ],
  daemonEndpoints: { kubeletEndpoint: { Port: 10250 } },
};

/** A node as a kubelet reports it: with its address and its kernel version, which the trial of jr2's Kata compares with the guest's
 * (ADR-0085). A fixture that sets none gets a kernel of the node, never the guest kernel of the scripted trial. */
function asReported<N extends { status?: { nodeInfo?: object } }>(n: N): N {
  const info = (n.status?.nodeInfo ?? {}) as { kernelVersion?: string };
  const nodeInfo = { kernelVersion: "6.6.87", ...info };
  return { ...n, status: { ...NODE_ADDRESS, ...n.status, nodeInfo } };
}

/** A cluster with nodes, RuntimeClasses, jr2's record, and scripted results of the node read and the trial pods. */
export class FakeKata {
  nodes: NodeObject[];
  classes: Json[] = [];
  record?: Record<string, string>;
  reads: Record<string, Partial<NodeRead> | "stuck"> = {};
  checks: Record<string, string> = {};
  /** Scripted vsock-listen log or termination message per node; unset -> Running with port 41234. */
  vsockListens: Record<string, string | { terminated: string } | Array<string | { terminated: string }>> = {};
  /** Scripted vsock-dial termination message per node; unset -> a refused dial in a VM with seccomp 0. */
  vsockDials: Record<string, string> = {};
  /** Scripted vsock-control termination message per node; unset -> the listener of port 41234 listens and accepted
   * nothing. */
  vsockControls: Record<string, string> = {};
  /** Scripted termination messages of the other Trials' pods, by app and node. */
  says: Record<string, Record<string, string>> = {};
  private said(app: string, node: string): string | undefined {
    const by: Record<string, Record<string, string>> = {
      [GUEST_TRIAL_APP]: this.checks,
      [FENCE_TRIAL_APP]: this.fences,
      [VSOCK_DIAL_APP]: this.vsockDials,
      [VSOCK_CONTROL_APP]: this.vsockControls,
      ...this.says,
    };
    return by[app]?.[node];
  }
  /** What the admission of the cluster answers. */
  admission = new FakeAdmission();
  async dryRunCreate(opts: { manifest: string; as?: string }): Promise<Json> {
    const object = JSON.parse(opts.manifest) as Json;
    const refused = this.admission.refusal(object, opts.as);
    if (refused !== undefined) throw new Error(refused);
    return object;
  }
  /** What a pod that dials the one of a function gets, by the pod; unset, what {@link execFence} gives. */
  dialed?: (pod: string, t: FenceTarget) => object | undefined;
  execs: Array<{ pod: string; namespace?: string; argv: readonly string[] }> = [];
  async execIn(opts: { pod: string; namespace?: string; argv: readonly string[] }) {
    this.execs.push(opts);
    return execFence(opts.argv, (t) => this.dialed?.(opts.pod, t));
  }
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
  /** The nodes whose label kata-deploy's cleanup takes off. */
  cleaned: string[] = [];
  /** An apply or a delete of a manifest that this answers true for throws, as kubectl does on a refusal. */
  refuse?: (manifest: string) => boolean;
  /** Each RuntimeClass that `create` made or `replace` wrote, as its manifest. */
  classWrites: string[] = [];
  private jobUid = 0;
  deletedManifests: string[] = [];
  pods = new Map<string, Json>();
  /** Each request about a short pod (apply, read, list of its events, delete), as `<verb> <namespace>/<app or name>`. */
  podRequests: string[] = [];
  /** The pods that a list by `app` gives: pods that an interrupted command left, with their creationTimestamp. */
  leftPods: Json[] = [];
  /** The live Sandboxes of the cluster. */
  sandboxPods: Json[] = [];
  /** The trial pods whose first sandbox failed, with the reads of the pod left before it passes. */
  late = new Map<string, number>();
  jobs = new Map<string, Json>();
  /** The namespaces of the cluster. Unset, each namespace is there. Set, an apply of an object in another namespace
   * throws as the API does, and `create` of a Namespace adds it. */
  namespaces?: Set<string>;
  /** Another party made a namespace of the name that a Trial chose. */
  trialNamespaceExists = false;
  /** Each Namespace that `create` was asked for, made or found. */
  createdNamespaces: string[] = [];
  constructor(nodes: Array<string | NodeObject>) {
    this.nodes = nodes.map((n) => asReported(typeof n === "string" ? { metadata: { name: n, labels: {} } } : n));
  }
  async context(): Promise<string> {
    return "kind-test";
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
      if (o.kind === "NetworkPolicy") this.policies.push(o);
      if (o.kind === "Pod" && o.metadata.labels?.app === VSOCK_LISTEN_APP) {
        const node = o.spec.nodeName as string;
        const listen = this.vsockListens[node];
        // A list is one answer for each listener, in the order that they start.
        const scripted = Array.isArray(listen) ? listen.shift() : listen;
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
          this.podLogs.set(o.metadata.name, scripted ?? LISTENING);
        }
      }
      if (o.kind === "Pod" && o.metadata.labels?.app === GUEST_TRIAL_APP) {
        const node = o.spec.nodeName as string;
        const said = this.checks[node];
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
        if (said === "stuck") {
          // As the kubelet shows a pod whose sandbox the runtime cannot make: its container waits in ContainerCreating.
          this.pods.set(o.metadata.name, {
            metadata: { name: o.metadata.name },
            status: { phase: "Pending", containerStatuses: [{ state: { waiting: { reason: "ContainerCreating" } } }] },
          });
          continue;
        }
      }
      const trial = o.kind === "Pod" ? trialPod(o, (app, node) => this.said(app, node)) : undefined;
      if (trial !== undefined) {
        const word = ORDER[o.metadata.labels.app as string];
        if (word !== undefined) this.trialOrder.push(`${word} ${o.spec.nodeName}`);
        if (word === "fence") assert.ok(this.policies.length > 0, "the policy is there before the pod");
        const labels = this.nodes.find((n) => n.metadata.name === o.spec.nodeName)?.metadata.labels;
        const status = rejectedByNode(o, labels) ?? trial.status;
        this.pods.set(o.metadata.name, { metadata: { name: o.metadata.name }, status });
        if (trial.log !== undefined) this.podLogs.set(o.metadata.name, trial.log);
      }
      if (o.kind === "Job" && o.metadata.name === KATA_INSTALL_DISPATCHER) {
        throw new Error("the install's dispatcher is created, never applied");
      }
      if (o.kind === "Job" && o.metadata.name !== KATA_INSTALL_DISPATCHER) {
        for (const n of this.nodes.filter((n) => this.cleaned.includes(n.metadata.name))) {
          delete n.metadata.labels![KATA_NODE_LABEL];
          delete n.metadata.labels!["kata-deploy.katacontainers.io/default"];
        }
        this.jobs.set(o.metadata.name, {
          metadata: { name: o.metadata.name },
          status: { conditions: [{ type: this.cleanupFails ? "Failed" : "Complete", status: "True" }] },
        });
      }
      // The version goes on it with a replace, after which the API refuses an apply of it.
      if (o.kind === "RuntimeClass") throw new Error("jr2's RuntimeClass is created or replaced, never applied");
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
        n.metadata.labels = {
          ...n.metadata.labels,
          [KATA_NODE_LABEL]: "true",
          "kata-deploy.katacontainers.io/default": "true",
        };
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
  /** Each pod that `createObject` made, as the API server stored it. */
  made = new Map<string, Json>();
  /** Runs after each create of a pod, with the pod as stored: another party acts on it. */
  afterCreate?: (pod: Json) => void;
  private podUid = 0;
  /** As `kubectl create -o json`: the pod runs as an applied one does, and the answer has its uid. */
  async createObject<T>(opts: { manifest: string }): Promise<T> {
    const o = JSON.parse(opts.manifest) as Json;
    await this.apply({ manifest: JSON.stringify({ apiVersion: "v1", kind: "List", items: [o] }) });
    const stored = { ...o, metadata: { ...o.metadata, uid: `pod-${++this.podUid}` } };
    this.made.set(o.metadata.name, structuredClone(stored));
    this.afterCreate?.(this.made.get(o.metadata.name)!);
    return stored as T;
  }
  async create(opts: { manifest: string }): Promise<"created" | "exists"> {
    const o = JSON.parse(opts.manifest) as Json;
    if (o.kind === "Namespace") {
      this.createdNamespaces.push(o.metadata.name);
      if (o.metadata.name.startsWith("jr2-trial-")) {
        if (this.trialNamespaceExists) return "exists";
        this.admission.namespaces.set(o.metadata.name, o.metadata.labels);
        this.namespaces?.add(o.metadata.name);
        return "created";
      }
      if (this.namespaces === undefined || this.namespaces.has(o.metadata.name)) return "exists";
      this.namespaces.add(o.metadata.name);
      return "created";
    }
    if (o.kind === "ConfigMap" && o.metadata.name === CLUSTER_RECORD) {
      if (this.clusterRecord !== undefined) return "exists";
      this.clusterRecord = o.data;
      this.clusterVersion++;
      return "created";
    }
    if (o.kind === "ConfigMap" && o.metadata.name === KATA_RECORD) {
      if (this.record !== undefined) return "exists";
      this.record = o.data;
      this.recordVersion++;
      this.recordWrites.push(o.data);
      return "created";
    }
    if (o.kind === "RuntimeClass") {
      if (this.classes.some((c) => c.metadata.name === o.metadata.name)) return "exists";
      this.classes.push({ ...o, metadata: { ...o.metadata, resourceVersion: "1" } });
      this.classWrites.push(opts.manifest);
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
    if (o.kind === "ConfigMap" && o.metadata.name === CLUSTER_RECORD) {
      if (o.metadata.resourceVersion !== String(this.clusterVersion)) return "changed";
      this.clusterRecord = o.data;
      this.clusterVersion++;
      return "replaced";
    }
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
    this.classWrites.push(opts.manifest);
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
                      message: guestLine(),
                    },
                  },
                },
              ],
            },
          });
        }
      }
      const { metadata, spec } = this.made.get(opts.name) ?? {};
      const pod = this.pods.get(opts.name);
      return (pod && { ...pod, metadata: { ...pod.metadata, ...metadata }, spec }) as T | undefined;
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
    if (opts.kind === "node") {
      const selector = (opts as { selector?: string }).selector;
      const name = opts.fieldSelector?.split("=")[1];
      const [key, value] = selector?.split("=") ?? [];
      return this.nodes
        .map(asReported)
        .filter((n) => name === undefined || n.metadata.name === name)
        .filter((n) => key === undefined || n.metadata.labels?.[key] === value) as T[];
    }
    if (opts.kind === "service") {
      if (this.serviceFails) throw new Error("Unable to connect to the server");
      const name = opts.fieldSelector?.split("=")[1];
      return [
        { metadata: { name: "kubernetes" }, spec: { clusterIP: "10.96.0.1" } },
        { metadata: { name: "kube-dns" }, spec: { clusterIP: "10.96.0.10" } },
      ].filter((s) => s.metadata.name === name) as T[];
    }
    if (opts.kind === "networkpolicy") return this.policies as T[];
    if (opts.kind === "configmap" && (opts.fieldSelector ?? "").endsWith(`=${CLUSTER_RECORD}`))
      return (
        this.clusterRecord
          ? [
              {
                metadata: { name: CLUSTER_RECORD, resourceVersion: String(this.clusterVersion) },
                data: this.clusterRecord,
              },
            ]
          : []
      ) as T[];
    if (opts.kind === "configmap")
      return (
        this.record
          ? [{ metadata: { name: KATA_RECORD, resourceVersion: String(this.recordVersion) }, data: this.record }]
          : []
      ) as T[];
    if (opts.kind === "pod" && (opts as { selector?: string }).selector === SANDBOX_POD_SELECTOR) {
      return this.sandboxPods as T[];
    }
    if (opts.kind === "validatingadmissionpolicy" || opts.kind === "validatingadmissionpolicybinding") {
      const labels = { "jr2.dev/version": KIT_VERSION };
      const there = [
        ...(this.admission.guard ? ["jr2-sandbox-privileged"] : []),
        ...(this.admission.boundaryThere ? ["jr2-operator-boundary"] : []),
      ];
      return there.map((name) => ({ metadata: { name, labels } })) as T[];
    }
    if (opts.kind === "pod") {
      this.podRequests.push(`list ${opts.namespace}/${(opts as { selector?: string }).selector}`);
      return this.leftPods.filter(
        (p) => `app=${p.metadata.labels?.app}` === (opts as { selector?: string }).selector,
      ) as T[];
    }
    if (opts.kind === "event") {
      // By the uid of the pod: `involvedObject.uid=<uid>`.
      const uid = opts.fieldSelector?.split("=")[1] ?? "";
      const name = [...this.made].find(([, p]) => p.metadata.uid === uid)?.[0] ?? "";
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
    if (opts.kind === "networkpolicy") this.policies = this.policies.filter((p) => p.metadata.name !== opts.name);
  }
  async deleteManifest(opts: { manifest: string }): Promise<void> {
    if (this.refuse?.(opts.manifest))
      throw new Error("error: the server has asked for the client to provide credentials");
    this.deletedManifests.push(opts.manifest);
  }
  /** The cluster's record (`jr2-system/jr2-cluster`) and its version. */
  clusterRecord?: Record<string, string>;
  clusterVersion = 1;
  /** The NetworkPolicies of `jr2-system`. */
  policies: Json[] = [];
  /** The Service list throws, as with an API that does not answer. */
  serviceFails = false;
  /** Scripted termination message of the Fence's pod per node; unset -> each target gave no answer. */
  fences: Record<string, string> = {};
  /** Each patch of a node's labels and annotations. */
  patched: Json[] = [];
  /** A patch of a node throws, as with no `patch` on nodes. */
  patchFails = false;
  async patchMeta(opts: {
    kind: string;
    name: string;
    resourceVersion: string;
    labels?: Record<string, string | null>;
    annotations?: Record<string, string | null>;
  }): Promise<"patched" | "changed"> {
    if (this.patchFails) throw new Error('nodes "a" is forbidden: cannot patch resource "nodes"');
    const node = this.nodes.find((n) => n.metadata.name === opts.name) as Json | undefined;
    if (!node) return "changed";
    this.patched.push(opts);
    for (const part of ["labels", "annotations"] as const) {
      node.metadata[part] = Object.fromEntries(
        Object.entries({ ...node.metadata[part], ...opts[part] }).filter(([, v]) => v !== null),
      );
    }
    return "patched";
  }
  /** Each `kubectl label` of a node, as `<node> <key>=<value>` or `<node> <key>-`. */
  labeled: string[] = [];
  /** A label of a node that this answers true for throws, as kubectl does with no `patch` on nodes. */
  labelFails?: (node: string) => boolean;
  async label(opts: { kind: string; name: string; labels: Record<string, string | null> }): Promise<void> {
    if (opts.kind === "namespace") {
      const have = this.admission.namespaces.get(opts.name);
      assert.ok(have, "only a namespace of a Trial gets a label");
      this.admission.namespaces.set(opts.name, { ...have, ...(opts.labels as Record<string, string>) });
      return;
    }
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

export const asKube = (k: FakeKata) => k as unknown as KubeAdmin;
/** A clock that moves 30 s at each read, so a pod that never starts gives its reason at once. */
export const fastClock = () => {
  let t = 0;
  return () => (t += 30_000);
};
export const quiet = { pollMs: 0, now: fastClock() };

export const jr2Class = () => ({
  metadata: { name: KATA_RUNTIME_CLASS, annotations: { [KATA_ANNOTATION]: m.version } },
  handler: KATA_RUNTIME_CLASS,
});
export const handlers = (...names: string[]) => ({ runtimeHandlers: names.map((name) => ({ name })) });

/** The install's dispatcher Job of the shipped manifest, for a node list. */
export const dispatcherFor = (nodes: string[]): Json => JSON.parse(kataObjects(m, "install", { nodes })).items.at(-1);
export const versionOf = (k: FakeKata) =>
  k.classes.find((c) => c.metadata.name === KATA_RUNTIME_CLASS)?.metadata.annotations?.[KATA_ANNOTATION];

export const factsEntry = (uid: string, kvm: "yes" | "no", more: Json = {}) =>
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
