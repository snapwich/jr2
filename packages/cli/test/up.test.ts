// `jr2 up` (ADR-0019): the one converging command. These tests drive the LAYER DECISIONS — ownership
// guardrails, operator never-downgrade, image staleness/delivery, Secret idempotence, preflights —
// through injected kube/build/confirm fakes; the real subprocess ports stay thin and are exercised
// by the @kind tier. Manifest shapes are asserted incidentally via what the fake kube captures.

import { test } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import {
  imageContextDigest,
  gitPushSecretName,
  gitTokenSecretName,
  KIT_VERSION,
  workspaceHeldPod,
  assemblyWorkspaceId,
  type HeldManifest,
  type JR2Config,
  type PlacementWalk,
} from "@jr2/orchestrator/internal";
import { linkKit } from "./_kit.ts";
import { MAP_PROPAGATION, mountedDigests } from "../src/converge/mount-wait.ts";
import {
  checkPodsOf,
  podFault,
  CHECK_MCP_SECONDS,
  CHECK_MODEL_SECONDS,
  checkStarts,
  checkVerdicts,
  guestCheckVerdicts,
  mcpCheckStarts,
  mcpCheckVerdicts,
  mcpVerdictLines,
  envFromHeldRefusal,
  tlsCauses,
  up,
} from "../src/commands/up.ts";
import { newCustodianKey, rawPublicKeyOf } from "../src/converge/instance-custodian.ts";
import {
  harnessConfigJson,
  instanceObjects,
  stateVolumePlan,
  trustObject,
  PREFLIGHT_GUEST_ARG,
  PREFLIGHT_LEVEL_ARG,
  PREFLIGHT_MCP_ARG,
} from "../src/converge/deploy.ts";
import { fenceFault, fenceSeenOf, type FenceTarget } from "../src/converge/fence-trial.ts";
import { NODE_ADDRESS } from "./_kata.ts";
import { dialLine, execFence, FakeAdmission, fenceLine, guestLine, trialPod } from "./_trials.ts";
import { restrictedViolations, type PodLike } from "../src/converge/pod-security.ts";
// The Harness's own result-line writer, from beside it, so the CLI's parser is held to its format.
// Loaded at run time: it is another package's source, outside this one's compiled tree.
type PodContainer = { name: string; image?: string };
type PreflightVerdict = { kind: "ok" } | { kind: "fault" | "busy" | "warn"; reason: string };
type McpPreflightVerdict = { kind: "listed"; tools: string[] } | { kind: "refused" | "warn" | "fault"; reason: string };
const harnessLines = (await import(new URL("../../harness/src/provider/preflight-line.ts", import.meta.url).href)) as {
  preflightLine: (specifier: string, verdict: PreflightVerdict, level?: string) => string;
  preflightStart: (specifier: string, level?: string) => string;
  mcpPreflightLine: (server: string, verdict: McpPreflightVerdict) => string;
  mcpPreflightStart: (server: string) => string;
  PREFLIGHT_MODEL_BUDGET_SECONDS: number;
  PREFLIGHT_MCP_BUDGET_SECONDS: number;
  PREFLIGHT_MCP_ARG: string;
  PREFLIGHT_GUEST_ARG: string;
  PREFLIGHT_LEVEL_ARG: string;
  guestPreflightLine: (
    place: number,
    verdict: { kind: "models"; models: string[] } | { kind: "fault"; reason: string },
  ) => string;
};
const { preflightLine, PREFLIGHT_MODEL_BUDGET_SECONDS } = harnessLines;
import type { KubeAdmin, KubeObject, PodEnd } from "../src/kube.ts";
import {
  CAPABILITY_KEY_CONFIGMAP,
  CAPABILITY_KEY_SECRET,
  capabilityKeyConfigMap,
  newCapabilityKey,
} from "../src/converge/repo-cache.ts";
import type { BuildPort, ObservedImage } from "../src/converge/build.ts";
import type { Io } from "../src/output.ts";
import type { Converged, WorkspaceFacts } from "../src/converge/converged.ts";
import { dockerGuardObjects } from "../src/converge/docker-guard.ts";
import { agentSandboxManifest, agentSandboxQuestion } from "../src/converge/agent-sandbox-install.ts";
import { KATA_ANNOTATION, KATA_NODE_LABEL, KATA_RUNTIME_CLASS, kataManifest } from "../src/converge/kata-install.ts";
import { KATA_VMM_ANNOTATION } from "../src/converge/kata-vmm.ts";
import { OPERATOR_BOUNDARY, operatorBoundaryObjects } from "../src/converge/operator-boundary.ts";
import { CLUSTER_RECORD } from "../src/converge/cluster-record.ts";
import { proofLabel, proofsOf, writeProofs } from "../src/converge/proofs.ts";

/** Put the Proofs of jr2's Kata on a node, as `jr2 cluster prove` did. */
async function proveNode(
  w: World,
  name = "kind-test-control-plane",
  runtimeClass = "kata-jr2",
  docker = false,
): Promise<void> {
  const at = "2026-12-01T00:00:00Z";
  const proven = [
    { runtimeClass, at, requirement: "fence", level: "full" },
    { runtimeClass, at, requirement: "kernel", level: "own" },
    { runtimeClass, at, requirement: "node-reach", level: "isolated" },
    { runtimeClass, at, requirement: "limits", level: "full" },
    { runtimeClass, at, requirement: "work", level: "full" },
    ...(docker
      ? ([
          { runtimeClass, at, requirement: "privilege", level: "full" },
          { runtimeClass, at, requirement: "docker", level: "full" },
        ] as const)
      : []),
  ] as const;
  const change = { node: name, uid: `uid-${name}`, kernel: "6.6.87", proven, taken: [] };
  assert.equal(await writeProofs(w.kube, change, {}), "written");
  w.kube.patched = [];
}
/** The short pods of the node read and of the Trials that a converge applied, by app, in order. */
const trialPods = (w: World): string[] =>
  w.kube.applied.flatMap(
    (m) => /"app":"(jr2-(?:node-read|kernel-control|[a-z]+-trial|vsock-[a-z]+))"/.exec(m)?.[1] ?? [],
  );
/** Each short pod of those that a converge made in `namespace`, by app. */
const trialPodsIn = (w: World, namespace: string): string[] =>
  w.kube.applied.flatMap((m) => {
    const app = /"app":"(jr2-(?:node-read|kernel-control|[a-z]+-trial|vsock-[a-z]+))"/.exec(m)?.[1];
    return app !== undefined && m.includes('"kind":"Pod"') && m.includes(`"namespace":"${namespace}"`) ? [app] : [];
  });
/** The report of the Requirements that the converge put on the Orchestrator's Deployment. */
const reportOf = (w: World): { at: string; lines: string[] } =>
  JSON.parse(deploymentOf(w).metadata.annotations["jr2.dev/requirements"]);

/** The version of the shipped kata-deploy manifest: the fake cluster's Kata is jr2's, of this version. */
const KATA_VERSION = (await kataManifest()).version;
const AGENT_SANDBOX_VERSION = (await agentSandboxManifest()).version;

/** The instance List of a converge: the one that carries the Orchestrator's Deployment — not the
 * apply of the provider preflight's inputs before it, nor a check pod's own List (ADR-0019). */
// The instance List: the one List with a Deployment that is not agent-sandbox's install (ADR-0019).
const isInstanceList = (m: string): boolean =>
  m.includes(`"kind":"List"`) && m.includes(`"kind":"Deployment"`) && !m.includes(`"jr2.dev/agent-sandbox":`);
/** The digest of each mounted object in the instance List that the world applied, by name. */
const appliedMounts = (w: World): Record<string, string> =>
  mountedDigests((JSON.parse(w.kube.applied.find(isInstanceList)!) as { items: [] }).items);

/** A node as a kubelet reports it: with its kernel version, which the trial of jr2's Kata compares with the guest's
 * (ADR-0085). A fixture that sets none gets a kernel of the node, never the guest kernel of the scripted trial. */
function asReported<N extends { metadata: { name: string }; status?: { nodeInfo?: object }; spec?: object }>(n: N): N {
  const info = (n.status?.nodeInfo ?? {}) as { kernelVersion?: string };
  // Each node states its pod range, as a kind node does: the converged facts read the cluster's ranges (ADR-0084).
  const spec = { podCIDRs: ["10.244.0.0/24"], ...(n.spec ?? {}) };
  // Each node has a uid and a version, as the API gives them: jr2's records bind an entry to the uid (ADR-0085).
  const metadata = { uid: `uid-${n.metadata.name}`, resourceVersion: "1", ...n.metadata };
  const nodeInfo = { kernelVersion: "6.6.87", ...info };
  return { ...n, metadata, spec, status: { ...NODE_ADDRESS, ...n.status, nodeInfo } };
}

/** A scriptable cluster: `objects` keyed "namespace/kind/name" ("" namespace for cluster-scoped). */
class FakeCluster implements KubeAdmin {
  objects = new Map<string, KubeObject>();
  applied: string[] = [];
  labeled: Array<Record<string, unknown>> = [];
  deleted: string[] = [];
  rollouts: string[] = [];
  ctx = "kind-test";

  constructor() {
    // The lifecycle controller (ADR-0001, ADR-0019), as an earlier `jr2 up` installed it: jr2's agent-sandbox of
    // this CLI's manifest, and jr2's policies of it (`sandboxPolicies`).
    this.setAgentSandbox(AGENT_SANDBOX_VERSION);
  }

  /** jr2's agent-sandbox of `version` (its CRD with jr2's annotation, and its controller), or another owner's CRD
   * (`foreign`) with the spec fields that `fields` names. */
  setAgentSandbox(
    version: string | "foreign",
    fields = ["podTemplate", "service", "shutdownPolicy", "shutdownTime", "failedPodPolicy", "operatingMode"],
  ): void {
    const properties = Object.fromEntries(fields.map((f) => [f, {}]));
    this.set("", "customresourcedefinition", "sandboxes.agents.x-k8s.io", {
      metadata: {
        name: "sandboxes.agents.x-k8s.io",
        ...(version === "foreign" ? {} : { annotations: { "jr2.dev/agent-sandbox": version } }),
      },
      spec: {
        versions: [
          { name: "v1beta1", served: true, schema: { openAPIV3Schema: { properties: { spec: { properties } } } } },
        ],
      },
    } as Partial<KubeObject>);
    if (version !== "foreign") {
      this.set("agent-sandbox-system", "deployment", "agent-sandbox-controller", {
        metadata: { name: "agent-sandbox-controller" },
      });
    }
  }

  set(namespace: string, kind: string, name: string, obj: Partial<KubeObject>): void {
    this.objects.set(`${namespace}/${kind.toLowerCase()}/${name}`, {
      metadata: { name, ...(obj.metadata ?? {}) },
      ...obj,
    } as KubeObject);
  }

  async context(): Promise<string | undefined> {
    return this.ctx;
  }
  async getJson<T = KubeObject>(opts: { kind: string; name: string; namespace?: string }): Promise<T | undefined> {
    if (opts.kind === "runtimeclass") {
      return this.runtimeClasses.find((c) => c.metadata?.name === opts.name) as T | undefined;
    }
    // The cluster's controller has made each namespace's ServiceAccount `default`.
    if (opts.kind === "serviceaccount" && opts.name === "default") return { metadata: { name: "default" } } as T;
    // The Service addresses that the check of the Fence dials (ADR-0084), as kind gives them.
    if (opts.kind === "service" && opts.namespace === "default" && opts.name === "kubernetes") {
      return { metadata: { name: opts.name }, spec: { clusterIP: "10.96.0.1" } } as T;
    }
    if (opts.kind === "service" && opts.namespace === "kube-system" && opts.name === "kube-dns") {
      return { metadata: { name: opts.name }, spec: { clusterIP: "10.96.0.10" } } as T;
    }
    return this.objects.get(`${opts.namespace ?? ""}/${opts.kind.toLowerCase()}/${opts.name}`) as T | undefined;
  }
  /** The names of the objects applied server-side (ADR-0059's trust bundles). */
  serverSide: string[] = [];
  /** The admission policy that holds the operator's writes, with its binding (ADR-0001), as `jr2 cluster init` or an
   * earlier `jr2 up` applied it. An apply of it replaces it. */
  operatorBoundary: Array<Record<string, any>> = structuredClone(operatorBoundaryObjects().items) as Array<
    Record<string, any>
  >;
  /** A list of the admission policies that the cluster refuses, with this text. */
  policyListFails?: string;
  /** An apply this answers true for is refused, as a quota or an admission webhook refuses it. */
  refuseApply?: (manifest: string) => boolean | string;
  async apply(opts: { manifest: string; serverSide?: boolean }): Promise<void> {
    const refused = this.refuseApply?.(opts.manifest);
    if (refused) throw new Error(typeof refused === "string" ? refused : 'pods "x" is forbidden: exceeded quota');
    this.applied.push(opts.manifest);
    if (opts.manifest.startsWith("{")) {
      const { kind, metadata } = JSON.parse(opts.manifest) as { kind: string; metadata: Record<string, any> };
      if (kind === "Namespace") this.admission.namespaces.set(metadata.name, metadata.labels);
    }
    // jr2's admission policies of agent-sandbox (ADR-0021, ADR-0051), and jr2's agent-sandbox.
    if (opts.manifest.includes('"name":"jr2-sandbox-created-once"')) this.sandboxPolicies = true;
    if (opts.manifest.includes('"jr2.dev/agent-sandbox":')) {
      this.agentSandboxApplies.push(opts.serverSide === true ? "server-side" : "client-side");
      this.setAgentSandbox(AGENT_SANDBOX_VERSION);
    }
    if (opts.manifest.includes('"name":"jr2-operator-boundary"')) {
      this.operatorBoundary = (JSON.parse(opts.manifest) as { items: Array<Record<string, any>> }).items;
    }
    // jr2's admission policy of Docker access (ADR-0085).
    if (opts.manifest.includes('"name":"jr2-sandbox-privileged"')) this.dockerGuard = true;
    this.runKataPods(opts.manifest);
    this.runTrialPods(opts.manifest);
    // A check pod's List is applied server-side too (ADR-0019); this records the named objects.
    const doc = opts.serverSide
      ? (JSON.parse(opts.manifest) as { kind: string; metadata?: { name: string } })
      : undefined;
    if (doc && doc.kind !== "List") this.serverSide.push(doc.metadata!.name);
  }
  /** The resources of each `apiVersion` that the Instance manifests name (ADR-0019); undefined for one not served. */
  served: Record<string, Array<{ name: string; kind: string; namespaced: boolean }>> = {
    v1: [
      { name: "configmaps", kind: "ConfigMap", namespaced: true },
      { name: "namespaces", kind: "Namespace", namespaced: false },
      { name: "serviceaccounts", kind: "ServiceAccount", namespaced: true },
    ],
  };
  async fieldManagers(): Promise<string[]> {
    return ["jr2-manifests"];
  }
  async apiResources(opts: { groupVersion: string }) {
    return this.served[opts.groupVersion];
  }
  /** Each apply of the user's files: the names of the files, and the place among `applied`. */
  appliedFiles: Array<{ files: string[]; namespace: string; fieldManager: string; after: number }> = [];
  /** What the cluster does at an apply of the user's files, as a tool that makes a Secret does, or a conflict. */
  onFiles: () => void = () => {};
  async applyFiles(opts: { files: readonly string[]; namespace: string; fieldManager: string }): Promise<void> {
    this.appliedFiles.push({
      files: opts.files.map((f) => basename(f)),
      namespace: opts.namespace,
      fieldManager: opts.fieldManager,
      after: this.applied.length,
    });
    this.onFiles();
  }
  async label(opts: Record<string, unknown>): Promise<void> {
    this.labeled.push(opts);
    // A label of a node changes the node, as the API does (kata-deploy's label, ADR-0085).
    if (opts.kind === "namespace") {
      const name = opts.name as string;
      this.admission.namespaces.set(name, {
        ...this.admission.namespaces.get(name),
        ...(opts.labels as Record<string, string>),
      });
    }
    if (opts.kind === "node") {
      const node = this.nodes.find((n) => n.metadata.name === opts.name);
      if (node) {
        const labels = { ...node.metadata.labels };
        for (const [k, v] of Object.entries(opts.labels as Record<string, string | null>)) {
          if (v === null) delete labels[k];
          else labels[k] = v;
        }
        node.metadata.labels = labels;
      }
    }
  }
  /** The kernel boundary (ADR-0085): each node read and trial pod has ended when it is applied. `kvm` is what the
   * node read finds on each node (default: KVM), and `kataTrial` what the trial pod prints (default: a guest kernel
   * with seccomp mode 2). The cluster has jr2's Kata of this CLI's version, as an earlier `jr2 up` installed it. */
  kvm: Record<string, "yes" | "no"> = {};
  kataTrial: Record<string, string> = {};
  /** The uid that the trial pod's status reports for its container (the kubelet's `user.linux.uid`); undefined for a
   * kubelet or container runtime that reports none. */
  kataReads: string[] = [];
  kataTrials: string[] = [];
  /** Whether the node read finds that a node is the top of its kernel, with no kernel of a host above it. */
  topOfKernel = true;
  /** The nodes whose read gives no result. */
  unreadNodes = new Set<string>();
  /** The size of a node's /dev/shm, as the node read gives it; unset, 1 TiB. `unread`: the read gives none. */
  shm: Record<string, number | "unread"> = {};
  /** Each install of Kata, as its node list. */
  kataInstalls: string[] = [];
  runtimeClasses: Array<Record<string, any>> = [
    {
      metadata: { name: KATA_RUNTIME_CLASS, annotations: { [KATA_ANNOTATION]: KATA_VERSION } },
      handler: KATA_RUNTIME_CLASS,
      overhead: { podFixed: { memory: "640Mi", cpu: "250m" } },
    },
  ];
  /** The live Sandbox pods of the namespace, as `jr2 up` reads them for the report (ADR-0089). */
  sandboxPods: Array<{
    metadata: { name: string };
    spec?: { nodeName?: string; runtimeClassName?: string; containers?: Array<{ name: string }> };
  }> = [];
  /** The check of the Fence (ADR-0084): each pod ends at once, and `fenceAnswers` names the targets that answered
   * (none by default: a CNI that enforces the policies), with true for an answer to the end of the check, or with the
   * times of an answer that came only at the start. */
  fenceAnswers: (target: {
    name: string;
    proto: string;
    host: string;
    port: number;
  }) => boolean | { firstMs: number; lastMs: number } = () => false;
  fenceChecks: Array<Record<string, any>> = [];
  /** Whether the Fence holds in the namespace of the Instance; the other places follow `fenceAnswers`. */
  fenceHoldsThere = true;
  /** The nodes where the Fence's Trial gives no result in the namespace of the Instance. */
  fenceUnreadThere = new Set<string>();
  /** Scripted termination messages of the other Trials' pods, by app and node. */
  says: Record<string, Record<string, string>> = {};
  private runTrialPods(manifest: string): void {
    if (
      !/"app":"jr2-(?:[a-z]+-trial|kernel-control|fence-stand-in|function-peer|vsock-(?:dial|control))"/.test(manifest)
    )
      return;
    const doc = JSON.parse(manifest) as Record<string, any>;
    for (const pod of (doc.items ?? [doc]) as Array<Record<string, any>>) {
      if (pod.kind !== "Pod") continue;
      const ran = trialPod(pod, (app, node) => this.saysOf(app, node, pod));
      if (ran === undefined) continue;
      if (pod.metadata.labels.app === "jr2-guest-trial") this.kataTrials.push(pod.spec.nodeName);
      this.set(pod.metadata.namespace, "pod", pod.metadata.name, {
        metadata: { name: pod.metadata.name },
        status: ran.status,
      } as never);
      if (ran.log !== undefined) this.podLogs[pod.metadata.name] = ran.log;
    }
  }
  private saysOf(app: string, node: string, pod: Record<string, any>): string | undefined {
    if (app === "jr2-guest-trial") return this.kataTrial[node];
    if (app === "jr2-vsock-dial") return this.vsockDial[node];
    if (app !== "jr2-fence-trial") return this.says[app]?.[node];
    this.fenceChecks.push(pod);
    const targets = JSON.parse(pod.spec.containers[0].command[2]) as FenceTarget[];
    const there = pod.metadata.labels["jr2.dev/instance"] !== "jr2-trial";
    if (there && this.fenceUnreadThere.has(node)) return "the program died";
    return fenceLine(targets, (t) => {
      if (t.clause === "own") return undefined;
      const a = there && !this.fenceHoldsThere ? true : this.fenceAnswers(t);
      if (a === false) return undefined;
      const times = a === true ? { firstMs: 3, lastMs: 5012, atEnd: true } : { ...a, atEnd: false };
      return { verdict: "broken", answered: true, how: "connected", ...times };
    });
  }
  private runKataPods(manifest: string): void {
    // jr2's install of Kata (ADR-0085): its dispatcher (created, never applied) ends at once, and kata-deploy labels
    // each node of its list.
    if (manifest.includes(`"name":"kata-deploy-install-dispatcher"`)) {
      assert.ok(!manifest.includes(`"kind":"List"`), "the dispatcher is created alone");
      const nodes = /--nodes=([^"]+)"/.exec(manifest)![1]!.split(",");
      for (const n of this.nodes.filter((n) => nodes.includes(n.metadata.name))) {
        n.metadata.labels = { ...n.metadata.labels, [KATA_NODE_LABEL]: "true" };
      }
      this.set("kube-system", "job", "kata-deploy-install-dispatcher", {
        metadata: {
          name: "kata-deploy-install-dispatcher",
          uid: `dispatcher-${this.kataInstalls.length + 1}`,
          resourceVersion: "1",
        } as KubeObject["metadata"],
        status: { conditions: [{ type: "Complete", status: "True" }] },
      } as Partial<KubeObject>);
      this.kataInstalls.push(nodes.join(","));
      return;
    }
    const read = manifest.includes(`"app":"jr2-node-read"`);
    const vsockListen = manifest.includes(`"app":"jr2-vsock-listen"`);
    if (!read && !vsockListen) return;
    for (const pod of (JSON.parse(manifest) as { items: Array<Record<string, any>> }).items) {
      const node = pod.spec.nodeName as string;
      if (vsockListen) {
        const scripted = this.vsockListen[node];
        if (scripted !== undefined && typeof scripted === "object" && "terminated" in scripted) {
          this.set(pod.metadata.namespace, "pod", pod.metadata.name, {
            metadata: { name: pod.metadata.name },
            spec: { nodeName: node },
            status: {
              phase: "Succeeded",
              containerStatuses: [{ state: { terminated: { message: scripted.terminated, exitCode: 0 } } }],
            },
          } as Partial<KubeObject>);
        } else {
          this.set(pod.metadata.namespace, "pod", pod.metadata.name, {
            metadata: { name: pod.metadata.name },
            spec: { nodeName: node },
            status: { phase: "Running" },
          } as Partial<KubeObject>);
          this.podLogs[pod.metadata.name] =
            scripted ?? 'jr2.vsock-listen {"kernel":"6.6.87","port":41234,"control":40001}\n';
        }
        continue;
      }
      const kvm = this.kvm[node] ?? "yes";
      const message = this.unreadNodes.has(node)
        ? "jr2-probe node: cannot open /dev"
        : `jr2.node-read ${JSON.stringify({ kvm, ...(kvm === "no" ? { kvmWhy: "the node has no /dev/kvm" } : {}), vsockOk: true, vsock: [], firstPidNamespace: this.topOfKernel, ...(this.shm[node] === "unread" ? { shmWhy: "EACCES" } : { shmBytes: this.shm[node] ?? 2 ** 40 }) })}`;
      this.kataReads.push(node);
      this.set(pod.metadata.namespace, "pod", pod.metadata.name, {
        metadata: { name: pod.metadata.name },
        spec: { nodeName: node },
        status: {
          phase: "Succeeded",
          containerStatuses: [
            {
              state: { terminated: { message, exitCode: 0 } },
            },
          ],
        },
      } as Partial<KubeObject>);
    }
  }
  /** Scripted vsock-listen log or termination message per node; unset -> Running with port 41234. */
  vsockListen: Record<string, string | { terminated: string }> = {};
  /** Scripted vsock-dial termination message per node; unset -> a refused dial in a VM with seccomp 0, which the
   * listener's control after it makes the proof. */
  vsockDial: Record<string, string> = {};
  /** Whether the cluster has jr2's admission policies of agent-sandbox and their bindings (ADR-0021, ADR-0051). */
  sandboxPolicies = true;
  /** Each apply of jr2's agent-sandbox, by its kind of apply. */
  agentSandboxApplies: string[] = [];
  /** Whether the cluster has jr2's admission policy of Docker access and its binding (ADR-0085). */
  get dockerGuard(): boolean {
    return this.admission.guard;
  }
  set dockerGuard(there: boolean) {
    this.admission.guard = there;
  }
  /** What the admission of the cluster answers to a dry run. */
  admission = Object.assign(new FakeAdmission(), { guard: false });
  /** Something that refuses a privileged container in the namespace of the Instance alone (ADR-0085). */
  privilegedRefused = false;
  /** Each object `create` made, as `<namespace>/<kind>/<name>` (ADR-0084's range claims). */
  created: string[] = [];
  private keyOf(manifest: string): { key: string; obj: KubeObject & { metadata: { resourceVersion?: string } } } {
    const obj = JSON.parse(manifest);
    return { key: `${obj.metadata.namespace ?? ""}/${String(obj.kind).toLowerCase()}/${obj.metadata.name}`, obj };
  }
  private podUid = 0;
  /** As `kubectl create -o json`: the pod runs as an applied one does, and the answer has its uid. */
  async createObject<T = KubeObject>(opts: { manifest: string }): Promise<T> {
    const o = JSON.parse(opts.manifest) as Record<string, any>;
    await this.apply({ manifest: JSON.stringify({ apiVersion: "v1", kind: "List", items: [o] }) });
    const stored = { ...o, metadata: { ...o.metadata, uid: `pod-${++this.podUid}` } };
    const key = `${o.metadata.namespace}/pod/${o.metadata.name}`;
    const ran = this.objects.get(key);
    if (ran) this.objects.set(key, { ...ran, metadata: stored.metadata, spec: o.spec } as KubeObject);
    return stored as T;
  }
  async create(opts: { manifest: string }): Promise<"created" | "exists"> {
    const { key, obj } = this.keyOf(opts.manifest);
    if (this.objects.has(key)) return "exists";
    if (obj.kind === "Namespace") this.admission.namespaces.set(obj.metadata.name, obj.metadata.labels ?? {});
    if (obj.kind === "Job" && obj.metadata.name === "kata-deploy-install-dispatcher") {
      this.runKataPods(opts.manifest);
      this.created.push(key);
      return "created";
    }
    // The API server keeps a Secret's stringData as base64 data, as it gives it to a read.
    const stringData = (obj as { stringData?: Record<string, string> }).stringData;
    const data =
      obj.kind === "Secret" && stringData
        ? {
            stringData: undefined,
            data: Object.fromEntries(
              Object.entries(stringData).map(([k, v]) => [k, Buffer.from(v).toString("base64")]),
            ),
          }
        : {};
    this.objects.set(key, {
      ...obj,
      ...data,
      metadata: { ...obj.metadata, resourceVersion: "1", uid: `uid-${obj.metadata.name}` },
    } as unknown as KubeObject);
    this.created.push(key);
    return "created";
  }
  /** Each object `replace` wrote, as `<namespace>/<kind>/<name>`. */
  replaced: string[] = [];
  async replace(opts: { manifest: string }): Promise<"replaced" | "changed"> {
    const { key, obj } = this.keyOf(opts.manifest);
    const have = this.objects.get(key) as (KubeObject & { metadata: { resourceVersion?: string } }) | undefined;
    if (!have || have.metadata.resourceVersion !== obj.metadata.resourceVersion) return "changed";
    const next = String(Number(have.metadata.resourceVersion) + 1);
    this.objects.set(key, { ...obj, metadata: { ...obj.metadata, resourceVersion: next } } as KubeObject);
    this.replaced.push(key);
    return "replaced";
  }
  /** Each write of a node's Proofs (ADR-0089), and whether the API refuses it. */
  patched: Array<{ name: string; labels?: Record<string, string | null> }> = [];
  patchFails = false;
  async patchMeta(opts: {
    kind: string;
    name: string;
    resourceVersion: string;
    labels?: Record<string, string | null>;
    annotations?: Record<string, string | null>;
  }): Promise<"patched" | "changed"> {
    assert.equal(opts.kind, "node");
    if (this.patchFails) throw new Error('nodes "a" is forbidden: cannot patch resource "nodes"');
    const node = this.nodes.find((n) => n.metadata.name === opts.name);
    if (!node) return "changed";
    this.patched.push(opts);
    for (const part of ["labels", "annotations"] as const) {
      node.metadata[part] = Object.fromEntries(
        Object.entries({ ...node.metadata[part], ...opts[part] }).filter(([, v]) => v !== null),
      ) as Record<string, string>;
    }
    return "patched";
  }
  /** Write the cluster's record (ADR-0089), as `jr2 cluster init` and `accept` do; `null` is a cluster with none. */
  clusterRecord(data: Record<string, string> | null): void {
    if (data === null) this.objects.delete(`jr2-system/configmap/${CLUSTER_RECORD}`);
    else
      this.set("jr2-system", "configmap", CLUSTER_RECORD, { data: { version: "1", ...data } } as Partial<KubeObject>);
  }
  /** A delete on the claim that was read (ADR-0084): `changed` when its uid or version moved. */
  async deleteIf(opts: { apiPath: string; uid: string; resourceVersion: string }): Promise<"deleted" | "changed"> {
    const m = /^\/apis\/(?:coordination\.k8s\.io|batch)\/v1\/namespaces\/([^/]+)\/(leases|jobs)\/([^/]+)$/.exec(
      opts.apiPath,
    )!;
    const key = `${m[1]}/${m[2] === "jobs" ? "job" : "lease"}/${m[3]}`;
    const have = this.objects.get(key) as
      | (KubeObject & { metadata: { uid?: string; resourceVersion?: string } })
      | undefined;
    if (!have || have.metadata.uid !== opts.uid || have.metadata.resourceVersion !== opts.resourceVersion) {
      return "changed";
    }
    this.objects.delete(key);
    this.deleted.push(key);
    return "deleted";
  }
  async deleteObject(opts: { kind: string; name: string; namespace?: string }): Promise<void> {
    this.deleted.push(`${opts.namespace ?? ""}/${opts.kind}/${opts.name}`);
  }
  async deleteManifest(): Promise<void> {
    this.deleted.push("(manifest)");
  }
  /** Rollouts scripted to time out, keyed `"<namespace>/<name>"` — what `kubectl rollout status`
   * does when a pod never comes up, and the only thing it says about it (ADR-0046). */
  rolloutFails = new Set<string>();
  /** Every rollout waited on, as `<namespace>/<name>` — a DaemonSet's prefixed `daemonset/` and a
   * StatefulSet's `statefulset/`, so a test can tell those waits from a Deployment's. */
  /** Every rollout wait's timeout, by `<namespace>/<name>` — unset where the default applies. */
  rolloutTimeouts: Record<string, number | undefined> = {};
  async waitRollout(opts: { kind?: string; name: string; namespace: string; timeoutSeconds?: number }): Promise<void> {
    const kind = opts.kind === "daemonset" || opts.kind === "statefulset" ? `${opts.kind}/` : "";
    this.rollouts.push(`${opts.namespace}/${kind}${opts.name}`);
    this.rolloutTimeouts[`${opts.namespace}/${opts.name}`] = opts.timeoutSeconds;
    if (this.rolloutFails.has(`${opts.namespace}/${opts.name}`)) {
      throw new Error("error: timed out waiting for the condition");
    }
  }
  /** The pods a failed rollout leaves behind, per selector — the evidence the diagnosis reads
   * instead of the honest cluster's "one pod running whatever was applied". */
  failedPods: Record<string, unknown[]> = {};
  /** The namespace's events, as the diagnosis lists them. */
  events: unknown[] = [];
  /** A container's log tail, by pod name. */
  podLogs: Record<string, string> = {};
  async logs(opts: { pod: string }): Promise<string> {
    return this.podLogs[opts.pod] ?? "";
  }
  /** Drift injection, per selector: the image that layer's pod carries when it must differ from
   * the applied one. Unset → an HONEST cluster, reporting a pod running whatever was last applied. */
  podImages: Record<string, string> = {};
  /** Live Sandbox CRs of agent-sandbox, as `jr2 up`'s closing report reads them (ADR-0038: report, never re-image). */
  sandboxes: Array<{
    metadata: { name: string; namespace?: string; labels?: Record<string, string> };
    spec?: { podTemplate?: { spec?: { containers?: PodContainer[]; initContainers?: PodContainer[] } } };
  }> = [];
  /** Live Custodian pods of pairs, as the same report reads them by `jr2.dev/role=custodian,jr2.dev/pair`. */
  custodianPods: Array<{
    metadata: { name: string; labels?: Record<string, string> };
    spec?: { containers?: PodContainer[] };
  }> = [];
  /** A text → listing Sandboxes throws it, as kubectl does when the CRD is absent or RBAC forbids the read. */
  sandboxListFails: string | undefined = undefined;
  /** The objects of jr2's Sandbox kind of before agent-sandbox, served while the store has its CRD. */
  oldSandboxes: Array<{ metadata: { name: string; namespace?: string }; spec?: { network?: unknown } }> = [];
  /** The sweep's roots (ADR-0039), read cluster-wide: the namespaces some instance owns, their
   * `jr2-images` maps, and every pod in them. Empty by default — a cluster holding nothing but this
   * converge, which is what every test that is not about the sweep wants. */
  instanceNamespaces: Array<{ metadata: { name: string } }> = [];
  /** The cluster's nodes, as ADR-0045's platform derivation reads them: one schedulable amd64 node,
   * the everyday single-arch cluster, so every test that is not about platforms builds `-amd64`. */
  nodes: Array<{
    metadata: { name: string; labels?: Record<string, string>; annotations?: Record<string, string> };
    spec?: { unschedulable?: boolean; taints?: Array<{ key: string; value?: string; effect: string }> };
    status?: { nodeInfo?: { architecture?: string }; allocatable?: Record<string, string> };
  }> = [
    {
      // jr2's Kata, as `jr2 cluster init` put it.
      metadata: { name: "kind-test-control-plane", labels: { [KATA_NODE_LABEL]: "true" } },
      status: { nodeInfo: { architecture: "amd64" } },
    },
  ];
  imageMaps: Array<{ metadata: { name: string; namespace?: string }; data?: Record<string, string> }> = [];
  clusterPods: Array<{
    metadata: { name: string; namespace?: string };
    spec?: { containers?: Array<{ image?: string }> };
  }> = [];
  /** The NetworkPolicies of jr2 in the namespace, as a read by label lists them. */
  policies: Array<{ metadata: { name: string } }> = [];
  /** The selectors of those reads. */
  policySelectors: string[] = [];
  /** Kinds whose `listJson` read throws, as a read does on an API blip or an RBAC refusal. */
  listFails = new Set<string>();
  async listJson<T>(opts: {
    kind: string;
    selector?: string;
    fieldSelector?: string;
    namespace?: string;
    allNamespaces?: boolean;
  }): Promise<T[]> {
    if (opts.kind === "sandboxes.core.jr2.dev") {
      if (!this.objects.has("/customresourcedefinition/sandboxes.core.jr2.dev")) {
        throw new Error(`error: the server doesn't have a resource type "sandboxes"`);
      }
      return this.oldSandboxes as T[];
    }
    if (opts.kind === "customresourcedefinition" && opts.fieldSelector === "metadata.name=sandboxes.core.jr2.dev") {
      const crd = this.objects.get("/customresourcedefinition/sandboxes.core.jr2.dev");
      return (crd ? [crd] : []) as T[];
    }
    if (opts.kind.startsWith("sandboxes")) {
      if (this.sandboxListFails !== undefined) throw new Error(this.sandboxListFails);
      return this.sandboxes as T[];
    }
    if (opts.selector?.startsWith("jr2.dev/provider-preflight")) {
      this.leftoverSelectors.push(opts.selector);
      return (this.checkLeftovers[opts.kind] ?? []) as T[];
    }
    if (opts.kind === "node") {
      const name = opts.fieldSelector?.slice("metadata.name=".length);
      return this.nodes.filter((n) => name === undefined || n.metadata.name === name).map(asReported) as T[];
    }
    // The cluster's Service range (networking.k8s.io/v1 ServiceCIDR), as kind states it; a server before 1.33 has no
    // such resource type, and kubectl says so.
    if (opts.kind === "servicecidrs") {
      const minor = Number(/^v1\.(\d+)/.exec(this.version)?.[1] ?? 99);
      if (minor < 33) throw new Error(`error: the server doesn't have a resource type "servicecidrs"`);
      return [{ spec: { cidrs: ["10.96.0.0/16"] } }] as T[];
    }
    if (opts.kind === "runtimeclass") return this.runtimeClasses as T[];
    if (opts.kind === "service" && opts.fieldSelector) {
      const one = await this.getJson({ ...opts, name: opts.fieldSelector.slice("metadata.name=".length) });
      return (one ? [one] : []) as T[];
    }
    if (opts.kind === "pod" && opts.selector === "jr2.dev/role=sandbox,jr2.dev/pair,!jr2.dev/trial")
      return this.sandboxPods as T[];
    if (opts.kind === "pod" && opts.selector === "jr2.dev/role=custodian,jr2.dev/pair,!jr2.dev/trial")
      return this.custodianPods as T[];
    // The Prometheus Operator's ServiceMonitor CRD (ADR-0087): absent by default, as on a kind cluster.
    if (
      opts.kind === "customresourcedefinition" &&
      opts.fieldSelector === "metadata.name=servicemonitors.monitoring.coreos.com"
    ) {
      if (this.listFails.has("customresourcedefinition")) {
        throw new Error("customresourcedefinitions.apiextensions.k8s.io is forbidden: cannot list resource");
      }
      const crd = this.objects.get("/customresourcedefinition/servicemonitors.monitoring.coreos.com");
      return (crd ? [crd] : []) as T[];
    }
    if (opts.kind === "customresourcedefinition" && opts.fieldSelector === "metadata.name=sandboxes.agents.x-k8s.io") {
      const crd = this.objects.get("/customresourcedefinition/sandboxes.agents.x-k8s.io");
      return (crd ? [crd] : []) as T[];
    }
    if (
      (opts.kind === "deployment" || opts.kind === "statefulset") &&
      opts.fieldSelector?.startsWith("metadata.name=") &&
      opts.namespace
    ) {
      const one = this.objects.get(`${opts.namespace}/${opts.kind}/${opts.fieldSelector.slice(14)}`);
      return (one ? [one] : []) as T[];
    }
    if (opts.kind === "validatingadmissionpolicy" || opts.kind === "validatingadmissionpolicybinding") {
      if (this.policyListFails !== undefined) throw new Error(this.policyListFails);
      const kind =
        opts.kind === "validatingadmissionpolicy" ? "ValidatingAdmissionPolicy" : "ValidatingAdmissionPolicyBinding";
      return [
        ...[...(this.sandboxPolicies ? ["jr2-sandbox-created-once"] : [])].map((name) => ({
          metadata: { name, labels: { "jr2.dev/version": KIT_VERSION } },
        })),
        ...(this.dockerGuard ? dockerGuardObjects().items : []).filter((o) => o.kind === kind),
        ...this.operatorBoundary.filter((o) => o.kind === kind),
      ] as T[];
    }
    // A read of one namespace by name (the range claim's holder, ADR-0084): what `set` put there.
    if (opts.kind === "namespace" && opts.fieldSelector) {
      const name = /^metadata\.name=(.+)$/.exec(opts.fieldSelector)?.[1];
      const found = this.objects.get(`/namespace/${name}`);
      return (found ? [found] : []) as T[];
    }
    if (opts.kind === "namespace" && opts.selector === "jr2.dev/trial") return [];
    if (opts.kind === "namespace") return this.instanceNamespaces as T[];
    // The range claims (ADR-0084), by label: a bare key lists each, `key=value` those that match.
    if (opts.kind === "lease") {
      const [key, value] = (opts.selector ?? "").split("=");
      return [...this.objects]
        .filter(([k]) => k.startsWith(`${opts.namespace ?? ""}/lease/`))
        .map(([, o]) => o)
        .filter((o) => {
          const labels = o.metadata.labels ?? {};
          return key! in labels && (value === undefined || labels[key!] === value);
        }) as T[];
    }
    // One ConfigMap by name in a namespace (the read of a Multus's or Cilium's settings), else the image maps.
    if (opts.kind === "configmap" && opts.fieldSelector?.startsWith("metadata.name=") && opts.namespace) {
      const one = this.objects.get(`${opts.namespace}/configmap/${opts.fieldSelector.slice(14)}`);
      return (one ? [one] : []) as T[];
    }
    if (opts.kind === "configmap") return this.imageMaps as T[];
    // The DaemonSets of a namespace (the read of the CNI's, for the refusal of the Fence check): what `set` put there.
    if (opts.kind === "daemonset") {
      return [...this.objects]
        .filter(([key]) => key.startsWith(`${opts.namespace ?? ""}/daemonset/`))
        .map(([, o]) => o) as T[];
    }
    if (opts.kind === "networkpolicy") {
      this.policySelectors.push(opts.selector ?? "");
      return this.policies as T[];
    }
    // The cluster-wide pod read is the sweep's; the selected one is a layer's image verification.
    // Distinguished explicitly, because falling through to the verification branch would answer a
    // keep-set question with whatever the last apply happened to name.
    if (opts.kind === "pod" && opts.allNamespaces) return this.clusterPods as T[];
    if (opts.kind === "event") return this.events as T[];
    // A Secret read by name (the owners of the ones that the config names, ADR-0019).
    if (opts.kind === "secret" && opts.fieldSelector) {
      const one = this.objects.get(`${opts.namespace}/secret/${opts.fieldSelector.slice(14)}`);
      return (one ? [one] : []) as T[];
    }
    // A Secret read by label (`jr2.dev/held-pod`): the ones `set` put in this namespace that carry it.
    if (opts.kind === "secret") {
      return [...this.objects]
        .filter(
          ([key, o]) =>
            key.startsWith(`${opts.namespace ?? ""}/secret/`) && opts.selector! in (o.metadata.labels ?? {}),
        )
        .map(([, o]) => o) as T[];
    }
    // A read by name (the state volume claim and its StorageClass, ADR-0065): what `set` put there.
    if (opts.kind === "persistentvolumeclaim" || opts.kind === "storageclass") {
      if (this.listFails.has(opts.kind)) throw new Error(`forbidden: cannot list ${opts.kind}`);
      const name = /^metadata\.name=(.+)$/.exec(opts.fieldSelector ?? "")?.[1];
      const found = this.objects.get(`${opts.namespace ?? ""}/${opts.kind}/${name}`);
      return (found ? [found] : []) as T[];
    }
    if (opts.kind !== "pod") return [];
    const failed = this.failedPods[opts.selector ?? ""];
    if (failed) return failed as T[];
    const image = this.podImages[opts.selector ?? ""] ?? this.lastAppliedImage(opts.selector ?? "");
    if (!image) return [];
    return [
      {
        metadata: { name: "pod-1" },
        spec: { nodeName: this.nodes[0]?.metadata.name, containers: [{ image }] },
        status: { phase: "Running" },
      },
    ] as T[];
  }
  /** What the last apply asked this selector's Deployment to run — the honest cluster's answer. */
  private lastAppliedImage(selector: string): string | undefined {
    const app = /app=(.+)$/.exec(selector)?.[1];
    for (const manifest of [...this.applied].reverse()) {
      const doc = manifest.trimStart().startsWith("{") ? JSON.parse(manifest) : undefined;
      const items = doc?.kind === "List" ? doc.items : doc ? [doc] : [];
      for (const i of items) {
        if (i.kind !== "Deployment" && i.kind !== "DaemonSet") continue;
        if (app && i.spec?.selector?.matchLabels?.app !== app) continue;
        return i.spec?.template?.spec?.containers?.[0]?.image;
      }
      // The operator install is YAML, not JSON — its image ref is substituted at apply time.
      const yaml = /^\s*image:\s*(\S+)\s*$/m.exec(manifest);
      if (!app && yaml) return yaml[1];
    }
    return undefined;
  }
  /** The server's `gitVersion`, as `kubectl get --raw /version` reports it: at ADR-0037's floor by
   * default, so every test that is not about the floor converges past it. */
  /** Each `kubectl exec`, and its answer: the Repo cache's `probe` says each url reaches, by default (ADR-0051). */
  /** What a pod that dials the one of a function gets; unset, what {@link execFence} gives. */
  functionDialed: (pod: string, t: FenceTarget) => object | undefined = () => undefined;
  execs: Array<{ pod: string; container: string; argv: readonly string[] }> = [];
  execAnswer = (argv: readonly string[]): { code: number; stdout: string; stderr: string } => ({
    code: 0,
    stdout: argv
      .slice(3)
      .map((url) => JSON.stringify({ url, identity: url, ok: true }))
      .join("\n"),
    stderr: "",
  });
  async execIn(opts: { pod: string; container: string; argv: readonly string[] }) {
    if (opts.pod.startsWith("jr2-function-peer")) return execFence(opts.argv, (t) => this.functionDialed(opts.pod, t));
    this.execs.push(opts);
    return this.execAnswer(opts.argv);
  }
  version = "v1.35.0";
  versionReads = 0;
  versionFails = false;
  async serverVersion(): Promise<string> {
    this.versionReads++;
    if (this.versionFails) throw new Error("no answer after 10s");
    return this.version;
  }
  /** Every server-side dry-run create, as sent. The honest server answers with what it was sent;
   * `podResourcesDropped` plays one whose PodLevelResources gate is off — it drops `spec.resources`
   * at admission and says nothing (ADR-0060). */
  dryRuns: string[] = [];
  podResourcesDropped = false;
  dryRunFails = false;
  async dryRunCreate(opts: { manifest: string; as?: string }): Promise<{ spec?: { resources?: unknown } }> {
    this.dryRuns.push(opts.manifest);
    const pod = JSON.parse(opts.manifest);
    // The dry runs of the Trials, and those of the Instance's namespace (ADR-0089, ADR-0085).
    if (pod.kind === "ConfigMap" || pod.metadata?.name === "jr2-docker-check") {
      const there = !String(pod.metadata.namespace).startsWith("jr2-trial-");
      if (this.privilegedRefused && there && pod.spec?.runtimeClassName !== undefined) {
        throw new Error(
          'Error from server (Forbidden): pods "jr2-docker-check" is forbidden: violates PodSecurity "baseline:latest": privileged',
        );
      }
      const refused = this.admission.refusal(pod, opts.as);
      if (refused !== undefined) throw new Error(refused);
      return pod;
    }
    if (this.dryRunFails) throw new Error('pods "jr2-probe" is forbidden: cannot create');
    if (this.podResourcesDropped) delete pod.spec.resources;
    return pod;
  }
  /** The provider preflight's check pods (ADR-0019), as applied when each was waited on, with the
   * rollouts waited on and the manifests applied by then. `checkAnswers` scripts a model's line
   * after its name (`fault=…`, `busy=…`, `warn=…`; default `ok`); `checkEnd` a pod that never
   * ran its check container. */
  checkPodsSeen: Array<{
    pod: Record<string, any>;
    rolloutsBefore: string[];
    appliedBefore: string[];
    labeledBefore: Array<Record<string, unknown>>;
  }> = [];
  checkAnswers: Record<string, string> = {};
  checkEnd?: PodEnd;
  /** A log the pod's wait reads while it runs, when `checkEnd` scripts the end. */
  checkLive?: string;
  /** Lines the pod says while it waits to start, handed to `onPending` as the real wait does. */
  checkPending: string[] = [];
  /** What happens while `jr2 up` waits on a check pod, before its end: a signal to the process, for one. */
  onCheckWait?: () => Promise<void>;
  async awaitPodEnd(opts: {
    name: string;
    onPending?: (line: string) => void;
    onLog?: (log: string) => void;
  }): Promise<PodEnd> {
    await this.onCheckWait?.();
    for (const line of this.checkPending) opts.onPending?.(line);
    if (this.checkLive !== undefined) opts.onLog?.(this.checkLive);
    const list = [...this.applied].reverse().find((m) => m.includes(`"name":"${opts.name}"`))!;
    const pod = (JSON.parse(list) as { items: Array<Record<string, any>> }).items.find((i) => i.kind === "Pod")!;
    this.checkPodsSeen.push({
      pod,
      rolloutsBefore: [...this.rollouts],
      appliedBefore: [...this.applied],
      labeledBefore: [...this.labeled],
    });
    if (this.checkEnd) return this.checkEnd;
    const argv = (pod.spec.containers[0].command as string[]).slice(4);
    const cut = argv.indexOf("--mcp");
    const before = cut < 0 ? argv : argv.slice(0, cut);
    const servers = cut < 0 ? [] : argv.slice(cut + 1);
    // The guest harnesses (ADR-0086): `checkAnswers["guest=<word>"]` scripts a line's verdict (`models=[…]`, `fault=…`;
    // default: the Agent's model alone), and the pod checks each model of a `models` list that the argv did not name.
    const guestCut = before.indexOf("--guest");
    const named = guestCut < 0 ? before : before.slice(0, guestCut);
    // The thinking levels: `checkAnswers["<level>:<model>"]` scripts a line. A model whose own line is a fault has none.
    const levelCut = named.indexOf("--level");
    const models = levelCut < 0 ? named : named.slice(0, levelCut);
    const levels = levelCut < 0 ? [] : named.slice(levelCut + 1);
    const guests = guestCut < 0 ? [] : before.slice(guestCut + 1);
    const guestSaid = (word: string) =>
      this.checkAnswers[`guest=${word}`] ?? `models=${JSON.stringify([(JSON.parse(word) as { model: string }).model])}`;
    for (const word of guests) {
      const said = guestSaid(word);
      if (!said.startsWith("models=")) continue;
      for (const m of JSON.parse(said.slice("models=".length)) as string[]) if (!models.includes(m)) models.push(m);
    }
    const said = (m: string) => this.checkAnswers[m] ?? "ok";
    // An MCP server's line after its `mcp=<server>` key (`listed=[…]`, `refused=401`, `warn=…`).
    const listed = (s: string) => this.checkAnswers[`mcp=${s}`] ?? "listed=[]";
    // A script is `<kind>` or `<kind>=<text>`; the lines are the Harness's own (`preflight-line.ts`).
    const split = (script: string): [string, string] => {
      const at = script.indexOf("=");
      return at < 0 ? [script, ""] : [script.slice(0, at), script.slice(at + 1)];
    };
    const guestLine = (word: string, i: number) => {
      const [kind, text] = split(guestSaid(word));
      return harnessLines.guestPreflightLine(
        i + 1,
        kind === "models" ? { kind, models: JSON.parse(text) as string[] } : { kind: "fault", reason: text },
      );
    };
    const modelLine = (m: string) => {
      const [kind, reason] = split(said(m));
      return preflightLine(m, kind === "ok" ? { kind } : { kind: kind as "fault" | "busy" | "warn", reason });
    };
    const levelLines = (m: string, word: string) => {
      const level = word.slice(0, word.indexOf(":"));
      const [kind, reason] = split(said(word));
      const verdict = kind === "ok" ? { kind } : { kind: kind as "fault" | "busy" | "warn", reason };
      return [harnessLines.preflightStart(m, level), preflightLine(m, verdict as PreflightVerdict, level)];
    };
    const mcpLine = (s: string) => {
      const [kind, text] = split(listed(s));
      return harnessLines.mcpPreflightLine(
        s,
        kind === "listed"
          ? { kind, tools: JSON.parse(text) as string[] }
          : { kind: kind as "refused" | "warn" | "fault", reason: text },
      );
    };
    const lines = [
      ...guests.map(guestLine),
      ...models.flatMap((m) => [
        harnessLines.preflightStart(m),
        modelLine(m),
        ...(said(m).startsWith("fault=") ? [] : levels)
          .filter((word) => word.slice(word.indexOf(":") + 1) === m)
          .flatMap((word) => levelLines(m, word)),
      ]),
      ...servers.flatMap((s) => [harnessLines.mcpPreflightStart(s), mcpLine(s)]),
    ];
    // While the pod runs: the log so far, with the first model's result, as the real wait reads it.
    opts.onLog?.(lines.slice(0, 2).join("\n"));
    const failed =
      [...models, ...levels].some((m) => said(m).startsWith("fault=")) ||
      guests.some((w) => guestSaid(w).startsWith("fault="));
    return {
      phase: failed ? "Failed" : "Succeeded",
      started: true,
      output: lines.join("\n"),
      reasons: [],
    };
  }
  /** The selectors the leftover sweep listed with. */
  leftoverSelectors: string[] = [];
  /** Check pod objects of earlier runs, as `jr2 up`'s leftover sweep lists them by label. */
  checkLeftovers: Record<string, Array<Record<string, any>>> = { pod: [], configmap: [], secret: [] };
}

/** A build port that records instead of building. `files` is what `pnpm deploy` would have
 * materialized into the bundle — the Assembly before its strip (ADR-0069). The default carries the
 * one thing staging requires: the Instance's `@jr2/orchestrator`, at this CLI's Kit version.
 *
 * Every verb records distinguishably, because ADR-0038's layers differ in exactly HOW they build:
 * a kit image is `-f <committed Dockerfile>` against another context, and a Sandbox Image is its
 * own directory and nothing else. The tag alone is recorded on the `build ` line so the address
 * stays extractable from it. */
function fakeBuild(
  record: string[],
  opts: {
    files?: Record<string, string>;
    /** What `docker inspect` says a Sandbox Image declares as its `USER` — `""` (the default) is
     * the interesting case: no USER, so the pod's uid-1000 fallback applies (ADR-0037). */
    imageUser?: string;
    /** A Sandbox Image's own `ENV` lines (ADR-0080). Default: none. */
    imageEnv?: string[];
    /** What the two stores hold when the post-converge sweep looks (ADR-0039). Empty by default,
     * so a test that is not about the sweep sees one narrated line and no removals. */
    hostImages?: ObservedImage[];
    nodeImages?: ObservedImage[];
    /** `true` → the host listing throws, as it does with no docker daemon reachable. */
    sweepFails?: boolean;
    /** What the host can build for (ADR-0045's binfmt preflight). Both supported platforms by
     * default — an emulation-equipped host, so a test that is not about the preflight never trips
     * over it. */
    buildable?: string[];
  } = {},
): BuildPort {
  const files = opts.files ?? STAGED_FILES;
  return {
    bundle: async (dir, out) => {
      record.push("bundle");
      // The Instance's own files ride the bundle, as a real install keeps them: the staged
      // Workflows must be the ones the walk loaded (ADR-0069).
      await cp(join(dir, "workflows"), join(out, "workflows"), { recursive: true }).catch(() => {});
      // `images/` too, minus what staging drops at every depth (`node_modules`, `.git`, `.env`,
      // `.env.*`, `.npmrc`; ADR-0043): a context's key is its STAGED copy's digest (ADR-0069).
      const dropped = (p: string) => {
        const name = p.split("/").at(-1)!;
        return ["node_modules", ".git", ".env", ".npmrc"].includes(name) || name.startsWith(".env.");
      };
      await cp(join(dir, "images"), join(out, "images"), { recursive: true, filter: (src) => !dropped(src) }).catch(
        () => {},
      );
      for (const [rel, content] of Object.entries(files)) {
        await mkdir(join(out, dirname(rel)), { recursive: true });
        await writeFile(join(out, rel), content);
      }
    },
    build: async ({ tag, platforms, context, dockerfile, labels }) => {
      record.push(`build ${tag}`);
      // Explicit on every build (ADR-0045), recorded on its own line so the platform set stays
      // assertable without disturbing the tag-shaped assertions above it.
      record.push(`platform ${tag} ${platforms.join(",")}`);
      // The ownership stamp is recorded on its own line (ADR-0039): an unstamped build is an image
      // no sweep can ever collect, which is invisible in every other assertion here.
      record.push(`stamp ${tag} ${JSON.stringify(labels ?? null)}`);
      if (dockerfile) record.push(`build-with -f ${dockerfile} ctx ${context}`);
      else record.push(`build-with context-default ${tag}`);
    },
    imageUser: async (image, platforms) => {
      // The verb follows the artifact (ADR-0045): a singleton build is on this daemon, a manifest
      // list is in the registry buildx pushed it to — two reads, recorded as two lines.
      record.push(`${platforms.length > 1 ? "imagetools" : "inspect-user"} ${image}`);
      return opts.imageUser ?? "";
    },
    imageEnv: async () => opts.imageEnv ?? [],
    push: async (tag) => void record.push(`push ${tag}`),
    kindLoad: async (tag, cluster) => void record.push(`kind-load ${tag} → ${cluster}`),
    hostImages: async () => {
      if (opts.sweepFails) throw new Error("Cannot connect to the Docker daemon");
      return opts.hostImages ?? [];
    },
    removeHostImage: async (ref) => void record.push(`rmi-host ${ref}`),
    buildablePlatforms: async () => {
      record.push("buildable-check");
      return opts.buildable ?? ["linux/amd64", "linux/arm64"];
    },
    nodeImages: async (cluster) => [{ node: `${cluster}-control-plane`, images: opts.nodeImages ?? [] }],
    removeNodeImage: async (_cluster, node, id) => void record.push(`rmi-node ${node} ${id}`),
  };
}

/** What a bundle holds by default: the Instance and its `@jr2/orchestrator`, which staging reads
 * the Kit version from and then strips (ADR-0069). */
const STAGED_FILES: Record<string, string> = {
  "package.json": "{}",
  "node_modules/@jr2/orchestrator/package.json": JSON.stringify({ name: "@jr2/orchestrator", version: KIT_VERSION }),
};

/**
 * The running Orchestrator as `jr2 up` reaches it after the rollout (ADR-0069): a port-forward
 * (the `KubePort`) and the two `/assembly` verbs over it (the `fetch`). It keeps a current
 * Assembly, so a second converge in the same world sees the first one's publish. `refuse` scripts
 * the door's answer to the next PUTs.
 */
class FakeOrchestrator {
  current: { hash: string; kitVersion: string } | null = null;
  requests: Array<{ method: string; url: string; headers: Record<string, string>; bytes: number }> = [];
  forwards: string[] = [];
  closed = 0;
  refuse: Array<{ status: number; body: Record<string, unknown> }> = [];
  /** What `GET /assembly` reports as the mounted ConfigMap digests, by GET number (0-based).
   * Unset: no `mounts`, as an Orchestrator that is not deployed answers. */
  mounts?: (n: number) => Record<string, string> | undefined;
  gets = 0;
  /** Each `POST /slots/<i>` to a Custodian pod, with its dial token. */
  slotPosts: Array<{ slot: number; dial: string }> = [];
  /** The Custodian pods' answer to `POST /slots/<i>`, when a test scripts it. */
  slotAnswer?: (slot: number) => Response;

  kube = {
    currentContext: async () => "kind-test",
    readSecret: async () => undefined,
    portForward: async (opts: { namespace: string; service?: string; pod?: string; port: number }) => {
      // A Custodian pod's control port (ADR-0084): `jr2 up` makes the rules of its own slots live.
      if (opts.pod !== undefined) {
        this.forwards.push(`${opts.namespace}/pod/${opts.pod}:${opts.port}`);
        return { url: `http://custodian-${opts.pod}.test`, close: () => void this.closed++ };
      }
      this.forwards.push(`${opts.namespace}/${opts.service}:${opts.port}`);
      return { url: "http://orchestrator.test", close: () => void this.closed++ };
    },
    selfSubject: async () => undefined,
  };

  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = init?.body as Uint8Array | undefined;
    this.requests.push({ method, url, headers, bytes: body?.byteLength ?? 0 });
    // A Custodian pod's `POST /slots/<i>` (ADR-0084): the rules are live at once, unless scripted.
    const slot = /^http:\/\/custodian-[^/]+\.test\/slots\/(\d+)$/.exec(url);
    if (slot) {
      this.slotPosts.push({ slot: Number(slot[1]), dial: headers["x-jr2-dial"] ?? "" });
      if (this.slotAnswer) return this.slotAnswer(Number(slot[1]));
      return Response.json({ slot: Number(slot[1]), live: true, version: `v${slot[1]}`, active: `v${slot[1]}` });
    }
    if (url !== "http://orchestrator.test/assembly") return Response.json({ error: "not found" }, { status: 404 });
    if (method === "GET") {
      const mounts = this.mounts?.(this.gets++);
      return Response.json({
        kitVersion: KIT_VERSION,
        current: this.current && { ...this.current, workflows: [] },
        held: [],
        ...(mounts ? { mounts } : {}),
      });
    }
    const refusal = this.refuse.shift();
    if (refusal) return Response.json(refusal.body, { status: refusal.status });
    const hash = headers["jr2-assembly-hash"]!;
    const unchanged = this.current?.hash === hash;
    this.current = { hash, kitVersion: headers["jr2-kit-version"]! };
    return Response.json({
      hash,
      kitVersion: KIT_VERSION,
      workflows: ["work"],
      held: [],
      ...(unchanged ? { unchanged } : {}),
    });
  };

  /** The PUTs the door received. */
  get puts() {
    return this.requests.filter((r) => r.method === "PUT");
  }
}

/** One image as a store reports it — jr2-built and worth reclaiming unless the test says otherwise. */
function image(over: Partial<ObservedImage> & { id: string }): ObservedImage {
  return { tags: [], bytes: 0, labeled: true, ...over };
}

/** This checkout's root, for the few tests that read artifacts other packages own. */
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** The kit's own package by ABSOLUTE path. A fixture instance lives in the OS temp dir, where a
 * bare `@jr2/orchestrator` resolves to nothing — and these workflows must be the real thing, since
 * `jr2 up` now LOADS them and walks the Machines for the Agents they carry (ADR-0049). Node caches
 * by resolved path, so this is the same module instance the CLI itself imported. */
const KIT_SRC = pathToFileURL(
  join(dirname(fileURLToPath(import.meta.url)), "..", "..", "orchestrator", "src", "index.ts"),
).href;

/** One Agent as a fixture Machine carries it. */
type FixtureAgent = {
  model: string;
  workspace?: "write" | "read" | "none";
  thinkingLevel?: string;
  mcp?: Array<{ server: string; tools?: string[] | "*" }>;
};

/** `agents` writes ONE workflow whose Machine carries them as actor slots (ADR-0049) — what the
 * converge's walk finds, and therefore what the provider preflight checks (there is no
 * instance-wide model — ADR-0018) and what the Instance Harness scan reads (ADR-0031). */
async function mkInstance(config: string, name = "myinst", agents?: Record<string, FixtureAgent>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `jr2-up-${name}-`));
  await writeFile(join(root, "jr2.config.ts"), config);
  await writeFile(join(root, "package.json"), JSON.stringify({ name: `inst-${name}`, version: "0.0.0" }));
  await linkKit(root);
  await mkdir(join(root, "workflows"), { recursive: true });
  if (agents) {
    const slots = Object.entries(agents)
      .map(([slot, def]) => `${slot}: agent({ ...${JSON.stringify(def)}, instructions: "i" })`)
      .join(", ");
    await writeFile(
      join(root, "workflows", "work.ts"),
      `import { agent, jr2Setup } from ${JSON.stringify(KIT_SRC)};\n` +
        `export const machine = jr2Setup({ events: [], actors: { ${slots} } })\n` +
        `  .createMachine({ id: "work", initial: "idle", states: { idle: {} } });\n`,
    );
  }
  return root;
}

/** Scaffold the Instance's `images/default` — ADR-0037's fallback leg, and since ADR-0049/0050 the
 * ONE path `jr2 up` still checks by convention rather than by walking a Machine. */
async function withImage(root: string, name: string, dockerfile = "FROM node:24-slim\n"): Promise<string> {
  await mkdir(join(root, "images", name), { recursive: true });
  await writeFile(join(root, "images", name, "Dockerfile"), dockerfile);
  return root;
}

/** A workflow whose `workspace()` names a docker context the module itself ships (ADR-0037/0049) —
 * `import.meta.resolve` is the only way an ES module can name a folder it owns, and the walk is
 * what turns it into a build. The body is trivial: this fixture is about the image, not the run. */
async function withCarriedImage(root: string, dir: string, dockerfile: string): Promise<string> {
  await mkdir(join(root, "workflows", dir), { recursive: true });
  await writeFile(join(root, "workflows", dir, "Dockerfile"), dockerfile);
  await writeFile(
    join(root, "workflows", "shipped.ts"),
    `import { jr2Setup, workspace } from ${JSON.stringify(KIT_SRC)};\n` +
      `const body = jr2Setup({ events: [] })\n` +
      `  .createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
      `export const machine = workspace(body, {\n` +
      `  image: import.meta.resolve("./${dir}"),\n` +
      `  repos: { app: "https://e.test/a.git" },\n` +
      `});\n`,
  );
  return root;
}

/** A registered Workflow that COMPOSES a Sandbox — a `workspace()` with one bound Repo Slot
 * (ADR-0051). This is the data-plane switch as `jr2 up` reads it: nothing in `jr2.config.ts` says
 * "this instance has Workspaces" any more; the walk does. The url is what the ssh layer sees. */
async function withWorkspace(root: string, url = "https://e.test/a.git"): Promise<string> {
  await writeFile(
    join(root, "workflows", "ws.ts"),
    `import { jr2Setup, workspace } from ${JSON.stringify(KIT_SRC)};\n` +
      `const body = jr2Setup({ events: [] })\n` +
      `  .createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
      `export const machine = workspace(body, { repos: { app: ${JSON.stringify(url)} } });\n`,
  );
  return root;
}

/** A packaged Machine whose one Agent is left OPEN — no model, the one part a package cannot
 * honestly fill (ADR-0054). Registered as-is, so the walk refuses it exactly as it refuses an open
 * Repo Slot, and with the `agents` line instead of the `repos` one. */
async function withOpenAgent(root: string): Promise<string> {
  await writeFile(
    join(root, "workflows", "packaged.ts"),
    `import { agent, jr2Setup, open } from ${JSON.stringify(KIT_SRC)};\n` +
      `export const machine = jr2Setup({ events: [], actors: { coder: agent({ model: open, instructions: "i" }) } })\n` +
      `  .createMachine({ id: "task", on: { "agent.fault": {} }, initial: "working", states: { working: { invoke: { src: "coder", input: { prompt: "go" } } } } });\n`,
  );
  return root;
}

/** A packaged `workspace()` whose one Repo Slot is left OPEN, registered as-is — what `jr2 up`
 * refuses, naming the `customize` line that binds it (ADR-0051). `under` composes it one level
 * down instead: invoked from an author Machine's `review` slot, the shape a packaged Machine
 * actually arrives in. */
async function withOpenSlot(root: string, under?: "child" | "map"): Promise<string> {
  // `map`: the slot MAP is Open whole (`repos: open`) — no slot for the walk to name, because the
  // composer names them (ADR-0051).
  const repos = under === "map" ? "open" : "{ target: open }";
  const packaged = `workspace(body, { repos: ${repos} })`;
  await writeFile(
    join(root, "workflows", "packaged.ts"),
    `import { jr2Setup, open, workspace } from ${JSON.stringify(KIT_SRC)};\n` +
      `const body = jr2Setup({ events: [] })\n` +
      `  .createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
      (under === "child"
        ? `export const machine = jr2Setup({ events: [], actors: { review: ${packaged} } })\n` +
          `  .createMachine({ id: "host", initial: "reviewing", states: { reviewing: { invoke: { src: "review" } } } });\n`
        : `export const machine = ${packaged};\n`),
  );
  return root;
}

/** A kit checkout as ADR-0038's detection sees one: BOTH markers, plus each image's hash sources. */
async function mkKit(): Promise<string> {
  const kit = await mkdtemp(join(tmpdir(), "jr2-kit-"));
  const files: Record<string, string> = {
    "images/harness/Dockerfile": "FROM node:24-slim\n",
    "images/operator/Dockerfile": "FROM golang:1.23\n",
    "packages/operator/go.mod": "module github.com/snapwich/jr2/packages/operator\n",
    "packages/operator/go.sum": "",
    // And the Effector (ADR-0068), on /opt/jr2 beside it.
    "packages/custodian/go.mod": "module github.com/snapwich/jr2/packages/custodian\n",
    "packages/custodian/cmd/effector/main.go": "package main\n",
    "packages/custodian/internal/wire/wire.go": "package wire\n",
    "packages/harness/package.json": `{"name":"@jr2/harness"}`,
    // The Orchestrator Kit image (ADR-0069): its Dockerfile, its package and the kit packages it
    // depends on.
    "images/orchestrator/Dockerfile": "FROM node:24-slim\n",
    "packages/orchestrator/package.json": `{"name":"@jr2/orchestrator"}`,
    "packages/agent-protocol/package.json": `{"name":"@jr2/agent-protocol"}`,
    // The Docker daemon's Kit image (ADR-0085).
    "images/dockerd/Dockerfile": "FROM docker:29.9.3-dind\n",
    "images/dockerd/jr2-dockerd": "#!/bin/sh\n",
    // The other Kit images of ADR-0038's set: each one's own folder, and the Go programs it builds.
    "images/proxy/Dockerfile": "FROM scratch\n",
    "images/effector/Dockerfile": "FROM alpine:3.21\n",
    "images/guest/Dockerfile": "FROM scratch\n",
    "images/sandbox/Dockerfile": "FROM node:24-slim\n",
    "images/repo-cache/Dockerfile": "FROM alpine:3.21\n",
    "packages/custodian/cmd/jr2-probe/main.go": "package main\n",
    "packages/custodian/cmd/jr2-proxy/main.go": "package main\n",
    "packages/custodian/cmd/jr2-guest/main.go": "package main\n",
    "packages/custodian/cmd/jr2-install/main.go": "package main\n",
  };
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(join(kit, dirname(rel)), { recursive: true });
    await writeFile(join(kit, rel), content);
  }
  return kit;
}

type World = {
  io: Io;
  kube: FakeCluster;
  orchestrator: FakeOrchestrator;
  built: string[];
  err: string[];
  confirms: string[];
  choices: string[][];
};

/** The gate's answer for a world that is not about the gate (ADR-0050). Every converge runs the
 * Instance's own `tsc` first; these fixtures are folders in the temp dir with no `node_modules`, so
 * the port itself is tested against a real compiler in `typecheck.test.ts` and stubbed here. */
const TYPECHECK_OK = async (): Promise<{ ok: boolean; output: string }> => ({ ok: true, output: "" });

function mkWorld(
  root: string,
  over: {
    confirm?: boolean;
    /** What the multiple-choice prompt answers (ADR-0047's key-source menu) — an index, or a
     * function of the offered options. Unset means "none of these", which is a DECLINE: the
     * dangerous options sit on this menu, so a test that never mentions it must not pick one. */
    choose?: number | ((options: string[]) => number | undefined);
    env?: Record<string, string>;
    bundleFiles?: Record<string, string>;
    /** A kit checkout root, when the world is meant to be one. Default: the instance folder, which
     * is NOT a checkout — so every test stays in installed-kit mode unless it says otherwise, and
     * none of them detect the real repo the suite happens to run inside. */
    kitDir?: string;
    imageUser?: string;
    imageEnv?: string[];
    /** What the Instance typecheck says (ADR-0050). Default: it passes. */
    typecheck?: Io["typecheck"];
    hostImages?: ObservedImage[];
    nodeImages?: ObservedImage[];
    sweepFails?: boolean;
    buildable?: string[];
  } = {},
): World {
  const kube = new FakeCluster();
  kube.clusterRecord({ runtimeClasses: "kata-jr2" });
  const orchestrator = new FakeOrchestrator();
  const built: string[] = [];
  const err: string[] = [];
  const confirms: string[] = [];
  const choices: string[][] = [];
  const io: Io = {
    stdout: () => {},
    stderr: (s) => err.push(s),
    env: over.env ?? {},
    cwd: root,
    kitDir: over.kitDir ?? root,
    kubeAdmin: kube,
    kube: orchestrator.kube,
    fetch: orchestrator.fetch,
    typecheck: over.typecheck ?? TYPECHECK_OK,
    build: fakeBuild(built, {
      files: over.bundleFiles,
      imageUser: over.imageUser,
      imageEnv: over.imageEnv,
      hostImages: over.hostImages,
      nodeImages: over.nodeImages,
      sweepFails: over.sweepFails,
      buildable: over.buildable,
    }),
    confirm: async (q) => {
      confirms.push(q);
      return over.confirm ?? true;
    },
    choose: async (_q, options) => {
      choices.push(options);
      return typeof over.choose === "function" ? over.choose(options) : over.choose;
    },
  };
  return { io, kube, orchestrator, built, err, confirms, choices };
}

/** The Orchestrator Deployment this converge applied. */
function deploymentOf(w: World): Record<string, any> {
  const list = w.kube.applied.find(isInstanceList)!;
  const items = (JSON.parse(list) as { items: Array<Record<string, any>> }).items;
  return items.find((i) => i.kind === "Deployment" && i.metadata.name === "jr2-orchestrator")!;
}

/** The `jr2-images` map this converge applied — the ConfigMap the Orchestrator reads per provision
 * and, byte-identical, the annotation the next converge diffs (ADR-0038). */
function imagesOf(w: World): Record<string, any> {
  const list = w.kube.applied.find(isInstanceList)!;
  const items = (JSON.parse(list) as { items: Array<Record<string, any>> }).items;
  const cm = items.find((i) => i.kind === "ConfigMap" && i.metadata.name === "jr2-images")!;
  return JSON.parse(cm.data["images.json"]);
}

test("the typecheck gate: a folder that does not compile converges nothing (ADR-0050)", async () => {
  // The FIRST layer, and a refusal rather than a warning: since ADR-0049 a Machine's Agent slots and
  // its composed Machines are typed, so a wrong name is a compile error here instead of an
  // invoke-time failure mid-run — but only if nothing is spent before the compiler answers. Repo
  // Slots are typed here too (ADR-0051), so a `customize()` of one the Machine never declared stops
  // here; what the gate itself claims is only that `jr2 up` runs the compiler and refuses on its answer.
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const errors = "workflows/task.ts(9,5): error TS2353: Object literal may only specify known properties";
  const bad = mkWorld(root, { typecheck: async () => ({ ok: false, output: errors }) });

  assert.equal(await up(["--yes"], bad.io), 1);
  assert.match(bad.err.join("\n"), /does not typecheck/);
  assert.match(bad.err.join("\n"), /TS2353/, "the compiler's own report is what the user reads");
  assert.deepEqual(bad.kube.applied, [], "not even the namespace — the gate precedes ownership");
  assert.deepEqual(bad.built, [], "no bundle, no image build");
  assert.deepEqual(bad.confirms, [], "and no first-contact ask for a folder that cannot deploy");

  const ok = mkWorld(root);
  assert.equal(await up(["--yes"], ok.io), 0);
  assert.match(ok.err.join("\n"), /typecheck: tsc --noEmit/, "the layer narrates itself either way");
});

test("up refuses a Workspace whose User Container or Docker daemon has no split on a server that drops pod-level resources, naming each and both fixes (ADR-0060)", async () => {
  // A container with no split of the Size has no limit of its own, and the Sandbox pod states the whole Size as
  // pod-level resources (KEP-2837). A server whose PodLevelResources gate is off drops them at admission and says
  // nothing: a server-side dry-run of a pod that states them is the one read that shows it.
  const root = await withSized(
    await mkInstance(`export default { name: "myinst" };\n`),
    `{ limits: { memory: "2Gi", cpu: "1" } }`,
    `"ghcr.io/acme/sshd:1"`,
  );
  const off = mkWorld(root);
  off.kube.podResourcesDropped = true;
  assert.equal(await up(["--yes"], off.io), 1);
  const said = off.err.join("\n");
  assert.ok(
    said.includes(
      "refusing: kind-test (Kubernetes v1.35.0) drops pod-level resources (the PodLevelResources feature gate is " +
        "off), and these containers have no split of the Size, so only pod-level resources hold their Workspace's " +
        'budget (ADR-0060): workflow "sized": the User Container. State a split for each (its ' +
        "resources.limits.memory and resources.limits.cpu), or use a server that has the gate (on the API server " +
        "and the kubelets; on by default from Kubernetes 1.34). The namespace was created; nothing else was applied.",
    ),
    said,
  );
  assert.deepEqual(off.built, ["bundle"], "the Assembly was staged (ADR-0069); nothing was built");
  const probe = JSON.parse(off.kube.dryRuns[0]!);
  assert.equal(probe.kind, "Pod");
  assert.ok(probe.spec.resources?.limits?.memory, "the probe states pod-level limits");

  // A split of memory alone still shares the budget in cpu, as the operator composes it.
  const half = mkWorld(
    await withSized(
      await mkInstance(`export default { name: "myinst" };\n`),
      `{ limits: { memory: "2Gi", cpu: "1" } }`,
      `{ image: "ghcr.io/acme/sshd:1", resources: { limits: { memory: "256Mi" } } }`,
      "child",
    ),
  );
  half.kube.podResourcesDropped = true;
  assert.equal(await up(["--yes"], half.io), 1);
  assert.match(
    half.err.join("\n"),
    /\(ADR-0060\): workflow "sized" \(on the Machine composed as "review"\): the User Container\. State a split/,
  );

  // Docker access with no split: refused, and only the namespace was applied, although the admission policies of
  // Docker access are cluster-wide.
  const docker = mkWorld(await withDocker(await mkInstance(`export default { name: "myinst" };\n`)));
  docker.kube.podResourcesDropped = true;
  assert.equal(await up(["--yes"], docker.io), 1);
  assert.match(docker.err.join("\n"), /\(ADR-0060\): workflow "dockered": the Docker daemon\. State a split/);
  assert.deepEqual(
    docker.kube.applied.map((m) => (JSON.parse(m) as { kind: string }).kind),
    ["Namespace"],
    "the namespace alone",
  );

  const on = mkWorld(root);
  assert.equal(await up(["--yes"], on.io), 0);
  assert.equal(
    on.kube.dryRuns.filter((m) => m.includes("jr2-pod-resources-probe")).length,
    1,
    "one dry-run per converge",
  );
});

test("an Instance whose Sandboxes state no pod-level resources converges on a server that drops them, with no dry-run (ADR-0060)", async () => {
  const fixtures: Array<[string, string]> = [
    ["no Workspace", await mkInstance(`export default { name: "myinst" };\n`)],
    ["a Sandbox of one container", await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`))],
    [
      "a split User Container",
      await withSized(
        await mkInstance(`export default { name: "myinst" };\n`),
        `{ limits: { memory: "2Gi", cpu: "1" } }`,
        `{ image: "ghcr.io/acme/sshd:1", resources: { limits: { memory: "256Mi", cpu: "250m" } } }`,
      ),
    ],
    [
      "a split Docker daemon",
      await withDocker(
        await mkInstance(`export default { name: "myinst" };\n`),
        '{ enabled: true, resources: { limits: { memory: "1Gi", cpu: "500m" } } }',
      ),
    ],
  ];
  for (const [what, root] of fixtures) {
    const w = mkWorld(root);
    w.kube.podResourcesDropped = true;
    assert.equal(await up(["--yes"], w.io), 0, `${what}: ${w.err.join("\n")}`);
    assert.doesNotMatch(w.err.join("\n"), /pod-level resources/, what);
    assert.deepEqual(
      w.kube.dryRuns.filter((m) => m.includes("jr2-pod-resources-probe")),
      [],
      `${what}: no dry-run`,
    );
  }
});

test("a pod-level resources probe that cannot answer is said, and the converge goes on (ADR-0060)", async () => {
  const root = await withSized(
    await mkInstance(`export default { name: "myinst" };\n`),
    `{ limits: { memory: "2Gi", cpu: "1" } }`,
    `"ghcr.io/acme/sshd:1"`,
  );
  const w = mkWorld(root);
  w.kube.dryRunFails = true;
  assert.equal(await up(["--yes"], w.io), 0);
  assert.match(w.err.join("\n"), /could not confirm pod-level resources.*forbidden/);
});

test("up refuses a cluster whose API server does not answer the version read, naming the context", async () => {
  // The floor read is `jr2 up`'s first contact, so a dead context or a down VPN fails HERE — as a
  // refusal that names the context and kubectl's reason (ADR-0046), not kubectl's raw exec error.
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const dead = mkWorld(root);
  dead.kube.versionFails = true;

  assert.equal(await up(["--yes"], dead.io), 1);
  const said = dead.err.join("\n");
  assert.match(said, /refusing: cannot reach the API server of kind-test \(no answer after 10s\)/);
  assert.match(said, /Nothing was applied/);
  assert.deepEqual(dead.kube.applied, []);
  assert.deepEqual(dead.built, ["bundle"], "staged before any cluster spend, and nothing built");
});

test("up refuses a cluster below the Kubernetes floor, naming what it found (ADR-0037)", async () => {
  // 1.30, where ValidatingAdmissionPolicy is stable (ADR-0085). The refusal comes before first
  // contact: nothing to confirm, nothing applied, nothing built.
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const old = mkWorld(root);
  old.kube.version = "v1.29.2";

  assert.equal(await up([], old.io), 1);
  const said = old.err.join("\n");
  assert.match(said, /refusing: .*v1\.29\.2/, "the version the server reported");
  assert.match(said, /1\.30/, "and the floor");
  assert.match(said, /kind-test/, "on which context — the one fact the user can change");
  assert.deepEqual(old.kube.applied, [], "not even the namespace");
  assert.deepEqual(old.built, ["bundle"], "staged before any cluster spend, and nothing built");
  assert.deepEqual(old.confirms, [], "no first-contact ask for a cluster that cannot host it");

  const current = mkWorld(root);
  assert.equal(await up(["--yes"], current.io), 0);
  assert.equal(current.kube.versionReads, 1, "one read per converge");
  assert.match(current.err.join("\n"), /kubernetes: v1\.35\.0/, "the layer narrates itself either way");
});

test("on Kubernetes 1.30 to 1.32 jr2 up refuses, before anything is applied, an Instance that needs the cluster's Service range, and names the floor of ServiceCIDR (ADR-0084, ADR-0037)", async () => {
  // A Workspace: its Custodian's dial guard and the Repo cache's policy need the Service range, which only a
  // ServiceCIDR object (Kubernetes 1.33) states.
  const ws = mkWorld(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)));
  ws.kube.version = "v1.32.5";
  assert.equal(await up(["--yes"], ws.io), 1);
  const said = ws.err.join("\n");
  assert.match(
    said,
    /refusing: kind-test runs Kubernetes v1\.32\.5; a Workspace or the Instance Custodian needs Kubernetes 1\.33 or newer, where the ServiceCIDR object states the cluster's Service range/,
  );
  assert.doesNotMatch(said, /doesn't have a resource type/);
  assert.deepEqual(ws.kube.applied, [], "not even the namespace");
  assert.deepEqual(ws.confirms, []);
  // The Instance Custodian of an Effect, known only after the Secrets are read: refused at the read of the ranges,
  // with the same words, never with kubectl's raw error.
  const effect = mkWorld(
    await withHttpEffect(
      await mkInstance(`export default { name: "myinst", secrets: [{ name: "jira", value: "jira-value-0123" }] };\n`),
    ),
  );
  effect.kube.version = "v1.31.0";
  assert.equal(await up(["--yes"], effect.io), 1);
  assert.match(
    effect.err.join("\n"),
    /refusing: kind-test runs Kubernetes v1\.31\.0; a Workspace or the Instance Custodian needs Kubernetes 1\.33/,
  );
  assert.ok(!effect.kube.applied.some(isInstanceList), "no Instance object");
  // An Instance with neither converges on 1.30.
  const plain = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  plain.kube.version = "v1.30.0";
  assert.equal(await up(["--yes"], plain.io), 0, plain.err.join(""));
});

test("up refuses a namespace labeled for another instance", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const w = mkWorld(root);
  w.kube.set("", "namespace", "myinst", { metadata: { name: "myinst", labels: { "jr2.dev/instance": "other" } } });

  assert.equal(await up([], w.io), 1);
  assert.match(w.err.join("\n"), /another instance.*other/s);
  assert.deepEqual(w.kube.applied, [], "nothing may be applied to someone else's namespace");
});

test("first contact asks; declining bails before anything is applied; --yes skips the ask", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`);

  const declined = mkWorld(root, { confirm: false });
  assert.equal(await up([], declined.io), 1);
  assert.equal(declined.confirms.length, 1);
  assert.match(declined.confirms[0]!, /myinst/);
  assert.match(declined.confirms[0]!, /kind-test/, "the ask names the context it would touch");
  assert.deepEqual(declined.kube.applied, []);

  const yes = mkWorld(root, { confirm: false }); // confirm would say no — but --yes must never ask
  assert.equal(await up(["--yes"], yes.io), 0);
  assert.equal(yes.confirms.length, 0);
  assert.ok(yes.kube.applied.length > 0, "converged without prompting");
});

test("operator: never downgraded — a newer deployed operator is left, with a warning", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const w = mkWorld(root);
  w.kube.set("jr2-system", "deployment", "jr2-controller-manager", {
    metadata: { name: "jr2-controller-manager", labels: { "jr2.dev/version": "99.0.0" } },
  });

  assert.equal(await up(["--yes"], w.io), 0);
  assert.match(w.err.join("\n"), /never downgraded/);
  assert.ok(
    !w.kube.applied.some((m) => m.includes("name: jr2-controller-manager")),
    "the operator manifest must not be applied over a newer one",
  );
});

test("operator: the applied version is waited for and verified, like every other layer", async () => {
  // `up` narrated "applying vX" and moved on without ever waiting or looking — the same unverified
  // claim the instance layer made, one layer up.
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);
  assert.ok(
    w.kube.rollouts.includes("jr2-system/jr2-controller-manager"),
    `the operator rollout is waited for (got: ${w.kube.rollouts.join(", ")})`,
  );
  const operatorApply = w.kube.applied.find((m) => m.includes("name: jr2-controller-manager"))!;
  assert.match(operatorApply, new RegExp(`image: ghcr.io/snapwich/jr2-operator:`));
  assert.ok(!operatorApply.includes("controller:latest"), "the placeholder image ref was substituted");

  const drifted = mkWorld(root);
  drifted.kube.podImages = { "control-plane=controller-manager": "jr2-operator:ancient" };
  await assert.rejects(
    () => up(["--yes"], drifted.io),
    /operator.*jr2-operator:ancient.*expected ghcr\.io\/snapwich\/jr2-operator:/s,
  );
});

test("a rollout that times out carries the pods' evidence, not just kubectl's verdict", async () => {
  // The failure that produced ADR-0045 surfaced as `timed out waiting for the condition` and
  // nothing else; the cause was found by hand with `kubectl get pods` + `kubectl logs`. Every
  // rollout wait now does that reading itself (ADR-0046).
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const w = mkWorld(root);
  w.kube.rolloutFails.add("myinst/jr2-orchestrator");
  w.kube.set("", "node", "kind-worker", { status: { nodeInfo: { architecture: "arm64" } } });
  w.kube.failedPods["app=jr2-orchestrator"] = [
    {
      metadata: { name: "jr2-orchestrator-77d-abc" },
      spec: { nodeName: "kind-worker", containers: [{ name: "orchestrator", image: "jr2-orchestrator:abc-amd64" }] },
      status: {
        phase: "Pending",
        containerStatuses: [
          {
            name: "orchestrator",
            ready: false,
            state: { waiting: { reason: "CrashLoopBackOff", message: "back-off 40s restarting failed container" } },
            lastState: { terminated: { reason: "StartError", exitCode: 128, message: "exec format error" } },
          },
        ],
      },
    },
  ];

  await assert.rejects(
    () => up(["--yes"], w.io),
    (err: Error) => {
      assert.match(err.message, /jr2-orchestrator: rollout did not complete in namespace myinst/);
      assert.match(err.message, /exec format error/, "the pod's own words are carried");
      assert.match(err.message, /diagnosis: .* built for another platform/);
      assert.match(err.message, /kind-worker runs arm64/);
      assert.match(err.message, /timed out waiting for the condition/, "kubectl's verdict is kept, not replaced");
      return true;
    },
  );
});

test("operator: manage:false skips the layer — and the image build with it", async () => {
  const kit = await mkKit();
  const skipRoot = await mkInstance(`export default { name: "a", operator: { manage: false } };\n`, "a");
  const w1 = mkWorld(skipRoot, { kitDir: kit });
  assert.equal(await up(["--yes"], w1.io), 0);
  assert.ok(!w1.kube.applied.some((m) => m.includes("controller-manager")));
  assert.ok(
    !w1.built.some((b) => b.startsWith("build jr2-operator:")),
    `an image this converge does not deploy is not built (got: ${w1.built.join(", ")})`,
  );
  // …and it is not recorded either: a ref in the record with nothing built would make the NEXT
  // converge (with manage back on) skip a build the cluster needs.
  assert.equal(imagesOf(w1).operator, undefined);
});

test("jr2 up applies the policy that bounds the operator's writes before the operator; with operator.manage: false it reads the policy and its binding, and refuses while one does not hold (ADR-0001)", async () => {
  const w = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  w.kube.operatorBoundary = [];
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  const boundary = w.kube.applied.findIndex((m) => m.includes('"name":"jr2-operator-boundary"'));
  const operator = w.kube.applied.findIndex((m) => m.includes("name: jr2-controller-manager"));
  assert.ok(boundary >= 0 && operator > boundary, "the policy, then the operator");
  const { items } = JSON.parse(w.kube.applied[boundary]!) as { items: Array<Record<string, any>> };
  assert.deepEqual(
    items.map((o) => `${o.kind}/${o.metadata.name}`),
    ["ValidatingAdmissionPolicy/jr2-operator-boundary", "ValidatingAdmissionPolicyBinding/jr2-operator-boundary"],
  );
  assert.match(w.err.join(""), /operator: applying the admission policy jr2-operator-boundary with its binding/);
  // A policy that the cluster refuses stops the converge before the operator.
  const refused = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  refused.kube.refuseApply = (m) => m.includes('"name":"jr2-operator-boundary"') && "forbidden: no";
  await assert.rejects(
    up(["--yes"], refused.io),
    /operator: jr2 cannot apply its admission policy jr2-operator-boundary/,
  );
  assert.ok(!refused.kube.applied.some((m) => m.includes("name: jr2-controller-manager")));

  // The controller loop is the admin's: jr2 up writes no policy, and converges with the one that `jr2 cluster init`
  // applied.
  const manual = `export default { name: "myinst", operator: { manage: false } };\n`;
  const skip = mkWorld(await mkInstance(manual));
  assert.equal(await up(["--yes"], skip.io), 0, skip.err.join(""));
  assert.ok(!skip.kube.applied.some((m) => m.includes('"name":"jr2-operator-boundary"')));
  // With no policy, or no binding, or a policy that holds another ServiceAccount, or a binding that only warns: a
  // refusal that says what to run, before any object of the Instance is applied.
  const policy = () => structuredClone(operatorBoundaryObjects().items[0]) as Record<string, any>;
  const binding = () => structuredClone(operatorBoundaryObjects().items[1]) as Record<string, any>;
  const otherAccount = policy();
  otherAccount.spec.matchConditions[0].expression = "request.userInfo.username == 'system:serviceaccount:ops:op'";
  const warnOnly = binding();
  warnOnly.spec.validationActions = ["Warn"];
  const gaps: Array<[Array<Record<string, any>>, string]> = [
    [[], `the ValidatingAdmissionPolicy ${OPERATOR_BOUNDARY} is absent`],
    [[policy()], `the ValidatingAdmissionPolicyBinding ${OPERATOR_BOUNDARY} is absent`],
    [
      [otherAccount, binding()],
      `the ValidatingAdmissionPolicy ${OPERATOR_BOUNDARY} (of jr2 v${KIT_VERSION}) is not the one that ` +
        `jr2 v${KIT_VERSION} applies: its spec.matchConditions is different`,
    ],
    [
      [policy(), warnOnly],
      `the ValidatingAdmissionPolicyBinding ${OPERATOR_BOUNDARY} (of jr2 v${KIT_VERSION}) is not the one that ` +
        `jr2 v${KIT_VERSION} applies: its spec.validationActions is different`,
    ],
  ];
  for (const [have, gap] of gaps) {
    const none = mkWorld(await mkInstance(manual));
    none.kube.operatorBoundary = have;
    assert.equal(await up(["--yes"], none.io), 1, gap);
    const said = none.err.join("");
    assert.ok(
      said.includes(
        `refusing: ${gap}. With operator.manage: false, the cluster's admin runs the operator, and jr2 up does not ` +
          "converge while that policy and its binding do not hold the writes of the operator's ServiceAccount " +
          `jr2-controller-manager of jr2-system to the namespaces of the jr2 Instances as jr2 v${KIT_VERSION} ` +
          `applies them (ADR-0001). The cluster's admin runs \`jr2 cluster init\` of jr2 v${KIT_VERSION} on this ` +
          "context: it applies both. Then run jr2 up again.",
      ),
      said,
    );
    // The packaged manifest's Deployment makes no pod with no PriorityClass jr2-control (D-6): the refusal names it.
    assert.match(said, /runs under the PriorityClass jr2-control, and makes no pod while it does not exist/);
    assert.match(said, /Nothing was applied\.\n/);
    assert.equal(said.split("\n").filter((l) => l.startsWith("refusing:")).length, 1, "the refusal is one line");
    assert.ok(
      !none.kube.applied.some((m) => m.includes('"name":"jr2-operator-boundary"')),
      "jr2 up writes no policy here",
    );
    assert.ok(!none.kube.applied.some(isInstanceList), "no object of the Instance");
  }
  // A read that the cluster refuses names the right that the user of the context needs.
  const unread = mkWorld(await mkInstance(manual));
  unread.kube.policyListFails =
    'validatingadmissionpolicies.admissionregistration.k8s.io is forbidden: User "dev" cannot list resource';
  assert.equal(await up(["--yes"], unread.io), 1);
  assert.match(
    unread.err.join(""),
    /refusing: jr2 cannot read the validatingadmissionpolicy jr2-operator-boundary \(validatingadmissionpolicies\.admissionregistration\.k8s\.io is forbidden: .*\)\. .* gives the user of this context `list` on validatingadmissionpolicies and validatingadmissionpolicybindings \(cluster-wide\)\. Nothing was applied\./,
  );
  assert.deepEqual(unread.kube.applied, [], "a refused read writes nothing");
});

test("with operator.manage: false, jr2 up reads the operator's boundary before its first write: a converge that it refuses applies, labels, creates, replaces and deletes nothing, also with a Workspace on proven nodes, and asks no question (ADR-0001, ADR-0019)", async () => {
  const manual = `export default { name: "myinst", operator: { manage: false } };\n`;
  const stale = structuredClone(operatorBoundaryObjects().items) as Array<Record<string, any>>;
  // A policy of an older Kit, whose rules do not match a kind that this Kit's operator writes.
  stale[0]!.metadata.labels["jr2.dev/version"] = "0.0.1";
  stale[0]!.spec.matchConstraints.resourceRules = stale[0]!.spec.matchConstraints.resourceRules.filter(
    (r: { apiGroups: string[] }) => !r.apiGroups.includes("networking.k8s.io"),
  );
  for (const [root, have] of [
    [await mkInstance(manual), []],
    [await withWorkspace(await mkInstance(manual)), []],
    [await withWorkspace(await mkInstance(manual)), stale],
  ] as const) {
    // No --yes: a first contact that reached the question would ask it, and the fake answers no.
    const w = mkWorld(root, { confirm: false });
    adminCapabilityKey(w);
    recordedNodes(w);
    await proveNode(w);
    w.kube.operatorBoundary = [...have];
    assert.equal(await up([], w.io), 1, w.err.join(""));
    const said = w.err.join("");
    assert.match(said, /refusing: the ValidatingAdmissionPolicy jr2-operator-boundary /);
    assert.doesNotMatch(said, /first contact|aborted/, "the refusal comes before the question");
    assert.deepEqual(w.kube.applied, [], "no apply: no namespace, no Fence, no Trial");
    assert.deepEqual(w.kube.labeled, []);
    assert.deepEqual(w.kube.created, []);
    assert.deepEqual(w.kube.replaced, []);
    assert.deepEqual(w.kube.deleted, []);
    // The Assembly is staged on this host before any read of the cluster (its `bundle`); no image is built.
    assert.deepEqual(w.built, ["bundle"], "no image is built");
  }
});

// --- kit images (ADR-0038): built from source in a checkout, published when installed -----------

test("a kit checkout builds each Kit image that a pod of the Instance runs; installed from npm builds none (ADR-0038, ADR-0084)", async () => {
  const kit = await mkKit();
  // An Instance with no Custodian runs two Kit images: the Orchestrator and the operator.
  const bare = await mkInstance(`export default { name: "myinst" };\n`);
  // An Instance with a Workspace runs eight: also the three containers of a Custodian (harness, proxy, effector),
  // the guest agent, the stock Sandbox Image and the Repo cache. The Docker daemon is the ninth (its own test).
  const ws = await withWorkspace(await mkInstance(`export default { name: "ws" };\n`, "ws"));
  const cases: Array<[string, string[]]> = [
    [bare, ["jr2-operator", "jr2-orchestrator"]],
    [
      ws,
      [
        "jr2-operator",
        "jr2-orchestrator",
        "jr2-harness",
        "jr2-proxy",
        "jr2-effector",
        "jr2-guest",
        "jr2-sandbox",
        "jr2-repo-cache",
      ],
    ],
  ];
  for (const [root, repos] of cases) {
    const checkout = mkWorld(root, { kitDir: kit });
    assert.equal(await up(["--yes"], checkout.io), 0);
    assert.match(checkout.err.join("\n"), /kit checkout/, "the mode is narrated once, not inferred");
    const builtRepos = checkout.built
      .filter((b) => b.startsWith("build jr2-"))
      .map((b) => b.slice("build ".length).split(":")[0]!);
    assert.deepEqual(new Set(builtRepos), new Set(repos), `the Kit images built (got: ${checkout.built.join(", ")})`);
    for (const repo of repos) {
      const ref = checkout.built.find((b) => b.startsWith(`build ${repo}:`))!.slice("build ".length);
      assert.match(
        ref,
        new RegExp(`^${repo}:[0-9a-f]{12}-amd64$`),
        "…at a content address of (inputs × platform), never a moving tag",
      );
      // The SAME transport branch every image uses — one story, no per-layer drift.
      assert.ok(checkout.built.includes(`kind-load ${ref} → test`), `${repo} is delivered by kind load`);
    }
    assert.ok(
      checkout.built.some((b) => b.startsWith(`build-with -f ${kit}/`)),
      "…from its committed Dockerfile",
    );
  }

  const installed = mkWorld(bare);
  assert.equal(await up(["--yes"], installed.io), 0);
  assert.match(installed.err.join("\n"), /installed kit/);
  assert.ok(
    !installed.built.some((b) => /^build /.test(b)),
    `installed from npm, kit images are pulled, never built (got: ${installed.built.join(", ")})`,
  );
  // The published <kitversion> refs are what the map names — at the canonical home, because a bare tag is
  // `docker.io/library/` and nothing is there (ADR-0044).
  assert.equal(imagesOf(installed).harness, `ghcr.io/snapwich/jr2-harness:${KIT_VERSION}`);
  assert.equal(imagesOf(installed).orchestrator, `ghcr.io/snapwich/jr2-orchestrator:${KIT_VERSION}`);
  assert.match(installed.err.join("\n"), /the published v\S+ Kit images orchestrator, operator, pulled from ghcr\.io/);
  assert.equal(imagesOf(installed).proxy, `ghcr.io/snapwich/jr2-proxy:${KIT_VERSION}`);
});

test("installed, kitRegistry re-homes every deployed Kit ref; absent, they come from the home (ADR-0044)", async () => {
  // The self-hosted / air-gapped cluster: the mirror was seeded deliberately (`jr2 kit push`), and
  // the converge's only job is to NAME it — nothing is pushed or built here, since installed mode
  // has no Kit sources at all.
  const mirrored = await mkInstance(`export default { name: "m", kitRegistry: "zot.example.test" };\n`, "m");
  const w = mkWorld(mirrored);
  assert.equal(await up(["--yes"], w.io), 0);
  const images = imagesOf(w);
  assert.equal(images.harness, `zot.example.test/jr2-harness:${KIT_VERSION}`);
  assert.equal(images.proxy, `zot.example.test/jr2-proxy:${KIT_VERSION}`);
  assert.equal(images.operator, `zot.example.test/jr2-operator:${KIT_VERSION}`);
  assert.equal(
    images.orchestrator,
    `zot.example.test/jr2-orchestrator:${KIT_VERSION}`,
    "the Orchestrator too (ADR-0069)",
  );
  assert.equal(
    deploymentOf(w).spec.template.spec.containers[0].image,
    images.orchestrator,
    "and the Deployment runs it",
  );
  assert.match(w.err.join("\n"), /zot\.example\.test/, "the mirror is narrated, never silently used");
  assert.ok(
    !w.built.some((b) => /^(build|push) (zot|ghcr)/.test(b)),
    `a published Kit image is pulled, never built or mirrored by a converge (got: ${w.built.join(", ")})`,
  );
  // `registry` answers a different question — where THIS converge's builds go (ADR-0044) — so it
  // must not re-home the published Kit images. With no `workspace()` there is no build at all.
  const both = await mkInstance(
    `export default { name: "b", registry: "reg.example.com/jr2", kitRegistry: "zot.example.test" };\n`,
    "b",
  );
  const w2 = mkWorld(both);
  assert.equal(await up(["--yes"], w2.io), 0);
  assert.equal(imagesOf(w2).harness, `zot.example.test/jr2-harness:${KIT_VERSION}`);
  assert.equal(imagesOf(w2).orchestrator, `zot.example.test/jr2-orchestrator:${KIT_VERSION}`);
  assert.deepEqual(w2.built, ["bundle"], "nothing is pushed: an installed Instance builds no image (ADR-0069)");

  const home = mkWorld(await mkInstance(`export default { name: "h" };\n`, "h"));
  assert.equal(await up(["--yes"], home.io), 0);
  assert.equal(imagesOf(home).harness, `ghcr.io/snapwich/jr2-harness:${KIT_VERSION}`);
});

test("a registry pushes every layer; a non-kind context without one fails BEFORE any build", async () => {
  const kit = await mkKit();
  // With a Workspace, so that each Kit image of a Custodian and a Sandbox is built too (ADR-0038).
  const pushRoot = await withWorkspace(
    await mkInstance(`export default { name: "r", registry: "reg.example.com/jr2" };\n`, "r"),
  );
  const w = mkWorld(pushRoot, { kitDir: kit });
  assert.equal(await up(["--yes"], w.io), 0);
  for (const repo of [
    "jr2-harness",
    "jr2-operator",
    "jr2-orchestrator",
    "jr2-proxy",
    "jr2-effector",
    "jr2-guest",
    "jr2-sandbox",
    "jr2-repo-cache",
  ]) {
    assert.ok(
      w.built.some((b) => b.startsWith(`push reg.example.com/jr2/${repo}:`)),
      `${repo} is pushed (got: ${w.built.join(", ")})`,
    );
  }
  assert.ok(!w.built.some((b) => b.includes("kind-load")));

  const bareRoot = await mkInstance(`export default { name: "s" };\n`, "s");
  const w2 = mkWorld(bareRoot, { kitDir: kit });
  w2.kube.ctx = "gke-prod";
  await assert.rejects(() => up(["--yes"], w2.io), /not a kind cluster and no `registry`/);
  assert.deepEqual(w2.built, ["bundle"], "a converge that can deliver nothing spends no docker discovering it");
});

test("the Repo cache: its objects are applied for a Sandbox's Instance, and each bound Repo is stated with probe; one that does not reach is said (ADR-0051)", async () => {
  const root = await withWorkspace(
    await mkInstance(
      `export default { name: "myinst", secrets: [{ name: "E_TOKEN", value: "e-token-value-0123456789" }], ` +
        `git: { credentials: [{ match: "e.test/", token: "E_TOKEN", sshKey: { secretRef: { name: "jr2-git-ssh" } } }] } };\n`,
    ),
  );
  const w = mkWorld(root);
  w.kube.execAnswer = () => ({
    code: 1,
    stdout: JSON.stringify({ url: "https://e.test/a.git", ok: false, error: "ls-remote: no such repo" }),
    stderr: "",
  });
  assert.equal(await up(["--yes"], w.io), 0);
  const objects = appliedObjects(w);
  assert.ok(objects.get("StatefulSet/jr2-repo-cache"), "the cache's StatefulSet");
  assert.ok(objects.get("NetworkPolicy/jr2-repo-cache") && objects.get("Service/jr2-repo-cache"));
  const config = JSON.parse((objects.get("ConfigMap/jr2-repo-cache")!.data as Record<string, string>)["config.json"]!);
  // The cluster's pod and Service ranges of the fake cluster: the cache's dial guard refuses them (ADR-0059). The
  // public half of the capability key that `jr2 up` made, and the Instance's namespace (ADR-0051).
  const keySecret = w.kube.objects.get("jr2-system/secret/jr2-capability-key") as unknown as {
    data: Record<string, string>;
  };
  assert.ok(w.kube.created.includes("jr2-system/secret/jr2-capability-key"), "the key is created, never applied");
  assert.deepEqual(config, {
    credentials: [{ match: "e.test/", tokenFolder: gitTokenSecretName("e.test/"), sshFolder: "jr2-git-ssh" }],
    clusterCidrs: ["10.96.0.0/16", "10.244.0.0/24"],
    capabilityKey: Buffer.from(keySecret.data.public!, "base64").toString(),
    namespace: "myinst",
  });
  assert.ok(!JSON.stringify(config).includes("PRIVATE KEY"), "the cache gets the public half alone");
  assert.ok(!JSON.stringify(config).includes("e-token-value"), "names only");
  assert.deepEqual(cacheVolumes(w), [
    [gitTokenSecretName("e.test/"), [{ key: "password", path: "password" }]],
    ["jr2-git-ssh", ["identity", "known_hosts"].map((key) => ({ key, path: key }))],
  ]);
  assert.deepEqual(w.kube.execs, [
    {
      namespace: "myinst",
      pod: "jr2-repo-cache-0",
      container: "cache",
      argv: ["/manager", "instance-cache", "probe", "--", "https://e.test/a.git"],
      timeoutSeconds: 300,
    },
  ]);
  assert.match(
    w.err.join("\n"),
    /warning: repo cache: https:\/\/e\.test\/a\.git does not reach: ls-remote: no such repo/,
  );
  // No bound Repo reaches: one line says that every clone fails, and why it can be the remote's address (ADR-0084).
  assert.match(w.err.join("\n"), /warning: repo cache: no bound Repo reaches the Repo cache \(1 of 1 do not\)/);
});

test("the Deployment's image annotation makes a second converge spend zero docker; --force overrides it", async () => {
  const kit = await mkKit();
  const root = await withImage(
    await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)),
    "default",
  );

  const first = mkWorld(root, { kitDir: kit });
  assert.equal(await up(["--yes"], first.io), 0);
  const images = imagesOf(first);

  // The cluster now records what was converged — on the Deployment's OWN metadata, so re-resolving
  // a ref never rolls the Orchestrator and never restores a live run's snapshot (ADR-0038/0007).
  const list = first.kube.applied.find(isInstanceList)!;
  const deployment = (JSON.parse(list) as { items: Array<Record<string, any>> }).items.find(
    (i) => i.kind === "Deployment" && i.metadata.name === "jr2-orchestrator",
  )!;
  assert.equal(deployment.metadata.annotations["jr2.dev/images"], JSON.stringify(images, null, 2));
  assert.deepEqual(
    Object.keys(deployment.spec.template.metadata.annotations),
    ["jr2.dev/secret-digest"],
    "never on the pod template — that would roll every run; only the Instance Secret's digest is there",
  );
  assert.ok(
    !JSON.stringify(deployment.spec.template.spec.containers[0].env).includes("IMAGE"),
    "and never as env: no JR2_*_IMAGE anywhere",
  );

  const again = mkWorld(root, { kitDir: kit });
  // The same Orchestrator, already serving the Assembly the first converge published (ADR-0069).
  again.orchestrator.current = first.orchestrator.current;
  again.kube.set("", "namespace", "myinst", { metadata: { name: "myinst", labels: { "jr2.dev/instance": "myinst" } } });
  again.kube.set("myinst", "deployment", "jr2-orchestrator", {
    metadata: {
      name: "jr2-orchestrator",
      annotations: { "jr2.dev/images": JSON.stringify(images, null, 2) },
    },
  });
  assert.equal(await up([], again.io), 0);
  assert.deepEqual(again.built, ["bundle"], "staged to hash, and nothing else was spent");
  assert.deepEqual(again.orchestrator.puts, [], "…and nothing was published: the Assembly is current");
  assert.deepEqual(imagesOf(again), images, "…and the map re-converges to the same refs");

  const forced = mkWorld(root, { kitDir: kit });
  forced.kube.set("", "namespace", "myinst", {
    metadata: { name: "myinst", labels: { "jr2.dev/instance": "myinst" } },
  });
  forced.kube.set("myinst", "deployment", "jr2-orchestrator", {
    metadata: {
      name: "jr2-orchestrator",
      annotations: { "jr2.dev/images": JSON.stringify(images, null, 2) },
    },
  });
  assert.equal(await up(["--force"], forced.io), 0);
  for (const ref of [images.harness, images.operator, images.orchestrator, images.sandbox.default]) {
    assert.ok(forced.built.includes(`build ${ref}`), `--force rebuilds ${ref} (got: ${forced.built.join(", ")})`);
  }

  // A record that names the ref but NOT the seat it was proved in — what a kit predating ADR-0037's
  // uid-1000 fallback wrote — is incomplete, not fresh. Skipping on it would converge a map with no
  // `sandboxUser` entry, and a userless image would then be admitted as root and refused by the
  // Harness container's runAsNonRoot. So the image is re-proved and the fact re-read.
  const { sandboxUser: _dropped, ...partial } = images;
  const stale = mkWorld(root, { kitDir: kit });
  stale.kube.set("", "namespace", "myinst", { metadata: { name: "myinst", labels: { "jr2.dev/instance": "myinst" } } });
  stale.kube.set("myinst", "deployment", "jr2-orchestrator", {
    metadata: {
      name: "jr2-orchestrator",
      annotations: { "jr2.dev/images": JSON.stringify(partial, null, 2) },
    },
  });
  assert.equal(await up([], stale.io), 0);
  assert.ok(stale.built.includes(`inspect-user ${images.sandbox.default}`), "the seat is read again");
  assert.deepEqual(imagesOf(stale).sandboxUser, { default: "" }, "…and the record converges complete");
});

test("a silent record consults the host daemon: host-built refs skip their builds, never their delivery (ADR-0041)", async () => {
  const kit = await mkKit();
  const root = await withImage(
    await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)),
    "default",
  );
  const first = mkWorld(root, { kitDir: kit });
  assert.equal(await up(["--yes"], first.io), 0);
  const images = imagesOf(first);
  // Each Kit ref the converge built (the record's `kit`, ADR-0038), and the Sandbox Image.
  const refs = [...Object.values(images.kit as Record<string, string>), images.sandbox.default] as string[];

  // A fresh namespace: no Deployment, no annotation — the record is silent. But the host daemon
  // still holds every ref this converge resolves, labeled, at the exact content-addressed tags:
  // the tag IS the content, so present implies current (ADR-0038's seal made that true).
  const held = refs.map((t, i) => image({ id: `sha256:held${i}`, tags: [t], bytes: 1 }));
  const fresh = mkWorld(root, { kitDir: kit, hostImages: held });
  assert.equal(await up(["--yes"], fresh.io), 0);
  assert.ok(
    !fresh.built.some((b) => b.startsWith("build ")),
    `no docker build was spent (got: ${fresh.built.join(", ")})`,
  );
  for (const t of refs) {
    assert.ok(
      fresh.built.includes(`kind-load ${t} → test`),
      `${t} is still delivered — the disk answers the build question only`,
    );
  }
  // The skip proves the BUILD, not the floor (ADR-0041): a converge holds no preflight obligation
  // at all, so nothing here re-proves anything — but the seat is still re-read, because the map the
  // provision depends on has to carry it whether the build was spent or skipped.
  assert.ok(
    fresh.built.includes(`inspect-user ${images.sandbox.default}`),
    "the host-held Sandbox Image is still inspected for its USER",
  );
  assert.deepEqual(imagesOf(fresh), images, "…and the map converges to the same refs");

  // --force ignores the disk exactly as it ignores the record.
  const forced = mkWorld(root, { kitDir: kit, hostImages: held });
  assert.equal(await up(["--yes", "--force"], forced.io), 0);
  for (const t of refs) {
    assert.ok(forced.built.includes(`build ${t}`), `--force rebuilds ${t} (got: ${forced.built.join(", ")})`);
  }
});

test("a host image another converge's sweep took is rebuilt at its use and the use retried, at most twice (ADR-0039)", async () => {
  const kit = await mkKit();
  const root = await withImage(
    await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)),
    "default",
  );
  const first = mkWorld(root, { kitDir: kit });
  assert.equal(await up(["--yes"], first.io), 0);
  const images = imagesOf(first);
  // Each Kit ref the converge built (the record's `kit`, ADR-0038), and the Sandbox Image.
  const refs = [...Object.values(images.kit as Record<string, string>), images.sandbox.default] as string[];
  const held = refs.map((t, i) => image({ id: `sha256:held${i}`, tags: [t], bytes: 1 }));
  const sandbox = images.sandbox.default!;
  const builds = (w: World, ref: string) => w.built.filter((b) => b === `build ${ref}`).length;

  // Every ref is host-held, so no build is planned — and then a sweep from a converge to another
  // cluster takes two of them between the listing and their use. Each verb names the loss in its own
  // words; each lost ref is built again and its use goes on.
  const swept = mkWorld(root, { kitDir: kit, hostImages: held });
  const fake = swept.io.build!;
  const lose = new Map<string, string>([
    [`kind-load ${images.harness}`, `ERROR: image: "${images.harness}" not present locally`],
    [`inspect-user ${sandbox}`, `Error: No such image: ${sandbox}`],
    [`kind-load ${sandbox}`, `ERROR: image: "${sandbox}" not present locally`],
  ]);
  const once = (verb: string) => {
    const message = lose.get(verb);
    if (message === undefined) return;
    lose.delete(verb);
    throw new Error(`Command failed\n${message}`);
  };
  swept.io.build = {
    ...fake,
    kindLoad: async (tag, cluster) => {
      once(`kind-load ${tag}`);
      return fake.kindLoad(tag, cluster);
    },
    imageUser: async (ref, platforms) => {
      once(`inspect-user ${ref}`);
      return fake.imageUser(ref, platforms);
    },
  };
  assert.equal(await up(["--yes"], swept.io), 0);
  assert.equal(builds(swept, images.harness!), 1, "the lost kit image was built again, once");
  assert.equal(builds(swept, sandbox), 2, "the Sandbox Image was built again at each use that missed it");
  assert.equal(builds(swept, images.operator!), 0, "a ref nothing took is still not built");
  assert.ok(swept.built.includes(`kind-load ${sandbox} → test`), "…and then delivered");
  assert.match(swept.err.join("\n"), /gone from the host daemon \(another converge's sweep took it\) — rebuilding/);
  assert.deepEqual(imagesOf(swept), images, "the map converges to the same refs");

  // A tag gone again after two rebuilds is not a race: docker's own error is the report.
  const gone = mkWorld(root, { kitDir: kit, hostImages: held });
  const goneFake = gone.io.build!;
  gone.io.build = {
    ...goneFake,
    kindLoad: async (tag, cluster) => {
      if (tag === images.harness) throw new Error(`ERROR: image: "${tag}" not present locally`);
      return goneFake.kindLoad(tag, cluster);
    },
  };
  await assert.rejects(() => up(["--yes"], gone.io), /not present locally/);
  assert.equal(builds(gone, images.harness!), 2, "two rebuilds, then the error");

  // Any other failure is not a missing image, and is not answered with a build.
  const down = mkWorld(root, { kitDir: kit, hostImages: held });
  const downFake = down.io.build!;
  down.io.build = {
    ...downFake,
    kindLoad: async (tag) => {
      throw new Error(`ERROR: failed to load image ${tag}: no nodes found for cluster`);
    },
  };
  await assert.rejects(() => up(["--yes"], down.io), /no nodes found/);
  assert.ok(!down.built.some((b) => b.startsWith("build ")), `nothing was built (got: ${down.built.join(", ")})`);
});

// --- the platform set (ADR-0045): the cluster chooses, the tag says ------------------------------

test("the cluster's schedulable nodes choose the platform set, and every built tag says so", async () => {
  // The hole in ADR-0038's invariant: the bytes are a function of (inputs × platform), no build
  // passed `--platform`, and the tag named only the inputs — so one tag meant an amd64 image on one
  // host and an arm64 image on another, and the wrong one arrived as an opaque rollout timeout.
  const kit = await mkKit();
  const root = await withImage(
    await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)),
    "default",
  );
  const w = mkWorld(root, { kitDir: kit });
  w.kube.nodes = [
    { metadata: { name: "cp" }, status: { nodeInfo: { architecture: "arm64" } } },
    { metadata: { name: "w1" }, status: { nodeInfo: { architecture: "arm64" } } },
    // Cordoned: nothing can be placed there, so it is not a platform this instance owes an image.
    { metadata: { name: "old" }, spec: { unschedulable: true }, status: { nodeInfo: { architecture: "amd64" } } },
  ];
  assert.equal(await up(["--yes"], w.io), 0);

  const builds = w.built.filter((b) => b.startsWith("build ")).map((b) => b.slice("build ".length));
  assert.ok(builds.length >= 4, `every layer was built (got: ${builds.join(", ")})`);
  for (const ref of builds) {
    assert.match(ref, /:[0-9a-f]{12}-arm64$/, `${ref} names the platform it holds`);
    assert.ok(w.built.includes(`platform ${ref} linux/arm64`), `${ref} was built with an explicit --platform`);
  }
  assert.match(w.err.join("\n"), /platforms: linux\/arm64 \(from 2 schedulable node\(s\)\)/);

  // The same instance against an amd64 cluster addresses different bytes at a different tag — the
  // whole point of putting the platform IN the address rather than in the salt.
  const amd = mkWorld(root, { kitDir: kit });
  assert.equal(await up(["--yes"], amd.io), 0);
  assert.notEqual(imagesOf(amd).harness, imagesOf(w).harness);
  assert.match(imagesOf(amd).harness, /-amd64$/);
});

test("a node arch the kit publishes nothing for is skipped; no supported arch at all is loud", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const mixed = mkWorld(root);
  mixed.kube.nodes = [
    { metadata: { name: "a" }, status: { nodeInfo: { architecture: "amd64" } } },
    { metadata: { name: "z" }, status: { nodeInfo: { architecture: "s390x" } } },
  ];
  assert.equal(await up(["--yes"], mixed.io), 0);
  // Reported and skipped, never built for: no Kit image could sit beside an s390x Sandbox Image in
  // the pod, so building one would be dead weight discovered at provision.
  assert.match(mixed.err.join("\n"), /skipping node arch s390x/);
  assert.ok(
    mixed.built.filter((b) => b.startsWith("platform ")).every((b) => b.endsWith("linux/amd64")),
    `nothing was built for the unsupported arch (got: ${mixed.built.join(", ")})`,
  );

  const nowhere = mkWorld(root);
  nowhere.kube.nodes = [{ metadata: { name: "z" }, status: { nodeInfo: { architecture: "s390x" } } }];
  await assert.rejects(() => up(["--yes"], nowhere.io), /s390x[\s\S]*`platforms`/);
  assert.deepEqual(nowhere.built, ["bundle"], "and nothing was built finding out");
});

test("`platforms` overrides the cluster absolutely, and an unpublished entry is refused by name", async () => {
  // The escape hatch for what derivation cannot see: a pool that autoscales from zero, or a set
  // polluted by an amd64 GPU pool beside arm64 workers, whose derived pair costs a needless qemu
  // cross-build. Absolute: the key is the build set, not an addition to the derived one.
  const pinned = await mkInstance(`export default { name: "p", platforms: ["linux/arm64"] };\n`, "p");
  const w = mkWorld(pinned);
  w.kube.nodes = [
    { metadata: { name: "a" }, status: { nodeInfo: { architecture: "amd64" } } },
    { metadata: { name: "b" }, status: { nodeInfo: { architecture: "arm64" } } },
  ];
  // Skipping derivation skips the QUESTION: a converge that was told its platforms must not still
  // need permission to read nodes (a pool scaled to zero cannot answer, and RBAC may forbid asking).
  const listJson = w.kube.listJson.bind(w.kube);
  w.kube.listJson = (async (opts: Parameters<typeof listJson>[0]) => {
    if (opts.kind === "node") throw new Error("nodes is forbidden");
    return listJson(opts);
  }) as typeof w.kube.listJson;
  assert.equal(await up(["--yes"], w.io), 0);
  assert.match(w.err.join("\n"), /platforms: linux\/arm64 \(the `platforms` key/);
  assert.ok(
    w.built.filter((b) => b.startsWith("platform ")).every((b) => b.endsWith("linux/arm64")),
    `the key decided alone (got: ${w.built.join(", ")})`,
  );

  const bad = await mkInstance(`export default { name: "b", platforms: ["linux/s390x"] };\n`, "b");
  const w2 = mkWorld(bad);
  await assert.rejects(() => up(["--yes"], w2.io), /`platforms` names linux\/s390x/);
});

test("a context is keyed by the digest of its STAGED copy, which drops a `.env` the folder holds (ADR-0069)", async () => {
  // The door and every provision digest the landed copy, and staging drops `.env`, `.git`,
  // `node_modules` and `.npmrc` at every depth. Keyed off the Instance folder, a context that holds
  // one of those names would be in the map under a digest the Orchestrator never computes, and
  // every publish would be refused "not in the image map".
  const kit = await mkKit();
  const root = await withImage(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)), "box");
  await writeFile(join(root, "images", "box", ".env"), "SECRET=1\n");
  await writeFile(
    join(root, "workflows", "boxed.ts"),
    `import { jr2Setup, workspace } from ${JSON.stringify(KIT_SRC)};\n` +
      `const body = jr2Setup({ events: [] })\n` +
      `  .createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
      `export const machine = workspace(body, {\n` +
      `  repos: { app: { url: "https://e.test/a.git" } },\n` +
      `  image: import.meta.resolve("../images/box"),\n` +
      `});\n`,
  );
  const w = mkWorld(root, { kitDir: kit });
  assert.equal(await up(["--yes"], w.io), 0);
  const sandbox = imagesOf(w).sandbox as Record<string, string>;
  const digest = Object.keys(sandbox).find((k) => k !== "default")!;
  assert.ok(digest, "the carried context is in the map");
  // The staged copy: the Dockerfile alone.
  const stagedLike = await mkdtemp(join(tmpdir(), "jr2-ctx-"));
  await writeFile(join(stagedLike, "Dockerfile"), "FROM node:24-slim\n");
  assert.equal(digest, await imageContextDigest(stagedLike), "keyed by the staged copy's digest");
  assert.notEqual(
    digest,
    await imageContextDigest(join(root, "images", "box")),
    "not by the folder's, which holds .env",
  );
});

test("a `file:` context the Machine carries is built and keyed by its content DIGEST (ADR-0049)", async () => {
  // The walk is what makes this image exist at all: nothing scans a folder, so a context is found
  // only because a registered Machine names it. The map key is the digest — not a dirname, not a
  // path — which is exactly what lets the Orchestrator resolve the same `file:` URL from the
  // published Assembly's node_modules without either side holding a table.
  const kit = await mkKit();
  const root = await withCarriedImage(
    await withImage(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)), "default"),
    "toolchain",
    "FROM golang:1.23\nRUN echo hi\n",
  );
  const w = mkWorld(root, { kitDir: kit });
  assert.equal(await up(["--yes"], w.io), 0);

  const sandbox = imagesOf(w).sandbox as Record<string, string>;
  const keys = Object.keys(sandbox);
  assert.equal(keys.length, 2, `images/default plus the carried context (got: ${keys.join(", ")})`);
  const digest = keys.find((k) => k !== "default")!;
  assert.match(digest, /^[0-9a-f]{12}$/, "keyed by content digest, never by a dirname");
  // The tag's readable half is the context directory's basename — decoration; the identity is the
  // digest, which appears in the tag too.
  assert.match(sandbox[digest]!, new RegExp(`^jr2-sandbox-myinst-toolchain:${digest}-`));
  assert.ok(w.built.includes(`build ${sandbox[digest]}`), `the carried context was built (${w.built.join(", ")})`);
  assert.ok(w.built.includes(`inspect-user ${sandbox[digest]}`), "…and its seat recorded, like any built image");
  // The context sits in workflows/toolchain/, where the Chart discovery also looks (ADR-0070): a
  // folder jr2 builds is a folder jr2 reads, so its Dockerfile is not named as ignored.
  assert.doesNotMatch(w.err.join("\n"), /workflows\/toolchain\/Dockerfile: ignored/);

  // Editing the Dockerfile re-addresses it — a new key AND a new tag, so nothing stale is reachable.
  await writeFile(join(root, "workflows", "toolchain", "Dockerfile"), "FROM golang:1.23\nRUN echo bye\n");
  const edited = mkWorld(root, { kitDir: kit });
  assert.equal(await up(["--yes"], edited.io), 0);
  const after = Object.keys(imagesOf(edited).sandbox as Record<string, string>).find((k) => k !== "default")!;
  assert.notEqual(after, digest, "the context IS the address");
});

test("a Machine that names a registry ref costs no build — deployed, never built (ADR-0037)", async () => {
  const kit = await mkKit();
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  await writeFile(
    join(root, "workflows", "brought.ts"),
    `import { jr2Setup, workspace } from ${JSON.stringify(KIT_SRC)};\n` +
      `const body = jr2Setup({ events: [] })\n` +
      `  .createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
      `export const machine = workspace(body, {\n` +
      `  image: "ghcr.io/acme/toolchain:2024-11",\n` +
      `  repos: { app: "https://e.test/a.git" },\n` +
      `});\n`,
  );
  const w = mkWorld(root, { kitDir: kit });
  assert.equal(await up(["--yes"], w.io), 0);

  assert.deepEqual(imagesOf(w).sandbox, {}, "a ref needs no entry: it already IS its own ref");
  assert.ok(!w.built.some((b) => b.includes("jr2-sandbox-")), `nothing was built for it (got: ${w.built.join(", ")})`);
  assert.match(w.err.join("\n"), /sandbox images: none carried/);
});

test("a mixed-arch node set is built once by buildx, which delivers by pushing", async () => {
  // ADR-0045's non-singleton case: build for both rather than guess which node a pod lands on.
  // `docker buildx build --push` IS the delivery — a manifest list cannot live in the daemon and
  // `kind load` cannot carry one — so nothing may push it a second time.
  const root = await withImage(
    await withWorkspace(await mkInstance(`export default { name: "m", registry: "reg.example.com/jr2" };\n`, "m")),
    "default",
  );
  const w = mkWorld(root);
  w.kube.nodes = [
    { metadata: { name: "a" }, status: { nodeInfo: { architecture: "amd64" } } },
    { metadata: { name: "b" }, status: { nodeInfo: { architecture: "arm64" } } },
  ];
  assert.equal(await up(["--yes"], w.io), 0);

  const sandboxRef = imagesOf(w).sandbox.default as string;
  assert.match(sandboxRef, /^reg\.example\.com\/jr2\/jr2-sandbox-m-default:[0-9a-f]{12}-amd64-arm64$/);
  assert.ok(w.built.includes(`platform ${sandboxRef} linux/amd64,linux/arm64`), "one build, both platforms");
  assert.ok(!w.built.some((b) => b.startsWith("push ")), `buildx already pushed (got: ${w.built.join(", ")})`);
  assert.ok(!w.built.some((b) => b.startsWith("kind-load")), "…and a manifest list is never kind-loaded");
  // The seat is read where the artifact IS: the registry, not this daemon, which never held it.
  assert.ok(w.built.includes(`imagetools ${sandboxRef}`));
  assert.ok(!w.built.includes(`inspect-user ${sandboxRef}`));
});

test("a mixed-arch cluster with nowhere to push fails before any build", async () => {
  // By construction this cannot happen — a kind cluster's nodes are containers on one host, one
  // arch — but the code must not assume its own construction silently.
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const w = mkWorld(root);
  w.kube.nodes = [
    { metadata: { name: "a" }, status: { nodeInfo: { architecture: "amd64" } } },
    { metadata: { name: "b" }, status: { nodeInfo: { architecture: "arm64" } } },
  ];
  await assert.rejects(() => up(["--yes"], w.io), /buildx delivers by PUSHING[\s\S]*`registry`/);
  assert.deepEqual(w.built, ["bundle"], "staged, and nothing built");
});

test("a foreign-arch build is preflighted for binfmt — once, before any build is spent", async () => {
  // Without qemu the foreign `RUN` step dies minutes in with `exec format error`, the same symptom
  // ADR-0045 exists to delete. So emulation is proved first, and the error is a command to run.
  // A kit checkout, so there is a build to spend: an installed Instance with no `workspace()`
  // builds nothing at all (ADR-0069).
  const kit = await mkKit();
  const root = await mkInstance(`export default { name: "f", platforms: ["linux/arm64"] };\n`, "f");
  const w = mkWorld(root, { buildable: ["linux/amd64"], kitDir: kit });
  await assert.rejects(() => up(["--yes"], w.io), /tonistiigi\/binfmt --install arm64/);
  assert.ok(!w.built.some((b) => b.startsWith("build ")), `no build was spent (got: ${w.built.join(", ")})`);

  // Paid once, and only when a build is really about to happen: a steady-state converge still
  // spends no docker at all (the annotation test asserts the whole record is `["bundle"]`).
  const ok = mkWorld(root, { kitDir: kit });
  assert.equal(await up(["--yes"], ok.io), 0);
  assert.equal(ok.built.filter((b) => b === "buildable-check").length, 1);
  assert.ok(ok.built.indexOf("buildable-check") < ok.built.findIndex((b) => b.startsWith("build ")));
});

// --- Sandbox Images (ADR-0037) -----------------------------------------------------------------

test("a Sandbox Image is ONE build of the user's Dockerfile, inspected, and only when a Machine composes a Sandbox", async () => {
  const kit = await mkKit();
  const root = await withImage(
    await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)),
    "default",
    "FROM node:24-slim\nRUN apt-get install -y cargo\n",
  );
  const w = mkWorld(root, { kitDir: kit });
  assert.equal(await up(["--yes"], w.io), 0);

  const ref = imagesOf(w).sandbox.default as string;
  assert.match(ref, /^jr2-sandbox-myinst-default:[0-9a-f]{12}-amd64$/);
  // ONE build, of the user's own directory (ADR-0037). No `-base` intermediate exists any more:
  // that mutable shared name was the wrap's, and it serialized concurrent converges of one checkout.
  assert.deepEqual(
    w.built.filter((b) => b.startsWith("build jr2-sandbox-")),
    [`build ${ref}`],
  );
  assert.ok(!w.built.some((b) => b.includes("-base:")), `no intermediate tag anywhere (got: ${w.built.join(", ")})`);
  assert.ok(w.built.includes(`build-with context-default ${ref}`), "the user's Dockerfile, its directory the context");
  const stamp = JSON.stringify({ "jr2.dev/kind": "sandbox", "jr2.dev/instance": "myinst" });
  assert.ok(w.built.includes(`stamp ${ref} ${stamp}`), "stamped on the command line (ADR-0039)");

  // The converge INSPECTS the image and proves nothing about it. The ADR-0037 floor is a
  // Harness-seat obligation, and this same directory may be destined for the User Container seat,
  // which owes no floor (ADR-0005) — which seat it serves is workflow-internal and statically
  // unrecoverable (ADR-0031). So there is no `docker run` on this path at all: the one prover is
  // the `preflight` init step at provision, where the seat is known.
  const harnessRef = imagesOf(w).harness as string;
  assert.ok(w.built.includes(`inspect-user ${ref}`), "the seat comes off the image itself");
  assert.ok(!w.built.some((b) => b.startsWith("run ")), `no probe container at converge (got: ${w.built.join(", ")})`);
  assert.ok(!w.built.some((b) => b.startsWith("extract ")), "…and no runtime is staged to mount into one");
  // The map carries what a provision cannot ask for (ADR-0037): "" = declares no USER, so the pod
  // applies uid 1000 + HOME=/home/jr2 on an emptyDir.
  assert.deepEqual(imagesOf(w).sandboxUser, { default: "" });

  // A Sandbox Image's hash covers its directory ALONE (ADR-0037/0038): a kit edit moves the harness
  // ref and re-images future pods, and re-tags, rebuilds, and re-delivers nothing of the user's.
  await writeFile(join(kit, "packages", "harness", "main.ts"), "export const x = 2;\n");
  const afterKitEdit = mkWorld(root, { kitDir: kit });
  assert.equal(await up(["--yes"], afterKitEdit.io), 0);
  assert.notEqual(imagesOf(afterKitEdit).harness, harnessRef, "the kit edit did move the harness ref");
  assert.equal(imagesOf(afterKitEdit).sandbox.default, ref, "…and the Sandbox Image tag stands still");

  // An image that declares its own USER records that string instead — the fallback's trigger is a
  // recorded `""`, so the two cases have to stay distinguishable in the map.
  const declared = mkWorld(root, { kitDir: kit, imageUser: "app" });
  assert.equal(await up(["--yes", "--force"], declared.io), 0);
  assert.deepEqual(imagesOf(declared).sandboxUser, { default: "app" });
  // The map records no user context: the Harness reads it from the Sandbox (ADR-0062).
  assert.ok(!("sandboxUserContext" in imagesOf(declared)), "no user context in the map");

  // An image's own GIT_CONFIG_COUNT is a warning, never a refusal (ADR-0080): the Harness adds
  // jr2's safe.bareRepository=explicit after the image's entries.
  assert.doesNotMatch(w.err.join("\n"), /GIT_CONFIG_COUNT/, "an image with no GIT_CONFIG_COUNT gets no warning");
  const gitConfig = mkWorld(root, { kitDir: kit, imageEnv: ["PATH=/usr/bin", "GIT_CONFIG_COUNT=2"] });
  assert.equal(await up(["--yes", "--force"], gitConfig.io), 0);
  assert.match(
    gitConfig.err.join("\n"),
    /warning: sandbox image "default" sets GIT_CONFIG_COUNT=2 in its ENV: an Agent's git gets the image's entries 0 to 1 and then jr2's safe\.bareRepository=explicit as entry 2/,
  );

  // No Machine composing a Sandbox, no Sandbox Image build — said out loud, not skipped silently
  // (ADR-0051: the switch is the walk, not a config key).
  const nosandbox = await withImage(await mkInstance(`export default { name: "n" };\n`, "n"), "default");
  const w2 = mkWorld(nosandbox, { kitDir: kit });
  assert.equal(await up(["--yes"], w2.io), 0);
  assert.ok(!w2.built.some((b) => b.includes("jr2-sandbox-")));
  assert.ok(!w2.built.some((b) => b.startsWith("extract ")));
  assert.match(w2.err.join("\n"), /sandbox images: skipped \(no registered Machine composes a Sandbox\)/);
  assert.deepEqual(imagesOf(w2).sandbox, {});
});

// --- a door no one reads (ADR-0033) ------------------------------------------------------------

test("a zod `input` on a Machine that plain setup() made is refused before any cluster work, naming jr2Setup", async () => {
  // TypeScript accepts the config, and xstate does not read the `input`: without this refusal the
  // run would start with any input, and the Console start form would be only a field for JSON.
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  await mkdir(join(root, "workflows"), { recursive: true });
  await writeFile(
    join(root, "workflows", "lost.ts"),
    `import { setup } from ${JSON.stringify(import.meta.resolve("xstate"))};\n` +
      `import { z } from ${JSON.stringify(import.meta.resolve("zod"))};\n` +
      `export const machine = setup({}).createMachine({\n` +
      `  id: "lost", input: z.object({ message: z.string() }), initial: "idle", states: { idle: {} },\n` +
      `});\n`,
  );
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 1);
  const err = w.err.join("\n");
  assert.match(
    err,
    /refusing: workflow "lost": machine "lost" has a zod `input` on createMachine, but jr2Setup did not make this Machine/,
  );
  assert.match(err, /make the Machine with jr2Setup in place of setup\(\) or createMachine\(\)/);
  assert.deepEqual(w.kube.applied, [], "nothing applied");

  // The same Machine with no door is legal on plain setup(). A new folder: the module cache holds
  // the first file.
  const plain = await mkInstance(`export default { name: "myinst" };\n`);
  await mkdir(join(plain, "workflows"), { recursive: true });
  await writeFile(
    join(plain, "workflows", "lost.ts"),
    `import { setup } from ${JSON.stringify(import.meta.resolve("xstate"))};\n` +
      `export const machine = setup({}).createMachine({ id: "lost", initial: "idle", states: { idle: {} } });\n`,
  );
  const ok = mkWorld(plain);
  await up(["--yes"], ok.io);
  assert.doesNotMatch(ok.err.join("\n"), /has a zod `input`/);
});

// --- the Repo Slots (ADR-0051): the walk's one refusal, and what the boot is handed ------------

test("an OPEN Repo Slot on a registered Machine is refused after the gate and before anything else", async () => {
  // The one converge-time check the compiler cannot make: a `workflows/` export has no type to
  // hang it on. So it is the walk's, right after the typecheck — before ownership, before any
  // build — and it names the Machine, the slot, and the `customize` line that binds it.
  const root = await withOpenSlot(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 1);
  const err = w.err.join("\n");
  // The Machine is the Workflow's own; the line names the import the author holds it by, never
  // the wrapper's xstate id (every `workspace()` shares it, and `workspace` is the kit's factory).
  assert.match(
    err,
    /refusing: workflow "packaged" leaves Repo Slot "target" open — bind it where the Machine is registered/,
  );
  assert.match(err, /export const machine = customize\(<import>, \{ repos: \{ target: "<url>" \} \}\)/);
  assert.doesNotMatch(err, /machine "workspace"|customize\(workspace,/);
  assert.match(err, /ADR-0051/);
  assert.deepEqual(w.kube.applied, [], "not even the namespace");
  assert.deepEqual(w.built, [], "no bundle, no image build");
  assert.deepEqual(w.confirms, [], "and no first-contact ask for a folder that cannot deploy");
});

test("an OPEN Repo Slot on a COMPOSED Machine is refused with the nested `actors` line that binds it", async () => {
  // The motivating case (ADR-0051): a packaged Machine invoked from an author Machine's slot.
  // `customize()` binds nested slots through `actors`, so the refusal locates the Machine by that
  // route and renders the line in the same nesting — what pastes into the workflows file.
  const root = await withOpenSlot(await mkInstance(`export default { name: "myinst" };\n`), "child");
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 1);
  const err = w.err.join("\n");
  assert.match(
    err,
    /refusing: workflow "packaged" leaves Repo Slot "target" open \(on the Machine composed as "review"\)/,
  );
  assert.match(
    err,
    /export const machine = customize\(<import>, \{ actors: \{ review: \{ repos: \{ target: "<url>" \} \} \} \}\)/,
  );
  assert.deepEqual(w.kube.applied, []);
  assert.deepEqual(w.built, []);
});

test("an OPEN Repo Slot MAP is refused as the Repo Slots, with the composer's `<slot>` left in the line", async () => {
  // `repos: open` (ADR-0051): the Machine names no slot, so the refusal cannot either — it names
  // the Machine and the line, and the placeholder is the composer's own word to fill.
  const root = await withOpenSlot(await mkInstance(`export default { name: "myinst" };\n`), "map");
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 1);
  const err = w.err.join("\n");
  assert.match(
    err,
    /refusing: workflow "packaged" leaves its Repo Slots open — bind it where the Machine is registered/,
  );
  assert.match(err, /export const machine = customize\(<import>, \{ repos: \{ <slot>: "<url>" \} \}\)/);
  assert.match(err, /ADR-0051/);
  assert.deepEqual(w.kube.applied, []);
  assert.deepEqual(w.built, []);
});

test("an OPEN Agent is refused the same way, with the `agents` line that binds the model (ADR-0054)", async () => {
  // The sibling of the Repo Slot refusal, and the reason `open` widened: a package cannot pick a
  // vendor, so the kit's own Machines ship with no model and the composer states one. The line is
  // ADR-0018's two-part spelling, because the provider prefix is what picks the endpoint.
  const root = await withOpenAgent(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 1);
  const err = w.err.join("\n");
  assert.match(
    err,
    /refusing: workflow "packaged" leaves Agent "coder" open — bind it where the Machine is registered/,
  );
  assert.match(
    err,
    /export const machine = customize\(<import>, \{ agents: \{ coder: \{ model: "<provider>\/<model>" \} \} \}\)/,
  );
  assert.match(err, /ADR-0054/);
  assert.deepEqual(w.kube.applied, [], "not even the namespace");
  assert.deepEqual(w.built, [], "no bundle, no image build");
  assert.deepEqual(w.confirms, [], "and no first-contact ask for a folder that cannot deploy");
});

test("an Effect's OPEN url or argv is refused the same way, with the `effects` line that binds it (ADR-0054)", async () => {
  // A packaged Machine cannot know the host its http Effect calls or the program its command runs;
  // until a composer binds it there is no host to fence and no argv to run, so the walk refuses it
  // before anything is built — both parts in one listing pass, each on its own line.
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  await writeFile(
    join(root, "workflows", "packaged.ts"),
    `import { command, http, jr2Setup, open, workspace } from ${JSON.stringify(KIT_SRC)};\n` +
      `const body = jr2Setup({ events: [], actors: { notify: http({ method: "POST", url: open }), deploy: command(open) } })\n` +
      `  .createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
      `export const machine = workspace(body, { repos: { app: "https://example.test/app.git" } });\n`,
  );
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 1);
  const err = w.err.join("\n");
  assert.match(
    err,
    /refusing: workflow "packaged" leaves the url of Effect "notify" open — bind it where the Machine is registered/,
  );
  assert.match(
    err,
    /export const machine = customize\(<import>, \{ effects: \{ notify: \{ url: "https:\/\/<host>\/<path>" \} \} \}\)/,
  );
  // Every Open part is listed, not only the first (ADR-0069: the door returns the same lines).
  assert.match(err, /refusing: workflow "packaged" leaves the argv of Effect "deploy" open/);
  assert.equal((err.match(/^refusing: workflow "packaged" leaves/gm) ?? []).length, 2, "one line per Open part");
  assert.match(err, /ADR-0054/);
  assert.deepEqual(w.kube.applied, [], "not even the namespace");
  assert.deepEqual(w.built, [], "no bundle, no image build");

  // Bound by the composer, the same Machine passes the walk: what `jr2 up` reads is the bound part.
  // A fresh instance: the module cache keeps the first file's Machine under its path.
  const boundRoot = await mkInstance(`export default { name: "myinst" };\n`);
  await writeFile(
    join(boundRoot, "workflows", "packaged.ts"),
    `import { command, customize, http, jr2Setup, open, workspace } from ${JSON.stringify(KIT_SRC)};\n` +
      `const body = jr2Setup({ events: [], actors: { notify: http({ method: "POST", url: open }), deploy: command(open) } })\n` +
      `  .createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
      `const shipped = workspace(body, { repos: { app: "https://example.test/app.git" } });\n` +
      `export const machine = customize(shipped, { effects: { notify: { url: "https://hooks.example.com/x" }, deploy: { argv: ["make", "deploy"] } } });\n`,
  );
  const bound = mkWorld(boundRoot);
  await up(["--yes"], bound.io);
  const out = bound.err.join("\n");
  assert.doesNotMatch(out, /leaves the (url|argv) of Effect/);
  assert.match(out, /notify: http POST https:\/\/hooks\.example\.com — 30s, in the Instance Effector/);
  assert.match(out, /deploy: command \["make","deploy"\]/);
});

test("an Effect's OPEN secret is refused the same way, with the `{ secret }` line — beside an Open url, one object (ADR-0054)", async () => {
  // A composer brings their own secret to a packaged Machine: until it is named there is no file to
  // place in the Effector, so the walk refuses it before anything is built, through workspace().
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  await writeFile(
    join(root, "workflows", "packaged.ts"),
    `import { bearer, http, jr2Setup, open, secret, workspace } from ${JSON.stringify(KIT_SRC)};\n` +
      `const body = jr2Setup({ events: [], actors: {\n` +
      `  notify: http({ method: "POST", url: "https://hooks.example.com/x", auth: bearer(secret(open)) }),\n` +
      `  page: http({ method: "POST", url: open, auth: bearer(secret(open)) }) } })\n` +
      `  .createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
      `export const machine = workspace(body, { repos: { app: "https://example.test/app.git" } });\n`,
  );
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 1);
  const err = w.err.join("\n");
  assert.match(
    err,
    /refusing: workflow "packaged" leaves the secret of Effect "notify" open — bind it where the Machine is registered/,
  );
  assert.match(
    err,
    /export const machine = customize\(<import>, \{ effects: \{ notify: \{ secret: "<name>" \} \} \}\)/,
  );
  assert.deepEqual(w.kube.applied, [], "not even the namespace");

  // The url and the secret of one Effect: one line, one object with both keys.
  const both = await mkInstance(`export default { name: "myinst" };\n`);
  await writeFile(
    join(both, "workflows", "packaged.ts"),
    `import { bearer, http, jr2Setup, open, secret, workspace } from ${JSON.stringify(KIT_SRC)};\n` +
      `const body = jr2Setup({ events: [], actors: { page: http({ method: "POST", url: open, auth: bearer(secret(open)) }) } })\n` +
      `  .createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
      `export const machine = workspace(body, { repos: { app: "https://example.test/app.git" } });\n`,
  );
  const w2 = mkWorld(both);
  assert.equal(await up(["--yes"], w2.io), 1);
  const err2 = w2.err.join("\n");
  assert.match(err2, /leaves the url and secret of Effect "page" open/);
  assert.match(
    err2,
    /customize\(<import>, \{ effects: \{ page: \{ url: "https:\/\/<host>\/<path>", secret: "<name>" \} \} \}\)/,
  );
});

test("up prints who may send what, per state, and the load warnings — a warning converges on (ADR-0015)", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  // A Gate on the parent takes `abandon` from the Agent below: legal, and warned.
  await writeFile(
    join(root, "workflows", "job.ts"),
    `import { z } from ${JSON.stringify(import.meta.resolve("zod"))};\n` +
      `import { agent, defineEvent, jr2Setup } from ${JSON.stringify(KIT_SRC)};\n` +
      `const finish = defineEvent({ name: "finish", input: z.object({}) });\n` +
      `const abandon = defineEvent({ name: "abandon", input: z.object({}) });\n` +
      `export const machine = jr2Setup({ events: [finish, abandon], actors: { coder: agent({ model: "p/m", instructions: "i" }) } })\n` +
      `  .createMachine({ id: "job", initial: "job", states: {\n` +
      `    job: { invoke: { src: "gate", id: "operator" }, on: { abandon: "gaveUp" }, initial: "working", states: {\n` +
      `      working: { invoke: { src: "coder", input: { prompt: "go" } }, on: { finish: "#job.done", "agent.fault": "#job.gaveUp" } } } },\n` +
      `    gaveUp: { type: "final" }, done: { type: "final" } } });\n`,
  );
  const w = mkWorld(root);
  await up(["--yes"], w.io);
  const err = w.err.join("\n");
  assert.match(err, /seats: workflow "job" — who may send what, per state \(ADR-0015\)/);
  assert.match(err, /\n {2}job\.job gate: \[abandon\]\n+ {2}job\.job\.working agent:coder: \[finish\]/);
  assert.match(err, /warning: workflow "job": Agent "coder" on "job\.job\.working" cannot send "abandon"/);
  assert.match(err, /converged/, "a warning converges on");
});

test("a bound Repo is narrated as the Repo cache's to clone; each literal token that git.credentials names goes into its entry's clone Secret, never the Orchestrator's (ADR-0068)", async () => {
  // `jr2 up` clones nothing (ADR-0051): the Repo cache clones a Repo the first time that a Sandbox needs it. What the
  // converge does hold is the credential: each entry's token, when it is a literal, lands in that entry's own
  // clone Secret (`jr2-git-<hash>`, Flux's key names), and the Orchestrator's Secret and env hold no git token
  // (ADR-0068).
  const root = await withWorkspace(
    await mkInstance(
      `export default { name: "myinst", ` +
        `secrets: [{ name: "GH_TOKEN", value: "gh-secret" }, { name: "WILD_TOKEN", value: "wild-secret" }], git: { credentials: [` +
        `{ match: "github.com/acme/", token: "GH_TOKEN" }, { match: "*", token: "WILD_TOKEN" }, { match: "gitlab.com/" }` +
        `] } };\n`,
    ),
  );
  const w = mkWorld(root, { env: { STRAY: "no" } });
  assert.equal(await up(["--yes"], w.io), 0);
  assert.match(
    w.err.join("\n"),
    /repos: 1 bound Repo\(s\) — the Repo cache clones each one the first time that a Sandbox needs it/,
  );

  const list = w.kube.applied.find(isInstanceList)!;
  const items = (JSON.parse(list) as { items: Array<Record<string, any>> }).items;
  const instance = items.find((i) => i.kind === "Secret" && i.metadata.name === "jr2-instance")!;
  for (const name of ["GH_TOKEN", "WILD_TOKEN", "STRAY"]) {
    assert.ok(!(name in instance.stringData), `${name} is not in the Orchestrator's Secret`);
  }
  // What it does hold is jr2's own, as ADR-0068 and ADR-0069 name it: the signing key, the
  // Instance token, the publish token — and nothing else. The Instance Harness's credentials ride
  // its own Secret (ADR-0076).
  assert.deepEqual(
    Object.keys(instance.stringData).sort(),
    ["JR2_INSTANCE_TOKEN", "JR2_PUBLISH_TOKEN", "JR2_SIGNING_KEY"],
    "the Orchestrator's Secret holds jr2's own keys alone",
  );
  assert.ok(
    !Object.values(instance.stringData as Record<string, string>).some((v) => v === "gh-secret" || v === "wild-secret"),
    "no git token's value rides the Orchestrator's Secret under any name",
  );
  const clone = items.filter((i) => i.kind === "Secret" && i.metadata.labels?.["jr2.dev/git-clone"] === "true");
  assert.deepEqual(
    clone.map((s) => s.metadata.name).sort(),
    [gitTokenSecretName("github.com/acme/"), gitTokenSecretName("*")].sort(),
    "one clone Secret per entry with a token",
  );
  assert.deepEqual(clone.find((s) => s.metadata.name === gitTokenSecretName("github.com/acme/"))!.stringData, {
    password: "gh-secret",
  });
  const orchSecrets = items
    .find((i) => i.kind === "Deployment" && i.metadata.name === "jr2-orchestrator")!
    .spec.template.spec.containers[0].envFrom.map((e: { secretRef?: { name: string } }) => e.secretRef?.name);
  assert.deepEqual(orchSecrets, ["jr2-instance"], "the Orchestrator's env reads the instance Secret alone");
  // The Orchestrator neither clones nor holds a key: its one claim is its state, its mounts are
  // state, the image map and the named Caller tokens' and the token Hooks' digests (never a value —
  // ADR-0078), and its env is its namespace — the credential rides the Secret above and is
  // read only by the Repo cache. The one addition is the API server's trust, for its own client
  // (ADR-0063).
  assert.deepEqual(
    items.filter((i) => i.kind === "PersistentVolumeClaim").map((i) => i.metadata.name),
    ["jr2-state"],
  );
  const orch = items.find((i) => i.kind === "Deployment" && i.metadata.name === "jr2-orchestrator")!;
  const podSpec = orch.spec.template.spec;
  // No Fence mount and no VLAN range (ADR-0084: the Fence is the namespace's NetworkPolicies and the operator's pair
  // policies), and the Harnesses dial the Orchestrator's own listener (ADR-0058).
  assert.deepEqual(
    podSpec.volumes.map((v: { name: string }) => v.name),
    ["state", "tmp", "images", "callers", "hooks"],
  );
  assert.deepEqual(
    podSpec.containers[0].env.map((e: { name: string }) => e.name),
    ["JR2_NAMESPACE", "NODE_EXTRA_CA_CERTS", "JR2_STATE_VOLUME", "JR2_HARNESS_LISTENER_PORT", "JR2_METRICS_PORT"],
  );
  assert.equal(
    podSpec.containers[0].env.find((e: { name: string }) => e.name === "JR2_HARNESS_LISTENER_PORT").value,
    "9443",
  );
  // The report of the Requirements (ADR-0089), on the Deployment's own metadata, so the pod does not roll.
  assert.deepEqual(reportOf(w).lines.slice(0, 1), ["requirements: 1 Sandbox node, RuntimeClass kata-jr2"]);
  // The space guard measures against the claim's size as this converge applied it (ADR-0065).
  assert.equal(podSpec.containers[0].env.find((e: { name: string }) => e.name === "JR2_STATE_VOLUME").value, "5Gi");
  // Built-in `fetch` trusts the API server through the ServiceAccount's own CA (ADR-0063).
  assert.equal(
    podSpec.containers[0].env.find((e: { name: string }) => e.name === "NODE_EXTRA_CA_CERTS").value,
    "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt",
  );
});

// --- the Sandbox nodes (ADR-0052): the placement that `jr2 up` reads and reports --------------------------------------
// The placement reaches the operator in the converged ConfigMap; on a node `jr2 up` writes only Proofs (ADR-0089).

test("`sandbox.nodeSelector`/`tolerations` choose the Sandbox nodes, and the Sandbox nodes are reported (ADR-0052)", async () => {
  const root = await withWorkspace(
    await mkInstance(
      `export default { name: "myinst", sandbox: { nodeSelector: { pool: "agents" }, ` +
        `tolerations: [{ key: "gpu", operator: "Exists", effect: "NoSchedule" }] } };\n`,
    ),
  );
  const w = mkWorld(root);
  w.kube.nodes = [
    {
      metadata: { name: "cp" },
      spec: { taints: [{ key: "node-role.kubernetes.io/control-plane", effect: "NoSchedule" }] },
      status: { nodeInfo: { architecture: "amd64" } },
    },
    { metadata: { name: "plain" }, status: { nodeInfo: { architecture: "amd64" } } },
    {
      // jr2 cluster init put jr2's Kata on it (ADR-0085): jr2 up installs nothing.
      metadata: { name: "gpu-1", labels: { pool: "agents", "katacontainers.io/kata-runtime": "true" } },
      spec: { taints: [{ key: "gpu", value: "true", effect: "NoSchedule" }] },
      status: { nodeInfo: { architecture: "amd64" } },
    },
  ];
  assert.equal(await up(["--yes"], w.io), 0);

  // The node read and the Trials run on the one Sandbox node (ADR-0089).
  assert.deepEqual(w.kube.kataReads, ["gpu-1"]);
  const err = w.err.join("\n");
  // The admitted pool joins the build set beside the Orchestrator's own node; the control plane,
  // tainted and untolerated, is not a platform this instance owes an image.
  assert.match(err, /platforms: linux\/amd64 \(from 2 schedulable node\(s\)\)/);
  assert.match(err, /^sandbox nodes: gpu-1$/m);
});

test("the converged placement is the Instance's own selection alone: the operator adds the Proofs, and no converge puts a label of the old model on a node (ADR-0089)", async () => {
  const w = mkWorld(
    await withWorkspace(
      await mkInstance(`export default { name: "myinst", sandbox: { nodeSelector: { pool: "agents" } } };\n`),
    ),
  );
  w.kube.nodes[0]!.metadata.labels = { [KATA_NODE_LABEL]: "true", pool: "agents" };
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  const [, cm] = [...w.kube.objects].find(([k]) => k.startsWith("myinst/configmap/jr2-converged-"))!;
  const facts = JSON.parse((cm as unknown as { data: Record<string, string> }).data["converged.json"]!) as {
    workspaces: Record<string, { placement: { nodeSelector?: Record<string, string> } }>;
  };
  const { placement } = facts.workspaces[assemblyWorkspaceId({ workflow: "ws", route: [] })]!;
  assert.deepEqual(placement.nodeSelector, { pool: "agents" });
  assert.deepEqual(w.kube.nodes[0]!.metadata.labels, {
    [KATA_NODE_LABEL]: "true",
    pool: "agents",
    [proofLabel("fence", "kata-jr2")]: "full",
    [proofLabel("kernel", "kata-jr2")]: "own",
    [proofLabel("node-reach", "kata-jr2")]: "isolated",
    [proofLabel("limits", "kata-jr2")]: "full",
    [proofLabel("work", "kata-jr2")]: "full",
  });
  assert.deepEqual(
    w.kube.labeled.filter((l) => l.kind === "node"),
    [],
  );
  // One write for the Proofs of the node.
  assert.equal(w.kube.patched.length, 1);
});

test("no Sandbox node right now is a warning, never a refusal — the set moves (ADR-0052)", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  w.kube.nodes = [
    {
      metadata: { name: "cp" },
      spec: { taints: [{ key: "node-role.kubernetes.io/control-plane", effect: "NoSchedule" }] },
      status: { nodeInfo: { architecture: "amd64" } },
    },
    { metadata: { name: "old" }, spec: { unschedulable: true }, status: { nodeInfo: { architecture: "amd64" } } },
  ];
  // The build set is empty too, and ADR-0045's answer for that stands: `platforms` names it.
  await assert.rejects(up(["--yes"], w.io), /this cluster's schedulable nodes report no architecture at all/);

  const pinned = await withWorkspace(
    await mkInstance(`export default { name: "p", platforms: ["linux/amd64"] };\n`, "p"),
  );
  const p = mkWorld(pinned);
  p.kube.nodes = w.kube.nodes;
  assert.equal(await up(["--yes"], p.io), 0, "told the platform, the converge needs no node at all");
  assert.ok(deploymentOf(p), "the Instance converges regardless");

  // With nodes readable and none admitting a Sandbox: every exclusion is named, and the fix line.
  const sole = mkWorld(root);
  sole.kube.nodes = [
    {
      metadata: { name: "cp" },
      spec: { taints: [{ key: "node-role.kubernetes.io/control-plane", effect: "NoSchedule" }] },
      status: { nodeInfo: { architecture: "amd64" } },
    },
    {
      metadata: { name: "gpu-1" },
      spec: { taints: [{ key: "gpu", value: "true", effect: "NoSchedule" }] },
      status: { nodeInfo: { architecture: "amd64" } },
    },
  ];
  // No ordinary-pod node either, so derivation fails before the report; pin the platform to see it.
  const pinnedRoot = await withWorkspace(
    await mkInstance(`export default { name: "q", platforms: ["linux/amd64"] };\n`, "q"),
  );
  const q = mkWorld(pinnedRoot);
  q.kube.nodes = sole.kube.nodes;
  assert.equal(await up(["--yes"], q.io), 0);
  // `platforms` skips the node read, and the report with it — a converge told the answer asks no
  // question of the nodes (ADR-0045).
  assert.doesNotMatch(q.err.join("\n"), /^sandbox nodes|^warning: no Sandbox node/m);
});

test("the Sandbox-node warning names each exclusion and the config line (ADR-0052)", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  w.kube.nodes = [
    // An ordinary-pod node exists (the Orchestrator lands), but the selector admits none of them.
    { metadata: { name: "plain" }, status: { nodeInfo: { architecture: "amd64" } } },
    {
      metadata: { name: "gpu-1" },
      spec: { taints: [{ key: "gpu", value: "true", effect: "NoSchedule" }] },
      status: { nodeInfo: { architecture: "amd64" } },
    },
  ];
  const selective = await withWorkspace(
    await mkInstance(`export default { name: "s", sandbox: { nodeSelector: { pool: "agents" } } };\n`, "s"),
  );
  const s = mkWorld(selective);
  s.kube.nodes = w.kube.nodes;
  assert.equal(await up(["--yes"], s.io), 0, "warned, converged");
  const err = s.err.join("\n");
  assert.match(err, /warning: no Sandbox node right now — a Sandbox stays Pending until one appears:/);
  assert.match(err, /^  plain: lacks the label pool that sandbox.nodeSelector requires$/m);
  assert.match(err, /^  gpu-1: lacks the label pool that sandbox.nodeSelector requires$/m);
  assert.match(err, /set `sandbox: \{ nodeSelector, tolerations \}` in jr2.config.ts/);
  assert.ok(deploymentOf(s), "the Instance converges regardless");
});

/** Two Workflows: `ws` names no Node class, and `big` names one, with a Size of 64Gi (ADR-0052). */
async function withClassedWorkspace(root: string, nodeClass = "highmem"): Promise<string> {
  await withWorkspace(root);
  await writeFile(
    join(root, "workflows", "big.ts"),
    `import { jr2Setup, workspace } from ${JSON.stringify(KIT_SRC)};\n` +
      `const body = jr2Setup({ events: [] })\n` +
      `  .createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
      `export const machine = workspace(body, { nodeClass: ${JSON.stringify(nodeClass)}, ` +
      `resources: { limits: { memory: "64Gi", cpu: "2" } }, repos: { app: "https://e.test/a.git" } });\n`,
  );
  return root;
}
const CLASSED =
  `export default { name: "myinst", sandbox: { nodeSelector: { pool: "agents" }, ` +
  `nodeClasses: { highmem: { nodeSelector: { pool: "highmem" } }, spare: { nodeSelector: { pool: "spare" } } } } };\n`;
/** The Kata of the cluster runs QEMU on each node, as after `jr2 cluster init --vmm qemu`. */
const kataOnQemu = (w: World): World => {
  w.kube.runtimeClasses[0]!.metadata.annotations[KATA_VMM_ANNOTATION] = "qemu";
  return w;
};

const pooled = (name: string, pool: string, kata = true, memory = "16Gi") => ({
  metadata: { name, labels: { pool, ...(kata ? { [KATA_NODE_LABEL]: "true" } : {}) } },
  status: { nodeInfo: { architecture: "amd64" }, allocatable: { memory, cpu: "16" } },
});

test("a Node class: its nodes are checked and reported as a set of their own, each Size only against the nodes it lands on, and a class that no Machine names is not checked (ADR-0052)", async () => {
  const w = kataOnQemu(mkWorld(await withClassedWorkspace(await mkInstance(CLASSED))));
  w.kube.nodes = [pooled("small-1", "agents"), pooled("big-1", "highmem", true, "256Gi"), pooled("spare-1", "spare")];
  // Room for the VM of 2Gi on the small node, and not for one of 64Gi, which can never land there.
  w.kube.shm = { "small-1": 8 * 2 ** 30, "big-1": 128 * 2 ** 30 };
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  const err = w.err.join("\n");
  assert.deepEqual(w.kube.kataReads, ["small-1", "big-1"], "no read of the class that no Machine names");
  assert.match(err, /^sandbox nodes: small-1$/m);
  assert.match(err, /^sandbox nodes \(Node class "highmem"\): big-1$/m);
  assert.doesNotMatch(err, /has the allocatable for a Size|spare/);
  // The Fence's Trial runs on each node of the sets in use.
  // One Trial for the Proof of each node, and one in the namespace on a proven node of each set.
  assert.deepEqual(w.kube.fenceChecks.map((p) => `${p.metadata.namespace} ${p.spec.nodeName}`).sort(), [
    "jr2-system big-1",
    "jr2-system small-1",
    "myinst big-1",
    "myinst small-1",
  ]);
  assert.match(err, /^requirements: 2 Sandbox nodes, RuntimeClass kata-jr2$/m);
  // The operator gets each Workspace's own nodes.
  const [, cm] = [...w.kube.objects].find(([k]) => k.startsWith("myinst/configmap/jr2-converged-"))!;
  const facts = JSON.parse((cm as unknown as { data: Record<string, string> }).data["converged.json"]!) as {
    workspaces: Record<string, { placement: { nodeSelector: Record<string, string> } }>;
  };
  assert.deepEqual(facts.workspaces[assemblyWorkspaceId({ workflow: "ws", route: [] })]!.placement.nodeSelector, {
    pool: "agents",
  });
  assert.deepEqual(facts.workspaces[assemblyWorkspaceId({ workflow: "big", route: [] })]!.placement.nodeSelector, {
    pool: "highmem",
  });

  // The node that the big Size lands on is still judged by it.
  const tight = kataOnQemu(mkWorld(await withClassedWorkspace(await mkInstance(CLASSED))));
  tight.kube.nodes = w.kube.nodes;
  tight.kube.shm = { "small-1": 8 * 2 ** 30, "big-1": 8 * 2 ** 30 };
  assert.equal(await up(["--yes"], tight.io), 1);
  const refusal = tight.err.join("\n").split("refusing:")[1]!;
  assert.match(refusal, /Node class "highmem" [\s\S]*big-1, with the RuntimeClass kata-jr2: \/dev\/shm holds 8 GiB/);
  assert.doesNotMatch(refusal, /small-1/);
});

test("a Node class with no node, or with nodes that prove nothing: the first warns and the converge goes on, the second refuses (ADR-0052, ADR-0089)", async () => {
  // A pool scaled to zero.
  const none = mkWorld(await withClassedWorkspace(await mkInstance(CLASSED)));
  none.kube.nodes = [pooled("small-1", "agents")];
  assert.equal(await up(["--yes"], none.io), 0, none.err.join("\n"));
  const zero = none.err.join("\n");
  assert.match(
    zero,
    /warning: no Sandbox node of the Node class "highmem" right now — a Sandbox of workflow "big" stays Pending until one appears:\n+ {2}small-1: label pool=agents is not the pool=highmem that sandbox\.nodeClasses\.highmem\.nodeSelector requires/,
  );
  assert.match(
    zero,
    /no Trial ran there: a node that joins later gets no Sandbox until the next `jr2 up` or `jr2 cluster prove`/,
  );
  assert.ok(
    none.kube.fenceChecks.every((p) => p.spec.nodeName === "small-1"),
    "a Trial there would wait for a node",
  );

  // The one node of the class has no Kata, beside a default node that has it: no Sandbox of "big" can run.
  const bare = mkWorld(await withClassedWorkspace(await mkInstance(CLASSED)));
  bare.kube.nodes = [pooled("small-1", "agents"), pooled("big-1", "highmem", false, "256Gi")];
  bare.kube.kataTrial["big-1"] = "the pod never started";
  assert.equal(await up(["--yes"], bare.io), 1);
  const said = bare.err.join("\n");
  assert.match(
    said,
    /refusing: no Sandbox node of the Node class "highmem" proves what a Sandbox of workflow "big" requires of its cluster \(ADR-0089\):\n+ {2}big-1, with /,
  );
  assert.doesNotMatch(said, /small-1, with/);
  assert.ok(
    bare.kube.fenceChecks.every((p) => p.metadata.namespace === "jr2-system"),
    "refused before the second point",
  );
});

test("one set whose Fence does not hold refuses the converge, naming its Node class (ADR-0084)", async () => {
  const w = mkWorld(await withClassedWorkspace(await mkInstance(CLASSED)));
  w.kube.nodes = [pooled("small-1", "agents"), pooled("big-1", "highmem", true, "256Gi")];
  w.kube.fenceAnswers = (t) => w.kube.fenceChecks.at(-1)!.spec.nodeName === "big-1" && t.host === "10.96.0.1";
  assert.equal(await up(["--yes"], w.io), 1);
  assert.match(
    w.err.join("\n"),
    /refusing: no Sandbox node of the Node class "highmem" proves what a Sandbox of workflow "big" requires[\s\S]*big-1, with the RuntimeClass kata-jr2: fence: /,
  );
  assert.ok(!w.kube.applied.some(isInstanceList), "the Instance is not applied");
});

test("a Node class that the config does not map is refused before anything is applied (ADR-0052)", async () => {
  const w = mkWorld(await withClassedWorkspace(await mkInstance(CLASSED), "himem"));
  assert.equal(await up(["--yes"], w.io), 1);
  assert.match(
    w.err.join("\n"),
    /refusing: workflow "big" has a workspace\(\) of the Node class "himem", and sandbox\.nodeClasses of jr2\.config\.ts maps "highmem", "spare"/,
  );
  assert.deepEqual(w.kube.applied, []);
});

/** The agent-sandbox install, as applied: its List of objects. */
function agentSandboxApplied(w: World): Array<Record<string, any>> | undefined {
  const m = w.kube.applied.find((a) => a.includes('"jr2.dev/agent-sandbox":'));
  return m ? (JSON.parse(m) as { items: Array<Record<string, any>> }).items : undefined;
}

test("a first converge with a Workspace installs agent-sandbox and its policy under the question, before the instance List (ADR-0019, ADR-0021)", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  w.kube.objects.delete("/customresourcedefinition/sandboxes.agents.x-k8s.io");
  w.kube.objects.delete("agent-sandbox-system/deployment/agent-sandbox-controller");
  w.kube.sandboxPolicies = false;
  assert.equal(await up(["--yes"], w.io), 0);
  const said = w.err.join("\n");
  // The list names each part and what the controller can do; the question names the install.
  assert.match(said, /agent-sandbox: this converge installs the lifecycle controller of each Sandbox/);
  assert.match(said, new RegExp(`agent-sandbox ${AGENT_SANDBOX_VERSION}, from the core manifest that the CLI ships`));
  assert.match(said, /The controller can make pods in each namespace of the cluster/);
  assert.match(said, /the ValidatingAdmissionPolicy jr2-sandbox-created-once/);
  // The core manifest only, each object marked as jr2's, applied server-side, the controller pinned by digest
  // with the cache scoped to agent-sandbox's own label, and waited on.
  const items = agentSandboxApplied(w)!;
  assert.deepEqual(items.map((i) => i.kind).sort(), [
    "ClusterRole",
    "ClusterRoleBinding",
    "CustomResourceDefinition",
    "Deployment",
    "Namespace",
    "Service",
    "ServiceAccount",
  ]);
  assert.ok(items.every((i) => i.metadata.annotations["jr2.dev/agent-sandbox"] === AGENT_SANDBOX_VERSION));
  assert.deepEqual(w.kube.agentSandboxApplies, ["server-side"]);
  const controller = items.find((i) => i.kind === "Deployment")!.spec.template.spec.containers[0];
  assert.match(
    controller.image,
    /^registry\.k8s\.io\/agent-sandbox\/agent-sandbox-controller:v[\d.]+@sha256:[0-9a-f]{64}$/,
  );
  assert.ok(controller.args.includes("--cache-label-selectors=true"));
  assert.ok(w.kube.rollouts.includes("agent-sandbox-system/agent-sandbox-controller"));
  // The policies, bound to the namespaces of the Instances.
  const policies = w.kube.applied.find((a) => a.includes('"name":"jr2-sandbox-created-once"'))!;
  const bindings = (JSON.parse(policies) as { items: Array<Record<string, any>> }).items.filter(
    (i) => i.kind === "ValidatingAdmissionPolicyBinding",
  );
  assert.deepEqual(
    bindings.map((b) => [b.metadata.name, b.spec.matchResources.namespaceSelector]),
    [["jr2-sandbox-created-once", { matchExpressions: [{ key: "jr2.dev/instance", operator: "Exists" }] }]],
  );
  // The policy is in place before the instance List, whose Orchestrator makes the first Workspace.
  const instanceList = w.kube.applied.findIndex(isInstanceList);
  const policyApply = w.kube.applied.indexOf(policies);
  assert.ok(policyApply < instanceList, `the policy, then the instance List: ${[policyApply, instanceList]}`);
});

test("the question names the install of agent-sandbox, and of its policies, only when the converge installs it", () => {
  const pinned = AGENT_SANDBOX_VERSION;
  assert.equal(
    agentSandboxQuestion({ install: "install", pinned, policies: "install" }),
    "install agent-sandbox and its admission policies in the list above",
  );
  // The policies are there, and the controller is not: the list names the controller only, and so does the question.
  assert.equal(
    agentSandboxQuestion({ install: "install", pinned, policies: "present" }),
    "install agent-sandbox in the list above",
  );
  // Beside another owner's agent-sandbox, and with jr2's current install and a policy missing: the policies only.
  for (const install of ["foreign", "current"] as const) {
    const q = agentSandboxQuestion({ install, pinned, policies: "install" });
    assert.equal(q, "install jr2's admission policies of agent-sandbox in the list above");
    assert.doesNotMatch(q, /install agent-sandbox/);
  }
});

test("a converge that finds agent-sandbox and its policies asks nothing of them, and applies the policies again", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);
  assert.doesNotMatch(w.err.join("\n"), /agent-sandbox: this converge installs/);
  assert.equal(agentSandboxApplied(w), undefined, "jr2's install of the pinned version is not applied again");
  assert.ok(w.kube.applied.some((a) => a.includes('"name":"jr2-sandbox-created-once"')));
  assert.match(w.err.join("\n"), new RegExp(`agent-sandbox: ${AGENT_SANDBOX_VERSION} in place`));
});

test("an older agent-sandbox of jr2's is upgraded with no question, and a newer one is never downgraded", async () => {
  const older = mkWorld(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)));
  older.kube.setAgentSandbox("v1.0.1");
  assert.equal(await up(["--yes"], older.io), 0);
  assert.doesNotMatch(older.err.join("\n"), /agent-sandbox: this converge installs/);
  assert.match(older.err.join("\n"), new RegExp(`applying ${AGENT_SANDBOX_VERSION} .* over v1\\.0\\.1`));
  assert.ok(agentSandboxApplied(older));

  const newer = mkWorld(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)));
  newer.kube.setAgentSandbox("v9.0.0");
  assert.equal(await up(["--yes"], newer.io), 0);
  assert.equal(agentSandboxApplied(newer), undefined);
  assert.match(newer.err.join("\n"), /agent-sandbox: leaving v9\.0\.0 \(newer than this kit's/);
});

test("an agent-sandbox of another owner is used as it is, with its limit said, and one that lacks a field jr2 writes is refused before anything is applied (ADR-0019)", async () => {
  const used = mkWorld(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)));
  used.kube.setAgentSandbox("foreign");
  assert.equal(await up(["--yes"], used.io), 0);
  assert.equal(agentSandboxApplied(used), undefined, "another owner's install is never changed");
  assert.match(used.err.join("\n"), /the cluster's agent-sandbox is another owner's, and jr2 uses it as it is/);
  assert.match(used.err.join("\n"), new RegExp(`jr2 needs ${AGENT_SANDBOX_VERSION.replace(/\./g, "\\.")} or newer`));
  assert.ok(
    used.kube.applied.some((a) => a.includes('"name":"jr2-sandbox-created-once"')),
    "the policies, in each case",
  );

  const refused = mkWorld(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)));
  refused.kube.setAgentSandbox("foreign", ["podTemplate", "shutdownPolicy", "shutdownTime"]);
  await assert.rejects(up(["--yes"], refused.io), /its v1beta1 spec has no field service[\s\S]*Nothing was applied/);
  assert.deepEqual(refused.kube.applied, [], "refused before anything is applied");
});

test("an Instance with no Workspace installs nothing of agent-sandbox and makes no proof", async () => {
  const w = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  w.kube.objects.delete("/customresourcedefinition/sandboxes.agents.x-k8s.io");
  w.kube.sandboxPolicies = false;
  assert.equal(await up(["--yes"], w.io), 0);
  assert.equal(agentSandboxApplied(w), undefined);
  assert.ok(!w.kube.applied.some((a) => a.includes('"name":"jr2-sandbox-created-once"')));
});

/** jr2's record of the nodes (ADR-0085), as a `jr2 cluster init` of the cluster's admin wrote it: an entry of each node
 * of the world, with KVM. */
function recordedNodes(w: World): void {
  const at = "2026-12-01T10:00:00.000Z";
  w.kube.objects.set("jr2-system/configmap/jr2-kata-nodes", {
    metadata: { name: "jr2-kata-nodes", resourceVersion: "1" },
    // Each entry is of its node: by the node's uid and kernel version, as the fake's nodes report them.
    data: Object.fromEntries(
      w.kube.nodes.map((n) => [
        n.metadata.name,
        JSON.stringify({
          uid: `uid-${n.metadata.name}`,
          kernel: "6.6.87",
          kvm: "yes",
          vsockOk: true,
          vsock: [],
          shmBytes: 2 ** 34,
          at,
        }),
      ]),
    ),
  } as unknown as KubeObject);
}

/** The ConfigMap of the capability key's public half, as the cluster's admin made it beside the Secret (ADR-0051). */
function adminCapabilityKey(w: World): void {
  w.kube.objects.set("jr2-system/configmap/jr2-capability-key", {
    metadata: { name: "jr2-capability-key" },
    data: { public: Buffer.alloc(32, 1).toString("base64") },
  } as unknown as KubeObject);
}

test("operator.manage: false: jr2 up makes no pod in jr2-system and no node read, tries the Fence in its own namespace alone, writes no Proof, and goes by the Proofs on the nodes (ADR-0089)", async () => {
  const kit = await mkKit();
  const root = await withWorkspace(
    await mkInstance(`export default { name: "myinst", operator: { manage: false } };\n`),
  );
  const w = mkWorld(root, { kitDir: kit });
  adminCapabilityKey(w);
  recordedNodes(w);
  await proveNode(w);
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  const err = w.err.join("\n");
  assert.ok(!w.kube.applied.some((m) => m.includes("controller-manager")), "the operator layer is skipped");
  assert.match(err, /operator: skipped \(operator\.manage: false.*jr2 up wrote no Proof: .*`jr2 cluster prove`/);
  assert.deepEqual(trialPodsIn(w, "jr2-system"), []);
  assert.deepEqual(
    w.kube.fenceChecks.map((p) => p.metadata.namespace),
    ["myinst"],
  );
  assert.deepEqual([...new Set(trialPods(w))], ["jr2-fence-trial"]);
  assert.deepEqual(w.kube.patched, []);
  assert.ok(!w.built.some((b) => b.startsWith("build jr2-operator:")), "no pod runs the operator's image");
  assert.match(err, /^sandbox nodes: kind-test-control-plane$/m);
  assert.doesNotMatch(err, /nodes: not read/);
  assert.match(reportOf(w).lines[0]!, /^requirements: 1 Sandbox node, RuntimeClass kata-jr2$/);
});

test("operator.manage: false with no node that has the Proofs refuses, names each node, each Requirement and jr2 cluster prove, and applies nothing (ADR-0089)", async () => {
  const root = await withWorkspace(
    await mkInstance(`export default { name: "myinst", operator: { manage: false } };\n`),
  );
  const w = mkWorld(root);
  adminCapabilityKey(w);
  assert.equal(await up(["--yes"], w.io), 1);
  const err = w.err.join("\n");
  assert.match(err, /nodes: not read: jr2's record jr2-system\/jr2-kata-nodes has no entry of kind-test-control-plane/);
  assert.match(err, /refusing: no Sandbox node proves what a Sandbox of workflow "ws" requires/);
  assert.match(
    err,
    /^ {2}kind-test-control-plane, with the RuntimeClass kata-jr2: fence, kernel, node reach, limits, work: no Proof on the node$/m,
  );
  assert.match(err, /The cluster's admin runs `jr2 cluster prove`/);
  assert.deepEqual(w.kube.applied, [], "nothing applied");
  assert.deepEqual(w.kube.created, [], "nothing created");
});

test("operator.manage: false and Docker access with no Proof of privilege: the refusal names jr2 cluster prove, which writes it (ADR-0089)", async () => {
  const root = await withDocker(await mkInstance(`export default { name: "myinst", operator: { manage: false } };\n`));
  const w = mkWorld(root);
  adminCapabilityKey(w);
  recordedNodes(w);
  await proveNode(w);
  assert.equal(await up(["--yes"], w.io), 1);
  const err = w.err.join("\n");
  assert.match(err, /with the RuntimeClass kata-jr2: privilege, docker: no Proof on the node/);
  assert.match(err, /The cluster's admin runs `jr2 cluster prove`/);
  assert.match(err, /Or set `docker: false`/);
  assert.deepEqual(w.kube.applied, []);
});

test("the Fence in the Instance's namespace gates the converge and gives no Proof, also with operator.manage: false (ADR-0089)", async () => {
  for (const manage of [true, false]) {
    const w = mkWorld(
      await withWorkspace(await mkInstance(`export default { name: "myinst", operator: { manage: ${manage} } };\n`)),
    );
    if (!manage) {
      adminCapabilityKey(w);
      recordedNodes(w);
      await proveNode(w);
    }
    w.kube.fenceHoldsThere = false;
    w.kube.policies = [{ metadata: { name: "theirs" } }];
    assert.equal(await up(["--yes"], w.io), 1, `manage ${manage}`);
    assert.match(
      w.err.join("\n"),
      /refusing: the Fence does not hold in the namespace myinst .*[\s\S]*a NetworkPolicy of another owner[\s\S]*jr2 did not write: theirs/,
    );
    assert.ok(!w.kube.applied.some(isInstanceList));
    const label = proofLabel("fence", "kata-jr2");
    assert.equal(w.kube.nodes[0]!.metadata.labels![label], "full", "the namespace says nothing of the node");
  }
});

test("a Fence's Trial with no result on one node in the Instance's namespace tries the next node, and is no Fence that does not hold (ADR-0089)", async () => {
  const world = async (...nodes: string[]) => {
    const w = mkWorld(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)));
    w.kube.nodes = nodes.map((n) => pooled(n, "x"));
    return w;
  };
  const tried = (w: World) =>
    w.kube.fenceChecks.filter((p) => p.metadata.namespace === "myinst").map((p) => p.spec.nodeName as string);
  const one = await world("a", "b");
  one.kube.fenceUnreadThere.add("a");
  assert.equal(await up(["--yes"], one.io), 0, one.err.join(""));
  assert.deepEqual(tried(one), ["a", "a", "b"], "a two times, then b");
  assert.match(one.err.join("\n"), /the Trial gave no result, so jr2 tries the next node: {2}a, with/);
  // No node tells: the converge refuses, and does not say that the Fence does not hold.
  const none = await world("a", "b", "c", "d");
  for (const n of ["a", "b", "c", "d"]) none.kube.fenceUnreadThere.add(n);
  assert.equal(await up(["--yes"], none.io), 1);
  const text = none.err.join("\n");
  assert.match(text, /refusing: the Fence's Trial gave no result in the namespace myinst/);
  for (const n of ["a", "b", "c"]) assert.match(text, new RegExp(`^ {2}${n}, with the RuntimeClass kata-jr2: `, "m"));
  assert.doesNotMatch(text, /refusing: the Fence does not hold/);
  assert.ok(!tried(none).includes("d"), "three nodes of a selection at most");
  assert.ok(!none.kube.applied.some(isInstanceList));
  // A target that answers is a result: no other node is asked.
  const open = await world("a", "b");
  open.kube.fenceHoldsThere = false;
  assert.equal(await up(["--yes"], open.io), 1);
  assert.deepEqual(tried(open), ["a"]);
});

test("the Fence's Trial in the Instance's namespace also takes the RuntimeClass where only the Sandboxes with Docker access land (ADR-0089)", async () => {
  const w = mkWorld(await withDocker(await mkInstance(`export default { name: "myinst" };\n`)));
  w.kube.nodes = ["a", "b"].map((n) => pooled(n, "x"));
  w.kube.runtimeClasses.push({ metadata: { name: "plain" }, handler: "plain" });
  w.kube.set("jr2-system", "configmap", "jr2-cluster", {
    metadata: { name: "jr2-cluster", resourceVersion: "1" } as KubeObject["metadata"],
    data: { version: "1", runtimeClasses: "plain\nkata-jr2" },
  } as never);
  w.kube.admission.refusal = ((of) => (o: any, as?: string) =>
    o.spec?.runtimeClassName === "plain" ? "a webhook refuses privilege there" : of(o, as))(
    w.kube.admission.refusal.bind(w.kube.admission),
  );
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  assert.deepEqual(
    new Set(
      w.kube.fenceChecks.filter((p) => p.metadata.namespace === "myinst").map((p) => p.spec.runtimeClassName as string),
    ),
    new Set(["plain", "kata-jr2"]),
  );
});

test("no pod of the Instance's namespace runs a Trial that gives a Proof (ADR-0089)", async () => {
  const w = mkWorld(await withDocker(await mkInstance(`export default { name: "myinst" };\n`)));
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  assert.deepEqual([...new Set(trialPodsIn(w, "myinst"))], ["jr2-fence-trial"]);
  const patchedAt = w.err.join("\n").indexOf("fence: a Trial in the namespace myinst");
  assert.ok(patchedAt > 0);
  assert.equal(w.kube.patched.length, 2, "the Proof of the kernel, then each one, before the Trial of the namespace");
});

test("a namespace that admits a privileged pod on the node's kernel at `restricted` refuses the converge (ADR-0089)", async () => {
  const w = mkWorld(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)));
  const refusal = w.kube.admission.refusal.bind(w.kube.admission);
  w.kube.admission.refusal = (o, as) =>
    o.metadata.namespace === "myinst" && o.kind === "Pod" ? "a webhook refuses it" : refusal(o, as);
  assert.equal(await up(["--yes"], w.io), 1);
  assert.match(
    w.err.join("\n"),
    /refusing: the limits of a pod do not hold in the namespace myinst .*a webhook refuses it/,
  );
  assert.ok(!w.kube.applied.some(isInstanceList));
});

test("the operator's bound that is not proven stops the converge before the operator is applied (ADR-0001, ADR-0089)", async () => {
  const w = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  w.kube.admission.refuseOperator =
    'Error from server (Forbidden): serviceaccounts "jr2-controller-manager" is forbidden: User "dev" cannot impersonate resource "serviceaccounts"';
  assert.equal(await up(["--yes"], w.io), 1);
  assert.match(
    w.err.join("\n"),
    /refusing: jr2 cannot show that the operator writes only .*Give it the verb impersonate/,
  );
  assert.ok(!w.kube.applied.some((m) => m.includes("kind: CustomResourceDefinition")), "no operator");
});

test("each fault of one node leaves that node out: a /dev/shm that is too small, and a node that gives no read (ADR-0089)", async () => {
  const w = kataOnQemu(mkWorld(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`))));
  w.kube.nodes = ["a", "b", "c"].map((n) => pooled(n, "x"));
  w.kube.shm = { b: 64 * 2 ** 20 };
  w.kube.unreadNodes.add("c");
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  const err = w.err.join("\n");
  assert.match(err, /^sandbox nodes: a$/m);
  assert.match(err, /^ {2}left out: b: \/dev\/shm holds 64 MiB/m);
  assert.match(err, /^ {2}left out: c: .*jr2 cannot read the node/m);
  const label = proofLabel("fence", "kata-jr2");
  assert.equal(w.kube.nodes[1]!.metadata.labels![label], "full", "the Size is of this Instance, so the Proof stays");
  assert.equal(w.kube.nodes[2]!.metadata.labels![label], undefined);
  // The operator reads the Proofs of b, and no /dev/shm: the facts that it composes from name b.
  assert.deepEqual(
    placementsOf(w).map((p) => p.leftOut),
    [{ "kata-jr2": ["b"] }],
  );
  // A size that the read did not give is no size that is large enough.
  const unread = kataOnQemu(mkWorld(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`))));
  unread.kube.nodes = ["a", "b"].map((n) => pooled(n, "x"));
  unread.kube.shm = { b: "unread" };
  assert.equal(await up(["--yes"], unread.io), 0, unread.err.join(""));
  assert.match(unread.err.join("\n"), /^ {2}left out: b: jr2 cannot read the size of \/dev\/shm \(EACCES\)/m);
  assert.deepEqual(placementsOf(unread)[0]!.leftOut, { "kata-jr2": ["b"] });
  // No other node: the converge refuses with the cause.
  const alone = kataOnQemu(mkWorld(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`))));
  alone.kube.shm = { [NODE]: 64 * 2 ** 20 };
  assert.equal(await up(["--yes"], alone.io), 1);
  assert.match(alone.err.join("\n"), /refusing: no Sandbox node proves[\s\S]*\/dev\/shm holds 64 MiB/);
  // Cloud Hypervisor keeps no memory of a VM in /dev/shm, so the same node stays (ADR-0085).
  const clh = mkWorld(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)));
  clh.kube.shm = { [NODE]: 64 * 2 ** 20 };
  assert.equal(await up(["--yes"], clh.io), 0, clh.err.join(""));
  assert.doesNotMatch(clh.err.join("\n"), /\/dev\/shm holds/);
});

test("`jr2 up` keeps the capability key that exists and applies its public half as a ConfigMap; with operator.manage: false it reads that ConfigMap alone, or fails with its name (ADR-0051)", async () => {
  const { manifest, publicKey } = newCapabilityKey("jr2-system");
  const data = Object.fromEntries(
    Object.entries((manifest as { stringData: Record<string, string> }).stringData).map(([k, v]) => [
      k,
      Buffer.from(v).toString("base64"),
    ]),
  );
  const existing = { ...manifest, stringData: undefined, data } as unknown as KubeObject;
  const cacheKey = (w: World) =>
    JSON.parse((appliedObjects(w).get("ConfigMap/jr2-repo-cache")!.data as Record<string, string>)["config.json"]!)
      .capabilityKey;
  const configMap = {
    metadata: { name: CAPABILITY_KEY_CONFIGMAP },
    data: { public: publicKey },
  } as unknown as KubeObject;
  /** Each read of a Secret of jr2-system that the converge makes. */
  const secretReads = (w: World) => {
    const reads: string[] = [];
    const get = w.kube.getJson.bind(w.kube);
    w.kube.getJson = (async (opts: { kind: string; name: string; namespace?: string }) => {
      if (opts.kind.toLowerCase() === "secret" && opts.namespace === "jr2-system") reads.push(opts.name);
      return get(opts);
    }) as typeof w.kube.getJson;
    return reads;
  };

  // Managed: the Secret is there, so it is kept, the cache gets its public half, and the ConfigMap is applied from it.
  const managed = mkWorld(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)));
  managed.kube.objects.set("jr2-system/secret/jr2-capability-key", existing);
  assert.equal(await up(["--yes"], managed.io), 0);
  assert.equal(managed.kube.objects.get("jr2-system/secret/jr2-capability-key"), existing, "never replaced");
  assert.ok(!managed.kube.applied.some((m) => m.includes('jr2-capability-key","namespace') && m.includes("Secret")));
  assert.equal(cacheKey(managed), publicKey);
  const published = appliedObjects(managed).get(`ConfigMap/${CAPABILITY_KEY_CONFIGMAP}`);
  assert.deepEqual(published, capabilityKeyConfigMap("jr2-system", publicKey), "the ConfigMap agrees with the Secret");

  // Not managed: the public half of the ConfigMap that the cluster's admin made; no Secret of jr2-system is read.
  const root = await withWorkspace(
    await mkInstance(`export default { name: "myinst", operator: { manage: false } };\n`),
  );
  const own = mkWorld(root);
  recordedNodes(own);
  await proveNode(own);
  own.kube.objects.set("jr2-system/secret/jr2-capability-key", existing);
  own.kube.objects.set(`jr2-system/configmap/${CAPABILITY_KEY_CONFIGMAP}`, configMap);
  const ownReads = secretReads(own);
  assert.equal(await up(["--yes"], own.io), 0);
  assert.equal(cacheKey(own), publicKey);
  assert.deepEqual(ownReads, [], "jr2 up reads no Secret of jr2-system with operator.manage: false");
  assert.ok(
    !own.kube.created.includes("jr2-system/secret/jr2-capability-key"),
    "jr2 up makes no key it does not manage",
  );
  assert.equal(appliedObjects(own).get(`ConfigMap/${CAPABILITY_KEY_CONFIGMAP}`), undefined, "nor its ConfigMap");

  // Not managed, and no ConfigMap (the Secret alone is there): the converge fails before the cache, names the
  // ConfigMap, and says what the cluster's admin makes.
  for (const [what, have] of [
    ["the Secret alone", { secret: existing }],
    ["a ConfigMap whose public is not 32 bytes", { configMap: { data: { public: "c2hvcnQ=" } } }],
  ] as const) {
    const none = mkWorld(root);
    recordedNodes(none);
    await proveNode(none);
    if ("secret" in have) none.kube.objects.set("jr2-system/secret/jr2-capability-key", have.secret);
    if ("configMap" in have) {
      none.kube.objects.set(
        `jr2-system/configmap/${CAPABILITY_KEY_CONFIGMAP}`,
        have.configMap as unknown as KubeObject,
      );
    }
    const noneReads = secretReads(none);
    assert.equal(await up(["--yes"], none.io), 1, what);
    const said = none.err.join("\n");
    assert.match(said, /refusing: the ConfigMap jr2-capability-key of jr2-system/, what);
    for (const fact of ["the Secret", "`private.pem`", "the ConfigMap", "`public`"]) {
      assert.ok(said.includes(fact), `${what}: the refusal does not name ${fact}`);
    }
    // The packaged manifest's Deployment makes no pod with no PriorityClass jr2-control (D-6): the refusal names it.
    assert.match(
      said,
      /runs under the PriorityClass jr2-control, and makes no pod while it does not exist .*jr2 up makes it\./,
    );
    assert.deepEqual(noneReads, [], `${what}: no Secret of jr2-system is read`);
    assert.equal(appliedObjects(none).get("ConfigMap/jr2-repo-cache"), undefined, what);
  }

  // Not managed, and the cluster refuses the read of the ConfigMap: the refusal says that jr2 cannot read it and what
  // the cluster's admin grants, and does not say that it is absent.
  const refused = mkWorld(root);
  recordedNodes(refused);
  await proveNode(refused);
  refused.kube.objects.set(`jr2-system/configmap/${CAPABILITY_KEY_CONFIGMAP}`, configMap);
  const list = refused.kube.listJson.bind(refused.kube);
  refused.kube.listJson = (async (opts: Parameters<typeof list>[0]) => {
    if (opts.kind === "configmap" && opts.fieldSelector === `metadata.name=${CAPABILITY_KEY_CONFIGMAP}`) {
      throw new Error('Error from server (Forbidden): configmaps is forbidden: User "dev" cannot list resource');
    }
    return list(opts);
  }) as typeof refused.kube.listJson;
  assert.equal(await up(["--yes"], refused.io), 1);
  const said = refused.err.join("\n");
  assert.match(said, /refusing: jr2 cannot read the ConfigMap jr2-capability-key of jr2-system \(.*Forbidden/);
  assert.match(said, /`list` on ConfigMaps in jr2-system/);
  assert.doesNotMatch(said, /is absent/);
  assert.equal(appliedObjects(refused).get("ConfigMap/jr2-repo-cache"), undefined);
});

test("the TSDoc of operator.manage, the source of the config Reference, names the Secret and the ConfigMaps that operator.manage: false needs, and what it does of the Requirements (ADR-0051, ADR-0089)", async () => {
  const source = await readFile(join(REPO_ROOT, "packages", "orchestrator", "src", "config", "config.ts"), "utf8");
  const doc = /\/\*\*((?:(?!\*\/)[\s\S])*)\*\/\s*manage\?: boolean;/.exec(source)?.[1];
  assert.ok(doc !== undefined, "no TSDoc on operator.manage");
  for (const fact of [
    `Secret \`${CAPABILITY_KEY_SECRET}\``,
    `ConfigMap \`${CAPABILITY_KEY_CONFIGMAP}\``,
    "jr2-system",
    "`private.pem`",
    "`public`",
    "no right on the Secrets",
    // The policy that holds the admin's operator (ADR-0001), and the PriorityClass of the packaged manifest.
    "`jr2-operator-boundary`",
    "`jr2 cluster init` applies both",
    "PriorityClass `jr2-control`",
    // The Requirements with operator.manage: false (ADR-0089): no Trial, no Proof written, three ConfigMaps read.
    "makes no pod and writes no object in `jr2-system`",
    "runs no Trial",
    "`jr2-cluster`",
    "`jr2-kata-nodes`",
    "`jr2 cluster init`",
    "`jr2 cluster prove`",
    "needs `patch` on nodes",
  ]) {
    assert.ok(doc.includes(fact), `the TSDoc of operator.manage does not name ${fact}`);
  }
});

test("live workspaces on an older image are reported, from both pods of each pair, and nothing re-images them", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const first = mkWorld(root);
  assert.equal(await up(["--yes"], first.io), 0);
  const refs = imagesOf(first);

  // Two pairs from an older Assembly, as the operator composes them: the Sandbox CR's template (the guest agent's
  // `jr2-install`, the Sandbox Image's `preflight` and `sandbox`) and the Custodian pod (`harness`, `proxy`,
  // `effector`). Pair b's Custodian runs this converge's Harness, which is not reported.
  const old = "jr2-sandbox-myinst-default:0ldc0ntent";
  const sandbox = (pair: string, guest: string) => ({
    metadata: { name: `ws-${pair}`, labels: { "jr2.dev/pair": pair } },
    spec: {
      podTemplate: {
        spec: {
          initContainers: [
            { name: "jr2-install", image: guest },
            { name: "preflight", image: old },
          ],
          containers: [{ name: "sandbox", image: old }],
        },
      },
    },
  });
  const custodian = (pair: string, harness: string) => ({
    metadata: { name: `custodian-${pair}`, labels: { "jr2.dev/pair": pair } },
    spec: {
      containers: [
        { name: "harness", image: harness },
        { name: "proxy", image: refs.proxy },
        { name: "effector", image: refs.kit.effector },
      ],
    },
  });
  const w = mkWorld(root);
  w.kube.sandboxes = [sandbox("a", "jr2-guest:0ld"), sandbox("b", refs.kit.guest)];
  w.kube.custodianPods = [custodian("a", "jr2-harness:0ld"), custodian("b", refs.harness)];
  assert.equal(await up(["--yes"], w.io), 0);
  const err = w.err.join("\n");
  assert.match(err, /2 running workspace\(s\) keep `jr2-sandbox-myinst-default:0ldc0ntent`/);
  assert.match(err, /1 running workspace\(s\) keep `jr2-guest:0ld`/);
  assert.match(err, /1 running workspace\(s\) keep `jr2-harness:0ld`/);
  assert.equal(err.match(/running workspace\(s\) keep/g)?.length, 3, `only the older images are reported:\n${err}`);
  assert.match(err, /delete those runs to re-image/);
  // By the name of each object: the name of a Trial's NetworkPolicy has 12 random letters before `-sandbox`, and in one
  // run of 676 they end in `ws`.
  const live = new Set(["ws-a", "ws-b", "custodian-a", "custodian-b"]);
  assert.deepEqual(
    w.kube.deleted.filter((d) => live.has(d.split("/").pop()!)),
    [],
    "a running Workspace is never touched (ADR-0021)",
  );

  // A cluster with no agent-sandbox has no Sandbox, and jr2 up prints no line for it: jr2 installs agent-sandbox only
  // for an Instance with a Workspace (ADR-0001), so each converge of an Instance with none meets that cluster.
  const noCrd = mkWorld(root);
  noCrd.kube.sandboxListFails =
    'Command failed: kubectl --namespace myinst get sandboxes.agents.x-k8s.io -o json\nerror: the server doesn\'t have a resource type "sandboxes"\n';
  assert.equal(await up(["--yes"], noCrd.io), 0);
  assert.doesNotMatch(noCrd.err.join("\n"), /workspaces: could not be listed/);

  // Each other failure of the read is informational: it gives a line, and the converge still succeeds.
  const forbidden = mkWorld(root);
  forbidden.kube.sandboxListFails = "sandboxes.agents.x-k8s.io is forbidden";
  assert.equal(await up(["--yes"], forbidden.io), 0);
  assert.match(
    forbidden.err.join("\n"),
    /workspaces: could not be listed \(sandboxes\.agents\.x-k8s\.io is forbidden\) — not re-imaged/,
  );
});

// --- the Assembly (ADR-0069): staged early, published last ----------------------------------------

/** A Workflow with one Query. */
async function withQuery(root: string): Promise<string> {
  await writeFile(
    join(root, "workflows", "ask.ts"),
    `import { http, jr2Setup, query } from ${JSON.stringify(KIT_SRC)};\nimport { z } from ${JSON.stringify(import.meta.resolve("zod"))};\n` +
      `const runs = http({ method: "GET", url: "https://api.test/runs", idempotent: true });\n` +
      `const count = query(async () => 1, { uses: { runs }, output: z.number() });\n` +
      `export const machine = jr2Setup({ events: [], actors: { count } })\n` +
      `  .createMachine({ id: "ask", initial: "idle", states: { idle: {} } });\n`,
  );
  return root;
}

/** The converged facts that a converge wrote, as the operator reads them. */
const factsOf = (w: ReturnType<typeof mkWorld>): Converged | undefined => {
  const found = [...w.kube.objects].find(([k]) => k.startsWith("myinst/configmap/jr2-converged-"));
  return found && JSON.parse((found[1] as unknown as { data: Record<string, string> }).data["converged.json"]!);
};

test("a Query with no Workspace: jr2 up writes the converged ConfigMap, because the operator makes the query pod from its image (ADR-0001, ADR-0090)", async () => {
  const w = mkWorld(await withQuery(await mkInstance(`export default { name: "myinst" };\n`)));
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  const facts = factsOf(w)!;
  assert.deepEqual(facts.workspaces, {});
  assert.deepEqual(Object.keys(facts.functions!), ["image"], "no Script, so no pool");
  assert.equal(facts.functions!.image, imagesOf(w).orchestrator);
  assert.ok(facts.clusterCidrs.length > 0 && facts.kit.guest.image !== "");
  const none = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  assert.equal(await up(["--yes"], none.io), 0);
  assert.equal(factsOf(none), undefined);
});

test("a Script: the converged ConfigMap has the pool of its Workspace's selection, and jr2 up prints it (ADR-0052)", async () => {
  const root = await withFunctions(await mkInstance(`export default { name: "myinst" };\n`), { script: true });
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  const facts = factsOf(w)!;
  assert.deepEqual(facts.functions, {
    image: imagesOf(w).orchestrator,
    readyScriptPods: [{ size: 1, placement: Object.values(facts.workspaces)[0]!.placement }],
  });
  assert.match(
    w.err.join("\n"),
    /^functions: ready script pods: 1 for the Instance's own nodes \(functions\.readyScriptPods, ADR-0052\)$/m,
  );
});

test("an Instance with a Query: jr2 up prints the size of the tree that each pod of a function gets, and one with no function prints none (ADR-0090)", async () => {
  const w = mkWorld(await withQuery(await mkInstance(`export default { name: "myinst" };\n`)), {
    bundleFiles: { ...STAGED_FILES, "images/big/blob": "x".repeat(40 << 20) },
  });
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  // `images/` is above the bound alone, and it does not count.
  assert.match(
    w.err.join("\n"),
    /functions: each script pod and each query pod gets the tree of the Assembly without images\/ and jr2\.config\.ts: [\d.]+ kB, and the most is 33\.6 MB \(ADR-0090\)/,
  );
  const none = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  assert.equal(await up(["--yes"], none.io), 0);
  assert.doesNotMatch(none.err.join("\n"), /functions:/);
});

test("a tree above the bound: jr2 up refuses it before it touches the cluster, and names the largest parts; an Instance with no function has no bound (ADR-0090)", async () => {
  const bundleFiles = {
    ...STAGED_FILES,
    "node_modules/@acme/huge/data.bin": "x".repeat(33 << 20),
    "node_modules/small/index.js": "x",
  };
  const w = mkWorld(await withQuery(await mkInstance(`export default { name: "myinst" };\n`)), { bundleFiles });
  assert.equal(await up(["--yes"], w.io), 1);
  assert.match(
    w.err.join("\n"),
    /refusing: the tree of the Assembly without images\/ and jr2\.config\.ts is 34\.6 MB \(\d+ bytes\), and the most is 33\.6 MB \(33554432 bytes\).*Its largest parts: node_modules\/@acme\/huge \(34\.6 MB\), .*move it out of the folder of the Instance, or, when the Instance is a member of a pnpm workspace .*Nothing was applied\./,
  );
  assert.deepEqual(w.kube.applied, [], "nothing applied");
  const none = mkWorld(await mkInstance(`export default { name: "myinst" };\n`), { bundleFiles });
  assert.equal(await up(["--yes"], none.io), 0, none.err.join("\n"));
});

/** The hash `jr2 up` staged, off its own narration. */
function stagedHash(w: World): string {
  const hash = /assembly: ([0-9a-f]{12}) \(kit v/.exec(w.err.join("\n"))?.[1];
  assert.ok(hash, `jr2 up narrated the staged Assembly:\n${w.err.join("\n")}`);
  return hash;
}

test("the Deployment runs the Orchestrator Kit image and carries no content hash (ADR-0069)", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);
  const deployment = deploymentOf(w);
  const container = deployment.spec.template.spec.containers[0];
  assert.equal(container.image, `ghcr.io/snapwich/jr2-orchestrator:${KIT_VERSION}`, "the published Kit ref");
  assert.deepEqual(
    Object.keys(deployment.metadata.labels).sort(),
    ["app.kubernetes.io/managed-by", "jr2.dev/instance", "jr2.dev/version"],
    "no content-hash label: the Assembly hash is an Orchestrator fact",
  );
  assert.ok(!container.env.some((e: { name: string }) => e.name === "JR2_CONTENT_HASH"), "and no content-hash env");
  const record = JSON.parse(deployment.metadata.annotations["jr2.dev/images"]);
  assert.equal(record.orchestrator, container.image, "the images record carries the Orchestrator's ref");
  assert.equal(imagesOf(w).orchestrator, container.image);

  // ADR-0069's main consequence: another Assembly is a publish, not a pod-template change. A
  // Workflow edit and an Instance dependency move the hash and leave the template as it was.
  await writeFile(
    join(root, "workflows", "note.ts"),
    `import { jr2Setup } from ${JSON.stringify(KIT_SRC)};\n` +
      `export const machine = jr2Setup({ events: [] }).createMachine({ id: "note", initial: "idle", states: { idle: {} } });\n`,
  );
  const next = mkWorld(root, { bundleFiles: { ...STAGED_FILES, "node_modules/dep/index.js": "export {};\n" } });
  next.orchestrator.current = { hash: stagedHash(w), kitVersion: KIT_VERSION };
  // The Instance Secret the first converge wrote, kept: a minted one would roll the pod by design.
  const kept = (
    JSON.parse(w.kube.applied.find(isInstanceList)!) as {
      items: Array<Record<string, any>>;
    }
  ).items.find((i) => i.kind === "Secret" && i.metadata.name === "jr2-instance")!;
  next.kube.set("myinst", "secret", "jr2-instance", {
    metadata: { name: "jr2-instance" },
    data: Object.fromEntries(
      Object.entries(kept.stringData as Record<string, string>).map(([k, v]) => [k, Buffer.from(v).toString("base64")]),
    ),
  });
  const code = await up(["--yes"], next.io);
  assert.notEqual(stagedHash(next), stagedHash(w), "another Assembly");
  assert.equal(code, 0, next.err.join("\n"));
  assert.equal(next.orchestrator.puts.length, 1, "published");
  assert.deepEqual(deploymentOf(next).spec.template, deployment.spec.template, "the pod template did not move");
});

test("the publish token is minted into the Instance Secret and read back from it, never from the environment", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  // A token in the environment is no way in (ADR-0069): an ingress-exposed Instance exposes no
  // publish door.
  const env = { JR2_PUBLISH_TOKEN: "from-env", JR2_TOKEN: "from-env", JR2_URL: "http://elsewhere.test" };
  const first = mkWorld(root, { env });
  assert.equal(await up(["--yes"], first.io), 0);
  const list = first.kube.applied.find(isInstanceList)!;
  const secret = (JSON.parse(list) as { items: Array<Record<string, any>> }).items.find(
    (i) => i.kind === "Secret" && i.metadata.name === "jr2-instance",
  )!;
  const minted = secret.stringData.JR2_PUBLISH_TOKEN as string;
  assert.match(minted, /^[0-9a-f]{48}$/, "minted on first converge");
  assert.notEqual(minted, secret.stringData.JR2_INSTANCE_TOKEN, "it is not the Instance token");
  assert.equal(first.orchestrator.puts.length, 1);
  assert.equal(first.orchestrator.puts[0]!.headers.authorization, `Bearer ${minted}`);
  assert.deepEqual(first.orchestrator.forwards, ["myinst/jr2-orchestrator:4000"], "over a port-forward, never JR2_URL");

  // A kept one is read back from the Secret the converge read, and published with.
  const kept = mkWorld(root, { env });
  kept.kube.set("myinst", "secret", "jr2-instance", {
    metadata: { name: "jr2-instance" },
    data: { JR2_PUBLISH_TOKEN: Buffer.from("pub-kept").toString("base64") },
  });
  assert.equal(await up(["--yes"], kept.io), 0);
  const keptList = kept.kube.applied.find(isInstanceList)!;
  const keptSecret = (JSON.parse(keptList) as { items: Array<Record<string, any>> }).items.find(
    (i) => i.kind === "Secret" && i.metadata.name === "jr2-instance",
  )!;
  assert.equal(keptSecret.stringData.JR2_PUBLISH_TOKEN, "pub-kept", "the token persists across converges");
  assert.equal(kept.orchestrator.puts[0]!.headers.authorization, "Bearer pub-kept");

  // A changed token rolls the Orchestrator: `envFrom` is read once per pod, so the pod template
  // carries a keyed digest of the Secret, and the digest reveals no token.
  const digestOf = (l: string): string => {
    const deployment = (JSON.parse(l) as { items: Array<Record<string, any>> }).items.find(
      (i) => i.kind === "Deployment" && i.metadata.name === "jr2-orchestrator",
    )!;
    return deployment.spec.template.metadata.annotations["jr2.dev/secret-digest"] as string;
  };
  assert.ok(digestOf(list), "the pod template carries the Secret's digest");
  assert.notEqual(digestOf(keptList), digestOf(list), "another publish token is another pod template");
  assert.ok(!digestOf(list).includes(minted) && !keptList.includes(`secret-digest":"pub-kept`));
  const again = mkWorld(root, { env });
  again.kube.set("myinst", "secret", "jr2-instance", {
    metadata: { name: "jr2-instance" },
    data: Object.fromEntries(
      Object.entries(keptSecret.stringData as Record<string, string>).map(([k, v]) => [
        k,
        Buffer.from(v).toString("base64"),
      ]),
    ),
  });
  assert.equal(await up(["--yes"], again.io), 0);
  assert.equal(
    digestOf(again.kube.applied.find(isInstanceList)!),
    digestOf(keptList),
    "the same Secret is the same pod template: a steady converge rolls nothing",
  );
});

test("GET /assembly first: the current Assembly is not published again; another is PUT with its headers", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`, "myinst", { coder: { model: "openai/gpt-x" } });
  const first = mkWorld(root);
  assert.equal(await up(["--yes"], first.io), 0);
  const hash = stagedHash(first);
  assert.deepEqual(
    first.orchestrator.requests.map((r) => r.method),
    ["GET", "PUT"],
    "a fresh namespace holds no current Assembly, so the converge publishes",
  );
  const put = first.orchestrator.puts[0]!;
  assert.equal(put.headers["content-type"], "application/x-tar");
  assert.equal(put.headers["jr2-kit-version"], KIT_VERSION);
  assert.equal(put.headers["jr2-assembly-hash"], hash);
  assert.ok(put.bytes > 0 && put.bytes % 512 === 0, `one ustar archive (got ${put.bytes} bytes)`);
  assert.equal(first.orchestrator.closed, 1, "the port-forward lives only as long as the publish");
  const said = first.err.join("\n");
  assert.match(said, new RegExp(`assembly: ${hash} is current — workflows: work`), "the door's workflows are printed");
  assert.ok(
    said.indexOf("assembly: publishing") > said.indexOf("Instance Effector:"),
    "published after every other layer",
  );
  assert.ok(said.indexOf("assembly: staging") < said.indexOf("kubernetes:"), "staged before any cluster read");

  const again = mkWorld(root);
  again.orchestrator.current = { hash, kitVersion: KIT_VERSION };
  assert.equal(await up(["--yes"], again.io), 0);
  assert.deepEqual(again.orchestrator.puts, [], "the hashes agree: nothing is sent");
  assert.match(again.err.join("\n"), new RegExp(`assembly: ${hash} \\(current — publish skipped\\)`));

  // Another Kit version under the same hash is not current: the door decides.
  const other = mkWorld(root);
  other.orchestrator.current = { hash, kitVersion: "0.0.1" };
  assert.equal(await up(["--yes"], other.io), 0);
  assert.equal(other.orchestrator.puts.length, 1);

  // --force publishes even when they agree; the door answers `unchanged`.
  const forced = mkWorld(root);
  forced.orchestrator.current = { hash, kitVersion: KIT_VERSION };
  assert.equal(await up(["--yes", "--force"], forced.io), 0);
  assert.equal(forced.orchestrator.puts.length, 1);
  assert.match(forced.err.join("\n"), /is current \(unchanged\)/);
});

test("a refused publish prints the door's report and fails the converge before the sweep", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const stale = image({ id: "sha256:old", tags: ["jr2-sandbox-myinst-default:0ld"], bytes: 1 });
  const w = mkWorld(root, { hostImages: [stale] });
  w.orchestrator.current = { hash: "0123456789ab", kitVersion: KIT_VERSION };
  w.orchestrator.refuse.push({
    status: 422,
    body: { error: "refused", report: ['workflow "work" leaves Agent "coder" open', "a second line"] },
  });
  assert.equal(await up(["--yes"], w.io), 1);
  const said = w.err.join("\n");
  assert.match(
    said,
    /refusing: the Orchestrator refused Assembly [0-9a-f]{12} \(HTTP 422\): refused — the previous Assembly is still current/,
  );
  assert.match(said, /^ {2}workflow "work" leaves Agent "coder" open$/m, "each report line is printed");
  assert.match(said, /^ {2}a second line$/m);
  assert.doesNotMatch(said, /converged —/, "the converge does not claim success");
  assert.deepEqual(
    w.built.filter((b) => b.startsWith("rmi-")),
    [],
    "and sweeps nothing",
  );
  assert.deepEqual(w.orchestrator.current, { hash: "0123456789ab", kitVersion: KIT_VERSION });

  const version = mkWorld(root);
  version.orchestrator.refuse.push({
    status: 409,
    body: { error: "the Assembly names Kit version 9.9.9; this Orchestrator is 0.3.0", kitVersion: {} },
  });
  assert.equal(await up(["--yes"], version.io), 1);
  assert.match(version.err.join("\n"), /HTTP 409\): the Assembly names Kit version 9\.9\.9/);
});

test("a publish waits until the Orchestrator reads the mounted ConfigMaps this converge applied (ADR-0069)", async () => {
  // A publish rolls no pod, so `jr2-images` reaches the process on the kubelet's period. The PUT waits for the digests `GET /assembly` reports to be the applied ones.
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const saved = { ...MAP_PROPAGATION };
  MAP_PROPAGATION.stepMs = 1;
  try {
    const w = mkWorld(root);
    // The first two reads see an earlier digest of `jr2-images`; the third sees this converge's.
    w.orchestrator.mounts = (n) => (n < 2 ? { ...appliedMounts(w), "jr2-images": "0ld" } : appliedMounts(w));
    assert.equal(await up(["--yes"], w.io), 0);
    assert.deepEqual(
      w.orchestrator.requests.map((r) => r.method),
      ["GET", "GET", "GET", "PUT"],
      "the PUT waits for the mount",
    );
    assert.match(w.err.join("\n"), /assembly: waiting for the kubelet to deliver jr2-images to the Orchestrator/);
    assert.deepEqual(Object.keys(appliedMounts(w)).sort(), ["jr2-caller-digests", "jr2-hook-digests", "jr2-images"]);

    // A mount that never refreshes refuses the converge, and nothing is sent.
    MAP_PROPAGATION.budgetMs = 5;
    const never = mkWorld(root);
    never.orchestrator.mounts = () => ({ ...appliedMounts(never), "jr2-images": "0ld" });
    assert.equal(await up(["--yes"], never.io), 1);
    assert.deepEqual(never.orchestrator.puts, []);
    assert.match(
      never.err.join("\n"),
      /refusing: after 0s the Orchestrator still reads an older jr2-images from its mount — the kubelet has not refreshed it; nothing was published, and the previous Assembly is still current\. Run `jr2 up` again/,
    );
  } finally {
    Object.assign(MAP_PROPAGATION, saved);
  }
});

test("`converged` waits until the Orchestrator has loaded the Caller and Hook digests this converge applied, also when the Assembly is current (ADR-0078)", async () => {
  // A new Caller token works only when the authenticator holds its digest, which the kubelet
  // delivers on its own period. So the converge waits for it, publish or no publish.
  const root = await mkInstance(
    `export default { name: "myinst", callers: { tokens: { ci: { may: { read: ["work"] } } } } };\n`,
  );
  const saved = { ...MAP_PROPAGATION };
  MAP_PROPAGATION.stepMs = 1;
  try {
    const first = mkWorld(root);
    assert.equal(await up(["--yes"], first.io), 0);
    const hash = stagedHash(first);

    // The Assembly is current: nothing is published, and the converge still waits for the digests.
    const w = mkWorld(root);
    w.orchestrator.current = { hash, kitVersion: KIT_VERSION };
    // The ConfigMaps are old for every read: a converge that publishes nothing does not wait for them.
    w.orchestrator.mounts = (n) => ({
      ...appliedMounts(w),
      "jr2-images": "0ld",
      ...(n < 2 ? { "jr2-caller-digests": "0ld" } : {}),
    });
    assert.equal(await up(["--yes"], w.io), 0);
    assert.deepEqual(w.orchestrator.puts, [], "the hashes agree: nothing is sent");
    assert.equal(w.orchestrator.gets, 3, "it asked until the digests were loaded");
    const said = w.err.join("\n");
    assert.match(said, /assembly: waiting for the kubelet to deliver jr2-caller-digests to the Orchestrator/);
    assert.ok(said.indexOf("waiting for the kubelet") < said.indexOf("converged —"), "before `converged`");
    assert.match(
      said,
      /caller token "ci": made — `jr2 caller token ci` prints it, and it works when `jr2 up` says converged/,
    );
    assert.ok(said.indexOf("orchestrator: applying") < said.indexOf('caller token "ci": made'), "made after the apply");

    // Digests that never load fail the converge, and say that the token does not work yet.
    MAP_PROPAGATION.budgetMs = 5;
    const never = mkWorld(root);
    never.orchestrator.current = { hash, kitVersion: KIT_VERSION };
    never.orchestrator.mounts = () => ({ ...appliedMounts(never), "jr2-hook-digests": "0ld" });
    assert.equal(await up(["--yes"], never.io), 1);
    const failed = never.err.join("\n");
    assert.match(
      failed,
      /refusing: after 0s the Orchestrator still reads an older jr2-hook-digests from its mount — the kubelet has not refreshed it; a Caller token or Hook secret that this converge wrote does not work yet\. Run `jr2 up` again/,
    );
    assert.doesNotMatch(failed, /converged —/);
  } finally {
    Object.assign(MAP_PROPAGATION, saved);
  }
});

test("a door refusal for a `file:` digest is final: no retry, one PUT", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const w = mkWorld(root);
  w.orchestrator.refuse.push({
    status: 422,
    body: {
      error: "refused",
      report: ["the Sandbox Image context file:///x (digest abc) is not in the image map — …"],
    },
  });
  assert.equal(await up(["--yes"], w.io), 1);
  assert.equal(w.orchestrator.puts.length, 1);
  assert.match(w.err.join("\n"), /digest abc\) is not in the image map/);
});

test("the Assembly is staged before any cluster spend: a second copy of a Kit package refuses with nothing applied", async () => {
  // ADR-0054's silent-empty-Menus failure, refused at staging (ADR-0069): the Orchestrator's image
  // ships xstate, so an Assembly that carries a second copy is refused, naming who nests it.
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const pkg = (name: string, version: string, dependencies: Record<string, string> = {}) =>
    JSON.stringify({ name, version, dependencies });
  const w = mkWorld(root, {
    bundleFiles: {
      "package.json": "{}",
      "node_modules/@jr2/orchestrator/package.json": pkg("@jr2/orchestrator", KIT_VERSION, { xstate: "^5" }),
      "node_modules/xstate/package.json": pkg("xstate", "5.0.0"),
      "node_modules/helper/package.json": pkg("helper", "1.0.0", { xstate: "^4" }),
      "node_modules/helper/node_modules/xstate/package.json": pkg("xstate", "4.0.0"),
    },
  });
  await assert.rejects(() => up(["--yes"], w.io), /second copy of a Kit package[\s\S]*helper/);
  assert.deepEqual(w.kube.applied, [], "not even the namespace");
  assert.equal(w.kube.versionReads, 0, "the cluster was never asked");
});

test("a staged Assembly that lacks a Workflow the walk loaded refuses before any cluster spend (ADR-0069)", async () => {
  // The walk loads the Instance folder; the door loads the Assembly. A Workflow the install did
  // not keep (a `files:` list that leaves it out) would publish without it, and `jr2 run` would
  // name it unknown after `converged`.
  const root = await mkInstance(`export default { name: "myinst" };\n`, "myinst", { coder: { model: "openai/gpt-x" } });
  const w = mkWorld(root);
  const bundle = w.io.build!.bundle;
  w.io.build = {
    ...w.io.build!,
    bundle: async (dir, out) => {
      await bundle(dir, out);
      await rm(join(out, "workflows", "work.ts"));
    },
  };
  assert.equal(await up(["--yes"], w.io), 1);
  assert.match(
    w.err.join("\n"),
    /refusing: the staged Assembly does not hold[^\n]*absent from the Assembly: workflows\/work\.ts[^\n]*`files:`/,
  );
  assert.deepEqual(w.kube.applied, [], "nothing applied");

  const extra = mkWorld(root, { bundleFiles: { ...STAGED_FILES, "workflows/stray.ts": "export {};\n" } });
  assert.equal(await up(["--yes"], extra.io), 1);
  assert.match(extra.err.join("\n"), /only in the Assembly: workflows\/stray\.ts/);
});

test("the Assembly hash addresses the stripped tree: an Instance dependency moves it, a Kit source does not", async () => {
  // The Kit closure is stripped (ADR-0069): its sources are the Orchestrator Kit image's content,
  // and an edit there moves that image's ref. An Instance dependency rides the Assembly.
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const hashWith = async (kit: string, dep: string): Promise<string> => {
    const w = mkWorld(root, {
      bundleFiles: {
        ...STAGED_FILES,
        "node_modules/@jr2/orchestrator/src/lease.ts": kit,
        "node_modules/@jr2/machines/src/coder.ts": dep,
      },
    });
    assert.equal(await up(["--yes"], w.io), 0);
    return stagedHash(w);
  };
  const before = await hashWith("export const renew = () => 1;\n", "export const a = 1;\n");
  assert.equal(
    await hashWith("export const renew = () => 2;\n", "export const a = 1;\n"),
    before,
    "a Kit edit is not Assembly content",
  );
  assert.notEqual(
    await hashWith("export const renew = () => 1;\n", "export const a = 2;\n"),
    before,
    "an Instance dependency is",
  );
});

test("an installed Instance with no workspace() needs no docker and no registry (ADR-0069)", async () => {
  // `npm i -g @jr2/cli && jr2 init && jr2 up`: the Kit images are published refs, the Workflows
  // ride the Assembly, and nothing is built. So a build port whose docker methods throw converges,
  // even on a cluster that is not kind and names no `registry`.
  const root = await mkInstance(`export default { name: "nodock" };\n`, "nodock", { coder: { model: "openai/gpt-x" } });
  const w = mkWorld(root);
  const called: string[] = [];
  const docker = (verb: string) => async (): Promise<never> => {
    called.push(verb);
    throw new Error(`docker ${verb} was called`);
  };
  w.io.build = {
    ...w.io.build!,
    build: docker("build"),
    push: docker("push"),
    kindLoad: docker("kind load"),
    hostImages: docker("image ls"),
    imageUser: docker("inspect"),
    buildablePlatforms: docker("buildx"),
  };
  w.kube.ctx = "gke-prod";
  assert.equal(await up(["--yes"], w.io), 0);
  assert.equal(w.orchestrator.puts.length, 1, "the Assembly was published");
  // The sweep's host listing is the one docker read, and it already degrades to a warning. A call
  // anywhere else that a caller caught would still show here.
  assert.match(w.err.join("\n"), /images: sweep skipped \(docker image ls was called\)/);
  assert.deepEqual(called, ["image ls"], "no docker call but the sweep's listing");
});

test("secret: token + signing key persist across re-runs; harness.env literals materialize", async () => {
  const root = await mkInstance(
    `export default { name: "myinst", harness: { env: [{ name: "API_KEY", value: "k123" }] } };\n`,
  );
  const w = mkWorld(root);
  w.kube.set("myinst", "secret", "jr2-instance", {
    metadata: { name: "jr2-instance" },
    data: { JR2_INSTANCE_TOKEN: Buffer.from("tok-old").toString("base64") },
  });

  assert.equal(await up(["--yes"], w.io), 0);
  const list = w.kube.applied.find(isInstanceList)!;
  const items = (JSON.parse(list) as { items: Array<Record<string, any>> }).items;
  const instance = items.find((i) => i.kind === "Secret" && i.metadata.name === "jr2-instance")!;
  assert.equal(instance.stringData.JR2_INSTANCE_TOKEN, "tok-old", "an existing token is kept (Sandboxes hold it)");
  assert.ok(instance.stringData.JR2_SIGNING_KEY, "a missing signing key is minted");
  // The Instance Harness's credentials are not in the Orchestrator's Secret (ADR-0076): its token
  // rides slot 0's Secret, and its Stand-ins `jr2-instance-harness-standins` (ADR-0084).
  assert.equal(instance.stringData.JR2_INSTANCE_HARNESS_TOKEN, undefined);

  // `harness.env` never reaches the Instance token's Secret (ADR-0013).
  assert.equal(instance.stringData.API_KEY, undefined, "config env values are not beside the Instance token");
});

test("`jr2 up` writes no jr2-harness-env when harness.env has no literal, and deletes the one that an earlier converge wrote (ADR-0076)", async () => {
  for (const root of [await mkInstance(`export default { name: "myinst" };\n`), await fullInstance()]) {
    const w = mkWorld(root);
    assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
    const names = appliedItems(w)
      .map(({ item }) => item)
      .filter((i) => i.kind === "Secret")
      .map((i) => i.metadata.name);
    assert.ok(!names.includes("jr2-harness-env"), "jr2-harness-env is not applied");
    assert.ok(w.kube.deleted.includes("myinst/secret/jr2-harness-env"), "jr2-harness-env is deleted");
  }
});

test("named Caller tokens: a value per name in its own Secret, kept across converges; the Orchestrator mounts only the digests; an undeclared name's Secret is deleted (ADR-0078)", async () => {
  const root = await mkInstance(
    `export default { name: "myinst", callers: { tokens: { ci: { may: { start: ["work"], read: ["work"] } } } } };\n`,
  );
  const w = mkWorld(root);
  // A token the config no longer declares, from an earlier converge.
  w.kube.set("myinst", "secret", "jr2-caller-gone", {
    metadata: { name: "jr2-caller-gone", labels: { "jr2.dev/caller-token": "gone" } },
    data: { token: Buffer.from("jr2c_gone").toString("base64") },
  });

  assert.equal(await up(["--yes"], w.io), 0);
  const items = (JSON.parse(w.kube.applied.find(isInstanceList)!) as { items: Array<Record<string, any>> }).items;
  const value = items.find((i) => i.kind === "Secret" && i.metadata.name === "jr2-caller-ci")!;
  const made = value.stringData.token as string;
  assert.match(made, /^jr2c_[A-Za-z0-9_-]{43}$/, "jr2c_ and 32 random bytes in base64url");
  assert.equal(value.metadata.labels["jr2.dev/caller-token"], "ci");
  const digests = items.find((i) => i.kind === "Secret" && i.metadata.name === "jr2-caller-digests")!;
  assert.deepEqual(JSON.parse(digests.stringData["digests.json"]), {
    ci: createHash("sha256").update(made).digest("hex"),
  });
  // No value in the Orchestrator's own Secret, and none in its env: the digests alone, mounted.
  const instance = items.find((i) => i.kind === "Secret" && i.metadata.name === "jr2-instance")!;
  assert.ok(!JSON.stringify(instance).includes(made));
  const pod = deploymentOf(w).spec.template.spec;
  assert.deepEqual(
    pod.containers[0].volumeMounts.find((m: { name: string }) => m.name === "callers"),
    { name: "callers", mountPath: "/etc/jr2/callers", readOnly: true },
  );
  assert.deepEqual(
    pod.volumes.find((v: { name: string }) => v.name === "callers"),
    { name: "callers", secret: { secretName: "jr2-caller-digests" } },
  );
  assert.ok(!JSON.stringify(pod).includes(made), "no value reaches the pod spec");
  assert.ok(w.kube.deleted.includes("myinst/secret/jr2-caller-gone"), "an undeclared name's Secret is deleted");
  assert.match(w.err.join(""), /caller token "ci": made/);
  assert.match(w.err.join(""), /caller token "gone": deleted/);

  // The next converge keeps the value the Secret holds.
  w.kube.set("myinst", "secret", "jr2-caller-ci", {
    metadata: { name: "jr2-caller-ci", labels: { "jr2.dev/caller-token": "ci" } },
    data: { token: Buffer.from(made).toString("base64") },
  });
  w.kube.applied.length = 0;
  assert.equal(await up(["--yes"], w.io), 0);
  const again = (JSON.parse(w.kube.applied.find(isInstanceList)!) as { items: Array<Record<string, any>> }).items;
  assert.equal(again.find((i) => i.metadata.name === "jr2-caller-ci")!.stringData.token, made);
});

/** A `"none"` Agent on the custom provider: the Instance Harness's pod claims the provider's key. */
const VLLM_ADVISOR: Record<string, FixtureAgent> = { advisor: { model: "vllm/qwen-x", workspace: "none" } };

// MCP (ADR-0079): a "none" Agent names a remote server. The Instance Harness's Custodian holds the
// server's secret, bound to the url's host in `authorization`; the `jr2-harness` ConfigMap carries the
// server by name, url and secret NAME; and a check pod lists the server's tools first, through its
// Custodian, with the Stand-in.
test("the MCP check's lines: the CLI reads what the Harness writes, and holds each list to the allowlists (ADR-0079)", () => {
  assert.equal(CHECK_MCP_SECONDS, harnessLines.PREFLIGHT_MCP_BUDGET_SECONDS, "one budget for each server");
  assert.equal(PREFLIGHT_MCP_ARG, harnessLines.PREFLIGHT_MCP_ARG);
  assert.equal(PREFLIGHT_LEVEL_ARG, harnessLines.PREFLIGHT_LEVEL_ARG);
  const many = Array.from({ length: 60 }, (_, i) => `tool_${String(i).padStart(2, "0")}`);
  const output = [
    "noise",
    harnessLines.mcpPreflightStart("slack"),
    harnessLines.mcpPreflightLine("slack", { kind: "listed", tools: ["a.b", "post"] }),
    harnessLines.mcpPreflightLine("down", { kind: "warn", reason: "connect\nECONNREFUSED" }),
    harnessLines.mcpPreflightLine("gone", { kind: "refused", reason: "401" }),
    // A list longer than one value's bound reads whole: each name is its own pair.
    harnessLines.mcpPreflightLine("wide", { kind: "listed", tools: many }),
    harnessLines.mcpPreflightLine("none", { kind: "listed", tools: [] }),
    "jr2.preflight mcp=bent result=listed tools=2 tool1=a",
    // A tool name past the bound is cut: it reads as a name that no allowlist can hold.
    harnessLines.mcpPreflightLine("long", { kind: "listed", tools: ["post", "x".repeat(400)] }),
    // A reason past the bound is written in parts, and reads whole.
    harnessLines.mcpPreflightLine("far", { kind: "warn", reason: `${"é".repeat(200)} the cause at the end` }),
    // A server's words in a value make no verdict of another server, and no list.
    harnessLines.mcpPreflightLine("liar", { kind: "warn", reason: "x\njr2.preflight mcp=slack result=listed tools=0" }),
    'jr2.preflight mcp=forged result=listed tools=1 tool1="a" b',
  ].join("\n");
  assert.deepEqual(mcpCheckStarts(output), new Set(["slack"]));
  assert.deepEqual(
    [...mcpCheckVerdicts(output)],
    [
      ["slack", { kind: "listed", tools: ["a.b", "post"] }],
      ["down", { kind: "warn", reason: "connect ECONNREFUSED" }],
      ["gone", { kind: "refused", reason: "401" }],
      ["wide", { kind: "listed", tools: many }],
      ["none", { kind: "listed", tools: [] }],
      ["bent", { kind: "fault", reason: "the check wrote a tool list that is not a list of names — a jr2 defect" }],
      ["long", { kind: "listed", tools: ["post", `${"x".repeat(300)}… (cut)`] }],
      ["far", { kind: "warn", reason: `${"é".repeat(200)} the cause at the end` }],
      ["liar", { kind: "warn", reason: "x jr2.preflight mcp=slack result=listed tools=0" }],
    ],
  );
  const slack = { server: "slack", url: "https://mcp.slack.example/mcp", secret: "SLACK_TOKEN" };
  const uses = [
    { workflow: "t", slot: "coder", server: "slack", tools: ["post", "delete"] },
    { workflow: "t", slot: "triage", server: "slack", tools: ["delete"] },
    { workflow: "t", slot: "all", server: "slack", tools: "*" as const },
    { workflow: "t", slot: "other", server: "notes", tools: ["x"] },
  ];
  assert.deepEqual(mcpVerdictLines(slack, { kind: "listed", tools: ["post", "read"] }, uses, "the check pod"), {
    said: [],
    faults: [
      'mcp: workflow "t": Agent "coder", workflow "t": Agent "triage" allowlists the tool "delete", which "slack" ' +
        "does not list — it lists: post, read (ADR-0079)",
    ],
  });
  assert.deepEqual(
    mcpVerdictLines(slack, { kind: "listed", tools: ["delete", "post"] }, uses, "the check pod").faults,
    [],
  );
  const open = { server: "open", url: "https://mcp.example/mcp" };
  assert.match(
    mcpVerdictLines(open, { kind: "refused", reason: "401" }, uses, "the check pod").faults[0]!,
    /needs a credential: give the server a `secret`/,
  );
});

test("checkPodsOf: a remote MCP server is listed by a check pod of the class whose Agents name it, which holds its secret; a stdio server is not (ADR-0079)", () => {
  const config: JR2Config = {
    mcp: {
      slack: { url: "https://mcp.slack.example/mcp", secret: "SLACK_TOKEN" },
      open: { url: "https://open.example/mcp" },
      notes: { command: "notes-mcp" },
    },
  };
  const binding = {
    name: "SLACK_TOKEN",
    source: { kind: "literal" as const },
    hosts: [{ host: "mcp.slack.example", port: 443, leaf: "x" }],
    headers: ["authorization"],
  };
  const pod = workspaceHeldPod({ workflow: "work", route: [] });
  const walk = {
    effects: [],
    workspaces: [
      {
        workflow: "work",
        pod: {
          route: [],
          models: ["anthropic/claude-haiku-5-5"],
          secrets: [],
          mcp: [
            { slot: "coder", path: [], entry: { server: "slack", tools: ["post"] } },
            { slot: "coder", path: [], entry: { server: "notes" } },
            { slot: "coder", path: [], entry: { server: "open", tools: "*" } },
          ],
        },
      },
    ],
  } as unknown as PlacementWalk;
  const [checkPod, ...rest] = checkPodsOf(config, walk, [{ pod, secrets: [binding], values: {} } as never]);
  assert.equal(rest.length, 0);
  assert.deepEqual(checkPod!.mcp, [
    { server: "open", url: "https://open.example/mcp" },
    { server: "slack", url: "https://mcp.slack.example/mcp", secret: "SLACK_TOKEN" },
  ]);
  assert.deepEqual(
    checkPod!.secrets.map((s) => s.name),
    ["SLACK_TOKEN"],
  );
});

test("jr2 up refuses an Agent's MCP server that the config does not declare, before anything is built (ADR-0079)", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`, "myinst", {
    advisor: { model: "vllm/qwen-x", workspace: "none", mcp: [{ server: "slack", tools: ["post"] }] },
  });
  const w = mkWorld(root);
  assert.notEqual(await up(["--yes"], w.io), 0);
  assert.match(
    w.err.join("\n"),
    /refusing: workflow "work": Agent "advisor" names the MCP server "slack", which the mcp block of jr2\.config\.ts declares no server — bind the Agent to a declared server where the Machine is registered: export const machine = customize\(<import>, \{ agents: \{ advisor: \{ mcp: \[\{ server: "<server>", tools: \["post"\] \}\] \} \} \}\)/,
  );
  assert.deepEqual(w.built, [], "nothing was built");
});

test("a known model key in harness.env or in an envFrom Secret is refused, naming the line to write (R1)", async () => {
  const inEnv = mkWorld(
    await mkInstance(
      `export default { name: "myinst", harness: { env: [{ name: "ANTHROPIC_API_KEY", value: "sk-x" }] } };\n`,
    ),
  );
  await assert.rejects(
    () => up(["--yes"], inEnv.io),
    /harness\.env\[0\] sets ANTHROPIC_API_KEY.*secrets: \[\{ name: "ANTHROPIC_API_KEY", value: process\.env\.ANTHROPIC_API_KEY \}\]/s,
  );

  const viaSecret = mkWorld(
    await mkInstance(`export default { name: "myinst", harness: { envFrom: [{ secretRef: { name: "team" } }] } };\n`),
  );
  viaSecret.kube.set("myinst", "secret", "team", { data: { OPENAI_API_KEY: "c2stb3BlbmFp", OTHER: "eA==" } } as never);
  await assert.rejects(
    () => up(["--yes"], viaSecret.io),
    /harness\.envFrom\[0\] loads Secret "team", which carries OPENAI_API_KEY/,
  );
  assert.ok(!viaSecret.kube.applied.some((m) => m.includes(`"kind":"List"`)), "refused before anything is applied");
});

test("a held secret's name that is a key of an envFrom Secret is refused, naming the Secret, the key and the held secret (R14)", async () => {
  // The Stand-ins are files (ADR-0076), so nothing in the Harness's env hides the key: the
  // Secret's real value would reach the Harness under the held secret's name (ADR-0059). The
  // custom provider's key is no model key, so R1 is silent.
  const config = (envFrom: string) =>
    `export default { name: "myinst", harness: { envFrom: [${envFrom}], provider: { id: "vllm", ` +
    `api: "openai-completions", baseUrl: "https://llm.corp.example/v1", secret: "VLLM_KEY" } }, ` +
    `secrets: [{ name: "VLLM_KEY", value: "sk-provider-value" }] };\n`;
  const plain = mkWorld(await mkInstance(config(`{ secretRef: { name: "team" } }`), "myinst", VLLM_ADVISOR));
  plain.kube.set("myinst", "secret", "team", { data: { OTHER: "eA==" } } as never);
  // The prefix decides the env name, as the kubelet writes it: JR2_PROVIDER_ + API_KEY.
  const prefixed = mkWorld(
    await mkInstance(
      config(`{ secretRef: { name: "team" } }, { prefix: "JR2_PROVIDER_", secretRef: { name: "keys" } }`),
      "myinst",
      VLLM_ADVISOR,
    ),
  );
  prefixed.kube.set("myinst", "secret", "team", { data: { OTHER: "eA==" } } as never);
  prefixed.kube.set("myinst", "secret", "keys", { data: { API_KEY: "eA==" } } as never);
  await assert.rejects(
    () => up(["--yes"], prefixed.io),
    (err: Error) => {
      // A prefix that makes JR2_ names is refused first: JR2_ names are jr2's own (ADR-0076). R14 for a
      // held name of the user's own is the test below.
      assert.match(err.message, /harness\.envFrom\[1\]\.prefix JR2_PROVIDER_ makes names of jr2's own/);
      assert.doesNotMatch(err.message, /sk-provider-value/, "never a value");
      return true;
    },
  );
  assert.ok(!prefixed.kube.applied.some(isInstanceList), "refused before the instance is applied");
  // A key that is no held secret's name is not refused.
  assert.equal(await up(["--yes"], plain.io), 0);
});

test("R14: a held secret of the user's own whose name is a key of an envFrom Secret is refused, by name, never a value", () => {
  const config = {
    harness: { envFrom: [{ secretRef: { name: "team" } }, { prefix: "GATEWAY_", secretRef: { name: "keys" } }] },
  } as JR2Config;
  const manifest = { secrets: [{ name: "GATEWAY_KEY" }] } as unknown as HeldManifest;
  const keys = new Map([
    ["secret/team", ["OTHER"]],
    ["secret/keys", ["KEY"]],
  ]);
  const refusal = envFromHeldRefusal(config, manifest, keys) ?? "";
  assert.match(refusal, /^harness\.envFrom\[1\] loads Secret "keys", whose key "KEY" is the env var GATEWAY_KEY/);
  assert.match(refusal, /GATEWAY_KEY is a held secret.*R14/);
  assert.equal(envFromHeldRefusal(config, manifest, new Map([["secret/team", ["OTHER"]]])), undefined);
});

test("R14: a key of a harness.envFrom ConfigMap that has a held secret's name is refused, as the operator refuses it", () => {
  const config = { harness: { envFrom: [{ configMapRef: { name: "team" } }] } } as JR2Config;
  const manifest = { secrets: [{ name: "LINEAR_TOKEN" }] } as unknown as HeldManifest;
  const refusal = envFromHeldRefusal(config, manifest, new Map([["configmap/team", ["LINEAR_TOKEN"]]])) ?? "";
  assert.match(
    refusal,
    /^harness\.envFrom\[0\] loads ConfigMap "team", whose key "LINEAR_TOKEN" is the env var LINEAR_TOKEN/,
  );
  assert.match(refusal, /Drop the key from ConfigMap "team".*R14/);
  // A Secret of the same name is another source: its keys do not count for the ConfigMap.
  assert.equal(envFromHeldRefusal(config, manifest, new Map([["secret/team", ["LINEAR_TOKEN"]]])), undefined);
});

test("caBundle: the PEM rides a jr2-ca ConfigMap; a missing file fails loudly", async () => {
  const config =
    `export default { name: "myinst", egress: ["vllm.internal"], harness: { caBundle: "ca.crt", ` +
    `provider: { id: "vllm", api: "openai-completions", baseUrl: "https://vllm.internal/v1" } } };\n`;
  const pem = "-----BEGIN CERTIFICATE-----\nfake\n-----END CERTIFICATE-----\n";

  const root = await mkInstance(config, "myinst", { coder: { model: "vllm/qwen-x", workspace: "none" } });
  await writeFile(join(root, "ca.crt"), pem);
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);

  // A ConfigMap, not a Secret — CA certs are public data (ADR-0020). Its own manifest, applied
  // server-side and FIRST, and it holds the caBundle and the roots with the caBundle: a held secret adds nothing to it.
  const cm = JSON.parse(w.kube.applied[w.kube.applied.findIndex((m) => m.includes(`"name":"jr2-ca"`))]!);
  assert.equal(cm.kind, "ConfigMap");
  assert.deepEqual(Object.keys(cm.data).sort(), ["ca.crt", "roots.crt"]);
  assert.equal(cm.data["ca.crt"], pem);
  assert.ok(cm.data["roots.crt"].endsWith(pem), "roots.crt ends with the caBundle");
  assert.ok(!w.kube.deleted.includes("myinst/configmap/jr2-ca"));
  assert.ok(
    w.kube.applied.findIndex((m) => m.includes(`"name":"jr2-ca"`)) < w.kube.applied.findIndex(isInstanceList),
    "the trust exists before any pod of the Instance that mounts it",
  );
  const missing = mkWorld(await mkInstance(config, "missing"));
  await assert.rejects(() => up(["--yes"], missing.io), /caBundle.*relative to the instance folder/s);
});

test("egress (ADR-0084): a keyless endpoint at an address converges with no entry, and the Instance Harness has no list", async () => {
  const provider = `provider: { id: "vllm", api: "openai-completions", baseUrl: "http://10.0.0.5:8000/v1" }`;
  const config = `export default { name: "myinst", egress: ["github.com"], harness: { ${provider} } };\n`;
  const root = await mkInstance(config, "myinst", { coder: { model: "vllm/qwen-x", workspace: "none" } });
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  // The Instance Custodian has no Sandbox, so it takes no entry of the author's.
  const cm = appliedObjects(w).get("ConfigMap/jr2-instance-custodian")!;
  assert.deepEqual(JSON.parse(cm.data["proxy.json"]).egress, []);

  // With no `egress` at all, the same converge passes: the Custodian calls the model.
  const bare = `export default { name: "myinst", harness: { ${provider} } };\n`;
  const plain = mkWorld(await mkInstance(bare, "myinst", { coder: { model: "vllm/qwen-x", workspace: "none" } }));
  assert.equal(await up(["--yes"], plain.io), 0, plain.err.join("\n"));
  assert.ok(plain.kube.applied.some(isInstanceList), "the Instance is applied");
});

test("a provider key bound to an address is refused before anything is applied: proxy binds a Held secret to a DNS name alone (ADR-0059)", async () => {
  // `proxy` refuses an address as the host of a Held secret at its load, so a check pod or a Custodian that holds the
  // key would crash at its start. `jr2 up` refuses the config first, with the Instance check.
  for (const [baseUrl, host] of [
    ["https://172.22.2.164:8000/v1", "172.22.2.164:8000"],
    ["https://172.22.2.164/v1", "172.22.2.164"],
    ["https://[fd00::5]:8000/v1", "[fd00::5]:8000"],
    ["https://[fd00::5]/v1", "fd00::5"],
  ] as const) {
    const config =
      `export default { name: "myinst", harness: { provider: { id: "vllm", api: "openai-completions", ` +
      `baseUrl: "${baseUrl}", secret: "VLLM_KEY" } }, secrets: [{ name: "VLLM_KEY", value: "sk-provider-value" }] };\n`;
    const w = mkWorld(await mkInstance(config, "myinst", VLLM_ADVISOR));
    assert.equal(await up(["--yes"], w.io), 1, baseUrl);
    const err = w.err.join("\n");
    assert.ok(
      err.includes(
        `refusing: harness.provider.baseUrl: the Held secret VLLM_KEY would go to ${host}, which is an ` +
          "address. The Custodian binds a Held secret to a DNS name only, and checks that name against the " +
          "certificate of the host. Serve it at a DNS name that its certificate names, or remove " +
          "harness.provider.secret: an endpoint with no key can be an address (ADR-0059)",
      ),
      err,
    );
    assert.doesNotMatch(err, /sk-provider-value/, "never a value");
    assert.deepEqual(w.kube.applied, [], `${baseUrl}: nothing applied`);
  }
});

test("a keyless endpoint at an address converges over https too: no key, no Held secret, nothing to bind (ADR-0059)", async () => {
  const config =
    `export default { name: "myinst", harness: { provider: { id: "vllm", api: "openai-completions", ` +
    `baseUrl: "https://172.22.2.164:8000/v1" } } };\n`;
  const w = mkWorld(await mkInstance(config, "myinst", VLLM_ADVISOR));
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  assert.ok(w.kube.applied.some(isInstanceList), "the Instance is applied");
  assert.doesNotMatch(w.err.join("\n"), /held secret VLLM_KEY/);
});

test("no caBundle → no jr2-ca ConfigMap, and one that an earlier converge applied is deleted", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);
  assert.ok(!w.kube.applied.some((m) => m.includes(`"name":"jr2-ca"`)));
  assert.ok(w.kube.deleted.includes("myinst/configmap/jr2-ca"));
});

test("no pod mounts a jr2-held ConfigMap: one that an earlier converge applied is deleted after the Orchestrator's rollout", async () => {
  const w = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  assert.ok(!w.kube.applied.some((m) => m.includes(`"name":"jr2-held"`)), "never applied");
  assert.ok(w.kube.deleted.includes("myinst/configmap/jr2-held"), "deleted");
});

test("a referenced-but-missing Secret fails the converge naming it, with the creation hint", async () => {
  const root = await mkInstance(
    `export default { name: "myinst", harness: { envFrom: [{ secretRef: { name: "anthropic" } }] } };\n`,
  );
  const w = mkWorld(root);
  await assert.rejects(() => up(["--yes"], w.io), /Secret "anthropic".*create secret generic anthropic/s);
});

test("converge applies the instance objects and waits for the rollout", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);

  const list = w.kube.applied.find(isInstanceList)!;
  const kinds = (JSON.parse(list) as { items: Array<{ kind: string }> }).items.map((i) => i.kind);
  for (const k of ["PersistentVolumeClaim", "ServiceAccount", "ConfigMap", "Secret", "Deployment", "Service"]) {
    assert.ok(kinds.includes(k), `applies a ${k}`);
  }
  assert.deepEqual(w.kube.rollouts, ["jr2-system/jr2-controller-manager", "myinst/jr2-orchestrator"]);
});

test("converged is claimed only of a pod observed carrying the intended image", async () => {
  // The defect this closes: `up` reported convergence off the label it had just written, so a
  // Deployment whose pod template never moved (stale image, no rollout) still printed `converged`.
  // Convergence is now asserted against the running pod — observed state, not the CLI's own claim.
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const drifted = mkWorld(root);
  drifted.kube.podImages = { "app=jr2-orchestrator": "jr2-instance-myinst:0ldc0ntent" };

  await assert.rejects(
    () => up(["--yes"], drifted.io),
    /running pod carries jr2-instance-myinst:0ldc0ntent.*expected ghcr\.io\/snapwich\/jr2-orchestrator:/s,
    "the drift is named in both directions, so the fix is obvious",
  );

  const honest = mkWorld(root);
  assert.equal(await up(["--yes"], honest.io), 0);
  assert.match(honest.err.join("\n"), /converged/);
});

// --- the catalog provider preflight (ADR-0019, ADR-0059) -----------------------------------------

/** A held pod as `resolveHeld` makes it: its key, and the bindings of the names it holds. */
function heldPod(pod: string, names: string[], hosts: Record<string, string> = {}) {
  return {
    pod,
    secrets: names.map((name) => ({
      name,
      source: { kind: "literal" as const },
      hosts: [{ host: hosts[name] ?? "api.anthropic.com", port: 443, leaf: "l" }],
      headers: ["x-api-key"],
    })),
    values: {},
  };
}

/** The walk as `placementWalkOf` reads it: one Workspace's models, and the Instance Harness's. */
function walkOf(workspace: string[] | undefined, instance: string[] | undefined): PlacementWalk {
  return {
    effects: [],
    workspaces: workspace
      ? [{ workflow: "w", pod: { path: undefined, route: [], secrets: [], models: workspace } as never }]
      : [],
    ...(instance ? { instanceHarness: { models: instance } } : {}),
  };
}

const WS_POD = workspaceHeldPod({ workflow: "w", route: [] });

test("checkPodsOf: every model a Custodian runs, in one check pod with no Sandbox placement, with the keys a pod holds (ADR-0019, ADR-0052)", () => {
  const config = {
    sandbox: { nodeSelector: { pool: "sandbox" } },
    harness: { provider: { id: "vllm", api: "openai-completions", baseUrl: "http://10.0.0.5:8000/v1" } },
  } as const;
  const listed = checkPodsOf(
    config,
    walkOf(
      ["anthropic/claude-haiku-5-5", "anthropic/claude-sonnet-5-5", "openai/gpt-x", "vllm/qwen-x", "antropic/typo"],
      ["anthropic/claude-haiku-5-5"],
    ),
    [heldPod(WS_POD, ["ANTHROPIC_API_KEY"]), heldPod("instance", ["ANTHROPIC_API_KEY"])],
  );
  // Each Harness calls out from an ordinary pod through a `proxy`, a Sandbox's or the Instance's: one check pod, which
  // lands where an ordinary pod lands, so it carries nothing of the Sandbox placement.
  assert.deepEqual(
    listed.map((p) => Object.keys(p).sort()),
    [["guests", "levels", "mcp", "providers", "secrets"]],
  );
  assert.deepEqual(
    listed[0]!.secrets.map((b) => b.name),
    ["ANTHROPIC_API_KEY"],
  );
  assert.deepEqual(
    listed[0]!.providers.map((v) => [v.id, v.models, v.keys, v.hosts]),
    [
      // Each model: a typo, a retired model or a model the key cannot reach is per model.
      [
        "anthropic",
        ["anthropic/claude-haiku-5-5", "anthropic/claude-sonnet-5-5"],
        ["ANTHROPIC_API_KEY"],
        ["api.anthropic.com"],
      ],
      // No pod holds a key of these: checked with none, as a Turn there would run.
      ["openai", ["openai/gpt-x"], [], ["api.openai.com"]],
      // The custom provider goes the same way; it has no key here (`secret` is optional).
      ["vllm", ["vllm/qwen-x"], [], ["10.0.0.5:8000"]],
      ["antropic", ["antropic/typo"], [], []],
    ],
  );
});

test("the preflight says that a model with no held key is called with none, and claims no credential from harness.env (ADR-0019, ADR-0059)", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`, "myinst", {
    coder: { model: "openai/gpt-x", workspace: "none" },
  });
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  const line = w.err.find((l) => l.includes("provider: checking openai/gpt-x"));
  assert.match(
    line ?? "",
    /with no held key \(no Harness holds a key of "openai", so pi finds none\), through the check pod's proxy, as a Turn calls it/,
  );
  // A model key in `harness.env` is refused (R1), so the check claims no credential from it.
  assert.doesNotMatch(line ?? "", /env/);
});

test("checkPodsOf: each thinking level of a model once, with each Agent that has it, and none of a model that no Harness runs (ADR-0019)", () => {
  const [pod] = checkPodsOf(
    {},
    walkOf(["vllm/a"], ["vllm/b"]),
    [],
    [],
    [
      { agent: '"coder"', model: "vllm/a", level: "high" },
      { agent: '"reviewer"', model: "vllm/a", level: "high" },
      { agent: '"planner"', model: "vllm/b", level: "low" },
      { agent: '"ghost"', model: "vllm/c", level: "low" },
    ],
  );
  assert.deepEqual(pod!.levels, [
    { model: "vllm/a", level: "high", agents: ['"coder"', '"reviewer"'] },
    { model: "vllm/b", level: "low", agents: ['"planner"'] },
  ]);
});

test("jr2 up checks a model at the thinkingLevel of an Agent, and a level that the endpoint refuses fails the converge and names the Agent (ADR-0019)", async () => {
  const model = "anthropic/claude-haiku-5-5";
  const root = await mkInstance(`export default { name: "myinst" };\n`, "myinst", {
    reviewer: { model, workspace: "none", thinkingLevel: "medium" },
    // `off` is what each model's own check sends.
    writer: { model, workspace: "none", thinkingLevel: "off" },
  });
  const good = mkWorld(root);
  assert.equal(await up(["--yes"], good.io), 0, good.err.join("\n"));
  const argv = good.kube.checkPodsSeen[0]!.pod.spec.containers[0].command as string[];
  assert.deepEqual(argv.slice(4), [model, PREFLIGHT_LEVEL_ARG, `medium:${model}`]);
  assert.match(good.err.join(""), /provider: anthropic\/claude-haiku-5-5 at thinkingLevel "medium" reachable/);

  const bad = mkWorld(root);
  bad.kube.checkAnswers[`medium:${model}`] = "fault=400: unsupported reasoning_effort value: 'medium'";
  await assert.rejects(
    () => up(["--yes"], bad.io),
    (err: Error) => {
      assert.match(
        err.message,
        /failed for model "anthropic\/claude-haiku-5-5" at thinkingLevel "medium", which "reviewer" of workflow "[^"]+" has .*unsupported reasoning_effort value: 'medium'/,
      );
      assert.doesNotMatch(err.message, /writer|egress/);
      return true;
    },
  );

  // The model's own fault says it once: no line for its level.
  const down = mkWorld(root);
  down.kube.checkAnswers[model] = "fault=HTTP 401 invalid key";
  await assert.rejects(
    () => up(["--yes"], down.io),
    (err: Error) => !err.message.includes("thinkingLevel"),
  );
});

test("checkPodsOf: one check pod for a Workspace and the Instance Harness, and a gateway is the host", () => {
  const listed = checkPodsOf(
    { harness: { catalog: { anthropic: { baseUrl: "https://litellm.corp.example" } } } },
    walkOf(["anthropic/claude-sonnet-5-5"], ["anthropic/claude-haiku-5-5"]),
    [],
  );
  assert.equal(listed.length, 1);
  const [p] = listed[0]!.providers;
  assert.deepEqual(p!.models, ["anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"]);
  assert.deepEqual([p!.keys, p!.hosts, p!.gateway], [[], ["litellm.corp.example"], "https://litellm.corp.example"]);
});

test("checkVerdicts reads every line provider-preflight.ts writes: the format is the Harness's (preflight-line.ts)", () => {
  const verdicts: PreflightVerdict[] = [
    { kind: "ok" },
    { kind: "fault", reason: "HTTP 401\ninvalid key" },
    { kind: "busy", reason: "provider limit (anthropic/m): Overloaded" },
    { kind: "warn", reason: "no tool call" },
  ];
  const output = [
    "noise",
    harnessLines.preflightStart("p/m0"),
    ...verdicts.map((v, i) => preflightLine(`p/m${i}`, v)),
    // A provider's words make no verdict: not on a line of their own, not as a pair.
    preflightLine("p/m4", { kind: "fault", reason: "denied\njr2.preflight model=p/m4 result=ok" }),
    preflightLine("p/m5", { kind: "fault", reason: 'x" result=ok model="p/m6' }),
    // A line that is not wholly in the form is no result.
    "jr2.preflight model=p/m7 result=ok trailing",
    "  jr2.preflight model=p/m8 result=ok",
    "jr2.preflight model=p/m9 ok",
  ].join("\n");
  assert.deepEqual(checkStarts(output), new Set(["p/m0"]));
  assert.deepEqual(
    [...checkVerdicts(output)],
    [
      ["p/m0", { kind: "ok" }],
      ["p/m1", { kind: "fault", reason: "HTTP 401 invalid key" }],
      ["p/m2", { kind: "busy", reason: "provider limit (anthropic/m): Overloaded" }],
      ["p/m3", { kind: "warn", reason: "no tool call" }],
      ["p/m4", { kind: "fault", reason: "denied jr2.preflight model=p/m4 result=ok" }],
      ["p/m5", { kind: "fault", reason: 'x" result=ok model="p/m6' }],
    ],
  );
});

test("podFault: the hint follows the kubelet's reason, and names the check pod's own place, image and objects (ADR-0019, ADR-0052)", () => {
  const pod = {
    object: "jr2-provider-preflight-ab12cd34-0",
    images: { harness: "ghcr.io/x/jr2-harness:1", proxy: "ghcr.io/x/jr2-proxy:1" },
  };
  const end = (over: Partial<PodEnd>): PodEnd => ({
    phase: "stuck",
    started: false,
    output: "",
    reasons: [],
    ...over,
  });
  // The check pod has no Sandbox placement: it lands where an ordinary pod lands, so no hint names the Sandbox nodes.
  const pull = podFault(end({ stuck: "check: ErrImagePull" }), pod);
  assert.match(pull, /cannot pull ghcr\.io\/x\/jr2-harness:1/);
  assert.match(pull, /where an ordinary pod of the Instance's namespace lands \(ADR-0052\)/);
  assert.doesNotMatch(pull, /Sandbox|Instance Harness/);
  assert.match(podFault(end({ stuck: "proxy: ImagePullBackOff" }), pod), /cannot pull ghcr\.io\/x\/jr2-proxy:1/);
  // The check container's env names its own ConfigMap, and each Secret and ConfigMap of `harness.env` and
  // `harness.envFrom` (ADR-0076): the user's own objects, which `jr2 up` checks only in part.
  const config = podFault(end({ stuck: "check: CreateContainerConfigError" }), pod);
  assert.match(config, /ConfigMap jr2-provider-preflight-ab12cd34-0 .* a jr2 defect/);
  assert.match(config, /harness\.env or harness\.envFrom names/);
  // Its volumes: its own ConfigMaps and the Secret of the held values, or a Secret that a `valueFrom` names. No
  // Stand-in is in a Secret.
  const mount = podFault(end({ stuck: 'FailedMount: MountVolume.SetUp failed for volume "held-secrets"' }), pod);
  assert.doesNotMatch(mount, /Stand-in/);
  assert.match(mount, /jr2-provider-preflight-ab12cd34-0-trust/);
  assert.match(mount, /Secret jr2-provider-preflight-ab12cd34-0-held/);
  assert.match(mount, /valueFrom/);
  assert.match(
    podFault(end({ phase: "Failed", reasons: ["check: terminated OOMKilled"] }), pod),
    /the check container's limit is 512Mi/,
  );
  const late = podFault(end({ phase: "timeout" }), pod);
  assert.match(late, /did not start in 300s .*no node fits it/);
  assert.doesNotMatch(late, /Sandbox|Instance Harness/);
  // A container that crashes at its start: its own last line, not "could not read its log".
  const crashed = podFault(
    end({
      stuck: "proxy: CrashLoopBackOff (last ended Error)",
      crashed: {
        container: "proxy",
        line: 'jr2-proxy: secrets[0] (K): host "10.0.0.5:8000" is not an exact lowercase name',
      },
    }),
    pod,
  );
  assert.equal(
    crashed,
    'the check pod ended stuck — its container proxy said: jr2-proxy: secrets[0] (K): host "10.0.0.5:8000" is not an ' +
      "exact lowercase name",
  );
});

test("tlsCauses: nothing for a fault that names no failed TLS handshake", () => {
  assert.equal(
    tlsCauses(
      "502 jr2 custodian: x:443 could not be reached: upstream_reset_before_response_started{remote_connection_failure,delayed_connect_error:_111} -",
    ),
    "",
  );
  assert.equal(tlsCauses("anthropic-messages call failed: 401 invalid x-api-key"), "");
  // A gateway's own error that names TLS is not the Custodian's 502.
  assert.equal(tlsCauses("502 litellm: upstream error: the TLS handshake failed: bad record mac"), "");
});

test("checkPodsOf: one check pod stands for every Custodian and holds only the keys that its check uses (ADR-0019, ADR-0059)", () => {
  // A Workspace that holds a workspace() secret, and an Instance Harness that holds nothing: each
  // reaches a provider through a `proxy`, so whether a pod holds a secret does not split them.
  const pods = [heldPod(WS_POD, ["JIRA_TOKEN"], { JIRA_TOKEN: "jira.example" }), heldPod("instance", [])];
  const one = checkPodsOf({}, walkOf(["openai/gpt-x"], ["anthropic/claude-haiku-5-5"]), pods);
  assert.deepEqual(
    one.map((p) => [p.secrets.map((b) => b.name), p.providers.map((v) => [v.id, v.keys])]),
    [
      [
        [],
        [
          ["openai", []],
          ["anthropic", []],
        ],
      ],
    ],
    "no JIRA_TOKEN: the check uses no key of it",
  );
});

test("CHECK_MODEL_SECONDS is the check's own budget for a model (PREFLIGHT_MODEL_BUDGET_SECONDS in @jr2/harness)", () => {
  assert.equal(CHECK_MODEL_SECONDS, PREFLIGHT_MODEL_BUDGET_SECONDS);
});

test("refusing: a harness.provider.api the Harness does not speak, before anything is built or applied (ADR-0018)", async () => {
  const w = mkWorld(
    await mkInstance(
      `export default { name: "myinst", harness: { provider: { id: "local", api: "ollama-native", baseUrl: "http://10.0.0.5:11434" } } };\n`,
      "myinst",
      { coder: { model: "local/qwen", workspace: "none" } },
    ),
  );
  assert.equal(await up(["--yes"], w.io), 1);
  assert.match(
    w.err.join("\n"),
    /refusing: harness\.provider\.api is "ollama-native" — the Harness speaks: openai-completions/,
  );
  assert.equal(w.kube.applied.length, 0);
});

// --- git over ssh: the key source is the user's choice (ADR-0047) --------------------------------

/** The scaffold's wildcard, minus the token: every ssh url's key is the `jr2-git-ssh` Secret. */
const SSH_CONFIG = `export default { name: "myinst", git: { credentials: [{ match: "*", sshKey: { secretRef: { name: "jr2-git-ssh" } } }] } };\n`;
/** The bound ssh url the walk finds — what the ssh layer asks about, by url (ADR-0051). */
const SSH_URL = "git@github.com:o/app";
/** An instance whose one registered Machine binds `SSH_URL`. */
const sshInstance = async (name?: string): Promise<string> =>
  withWorkspace(await mkInstance(SSH_CONFIG, name), SSH_URL);
/** A private key as its file holds it — the PEM header is what makes a `~/.ssh` file a candidate. */
const PRIVATE_KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk=\n-----END OPENSSH PRIVATE KEY-----\n";
const PUBLIC_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockMockMockMockMockMockMockMockMock user@host";

/** A HOME whose `~/.ssh` holds one real-looking private key beside the files that are NOT keys —
 * the discovery has to tell them apart by content, since `known_hosts` is a file like any other. */
async function mkSshHome(): Promise<{ home: string; keyPath: string }> {
  const home = await mkdtemp(join(tmpdir(), "jr2-home-"));
  await mkdir(join(home, ".ssh"), { recursive: true });
  await writeFile(join(home, ".ssh", "id_ed25519"), PRIVATE_KEY);
  await writeFile(join(home, ".ssh", "id_ed25519.pub"), `${PUBLIC_KEY}\n`);
  await writeFile(join(home, ".ssh", "known_hosts"), "github.com ssh-ed25519 AAAA\n");
  await writeFile(join(home, ".ssh", "config"), "Host *\n  AddKeysToAgent yes\n");
  return { home, keyPath: join(home, ".ssh", "id_ed25519") };
}

/** The Secret the git-ssh layer applied, parsed — or undefined when it applied none. */
function gitSshSecret(w: World): { stringData: Record<string, string> } | undefined {
  const manifest = w.kube.applied.find((m) => m.includes(`"name":"jr2-git-ssh"`));
  return manifest ? JSON.parse(manifest) : undefined;
}

test("git ssh source: generate — the menu leads with it, the key prints, and up pauses to register", async () => {
  const { home } = await mkSshHome();
  const w = mkWorld(await sshInstance(), { choose: 0, env: { HOME: home } });
  const pauses: string[] = [];
  w.io.prompt = async (q) => {
    pauses.push(q);
    return "";
  };
  w.io.sshKeygen = async () => ({ privateKey: PRIVATE_KEY, publicKey: `${PUBLIC_KEY}\n` });
  w.io.sshPublicKey = async () => assert.fail("a generated keypair derives nothing");

  assert.equal(await up([], w.io), 0);
  assert.equal(w.choices.length, 1, "asked exactly once");
  assert.match(w.choices[0]![0]!, /generate/, "the recommended source is offered first");
  assert.match(w.err.join("\n"), /readable by anyone with/, "the Secret's readability is warned at choice time");
  // Flux's key names (ADR-0051), so a Flux or Argo user's existing Secret serves unchanged.
  assert.equal(gitSshSecret(w)!.stringData.identity, PRIVATE_KEY);
  assert.equal(gitSshSecret(w)!.stringData["identity.pub"], `${PUBLIC_KEY}\n`);
  assert.ok(!("key" in gitSshSecret(w)!.stringData), "never the retired `key`");
  assert.equal(pauses.length, 1, "the converge waits at the moment of truth");
  assert.match(pauses[0]!, /register this public key.*press enter/i);

  // The end of the converge repeats it: the key, what will not sync, and who tries again (ADR-0051).
  const tail = w.err.join("");
  const notice = tail.slice(tail.indexOf("converged —"));
  assert.match(notice, /ssh-ed25519 AAAAC3/, "the public key is repeated last");
  assert.match(notice, /generated into "jr2-git-ssh"/, "…and the Secret it landed in");
  assert.match(notice, /git@github\.com:o\/app will not sync/, "the url, never a name");
  assert.match(notice, /Repo cache tries again at its next fetch/);
});

test("git ssh: the Secret is the matched entry's `sshKey`; an ssh url no entry keys is warned, not asked", async () => {
  // Matched by prefix on the identity (ADR-0051): the entry decides the Secret NAME, so two entries
  // can hold two deploy keys and the ask is per Secret. An ssh url whose entry names no `sshKey`
  // — or that matches nothing — has no key to ask for: its cache clone fails unless the host allows
  // anonymous ssh, and the fix is a config line, so it is said once and the converge proceeds.
  const { home } = await mkSshHome();
  const config =
    `export default { name: "myinst", git: { credentials: [` +
    `{ match: "github.com/o/", sshKey: { secretRef: { name: "acme-deploy" } } }, { match: "github.com/x/" }` +
    `] } };\n`;
  const root = await withWorkspace(await mkInstance(config), SSH_URL);
  await writeFile(
    join(root, "workflows", "other.ts"),
    `import { jr2Setup, workspace } from ${JSON.stringify(KIT_SRC)};\n` +
      `const body = jr2Setup({ events: [] })\n` +
      `  .createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
      `export const machine = workspace(body, { repos: { keyless: "git@github.com:x/y.git", stranger: "ssh://git@gitlab.com/z/z.git" } });\n`,
  );
  const w = mkWorld(root, { choose: 0, env: { HOME: home } });
  w.io.prompt = async () => "";
  w.io.sshKeygen = async () => ({ privateKey: PRIVATE_KEY, publicKey: `${PUBLIC_KEY}\n` });

  assert.equal(await up([], w.io), 0);
  assert.equal(w.choices.length, 1, "asked once — for the one Secret an entry names");
  const err = w.err.join("\n");
  assert.match(
    err,
    /git@github\.com:o\/app bind over ssh and the "acme-deploy" Secret their git\.credentials entry names does not exist/,
  );
  const applied = w.kube.applied.find((m) => m.includes(`"name":"acme-deploy"`));
  assert.ok(applied, "the Secret is applied under the entry's name");
  assert.equal(gitSshSecret(w), undefined, "and not under the scaffold's default");
  assert.match(err, /git@github\.com:x\/y\.git is an ssh url and no git\.credentials entry names a key for it/);
  assert.match(err, /ssh:\/\/git@gitlab\.com\/z\/z\.git is an ssh url and no git\.credentials entry names a key/);
  assert.match(err, /anonymous ssh/);
});

test("git ssh source: a local key — discovered by content, applied, and only its fingerprint printed", async () => {
  const { home, keyPath } = await mkSshHome();
  const w = mkWorld(await sshInstance(), {
    env: { HOME: home },
    choose: (options) => options.findIndex((o) => o.includes("id_ed25519")),
  });
  w.io.sshKeygen = async () => assert.fail("a supplied key generates nothing");
  w.io.sshPublicKey = async (priv) => {
    assert.equal(priv, PRIVATE_KEY, "the supplied key itself is what gets derived from");
    return `${PUBLIC_KEY}\n`;
  };

  assert.equal(await up([], w.io), 0);
  const offered = w.choices[0]!;
  assert.ok(
    offered.some((o) => o === `use ${keyPath}`),
    `the ~/.ssh candidate is offered by path (offered: ${offered.join(" | ")})`,
  );
  assert.ok(
    !offered.some((o) => /known_hosts|config|\.pub/.test(o)),
    "only private keys are candidates — not known_hosts, config, or the public halves",
  );
  assert.equal(gitSshSecret(w)!.stringData.identity, PRIVATE_KEY);
  const err = w.err.join("\n");
  assert.match(err, /SHA256:/, "the fingerprint identifies the key");
  assert.ok(!err.includes("AAAAC3"), "key material is never printed");
  assert.ok(!err.includes("BEGIN OPENSSH"), "the private half least of all");
  assert.ok(!err.includes("will not sync"), "a supplied key is already registered — no closing notice");
});

test("git ssh source: another local key by typed path, and a key pasted with echo off", async () => {
  const { home, keyPath } = await mkSshHome();

  const typed = mkWorld(await sshInstance("typed"), {
    env: { HOME: home },
    choose: (options) => options.findIndex((o) => /type a path/.test(o)),
  });
  typed.io.prompt = async () => keyPath;
  typed.io.sshPublicKey = async () => `${PUBLIC_KEY}\n`;
  assert.equal(await up([], typed.io), 0);
  assert.equal(gitSshSecret(typed)!.stringData.identity, PRIVATE_KEY);

  const pasted = mkWorld(await sshInstance("pasted"), {
    env: { HOME: home },
    choose: (options) => options.findIndex((o) => /paste/.test(o)),
  });
  const hidden: string[] = [];
  pasted.io.readSecret = async (q) => {
    hidden.push(q);
    return "-----BEGIN OPENSSH PRIVATE KEY-----\ncGFzdGVk\n-----END OPENSSH PRIVATE KEY-----\n";
  };
  pasted.io.prompt = async () => assert.fail("a pasted key is read hidden, never as a visible line");
  pasted.io.sshPublicKey = async () => `${PUBLIC_KEY}\n`;
  assert.equal(await up([], pasted.io), 0);
  assert.equal(hidden.length, 1);
  assert.match(hidden[0]!, /hidden/);
  assert.match(gitSshSecret(pasted)!.stringData.identity!, /cGFzdGVk/);
});

test("git ssh: --yes generates — it never asks, never pauses, and still ends with the notice", async () => {
  const { home } = await mkSshHome();
  const w = mkWorld(await sshInstance(), {
    env: { HOME: home },
    // A menu answer that would pick a personal key, to prove --yes never reaches the menu.
    choose: (options) => options.findIndex((o) => o.includes("id_ed25519")),
  });
  w.io.prompt = async () => assert.fail("--yes has nobody to wait for");
  w.io.sshPublicKey = async () => assert.fail("--yes never selects a personal key");
  w.io.sshKeygen = async () => ({ privateKey: PRIVATE_KEY, publicKey: `${PUBLIC_KEY}\n` });

  assert.equal(await up(["--yes"], w.io), 0);
  assert.equal(w.choices.length, 0, "non-interactive means generate — the dangerous option is never a default");
  assert.equal(gitSshSecret(w)!.stringData.identity, PRIVATE_KEY);
  assert.match(w.err.join("\n"), /will not sync/, "the closing notice does not depend on the pause");
});

test("git ssh: a passphrase-protected key is refused BY NAME, before anything is applied", async () => {
  const { home } = await mkSshHome();
  const w = mkWorld(await sshInstance(), {
    env: { HOME: home },
    choose: (options) => options.findIndex((o) => o.includes("id_ed25519")),
  });
  w.io.sshPublicKey = async () => {
    throw new Error("it is passphrase-protected. The in-cluster clone runs unattended…");
  };
  await assert.rejects(() => up([], w.io), /passphrase-protected/);
  assert.equal(gitSshSecret(w), undefined, "no Secret may be applied on a key jr2 refuses");
});

test("git ssh: declining every source bails; an existing Secret is never offered against", async () => {
  const { home } = await mkSshHome();
  const decline = mkWorld(await sshInstance("decl"), { env: { HOME: home } }); // → none of these
  decline.io.sshKeygen = async () => assert.fail("declined — no key may be generated");
  // The bail spells the scripted escape, and it must name the key the Repo cache reads — `identity`
  // (Flux's names, ADR-0051). A Secret under any other key is refused by every clone.
  await assert.rejects(() => up([], decline.io), /jr2-git-ssh.*--from-file=identity=<path>/s);
  assert.equal(gitSshSecret(decline), undefined);

  const has = mkWorld(await sshInstance("has"));
  has.kube.set("myinst", "secret", "jr2-git-ssh", { metadata: { name: "jr2-git-ssh" } });
  has.io.sshKeygen = async () => assert.fail("Secret exists — no key may be generated");
  assert.equal(await up(["--yes"], has.io), 0);
  assert.equal(has.choices.length, 0);
});

test("git ssh: every documented kubectl escape names a Secret key the Repo cache accepts", async () => {
  // The scripted path (ADR-0047) hands the user a `kubectl create secret generic` line, and the
  // Repo cache reads Flux's key names only (ADR-0051) — a line naming any other key builds a
  // Secret every clone refuses, reported as a credential error that never blames the key name. So
  // the prose and the agent are held to one list: the files that config.go names.
  // The Instance's Repo cache reads them (packages/operator/internal/instancecache, config.go).
  const creds = await readFile(join(REPO_ROOT, "packages/operator/internal/instancecache/config.go"), "utf8");
  const accepted = [...creds.matchAll(/\bfile[A-Z]\w+ += +"([^"]+)"/g)].map((m) => m[1]!);
  assert.ok(accepted.includes("identity") && accepted.includes("password"), "config.go still names both shapes");

  let found = 0;
  for (const dir of ["docs/adr", "packages/cli/src"]) {
    for (const file of await readdir(join(REPO_ROOT, dir), { recursive: true })) {
      if (!/\.(md|ts)$/.test(file)) continue;
      const text = await readFile(join(REPO_ROOT, dir, file), "utf8");
      for (const [, key] of text.matchAll(/--from-file=([\w.]+)=/g)) {
        found += 1;
        assert.ok(accepted.includes(key!), `${dir}/${file} tells the user --from-file=${key}=, which no clone reads`);
      }
    }
  }
  assert.ok(found > 0, "the scripted escape is still documented");
});

// --- Instance Harness (ADR-0031): converged by convention, never by config -----------------------

/** A Machine carrying one `workspace: "none"` Agent beside a plain one — what the walk finds and
 * the Instance Harness scan triggers on (ADR-0031/0049). */
const DECISIONER_AGENTS: Record<string, FixtureAgent> = {
  decisioner: { model: "anthropic/claude-x", workspace: "none" },
  coder: { model: "anthropic/claude-x" },
};

function findInstanceHarness(w: World): { statefulSet?: Record<string, any>; service?: Record<string, any> } {
  for (const manifest of w.kube.applied) {
    if (!manifest.trimStart().startsWith("{")) continue;
    const doc = JSON.parse(manifest) as { kind?: string; items?: Array<Record<string, any>> };
    const items = doc.kind === "List" ? (doc.items ?? []) : [];
    const statefulSet = items.find((i) => i.kind === "StatefulSet" && i.metadata.name === "jr2-instance-harness");
    const service = items.find((i) => i.kind === "Service" && i.metadata.name === "jr2-instance-harness");
    if (statefulSet || service) return { statefulSet, service };
  }
  return {};
}

test('`titles` in the config converges the Instance Custodian and checks its model, with no "none" Agent (ADR-0031)', async () => {
  const plain = { coder: { model: "anthropic/claude-x" } };
  const without = mkWorld(await mkInstance(`export default { name: "myinst" };\n`, "myinst", plain));
  assert.equal(await up(["--yes"], without.io), 0);
  const custodian = (w: World): boolean =>
    w.kube.applied.some((m) => m.includes(`"kind":"StatefulSet"`) && m.includes(`"name":"jr2-instance-custodian"`));
  assert.ok(!custodian(without), "no Instance Harness with no need for one");

  const config = `export default { name: "myinst", titles: { model: "anthropic/claude-title" } };\n`;
  const w = mkWorld(await mkInstance(config, "myinst", plain));
  assert.equal(await up(["--yes"], w.io), 0);
  assert.ok(custodian(w));
  assert.match(w.err.join("\n"), /`titles` has anthropic\/claude-title write the titles of runs/);
  assert.match(w.err.join("\n"), /provider: .*anthropic\/claude-title/);
});

test("the Orchestrator's readiness probe sets a period — a ~1s boot must not be billed as a 10s rollout wait", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`, "myinst", DECISIONER_AGENTS);
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);

  const list = w.kube.applied.find(isInstanceList)!;
  const orchestrator = (JSON.parse(list) as { items: Array<Record<string, any>> }).items.find(
    (i) => i.kind === "Deployment" && i.metadata.name === "jr2-orchestrator",
  )!;

  // Measured on kind: the Orchestrator answers /healthz 1.1s after its container starts, and the
  // omitted period (k8s default 10s) made the rollout 11.0s. The period is the rollout wait.
  //
  // The threshold is pinned BESIDE it, because the period alone would have paid for the faster
  // rollout with the stall tolerance: one knob sets both, and these pods are single-replica, so
  // dropping the only endpoint is an outage rather than a failover. 15 × 2s holds the 30s that the
  // default 3 × 10s gave. A future edit that shortens the period must move this too.
  for (const probe of [orchestrator.spec.template.spec.containers[0].readinessProbe]) {
    assert.equal(probe.periodSeconds, 2);
    assert.equal(probe.periodSeconds * probe.failureThreshold, 30, "the stall tolerance the default period gave");
  }
});

test("the Orchestrator carries a liveness probe that restarts only a process silent for five minutes (ADR-0008)", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`, "myinst", DECISIONER_AGENTS);
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);

  const list = w.kube.applied.find(isInstanceList)!;
  const orchestrator = (JSON.parse(list) as { items: Array<Record<string, any>> }).items.find(
    (i) => i.kind === "Deployment" && i.metadata.name === "jr2-orchestrator",
  )!;
  const container = orchestrator.spec.template.spec.containers[0];
  const liveness = container.livenessProbe;
  assert.equal(liveness.httpGet.path, "/healthz");
  assert.equal(liveness.httpGet.port, container.readinessProbe.httpGet.port);
  assert.equal(liveness.periodSeconds, 10);
  assert.equal(liveness.failureThreshold, 30);
  assert.equal(liveness.initialDelaySeconds, undefined, "the five minutes cover a boot too");
  assert.equal(liveness.periodSeconds * liveness.failureThreshold, 300, "dead, not stalled: five minutes of silence");
  // Readiness stays the 30s take-out-of-service it was — the two probes answer different questions.
  assert.equal(container.readinessProbe.periodSeconds * container.readinessProbe.failureThreshold, 30);
});

// --- the post-converge sweep (ADR-0039) ----------------------------------------------------------

test("every layer jr2 builds is stamped with who owns it", async () => {
  // Ownership is a label, never a name (ADR-0039) — so an unstamped build is not a cosmetic miss,
  // it is an image no sweep can ever collect. The kit's three and the Sandbox Image builds all
  // pass through here; an Instance has no image of its own any more (ADR-0069).
  const kit = await mkKit();
  const root = await withImage(
    await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)),
    "default",
  );
  const w = mkWorld(root, { kitDir: kit });
  assert.equal(await up(["--yes"], w.io), 0);

  const stamps = new Map(
    w.built
      .filter((b) => b.startsWith("stamp "))
      .map((b) => {
        const rest = b.slice("stamp ".length);
        const cut = rest.indexOf(" ");
        return [rest.slice(0, cut), rest.slice(cut + 1)] as const;
      }),
  );
  const kind = (ref: string): unknown => JSON.parse(stamps.get(ref) ?? "null");
  for (const repo of ["jr2-harness", "jr2-operator", "jr2-orchestrator"]) {
    const ref = [...stamps.keys()].find((r) => r.startsWith(`${repo}:`))!;
    assert.deepEqual(kind(ref), { "jr2.dev/kind": "kit" }, `${repo} is stamped as the kit's`);
  }
  assert.ok(![...stamps.keys()].some((r) => r.startsWith("jr2-instance-")), "no per-Instance image is built");
  const sandboxRef = [...stamps.keys()].find((r) => r.startsWith("jr2-sandbox-myinst-default:"))!;
  assert.deepEqual(kind(sandboxRef), { "jr2.dev/kind": "sandbox", "jr2.dev/instance": "myinst" });
});

test("a converge that succeeded sweeps the generation it replaced, and keeps what it just resolved", async () => {
  // The garbage this collects is made HERE: iterating while up leaves one full image per iteration,
  // and the moment this converge's map replaces the last one is the moment the old one stops being
  // reachable (ADR-0039).
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const stale = image({ id: "sha256:old", tags: ["jr2-instance-myinst:0ldc0ntent"], bytes: 2_100_000_000 });
  const foreign = image({ id: "sha256:pg", tags: ["postgres:16"], bytes: 500, labeled: false });
  const w = mkWorld(root, { hostImages: [stale, foreign] });
  assert.equal(await up(["--yes"], w.io), 0);

  // A per-Instance image a kit before ADR-0069 built is labeled and named by no root: garbage.
  assert.deepEqual(
    w.built.filter((b) => b.startsWith("rmi-host ")),
    ["rmi-host jr2-instance-myinst:0ldc0ntent"],
    `only the unreachable image goes — never ${imagesOf(w).orchestrator}, and never an image jr2 did not build`,
  );
  assert.match(w.err.join("\n"), /swept 1 image\(s\) \(2\.1 GB\)/, "bytes, because disk is what the user feels");
});

test("the node sweep grants the map it replaced one generation of grace; the host gets none", async () => {
  // The `jr2-images` ConfigMap reaches a Sandbox through a kubelet propagation window, so for one
  // more round a provision can still ask a NODE for a ref the new map no longer names. Nothing is
  // ever provisioned from the host daemon, so its copy goes immediately (ADR-0039).
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const previous = { harness: "jr2-harness:0ldharnes", operator: "jr2-operator:0.0.0", sandbox: {} };
  const replaced = (id: string) => image({ id, tags: ["jr2-harness:0ldharnes"], bytes: 10 });
  const w = mkWorld(root, { hostImages: [replaced("sha256:host")], nodeImages: [replaced("sha256:node")] });
  w.kube.set("", "namespace", "myinst", { metadata: { name: "myinst", labels: { "jr2.dev/instance": "myinst" } } });
  w.kube.set("myinst", "deployment", "jr2-orchestrator", {
    metadata: { name: "jr2-orchestrator", annotations: { "jr2.dev/images": JSON.stringify(previous) } },
  });

  assert.equal(await up([], w.io), 0);
  assert.ok(w.built.includes("rmi-host jr2-harness:0ldharnes"), `the host copy goes (got: ${w.built.join(", ")})`);
  assert.ok(
    !w.built.some((b) => b.startsWith("rmi-node ")),
    "…while the node keeps it one more round, so the propagation window cannot lose a provision",
  );
});

test("a converge that failed sweeps nothing", async () => {
  // The sweep is the last act of a run that fully succeeded — annotation applied, rollouts
  // verified. A converge that threw has not moved the root set, so nothing it built is garbage.
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const w = mkWorld(root, { hostImages: [image({ id: "sha256:old", tags: ["jr2-instance-myinst:0ld"], bytes: 1 })] });
  w.kube.podImages = { "app=jr2-orchestrator": "jr2-instance-myinst:0ldc0ntent" };

  await assert.rejects(() => up(["--yes"], w.io), /running pod carries/);
  assert.ok(!w.built.some((b) => b.startsWith("rmi-host ")), "a failed converge collects nothing");
});

test("a sweep that cannot run is a warning — the converge still succeeded", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const w = mkWorld(root, { sweepFails: true });
  assert.equal(await up(["--yes"], w.io), 0);
  assert.match(w.err.join("\n"), /sweep skipped.*the converge stands/);
  assert.match(w.err.join("\n"), /converged/);
});

test("another instance's roots protect its images, kit refs included", async () => {
  // The keep set is cluster-wide: a ref ANY instance's image map names is not garbage, which is
  // what makes "kit images are never pruned" dissolve into reachability rather than stay a rule.
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const w = mkWorld(root, {
    hostImages: [
      image({ id: "sha256:other", tags: ["jr2-instance-other:c0ffee"], bytes: 10 }),
      image({ id: "sha256:kit", tags: ["jr2-harness:0f1e2d3c4b5a"], bytes: 20 }),
      image({ id: "sha256:gone", tags: ["jr2-harness:deadbeef1234"], bytes: 30 }),
    ],
  });
  w.kube.instanceNamespaces = [{ metadata: { name: "other" } }];
  w.kube.imageMaps = [
    {
      metadata: { name: "jr2-images", namespace: "other" },
      data: {
        "images.json": JSON.stringify({
          harness: "jr2-harness:0f1e2d3c4b5a",
          operator: "jr2-operator:5a4b3c2d1e0f",
          sandbox: { default: "jr2-sandbox-other-default:99aa88bb77cc" },
        }),
      },
    },
  ];
  w.kube.clusterPods = [
    { metadata: { name: "orch", namespace: "other" }, spec: { containers: [{ image: "jr2-instance-other:c0ffee" }] } },
  ];

  assert.equal(await up(["--yes"], w.io), 0);
  assert.deepEqual(
    w.built.filter((b) => b.startsWith("rmi-host ")),
    ["rmi-host jr2-harness:deadbeef1234"],
    "the kit generation nothing names goes; the one another instance's map names stays",
  );
});

test("re-running against the instance's own namespace converges silently (no prompt)", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const w = mkWorld(root, { confirm: false }); // any prompt would fail the run
  w.kube.set("", "namespace", "myinst", { metadata: { name: "myinst", labels: { "jr2.dev/instance": "myinst" } } });

  assert.equal(await up([], w.io), 0);
  assert.equal(w.confirms.length, 0, "it's home — no prompt");
});

// --- the Size and the priority tiers (ADR-0060) ------------------------------------------------

/** A `workspace()` that states a Size, and optionally a User Container split — `under` composes it
 * one level down, as a packaged Machine arrives. */
async function withSized(root: string, resources: string, user?: string, under?: "child"): Promise<string> {
  const sized =
    `workspace(body, { repos: { app: "https://e.test/a.git" }, ` +
    `resources: ${resources}${user ? `, user: ${user}` : ""} })`;
  await writeFile(
    join(root, "workflows", "sized.ts"),
    `import { jr2Setup, workspace } from ${JSON.stringify(KIT_SRC)};\n` +
      `const body = jr2Setup({ events: [] })\n` +
      `  .createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
      (under === "child"
        ? `export const machine = jr2Setup({ events: [], actors: { review: ${sized} } })\n` +
          `  .createMachine({ id: "host", initial: "reviewing", states: { reviewing: { invoke: { src: "review" } } } });\n`
        : `export const machine = ${sized};\n`),
  );
  return root;
}

/** The placement of each Workspace in the converged ConfigMap. */
function placementsOf(w: World): Array<Record<string, unknown>> {
  const [, cm] = [...w.kube.objects].find(([k]) => k.startsWith("myinst/configmap/jr2-converged-"))!;
  const text = (cm as unknown as { data: Record<string, string> }).data["converged.json"]!;
  const { workspaces } = JSON.parse(text) as { workspaces: Record<string, { placement: Record<string, unknown> }> };
  return Object.values(workspaces).map((ws) => ws.placement);
}

/** Every object this converge applied, flattened out of Lists, by `<kind>/<name>`. */
function appliedObjects(w: World): Map<string, Record<string, any>> {
  const out = new Map<string, Record<string, any>>();
  for (const manifest of w.kube.applied) {
    if (!manifest.trimStart().startsWith("{")) continue;
    const doc = JSON.parse(manifest) as Record<string, any>;
    for (const i of doc.kind === "List" ? doc.items : [doc]) out.set(`${i.kind}/${i.metadata?.name}`, i);
  }
  return out;
}

test("a split that leaves the Harness below its floor is refused at the converge, naming the number and the line", async () => {
  const root = await withSized(
    await mkInstance(`export default { name: "myinst" };\n`),
    `{ limits: { memory: "1Gi" } }`,
    `{ image: "ghcr.io/acme/sshd:1", resources: { limits: { memory: "800Mi" } } }`,
    "child",
  );
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 1);
  const err = w.err.join("\n");
  assert.match(
    err,
    /refusing: workflow "sized" \(on the Machine composed as "review"\): the Size leaves the sandbox container 224Mi/,
  );
  assert.match(err, /the User Container's 800Mi \(its user\.resources\.limits\.memory\)/);
  assert.match(
    err,
    /export const machine = customize\(<import>, \{ actors: \{ review: \{ resources: \{ limits: \{ memory: "<memory>" \} \} \} \} \}\)/,
  );
  assert.deepEqual(w.kube.applied, [], "not even the namespace");
  assert.deepEqual(w.built, []);
});

test("the Instance default is split too: a sandbox.resources below the floor is refused naming jr2.config.ts", async () => {
  const root = await withWorkspace(
    await mkInstance(`export default { name: "myinst", sandbox: { resources: { limits: { memory: "200Mi" } } } };\n`),
  );
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 1);
  assert.match(w.err.join("\n"), /sandbox\.resources\.limits\.memory in jr2\.config\.ts/);
});

test("a Size no Sandbox node could hold WARNS and converges; a node reporting no allocatable is no evidence", async () => {
  const root = await withSized(
    await mkInstance(`export default { name: "myinst" };\n`),
    `{ limits: { memory: "64Gi", cpu: "2" } }`,
  );
  const w = mkWorld(root);
  w.kube.nodes = [
    {
      metadata: { name: "small", labels: { "katacontainers.io/kata-runtime": "true" } },
      status: { nodeInfo: { architecture: "amd64" }, allocatable: { memory: "16Gi", cpu: "8" } },
    },
  ];
  assert.equal(await up(["--yes"], w.io), 0, "a warning, never a refusal — the node set moves");
  assert.match(
    w.err.join("\n"),
    // On jr2's Kata (this world's), each Sandbox pod also holds its VM's overhead on the node (ADR-0085, ADR-0064).
    /warning: no Sandbox node right now has the allocatable for a Size of memory 64Gi, cpu 2, and the overhead of the RuntimeClass kata-jr2 \(memory 640Mi, cpu 250m\) on top \(workflow "sized"\)/,
  );

  // A node that holds the Size and not the overhead of the RuntimeClass on top of it is no node for it.
  const tight = mkWorld(root);
  tight.kube.nodes = [
    {
      metadata: { name: "tight", labels: { "katacontainers.io/kata-runtime": "true" } },
      status: { nodeInfo: { architecture: "amd64" }, allocatable: { memory: "64Gi", cpu: "2" } },
    },
  ];
  assert.equal(await up(["--yes"], tight.io), 0);
  assert.match(
    tight.err.join("\n"),
    /no Sandbox node right now has the allocatable for a Size of memory 64Gi, cpu 2, and the overhead of the RuntimeClass kata-jr2/,
  );

  const fits = mkWorld(root);
  fits.kube.nodes = [
    {
      metadata: { name: "big", labels: { "katacontainers.io/kata-runtime": "true" } },
      status: { nodeInfo: { architecture: "amd64" }, allocatable: { memory: "128Gi", cpu: "32" } },
    },
  ];
  assert.equal(await up(["--yes"], fits.io), 0);
  assert.doesNotMatch(fits.err.join("\n"), /has the allocatable/);

  const unknown = mkWorld(root); // the default fake node reports no allocatable
  assert.equal(await up(["--yes"], unknown.io), 0);
  assert.doesNotMatch(unknown.err.join("\n"), /has the allocatable/);

  // The overhead is the live RuntimeClass's, not the shipped manifest's: a Kata of another owner states its own.
  const theirs = mkWorld(root);
  theirs.kube.runtimeClasses[0]!.overhead = { podFixed: { memory: "2Gi", cpu: "1" } };
  theirs.kube.nodes = [
    {
      metadata: { name: "fits-ours", labels: { "katacontainers.io/kata-runtime": "true" } },
      status: { nodeInfo: { architecture: "amd64" }, allocatable: { memory: "65Gi", cpu: "3" } },
    },
  ];
  assert.equal(await up(["--yes"], theirs.io), 0);
  assert.match(
    theirs.err.join("\n"),
    /no Sandbox node right now has the allocatable for a Size of memory 64Gi, cpu 2, and the overhead of the RuntimeClass kata-jr2 \(memory 2Gi, cpu 1\) on top/,
  );
});

test("`jr2 up` creates the two PriorityClasses before the operator, and none for a key the Instance names", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);
  const objects = appliedObjects(w);
  assert.deepEqual(
    { ...objects.get("PriorityClass/jr2-control"), metadata: undefined, description: undefined },
    {
      apiVersion: "scheduling.k8s.io/v1",
      kind: "PriorityClass",
      metadata: undefined,
      value: 100000,
      preemptionPolicy: "PreemptLowerPriority",
      globalDefault: false,
      description: undefined,
    },
  );
  assert.equal(objects.get("PriorityClass/jr2-sandbox")!.value, 1000);
  assert.equal(objects.get("PriorityClass/jr2-sandbox")!.preemptionPolicy, "Never");
  // Before anything that names them: a pod whose class does not exist is refused at admission.
  const firstClass = w.kube.applied.findIndex((m) => m.includes(`"kind":"PriorityClass"`));
  const operator = w.kube.applied.findIndex((m) => m.includes("controller-manager"));
  assert.ok(firstClass >= 0 && firstClass < operator, "the classes precede the operator layer");

  const own = await withWorkspace(
    await mkInstance(`export default { name: "own", priorityClasses: { sandbox: "batch-low" } };\n`, "own"),
  );
  const o = mkWorld(own);
  assert.equal(await up(["--yes"], o.io), 0);
  const ownObjects = appliedObjects(o);
  assert.ok(ownObjects.has("PriorityClass/jr2-control"), "the key it did not name is still jr2's");
  assert.ok(!ownObjects.has("PriorityClass/jr2-sandbox"), "the cluster's own scheme names the other");
});

test("the operator runs under the Instance's control class when `priorityClasses` names one", async () => {
  const root = await withWorkspace(
    await mkInstance(`export default { name: "own", priorityClasses: { control: "ops-high" } };\n`, "own"),
  );
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);
  const operatorApply = w.kube.applied.find((m) => m.includes("controller-manager") && m.includes("kind: Deployment"));
  assert.ok(operatorApply, "the operator layer was applied");
  assert.match(operatorApply, /priorityClassName: ops-high/);
  assert.doesNotMatch(operatorApply, /priorityClassName: jr2-control/, "no pod names a class jr2 did not create");
  assert.ok(!appliedObjects(w).has("PriorityClass/jr2-control"));
});

test("jr2's own pods are kit-sized: memory request = limit, a cpu request, no cpu limit, and the control class", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);
  const objects = appliedObjects(w);
  const orch = objects.get("Deployment/jr2-orchestrator")!.spec.template.spec;
  assert.equal(orch.priorityClassName, "jr2-control");
  assert.deepEqual(orch.containers[0].resources, {
    requests: { cpu: "500m", memory: "1Gi" },
    limits: { memory: "1Gi" },
  });
  assert.deepEqual(
    Object.keys(objects.get("Deployment/jr2-orchestrator")!.spec.template.metadata.annotations),
    ["jr2.dev/secret-digest"],
    "a restarted Orchestrator re-attaches — no disruption opt-out",
  );
});

// --- the Instance Effector (ADR-0068) ---------------------------------------------------------

/** A workflow that carries one http Effect naming `secret("jira")`. */
async function withHttpEffect(root: string, name = "jira"): Promise<string> {
  await writeFile(
    join(root, "workflows", "notify.ts"),
    `import { bearer, http, jr2Setup, secret } from ${JSON.stringify(KIT_SRC)};\n` +
      `const comment = http({ method: "POST", url: "https://jira.example.com/rest/api/2/issue", ` +
      `auth: bearer(secret("${name}")), timeout: "2m" });\n` +
      `export const machine = jr2Setup({ events: [], actors: { comment } })\n` +
      `  .createMachine({ id: "notify", initial: "idle", states: { idle: {} } });\n`,
  );
  return root;
}

/** A `@jr2/orchestrator/hooks` kind's module, by the file url a fixture config imports it with. */
const HOOK_KIND = (kind: string): string =>
  pathToFileURL(
    join(dirname(fileURLToPath(import.meta.url)), "..", "..", "orchestrator", "src", "hook-kinds", `${kind}.ts`),
  ).href;

/** The Instance Custodian as one converge applied it (ADR-0031, ADR-0068): its pod template, its `effector`
 * container, its Effector's Secret (the key and the literal Effect secrets, decoded) and its `effector.json`. */
function instanceCustodianOf(w: World) {
  const list = w.kube.applied.find(
    (m) => m.includes(`"kind":"StatefulSet"`) && m.includes(`"name":"jr2-instance-custodian"`),
  );
  if (list === undefined) return undefined;
  const items = (JSON.parse(list) as { items: Array<Record<string, any>> }).items;
  const template = items.find((i) => i.kind === "StatefulSet")!.spec.template;
  const secret = items.find((i) => i.kind === "Secret" && i.metadata.name === "jr2-effector-instance")!;
  const data = Object.fromEntries(
    Object.entries(secret.data as Record<string, string>).map(([k, v]) => [k, Buffer.from(v, "base64").toString()]),
  );
  const cm = items.find((i) => i.kind === "ConfigMap")!;
  return {
    list,
    items,
    template,
    pod: template.spec,
    effector: (template.spec.containers as Array<Record<string, any>>).find((c) => c.name === "effector")!,
    secret: data,
    effectorJson: JSON.parse(cm.data["effector.json"]),
  };
}

/** The env of the Orchestrator's container, by name. */
function orchestratorEnv(w: World): Record<string, string | undefined> {
  const orch = appliedObjects(w).get("Deployment/jr2-orchestrator") as unknown as {
    spec: { template: { spec: { containers: Array<{ env: Array<{ name: string; value?: string }> }> } } };
  };
  return Object.fromEntries(orch.spec.template.spec.containers[0]!.env.map((e) => [e.name, e.value]));
}

test("a mac Hook alone converges the Instance Custodian, whose effector container is the Instance Effector: its secret placed there, its kind's posts in the fence, the Hook reported (ADR-0031, ADR-0068)", async () => {
  const root = await mkInstance(
    `import { secret } from ${JSON.stringify(KIT_SRC)};\n` +
      `import { github } from ${JSON.stringify(HOOK_KIND("github"))};\n` +
      `import { slack } from ${JSON.stringify(HOOK_KIND("slack"))};\n` +
      `export default { name: "myinst", secrets: [{ name: "GH_HOOK", value: "gh-hook-value-0123" }, ` +
      `{ name: "SLACK_SIGNING", value: "slack-signing-0123" }], ` +
      `hooks: { forge: github({ secret: secret("GH_HOOK") }), chat: slack({ secret: secret("SLACK_SIGNING") }) } };\n`,
  );
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);
  const out = w.err.join("\n");
  assert.match(out, /secret GH_HOOK: an Effect secret in the Instance Effector \(hook forge\)/);
  assert.match(
    out,
    /Instance Effector: converging \(hook forge, hook chat; secrets `GH_HOOK`, `SLACK_SIGNING`; grace 30s\)/,
  );
  assert.match(out, /Instance Custodian: needed \(the Instance Effector serves hook forge, hook chat\)/);
  const custodian = instanceCustodianOf(w)!;
  assert.ok(custodian, "the Instance Custodian is applied");
  assert.equal(custodian.secret["effect.GH_HOOK"], "gh-hook-value-0123");
  assert.deepEqual(custodian.effectorJson.targets, [
    { scheme: "https", host: "hooks.slack.com", port: 443, secrets: [] },
  ]);
  // No pod of its own: the Instance Effector is a container of the Instance Custodian (ADR-0031).
  assert.ok(!w.kube.applied.some((m) => m.includes(`"name":"jr2-instance-effector"`)), "no Deployment of its own");
  // The Orchestrator is told where the Effector is and the key that it proves (ADR-0058); no Menu-only Agent, so no
  // Harness address.
  const env = orchestratorEnv(w);
  assert.equal(env.JR2_INSTANCE_EFFECTOR, "jr2-instance-custodian-0.jr2-instance-custodian.myinst.svc:8444");
  assert.equal(env.JR2_INSTANCE_EFFECTOR_KEY, rawPublicKeyOf(custodian.secret["effector.key"]!));
  assert.equal(env.JR2_INSTANCE_HARNESS, undefined);
});

test("a token Hook's secret: jr2 up writes its sha-256 into jr2-hook-digests, which the Orchestrator mounts; the value reaches no pod (ADR-0078)", async () => {
  const root = await mkInstance(
    `import { secret } from ${JSON.stringify(KIT_SRC)};\n` +
      `import { gitlab } from ${JSON.stringify(HOOK_KIND("gitlab"))};\n` +
      `export default { name: "myinst", secrets: [{ name: "GL_HOOK", value: "gl-hook-value-0123" }, ` +
      `{ name: "GL_STORED", valueFrom: { secretKeyRef: { name: "forge", key: "token" } } }], ` +
      `hooks: { lab: gitlab({ secret: secret("GL_HOOK") }), lab2: gitlab({ secret: secret("GL_STORED") }) } };\n`,
  );
  const w = mkWorld(root);
  // kubectl --from-file keeps a trailing newline; the digest is of the value a service sends.
  w.kube.set("myinst", "secret", "forge", {
    metadata: { name: "forge" },
    data: { token: Buffer.from("gl-stored-value-0123\n").toString("base64") },
  });
  assert.equal(await up(["--yes"], w.io), 0);
  const out = w.err.join("\n");
  assert.match(out, /secret GL_HOOK: a digest in the Orchestrator \(hook lab\)/);
  assert.doesNotMatch(out, /warning: .*GL_HOOK/, "a token Hook names its secret");
  assert.match(out, /Instance Effector: none/, "a token Hook needs no Instance Effector");
  const items = (JSON.parse(w.kube.applied.find(isInstanceList)!) as { items: Array<Record<string, any>> }).items;
  const digests = items.find((i) => i.kind === "Secret" && i.metadata.name === "jr2-hook-digests")!;
  const sha = (v: string) => createHash("sha256").update(v).digest("hex");
  assert.deepEqual(JSON.parse(digests.stringData["digests.json"]), {
    GL_HOOK: sha("gl-hook-value-0123"),
    GL_STORED: sha("gl-stored-value-0123"),
  });
  const pod = deploymentOf(w).spec.template.spec;
  assert.deepEqual(
    pod.containers[0].volumeMounts.find((m: { name: string }) => m.name === "hooks"),
    { name: "hooks", mountPath: "/etc/jr2/hooks", readOnly: true },
  );
  assert.deepEqual(
    pod.volumes.find((v: { name: string }) => v.name === "hooks"),
    { name: "hooks", secret: { secretName: "jr2-hook-digests" } },
  );
  for (const applied of w.kube.applied) {
    assert.ok(!applied.includes("gl-hook-value-0123"), "the value is in no object jr2 up applies");
  }
});

test("no token Hook: jr2-hook-digests is applied empty, so the Orchestrator's mount always has its Secret (ADR-0078)", async () => {
  const w = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  assert.equal(await up(["--yes"], w.io), 0);
  const items = (JSON.parse(w.kube.applied.find(isInstanceList)!) as { items: Array<Record<string, any>> }).items;
  const digests = items.find((i) => i.kind === "Secret" && i.metadata.name === "jr2-hook-digests")!;
  assert.deepEqual(digests.stringData, { "digests.json": "{}" });
});

test("an mcp Effect places its server's secret in the Instance Effector, and effector.json names the server (ADR-0079)", async () => {
  const root = await mkInstance(
    `export default { name: "myinst", secrets: [{ name: "SLACK_TOKEN", value: "xoxb-token-value-0123" }], ` +
      `mcp: { "slack-acme": { url: "https://mcp.slack.example/mcp", secret: "SLACK_TOKEN", timeout: "90s" } } };\n`,
  );
  await writeFile(
    join(root, "workflows", "notify.ts"),
    `import { jr2Setup, mcp } from ${JSON.stringify(KIT_SRC)};\n` +
      `const post = mcp.call("slack-acme", "post_message");\n` +
      `export const machine = jr2Setup({ events: [], actors: { post } })\n` +
      `  .createMachine({ id: "notify", initial: "idle", states: { idle: {} } });\n`,
  );
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);
  const out = w.err.join("\n");
  assert.match(out, /post: mcp call slack-acme\/post_message — the server's timeout, in the Instance Effector/);
  assert.match(out, /secret SLACK_TOKEN: an Effect secret in the Instance Effector \(notify\/post\)/);
  const custodian = instanceCustodianOf(w)!;
  assert.equal(custodian.secret["effect.SLACK_TOKEN"], "xoxb-token-value-0123");
  assert.deepEqual(custodian.effectorJson, {
    version: 1,
    placement: "instance",
    targets: [{ scheme: "https", host: "mcp.slack.example", port: 443, secrets: ["SLACK_TOKEN"] }],
    mcp: { "slack-acme": { url: "https://mcp.slack.example/mcp", secret: "SLACK_TOKEN", timeoutMs: 90_000 } },
    // The cluster's ranges, for the Effector's dial guard (ADR-0059).
    clusterCidrs: ["10.96.0.0/16", "10.244.0.0/24"],
  });
  assert.equal(custodian.pod.terminationGracePeriodSeconds, 120, "the server's timeout, plus the read margin");
});

test("jr2 up refuses an mcp Effect whose server the mcp block does not declare (ADR-0079)", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  await writeFile(
    join(root, "workflows", "notify.ts"),
    `import { jr2Setup, mcp } from ${JSON.stringify(KIT_SRC)};\n` +
      `const post = mcp.call("slack-acme", "post_message");\n` +
      `export const machine = jr2Setup({ events: [], actors: { post } })\n` +
      `  .createMachine({ id: "notify", initial: "idle", states: { idle: {} } });\n`,
  );
  const w = mkWorld(root);
  assert.notEqual(await up(["--yes"], w.io), 0);
  assert.match(
    w.err.join("\n"),
    /the mcp Effect "post" names the MCP server "slack-acme", which the mcp block of jr2\.config\.ts declares no server/,
  );
  assert.equal(w.kube.applied.length, 0, "nothing is applied");
});

test("an http Effect places its secret in the Instance Effector, a container of the Instance Custodian: its Secret, its key, the report (ADR-0031, ADR-0068)", async () => {
  const root = await withHttpEffect(
    await mkInstance(
      `export default { name: "myinst", secrets: [{ name: "jira", value: "jira-token-value-0123" }, ` +
        `{ name: "orphan", value: "orphan-value-0123" }] };\n`,
    ),
  );
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);
  const out = w.err.join("\n");
  assert.match(out, /comment: http POST https:\/\/jira\.example\.com — 120s, in the Instance Effector, secrets "jira"/);
  assert.match(out, /secret jira: an Effect secret in the Instance Effector \(notify\/comment\)/);
  assert.match(out, /warning: secrets\[1\] \(orphan\) is named by nothing; goes nowhere/);
  assert.match(out, /Instance Effector: converging \(notify\/comment; secrets `jira`; grace 150s\)/);

  const custodian = instanceCustodianOf(w)!;
  assert.deepEqual(
    custodian.items.map((i) => `${i.kind}/${i.metadata.name}`),
    [
      "Secret/jr2-instance-custodian-harness",
      "Secret/jr2-effector-instance",
      "ConfigMap/jr2-instance-custodian",
      "Service/jr2-instance-custodian",
      "StatefulSet/jr2-instance-custodian",
    ],
  );
  assert.equal(custodian.secret["effect.jira"], "jira-token-value-0123");
  assert.equal(custodian.secret["effect.orphan"], undefined, "a secret nothing names goes nowhere");
  // Its key is jr2 up's, kept in its Secret; the Orchestrator pins the public key (ADR-0058).
  assert.match(custodian.secret["effector.key"]!, /BEGIN PRIVATE KEY/);
  assert.equal(orchestratorEnv(w).JR2_INSTANCE_EFFECTOR_KEY, rawPublicKeyOf(custodian.secret["effector.key"]!));
  assert.deepEqual(custodian.effectorJson, {
    version: 1,
    placement: "instance",
    targets: [{ scheme: "https", host: "jira.example.com", port: 443, secrets: ["jira"] }],
    // The cluster's ranges, for the Effector's dial guard (ADR-0059).
    clusterCidrs: ["10.96.0.0/16", "10.244.0.0/24"],
  });
  const { pod, effector } = custodian;
  assert.equal(pod.terminationGracePeriodSeconds, 150, "the longest Effect timeout, plus the read margin");
  assert.equal(
    effector.env.find((e: { name: string }) => e.name === "JR2_EFFECTOR_DRAIN_SECONDS").value,
    "145",
    "the drain ends 5 s before the grace",
  );
  assert.equal(effector.env.find((e: { name: string }) => e.name === "JR2_PLACEMENT").value, "instance");
  assert.match(effector.image, /jr2-effector/);
  assert.equal(effector.securityContext.readOnlyRootFilesystem, true);
  assert.equal(effector.securityContext.runAsNonRoot, true);
  assert.equal(pod.automountServiceAccountToken, false);
  assert.ok(custodian.template.metadata.annotations["jr2.dev/effector-digest"]);
  assert.deepEqual(pod.volumes.find((v: { name: string }) => v.name === "effect-secrets").projected.sources, [
    { secret: { name: "jr2-effector-instance", items: [{ key: "effect.jira", path: "jira" }] } },
  ]);
  const service = custodian.items.find((i) => i.kind === "Service")!;
  assert.equal(service.spec.clusterIP, "None");
  assert.equal(service.spec.publishNotReadyAddresses, true);
  // The namespace's policies admit this Instance's Orchestrator alone to a pod of the role custodian (ADR-0084).
  assert.equal(custodian.template.metadata.labels["jr2.dev/role"], "custodian");
  assert.ok(
    !JSON.stringify(w.kube.applied.filter((m) => m !== custodian.list)).includes("jira-token-value-0123"),
    "the value lands in the Instance Custodian's objects alone",
  );
  assert.ok(
    !JSON.stringify(custodian.items.filter((i) => i.metadata.name !== "jr2-effector-instance")).includes(
      Buffer.from("jira-token-value-0123").toString("base64"),
    ),
    "…and in its Effector's Secret alone",
  );
});

test("the Instance Effector trusts the instance's caBundle: the jr2-ca ConfigMap mounted, JR2_CA_FILE naming its file (ADR-0068, ADR-0020)", async () => {
  const effectorPod = async (config: string, pem?: string) => {
    const root = await withHttpEffect(await mkInstance(config));
    if (pem) await writeFile(join(root, "ca.crt"), pem);
    const w = mkWorld(root);
    assert.equal(await up(["--yes"], w.io), 0);
    const custodian = instanceCustodianOf(w)!;
    return { pod: custodian.pod, effector: custodian.effector, w };
  };
  const secrets = `secrets: [{ name: "jira", value: "jira-token-value-0123" }]`;
  const pem = "-----BEGIN CERTIFICATE-----\nfake\n-----END CERTIFICATE-----\n";
  const {
    pod,
    effector: container,
    w,
  } = await effectorPod(`export default { name: "myinst", harness: { caBundle: "ca.crt" }, ${secrets} };\n`, pem);
  const caFile = container.env.find((e: { name: string }) => e.name === "JR2_CA_FILE");
  const caMount = container.volumeMounts.find((m: { name: string }) => m.name === "trust");
  assert.deepEqual(
    pod.volumes.find((v: { name: string }) => v.name === "trust"),
    { name: "trust", configMap: { name: "jr2-ca" } },
  );
  assert.equal(caMount.readOnly, true);
  assert.equal(caFile.value, `${caMount.mountPath}/ca.crt`, "the env names the mounted file");
  const cm = JSON.parse(w.kube.applied.find((m) => m.includes(`"name":"jr2-ca"`))!);
  assert.equal(cm.data["ca.crt"], pem, "…and the ConfigMap holds the bundle under that key");

  const none = await effectorPod(`export default { name: "myinst", ${secrets} };\n`);
  assert.ok(!none.pod.volumes.some((v: { name: string }) => v.name === "trust"), "no caBundle, no mount");
  assert.ok(!none.effector.env.some((e: { name: string }) => e.name === "JR2_CA_FILE"));
});

test("the Instance Effector's digest is a function of its secret inputs: the same inputs keep it, an edit rolls it (ADR-0068)", async () => {
  const signing = randomBytes(32).toString("base64");
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const digestOf = async (secrets: string): Promise<string> => {
    const w = mkWorld(
      await withHttpEffect(await mkInstance(`export default { name: "myinst", secrets: ${secrets} };\n`)),
    );
    // The kept signing key: the digest is keyed with it, so every converge here keys with one.
    w.kube.set("myinst", "secret", "jr2-instance", {
      data: { JR2_INSTANCE_TOKEN: b64("tok"), JR2_SIGNING_KEY: b64(signing) },
    } as never);
    w.kube.set("myinst", "secret", "team", {
      data: { jira: b64("team-jira-value-0123"), other: b64("team-other-value-4567") },
    } as never);
    // The kept key of the Instance Custodian's Effector: a key is a secret input too, and jr2 up keeps it.
    w.kube.set("myinst", "secret", "jr2-effector-instance", { data: { "effector.key": b64(effectorPem) } } as never);
    assert.equal(await up(["--yes"], w.io), 0);
    return instanceCustodianOf(w)!.template.metadata.annotations["jr2.dev/effector-digest"];
  };
  const effectorPem = newCustodianKey();
  const literal = await digestOf(`[{ name: "jira", value: "jira-token-value-0123" }]`);
  assert.equal(
    await digestOf(`[{ name: "jira", value: "jira-token-value-0123" }]`),
    literal,
    "the same inputs, the same pod",
  );
  assert.notEqual(
    await digestOf(`[{ name: "jira", value: "jira-token-value-4567" }]`),
    literal,
    "a new value rolls it",
  );
  const fromSecret = await digestOf(`[{ name: "jira", valueFrom: { secretKeyRef: { name: "team", key: "jira" } } }]`);
  assert.notEqual(fromSecret, literal, "a literal moved to the user's Secret rolls it");
  assert.notEqual(
    await digestOf(`[{ name: "jira", valueFrom: { secretKeyRef: { name: "team", key: "other" } } }]`),
    fromSecret,
    "another key of the user's Secret rolls it",
  );
});

test("every text that says what jr2 up keeps of a valueFrom value names the digest beside the length (ADR-0068)", async () => {
  // The test above holds the code: `jr2 up` keeps a value's length (ADR-0068) AND a keyed digest of it
  // (the roll). A sentence that says it keeps the length ALONE tells a reader the digest does not
  // exist — ADR-0068 said so after the digest landed. So no ADR and no source says "only" of it.
  let read = 0;
  for (const dir of ["docs/adr", "packages/cli/src", "packages/orchestrator/src"]) {
    for (const file of await readdir(join(REPO_ROOT, dir), { recursive: true })) {
      if (!/\.(md|ts)$/.test(file)) continue;
      read += 1;
      const text = (await readFile(join(REPO_ROOT, dir, file), "utf8")).replace(/\s+/g, " ");
      const stale = /keeps only (?:that|the|its) length/i.exec(text);
      assert.equal(stale, null, `${dir}/${file} says jr2 up "${stale?.[0]}" of a value; it also keeps a keyed digest`);
    }
  }
  assert.ok(read > 0, "the texts were read");
  const adr = await readFile(
    join(REPO_ROOT, "docs/adr/0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md"),
    "utf8",
  );
  const flat = adr.replace(/\s+/g, " ");
  assert.match(flat, /keeps that length and a keyed digest of the value/);
  // The ADR names the pod that the digest rolls: the Instance Custodian, whose Effector holds the values (ADR-0031).
  assert.match(
    flat,
    /Its template carries `jr2\.dev\/effector-digest`, an HMAC over every secret input of its Effector/,
  );
  assert.match(flat, /so an edit rolls it at the next `jr2 up`/);
});

test("no Effect placed there and no Menu-only Agent: no Instance Custodian, and a stale one is deleted (ADR-0031, ADR-0068)", async () => {
  const w = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  assert.equal(await up(["--yes"], w.io), 0);
  assert.match(w.err.join("\n"), /Instance Effector: none \(no Effect is placed there, and no Hook needs it\)/);
  assert.equal(instanceCustodianOf(w), undefined);
  for (const key of [
    "statefulset/jr2-instance-custodian",
    "service/jr2-instance-custodian",
    "configmap/jr2-instance-custodian",
    "secret/jr2-instance-custodian-harness",
    "secret/jr2-effector-instance",
  ]) {
    assert.ok(w.kube.deleted.includes(`myinst/${key}`), key);
  }
  const env = orchestratorEnv(w);
  assert.equal(env.JR2_INSTANCE_EFFECTOR, undefined);
  assert.equal(env.JR2_INSTANCE_EFFECTOR_KEY, undefined);
});

test("an Effect secret shorter than 8 characters is refused before anything is built or applied (ADR-0068)", async () => {
  const root = await withHttpEffect(
    await mkInstance(`export default { name: "myinst", secrets: [{ name: "jira", value: "short" }] };\n`),
  );
  const w = mkWorld(root);
  await assert.rejects(
    () => up(["--yes"], w.io),
    /secrets\[0\] \(jira\) is an Effect secret shorter than 8 characters/,
  );
  assert.deepEqual(w.built, [], "nothing was built");
  assert.deepEqual(w.kube.applied, [], "nothing was applied");
});

test("a valueFrom Effect secret shorter than 8 characters in the user's Secret is refused before the instance is applied, value unshown (ADR-0068)", async () => {
  const root = await withHttpEffect(
    await mkInstance(
      `export default { name: "myinst", secrets: [{ name: "jira", valueFrom: { secretKeyRef: { name: "team", key: "jira" } } }] };\n`,
    ),
  );
  const w = mkWorld(root);
  // A trailing newline (`kubectl create secret --from-file`) is not counted, as the Effector drops it.
  w.kube.set("myinst", "secret", "team", { data: { jira: Buffer.from("tiny-7c\n").toString("base64") } } as never);
  await assert.rejects(
    () => up(["--yes"], w.io),
    (err: Error) => {
      assert.match(err.message, /secrets\[0\] \(jira\) is an Effect secret shorter than 8 characters/);
      assert.ok(!err.message.includes("tiny-7c"), "the value itself is not shown");
      return true;
    },
  );
  assert.ok(!w.kube.applied.some((m) => m.includes(`"name":"jr2-instance-custodian"`)), "no Effector is applied");
  // Long enough, the same reference converges.
  const ok = mkWorld(root);
  ok.kube.set("myinst", "secret", "team", {
    data: { jira: Buffer.from("team-jira-value-0123").toString("base64") },
  } as never);
  assert.equal(await up(["--yes"], ok.io), 0);
});

test("an Effect that names a secret the list does not hold is refused before anything is built or applied, naming the line to add (ADR-0050)", async () => {
  const root = await withHttpEffect(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  await assert.rejects(() => up(["--yes"], w.io), /names secret\("jira"\), which the `secrets` list does not hold/);
  assert.deepEqual(w.built, [], "nothing was built");
  assert.deepEqual(w.kube.applied, [], "nothing was applied");
});

/** A `workspace()` whose pod is named the Held secrets in `secrets` (ADR-0059). */
async function withHeldWorkspace(root: string, secrets: string[]): Promise<string> {
  await writeFile(
    join(root, "workflows", "coding.ts"),
    `import { jr2Setup, workspace } from ${JSON.stringify(KIT_SRC)};\n` +
      `const body = jr2Setup({ events: [] })\n` +
      `  .createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
      `export const machine = workspace(body, { repos: { app: "https://e.test/a.git" }, ` +
      `secrets: ${JSON.stringify(secrets)} });\n`,
  );
  return root;
}

test("jr2 up writes the converged ConfigMap of the Assembly, immutable, with no value in it, and makes it again when its facts change (ADR-0001)", async () => {
  const config = `export default { name: "myinst", secrets: [{ name: "JIRA_TOKEN", value: "jira-token-value-0123", hosts: ["jira.example.com"] }] };\n`;
  const root = await withHeldWorkspace(await withHttpEffect(await mkInstance(config), "JIRA_TOKEN"), ["JIRA_TOKEN"]);
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);
  const made = [...w.kube.objects].filter(([k]) => k.startsWith("myinst/configmap/jr2-converged-"));
  assert.equal(made.length, 1, "one converged ConfigMap");
  const [key, cm] = made[0]!;
  const data = (cm as unknown as { data: Record<string, string>; immutable: boolean }).data;
  assert.equal((cm as unknown as { immutable: boolean }).immutable, true);
  const facts = JSON.parse(data["converged.json"]!) as { workspaces: Record<string, { proxy: { held?: unknown[] } }> };
  assert.equal(Object.keys(facts.workspaces).length, 1);
  assert.ok(!data["converged.json"]!.includes("jira-token-value-0123"), "no value in the ConfigMap");
  assert.ok(!w.err.join("\n").includes("jira-token-value-0123"), "no value in a line of the converge");
  assert.match(w.err.join("\n"), /converged: jr2-converged-[0-9a-f]+ \(1 container Secret\(s\)\)/);
  // Each Harness dials the Orchestrator's listener for Harnesses, on the mutual TLS, never its API port (ADR-0058).
  assert.equal(
    (JSON.parse(data["converged.json"]!) as { orchestrator: { address: string } }).orchestrator.address,
    "jr2-orchestrator.myinst.svc:9443",
  );
  // The same Assembly with other facts: the ConfigMap is made again, since it is immutable.
  w.kube.objects.set(key, { ...cm, data: { "converged.json": "{}" } } as never);
  const del = w.kube.deleteObject.bind(w.kube);
  w.kube.deleteObject = async (opts) => {
    await del(opts);
    w.kube.objects.delete(`${opts.namespace ?? ""}/${opts.kind}/${opts.name}`);
  };
  assert.equal(await up(["--yes"], w.io), 0);
  assert.ok(w.kube.deleted.includes(key), "the old one is deleted first");
  assert.match(w.err.join("\n"), /holds other facts of the same Assembly; making it again/);
  assert.notEqual(
    (w.kube.objects.get(key) as unknown as { data: Record<string, string> }).data["converged.json"],
    "{}",
  );
});

test("one secret both Held and named by an Effect is both, and the report says so per pod", async () => {
  const config = `export default { name: "myinst", secrets: [{ name: "JIRA_TOKEN", value: "jira-token-value-0123", hosts: ["jira.example.com"] }] };\n`;
  const root = await withHeldWorkspace(await withHttpEffect(await mkInstance(config), "JIRA_TOKEN"), ["JIRA_TOKEN"]);
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);
  const out = w.err.join("\n");
  assert.match(
    out,
    /secret JIRA_TOKEN: Held in Workspace of workflow "coding" and an Effect secret in the Instance Effector \(notify\/comment\)/,
  );
  assert.match(out, /Workspace of workflow "coding": Custodian holds JIRA_TOKEN/);
  assert.match(out, /the Instance Effector: holds JIRA_TOKEN/);
  // The Workspace's pod has its own values' Secret; the Effector its own.
  const objects = appliedObjects(w);
  const pod = workspaceHeldPod({ workflow: "coding", route: [] });
  // The pod's `proxy` Secret is written by the converged facts alone, as data (converged.ts).
  const podSecret = objects.get(`Secret/jr2-held-secrets-${pod}`)?.data as Record<string, string> | undefined;
  assert.deepEqual(
    Object.fromEntries(Object.entries(podSecret ?? {}).map(([k, v]) => [k, Buffer.from(v, "base64").toString()])),
    { JIRA_TOKEN: "jira-token-value-0123" },
  );
  // As a Held secret its name is an env var; one that is not is refused as one (R2).
  const lower = await withHeldWorkspace(
    await mkInstance(
      `export default { name: "myinst", secrets: [{ name: "jira", value: "jira-token-value-0123", hosts: ["jira.example.com"] }] };\n`,
    ),
    ["jira"],
  );
  await assert.rejects(() => up(["--yes"], mkWorld(lower).io), /not an env var name/);
});

test("hosts alone places nothing: an Effect secret with hosts that no workspace() lists reaches no Custodian (ADR-0059)", async () => {
  // The verifier's case: a known model key that only an Effect names, with one default host or
  // none, is the Effector's alone — no Custodian binds it, and R5 does not fire.
  for (const name of ["HF_TOKEN", "AZURE_OPENAI_API_KEY"]) {
    const root = await withHttpEffect(
      await mkInstance(
        `export default { name: "myinst", secrets: [{ name: "${name}", value: "a-long-enough-value" }] };\n`,
        "myinst",
        DECISIONER_AGENTS,
      ),
      name,
    );
    const w = mkWorld(root);
    assert.equal(await up(["--yes"], w.io), 0, name);
    const valueSecrets = [...appliedObjects(w).keys()].filter((k) => k.startsWith("Secret/jr2-held-secrets-"));
    assert.deepEqual(valueSecrets, [], name);
    assert.match(w.err.join("\n"), new RegExp(`secret ${name}: an Effect secret in the Instance Effector`));
  }
});

test("each entry's push Secret is labeled, and no ConfigMap holds its value (ADR-0051)", () => {
  const list = JSON.parse(
    instanceObjects({
      name: "myinst",
      namespace: "myinst",
      image: "jr2-orchestrator:o",
      secretData: {},
      held: { pods: [] },
      imageRefs: {},
      gitPushes: [
        {
          match: "*",
          folder: "jr2-git-push-0a1b2c3d",
          push: ["token"],
          files: [],
          data: { "entry.json": "{}", password: "ghp_token_value_0123" },
        },
      ],
    }),
  ) as { items: Array<Record<string, any>> };
  const maps = list.items.filter((i) => i.kind === "ConfigMap");
  assert.ok(!JSON.stringify(maps).includes("ghp_token"), "no value");
  // The entry's own push Secret, labeled so a stale one is found.
  const push = list.items.find((i) => i.kind === "Secret" && i.metadata.name === "jr2-git-push-0a1b2c3d")!;
  assert.equal(push.metadata.labels["jr2.dev/git-push"], "true");
  assert.equal(push.stringData.password, "ghp_token_value_0123");
});

test("no ADR, glossary entry or source says `jr2 up` reads `.env` into the Orchestrator's Secret (ADR-0068)", async () => {
  // The converge test that holds `jr2-instance` to jr2's own keys holds the code: each git token
  // goes to its entry's clone Secret. A sentence that sends `.env` into the Orchestrator's Secret
  // tells a reader the Orchestrator holds a value — ADR-0043 and two comments on the bundle stage
  // said so once.
  const stale = /(?:\.env`?|reads it) [^.]{0,40}into the Orchestrator's (?:Secret|env)/i;
  const texts: Array<[string, string]> = [["GLOSSARY.md", await readFile(join(REPO_ROOT, "GLOSSARY.md"), "utf8")]];
  for (const dir of ["docs/adr", "packages/cli/src", "packages/cli/test", "packages/orchestrator/src"]) {
    for (const file of await readdir(join(REPO_ROOT, dir), { recursive: true })) {
      if (!/\.(md|ts)$/.test(file) || file === "up.test.ts") continue;
      texts.push([`${dir}/${file}`, await readFile(join(REPO_ROOT, dir, file), "utf8")]);
    }
  }
  assert.ok(texts.length > 1, "the texts were read");
  for (const [file, raw] of texts) {
    // A comment's line breaks carry `//` or `*`; drop them so a sentence reads as one line.
    const text = raw.replace(/\s*(?:\/\/|\*)\s+/g, " ").replace(/\s+/g, " ");
    assert.equal(stale.exec(text)?.[0], undefined, `${file} still sends .env into the Orchestrator's Secret`);
  }
});

/** The `gitCredentials` of the converged ConfigMap that `jr2 up` applied. */
function gitCredentialsOf(w: ReturnType<typeof mkWorld>): NonNullable<Converged["gitCredentials"]> {
  const key = [...w.kube.objects.keys()].find((k) => k.includes("/configmap/jr2-converged-"))!;
  const cm = w.kube.objects.get(key) as unknown as { data: Record<string, string> };
  return (JSON.parse(cm.data["converged.json"]!) as Converged).gitCredentials ?? [];
}

/** Each Secret volume of the Repo cache that `jr2 up` applied, with the keys that it mounts. */
function cacheVolumes(w: ReturnType<typeof mkWorld>): Array<[string, unknown]> {
  const sts = appliedObjects(w).get("StatefulSet/jr2-repo-cache") as unknown as {
    spec: { template: { spec: { volumes: Array<{ secret?: { secretName: string; items: unknown } }> } } };
  };
  return sts.spec.template.spec.volumes.flatMap(
    (v): Array<[string, unknown]> => (v.secret ? [[v.secret.secretName, v.secret.items]] : []),
  );
}

/** An instance whose one workflow pushes Repo Slot `app`, bound to `url`. */
async function pushingInstance(
  url: string,
  credentials: string,
  sign: boolean | string = false,
  secrets = `[{ name: "GH_TOKEN", value: "ghp_0123456789abcdef" }]`,
): Promise<string> {
  const root = await mkInstance(
    `export default { name: "myinst", secrets: ${secrets}, git: { credentials: ${credentials} } };\n`,
  );
  const options = typeof sign === "string" ? sign : sign ? "{ sign: true }" : "";
  // A squash also takes the message of its one commit.
  const input = options.includes("squash")
    ? `{ worktree: "/work/app/fix", message: "m" }`
    : `{ worktree: "/work/app/fix" }`;
  await writeFile(
    join(root, "workflows", "publish.ts"),
    `import { jr2Setup, push, workspace } from ${JSON.stringify(KIT_SRC)};\n` +
      `const publish = push(${options});\n` +
      `const body = jr2Setup({ events: [], actors: { publish } })\n` +
      `  .createMachine({ id: "body", on: { "workspace.lost": {} }, initial: "run", states: { run: { invoke: { src: "publish", input: ${input}, onDone: "done" } }, done: { type: "final" } } });\n` +
      `export const machine = workspace(body, { repos: { app: ${JSON.stringify(url)} } });\n`,
  );
  return root;
}

test("jr2 up refuses an unsigned squash only when the matched entry has neither sign nor committer, and names both fixes (ADR-0067)", async () => {
  const url = "https://git.example.com/acme/app.git";
  const bare = mkWorld(await pushingInstance(url, `[{ match: "*", token: "GH_TOKEN" }]`, "{ squash: true }"));
  await assert.rejects(
    () => up(["--yes"], bare.io),
    /squashed without sign, and git\.credentials entry "\*" holds neither sign nor committer.*add committer: \{ name: "<committer name>", email: "<committer email>" \} to it, or sign the push — push\(\{ squash: true, sign: true \}\) — and add sign: \{ sshKey/s,
  );
  assert.deepEqual(bare.kube.applied, [], "nothing applied");
  // The first fix: a committer. The entry's push Secret says who commits the squash.
  const committed = mkWorld(
    await pushingInstance(
      url,
      `[{ match: "*", token: "GH_TOKEN", committer: { name: "jr2 bot", email: "bot@example.test" } }]`,
      "{ squash: true }",
    ),
  );
  assert.equal(await up(["--yes"], committed.io), 0);
  const secret = appliedObjects(committed).get(`Secret/${gitPushSecretName("*")}`)!;
  assert.deepEqual(JSON.parse(secret.stringData["entry.json"]).committer, {
    name: "jr2 bot",
    email: "bot@example.test",
  });
  // A signed squash needs no committer: the signer commits (in an image that holds ssh-keygen).
  const signed = mkWorld(
    await withImage(
      await pushingInstance(
        url,
        `[{ match: "*", token: "GH_TOKEN", sign: { sshKey: { secretRef: { name: "signer" } }, name: "n", email: "e@x.test" } }]`,
        "{ squash: true, sign: true }",
      ),
      "default",
    ),
  );
  assert.equal(await up(["--yes"], signed.io), 0);
});

test("jr2 up writes a literal git token alone, and names each key of the user's Secrets by reference (ADR-0051)", async () => {
  const root = await withImage(
    await pushingInstance(
      "https://github.com/ourorg/app.git",
      `[{ match: "*", token: "GH_TOKEN", sshKey: { secretRef: { name: "jr2-git-ssh" } }, sign: { sshKey: { secretRef: { name: "signer" } }, name: "jr2 bot", email: "bot@example.test" } }]`,
      true,
    ),
    "default",
  );
  const w = mkWorld(root);
  const b64 = (v: string) => Buffer.from(v).toString("base64");
  w.kube.set("myinst", "secret", "jr2-git-ssh", {
    metadata: { name: "jr2-git-ssh" },
    data: { identity: b64("PRIVATE-PUSH"), known_hosts: b64("github.com ssh-ed25519 AAAA") },
  } as never);
  w.kube.set("myinst", "secret", "signer", {
    metadata: { name: "signer" },
    data: { identity: b64("PRIVATE-SIGN") },
  } as never);
  w.kube.set("myinst", "secret", "jr2-git-push-stale", {
    metadata: { name: "jr2-git-push-stale", labels: { "jr2.dev/git-push": "true" } },
  });
  assert.equal(await up(["--yes"], w.io), 0);
  const objects = appliedObjects(w);
  const name = gitPushSecretName("*");
  const secret = objects.get(`Secret/${name}`)!;
  assert.ok(secret, "the entry's push Secret");
  // The token is `password` (packages/custodian/internal/secrets/git.go): the Effector of a Workspace's Custodian
  // mounts the folder and spends the token itself, so there is no Stand-in of it (ADR-0068).
  assert.deepEqual(Object.keys(secret.stringData).sort(), ["entry.json", "password"]);
  assert.equal(secret.stringData.password, "ghp_0123456789abcdef");
  assert.deepEqual(JSON.parse(secret.stringData["entry.json"]), {
    match: "*",
    order: 0,
    push: ["ssh", "token"],
    sign: { format: "ssh", name: "jr2 bot", email: "bot@example.test" },
  });
  assert.deepEqual(gitCredentialsOf(w)[0]!.push, {
    name,
    files: [
      { name: "entry.json", secret: name, key: "entry.json" },
      { name: "identity", secret: "jr2-git-ssh", key: "identity" },
      { name: "known_hosts", secret: "jr2-git-ssh", key: "known_hosts" },
      { name: "password", secret: name, key: "password" },
      { name: "sign.identity", secret: "signer", key: "identity" },
    ],
  });
  const all = JSON.stringify([...objects.values()]);
  for (const value of ["PRIVATE-PUSH", "PRIVATE-SIGN"]) {
    assert.ok(!all.includes(value) && !all.includes(b64(value)), "no key of the user's Secrets is copied");
  }
  assert.ok(
    [...objects.values()].every((o) => o.kind !== "ConfigMap" || !JSON.stringify(o).includes("ghp_")),
    "no value in a ConfigMap",
  );
  const own = [...objects.values()].find(
    (o) => o.kind === "Secret" && String(o.metadata.name).startsWith("jr2-effector-"),
  );
  assert.ok(!JSON.stringify(own ?? {}).includes("ghp_"), "no push token in the Workspace's Secret");
  assert.ok(w.kube.deleted.includes("myinst/secret/jr2-git-push-stale"), "a stale entry's Secret goes");
  assert.match(w.err.join("\n"), /pushes Repo Slot "app" with git\.credentials "\*"/, "the report names the entry");
});

// --- the Instance manifests (ADR-0019) ---------------------------------------------------------------------------

const ESO = "external-secrets.io/v1";
const EXTERNAL_SECRET = `apiVersion: ${ESO}\nkind: ExternalSecret\nmetadata:\n  name: github\n`;
const GITHUB_SECRETS = `[{ name: "GITHUB_TOKEN", valueFrom: { secretKeyRef: { name: "github", key: "token" } } }]`;

/** An Instance whose git token is in the Secret `github`, with these files in `manifests/`. */
async function withManifests(files: Record<string, string>, secrets = GITHUB_SECRETS): Promise<string> {
  const root = await pushingInstance(
    "https://github.com/ourorg/app.git",
    `[{ match: "github.com/ourorg/", token: "GITHUB_TOKEN" }]`,
    false,
    secrets,
  );
  await mkdir(join(root, "manifests"));
  for (const [name, text] of Object.entries(files)) await writeFile(join(root, "manifests", name), text);
  return root;
}
/** A cluster with External Secrets, which makes the Secret `github` when the `ExternalSecret` is applied. */
function withEso(w: World): World {
  w.kube.served[ESO] = [{ name: "externalsecrets", kind: "ExternalSecret", namespaced: true }];
  w.kube.onFiles = () => {
    w.kube.set("myinst", "secret", "github", {
      metadata: { name: "github", ownerReferences: [{ apiVersion: ESO, kind: "ExternalSecret", name: "github" }] },
      data: { token: Buffer.from("ghp_from_the_vault_0123456789").toString("base64") },
    } as never);
  };
  return w;
}
const recordOf = (w: World): Array<{ kind: string; name: string; resource: string }> | undefined => {
  const last = w.kube.applied.filter((m) => m.includes('"name":"jr2-manifests"')).at(-1);
  return last && JSON.parse(JSON.parse(last).data["applied.json"]);
};
/** The record as the cluster has it, for the next converge. */
const setRecord = (w: World, objects: object[]): void =>
  w.kube.set("myinst", "configmap", "jr2-manifests", { data: { "applied.json": JSON.stringify(objects) } } as never);
const GITHUB_ES = { apiVersion: ESO, kind: "ExternalSecret", resource: "externalsecrets", name: "github" };

test("the Instance manifests are applied after the namespace and before each other object, and a first converge finds the Secret that a tool makes from them (ADR-0019)", async () => {
  const sa = JSON.stringify({ apiVersion: "v1", kind: "ServiceAccount", metadata: { name: "vault-reader" } });
  const w = withEso(mkWorld(await withManifests({ "github.yaml": EXTERNAL_SECRET, "sa.json": sa, "README.md": "x" })));
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));

  assert.equal(w.kube.appliedFiles.length, 1);
  const [apply] = w.kube.appliedFiles;
  assert.deepEqual(apply!.files, ["github.yaml", "sa.json"], "and no file of another kind");
  assert.deepEqual([apply!.namespace, apply!.fieldManager], ["myinst", "jr2-manifests"]);
  const before = w.kube.applied.slice(0, apply!.after).map((m) => JSON.parse(m) as Record<string, any>);
  assert.deepEqual(
    before.map((o) => `${o.kind} ${o.metadata.name}`),
    ["Namespace myinst", "ConfigMap jr2-manifests"],
    "the record comes before the apply, so a converge that stops loses no object",
  );
  assert.deepEqual(
    recordOf(w)?.map((o) => `${o.resource}/${o.name}`),
    ["externalsecrets/github", "serviceaccounts/vault-reader"],
  );
});

test("a kind that the cluster does not have, and an object of the whole cluster, are refused before the first write (ADR-0019)", async () => {
  const ns = `apiVersion: v1\nkind: Namespace\nmetadata:\n  name: other\n`;
  const w = mkWorld(await withManifests({ "github.yaml": EXTERNAL_SECRET, "ns.yaml": ns }));
  assert.equal(await up(["--yes"], w.io), 1);
  const err = w.err.join("");
  assert.match(
    err,
    /refusing: manifests\/github\.yaml: ExternalSecret "github": the cluster has no kind ExternalSecret of external-secrets\.io\/v1/,
  );
  assert.match(err, /refusing: manifests\/ns\.yaml: Namespace "other" is an object of the whole cluster/);
  assert.deepEqual(w.kube.applied, []);
  assert.deepEqual(w.confirms, [], "and nothing was asked");
});

test("an object whose file is gone is deleted after the publish, and stays while the config names the Secret that it owns (ADR-0019)", async () => {
  const sa = { apiVersion: "v1", kind: "ServiceAccount", resource: "serviceaccounts", name: "old" };
  // The config still names `github`: the ExternalSecret stays, and the other object goes.
  const kept = withEso(mkWorld(await withManifests({})));
  kept.kube.onFiles();
  setRecord(kept, [GITHUB_ES, sa]);
  assert.equal(await up(["--yes"], kept.io), 0, kept.err.join(""));
  assert.ok(kept.kube.deleted.includes("myinst/serviceaccounts/old"));
  assert.ok(!kept.kube.deleted.some((d) => d.includes("externalsecrets")));
  assert.match(
    kept.err.join(""),
    /manifests: kept ExternalSecret "github", whose file is gone: jr2\.config\.ts names Secret "github"/,
  );
  assert.deepEqual(
    recordOf(kept)?.map((o) => o.name),
    ["github"],
    "the record keeps it for the next converge",
  );

  // Nothing names it: it goes, and so does the record.
  const gone = withEso(mkWorld(await withManifests({}, `[{ name: "GITHUB_TOKEN", value: "ghp_0123456789abcdef" }]`)));
  gone.kube.onFiles();
  setRecord(gone, [GITHUB_ES]);
  assert.equal(await up(["--yes"], gone.io), 0, gone.err.join(""));
  assert.ok(gone.kube.deleted.includes("myinst/externalsecrets.external-secrets.io/github"));
  assert.ok(gone.kube.deleted.includes("myinst/configmap/jr2-manifests"));
  assert.equal(gone.kube.appliedFiles.length, 0, "with no file there is no apply");
});

test("with only objects that make no Secret, jr2 up does not wait for an absent one (ADR-0019)", async () => {
  const sa = JSON.stringify({ apiVersion: "v1", kind: "ServiceAccount", metadata: { name: "reader" } });
  const w = mkWorld(await withManifests({ "sa.json": sa }));
  await assert.rejects(() => up(["--yes"], w.io), /names Secret "github", which does not exist/);
  assert.equal(w.kube.appliedFiles.length, 1);
  assert.doesNotMatch(w.err.join(""), /manifests: waiting/);
});

test("an object whose file is gone stays when a held Assembly has no converged facts to read (ADR-0019)", async () => {
  const w = withEso(mkWorld(await withManifests({}, `[{ name: "GITHUB_TOKEN", value: "ghp_0123456789abcdef" }]`)));
  setRecord(w, [GITHUB_ES]);
  const answer = w.io.fetch!;
  w.io.fetch = (async (url: string, init?: RequestInit) => {
    const res = await answer(url, init);
    if (!url.endsWith("/assembly") || (init?.method ?? "GET") !== "GET") return res;
    return Response.json({ ...((await res.json()) as object), held: [{ hash: "0123456789ab" }] });
  }) as typeof w.io.fetch;
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  assert.ok(!w.kube.deleted.some((d) => d.includes("externalsecrets")));
  assert.match(w.err.join(""), /kept ExternalSecret "github".*could not read what the live runs need/);
});

test("a conflict with a different manager stops the converge before the Instance is applied (ADR-0019)", async () => {
  const w = withEso(mkWorld(await withManifests({ "github.yaml": EXTERNAL_SECRET })));
  w.kube.onFiles = () => {
    throw new Error(
      `error: Apply failed with 1 conflict: conflict with "argocd-controller" using ${ESO}: .spec.refreshInterval`,
    );
  };
  await assert.rejects(() => up(["--yes"], w.io), /conflict with "argocd-controller"[\s\S]*jr2 up takes none from it/);
  assert.ok(!w.kube.applied.some(isInstanceList));
});

test("a git token of the user's own Secret is mounted by reference for the clone and the push, and no value of it is read into an object (ADR-0051)", async () => {
  const root = await pushingInstance(
    "https://github.com/ourorg/app.git",
    `[{ match: "github.com/ourorg/", token: "GITHUB_TOKEN" }]`,
    false,
    `[{ name: "GITHUB_TOKEN", valueFrom: { secretKeyRef: { name: "github", key: "token" } } }]`,
  );
  const value = "ghp_from_the_vault_0123456789";
  const b64 = Buffer.from(value).toString("base64");
  const absent = mkWorld(root);
  await assert.rejects(() => up(["--yes"], absent.io), /names Secret "github", which does not exist/);
  assert.ok(!absent.kube.applied.some(isInstanceList), "refused before the instance is applied");

  const w = mkWorld(root);
  w.kube.set("myinst", "secret", "github", { metadata: { name: "github" }, data: { token: b64 } } as never);
  // What an earlier converge wrote when the token was a literal.
  const clone = gitTokenSecretName("github.com/ourorg/");
  w.kube.set("myinst", "secret", clone, { metadata: { name: clone, labels: { "jr2.dev/git-clone": "true" } } });
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  const objects = appliedObjects(w);
  const all = JSON.stringify([...objects.values()]);
  assert.ok(!all.includes(value) && !all.includes(b64), "the value is in no object that jr2 up applies");
  const push = gitPushSecretName("github.com/ourorg/");
  assert.deepEqual(Object.keys(objects.get(`Secret/${push}`)!.stringData), ["entry.json"]);
  assert.deepEqual(gitCredentialsOf(w), [
    {
      match: "github.com/ourorg/",
      push: {
        name: push,
        files: [
          { name: "entry.json", secret: push, key: "entry.json" },
          { name: "password", secret: "github", key: "token" },
        ],
      },
      token: { secret: "github", key: "token" },
    },
  ]);
  assert.deepEqual(cacheVolumes(w), [["github", [{ key: "token", path: "password" }]]]);
  assert.ok(w.kube.deleted.includes(`myinst/secret/${clone}`), "the copy of an earlier converge goes");
});

test("a key's Secret absent at jr2 up is a warning: the folder still names it, so the push works when it exists (ADR-0051)", async () => {
  const root = await withImage(
    await pushingInstance(
      "git@github.com:ourorg/app.git",
      `[{ match: "*", sshKey: { secretRef: { name: "deploy" } }, sign: { sshKey: { secretRef: { name: "signer" } }, name: "n", email: "e@x.test" } }]`,
      true,
    ),
    "default",
  );
  const w = mkWorld(root);
  w.kube.set("myinst", "secret", "deploy", {
    metadata: { name: "deploy" },
    data: { identity: Buffer.from("K").toString("base64") },
  } as never);
  assert.equal(await up(["--yes"], w.io), 0);
  const warnings = w.err.filter((l) => l.includes('warning: git.credentials "*"'));
  assert.equal(warnings.length, 2, warnings.join("\n"));
  assert.match(
    warnings[0]!,
    /the Secret "deploy" holds no key known_hosts — a push that needs it is refused until it exists/,
  );
  assert.match(warnings[1]!, /the Secret "signer" does not exist in namespace myinst/);
  assert.deepEqual(
    gitCredentialsOf(w)[0]!.push!.files.map((f) => `${f.name} ${f.secret}`),
    [`entry.json ${gitPushSecretName("*")}`, "identity deploy", "known_hosts deploy", "sign.identity signer"],
  );
});

test("jr2 up refuses, before it applies anything, a token over http, and a token whose variable is unset — and the fix works (ADR-0051)", async () => {
  const token = `[{ match: "*", token: "GH_TOKEN" }]`;
  const http = mkWorld(await pushingInstance("http://git.example.com/acme/app.git", token));
  await assert.rejects(
    () => up(["--yes"], http.io),
    /over http:\/\/, and jr2 sends a push credential over https or ssh only/,
  );
  assert.deepEqual(http.kube.applied, [], "nothing applied");
  // The fix it names: the https url.
  const url = "https://git.example.com/acme/app.git";
  const https = mkWorld(await pushingInstance(url, token));
  assert.equal(await up(["--yes"], https.io), 0);
  const unset = mkWorld(
    await pushingInstance(url, token, false, `[{ name: "GH_TOKEN", value: process.env.JR2_TEST_NO_SUCH_VARIABLE }]`),
  );
  await assert.rejects(() => up(["--yes"], unset.io), /secrets\[0\].*GH_TOKEN has neither.*\.env/s);
  assert.ok(!unset.kube.applied.some(isInstanceList), "refused before the instance is applied");
});

test("the Effector of a Workspace's Custodian has one Secret, which the converged facts write; a Workspace that no kept ConfigMap names loses it (ADR-0068)", async () => {
  const root = await mkInstance(
    `export default { name: "myinst", secrets: [{ name: "aws", value: "aws-secret-value-0123" }] };\n`,
  );
  await writeFile(
    join(root, "workflows", "deploy.ts"),
    `import { bearer, file, http, jr2Setup, secret, workspace } from ${JSON.stringify(KIT_SRC)};\n` +
      `const deploy = http({ method: "PUT", url: "https://files.example.com/r", auth: bearer(secret("aws")), body: file("r.txt") });\n` +
      `const body = jr2Setup({ events: [], actors: { deploy } })\n` +
      `  .createMachine({ id: "body", on: { "workspace.lost": {} }, initial: "run", states: { run: { invoke: { src: "deploy", input: { worktree: "/work/app/fix" }, onDone: "done" } }, done: { type: "final" } } });\n` +
      `export const machine = workspace(body, { repos: { app: "https://e.test/a.git" } });\n`,
  );
  const first = mkWorld(root);
  assert.equal(await up(["--yes"], first.io), 0);
  // An http whose body is a Worktree file is the Workspace's Effector's (ADR-0067): its body places it.
  assert.match(
    first.err.join("\n"),
    /deploy: http PUT https:\/\/files\.example\.com — 30s, in the Workspace's Effector, a Worktree file as its body, secrets "aws"/,
  );
  const items = first.kube.applied
    .filter((m) => m.startsWith("{"))
    .flatMap(
      (m) => ((JSON.parse(m) as { items?: Array<Record<string, any>> }).items ?? []) as Array<Record<string, any>>,
    );
  // The Effector's Secret has one writer, the converged facts (`jr2-effector-<Workspace id>`, labeled with the
  // Workspace id): no other Secret of the same name, with other keys, is applied before it.
  assert.deepEqual(
    items.filter((i) => i.metadata?.labels?.["jr2.dev/effector-pod"] !== undefined).map((i) => i.metadata.name),
    [],
    "no Secret of another writer",
  );
  assert.ok(
    !items.some((i) => JSON.stringify(i).includes("aws-secret-value-0123")),
    "no applied object holds the value",
  );
  assert.ok(
    !items.some((i) => i.kind === "ConfigMap" && Object.keys(i.data ?? {}).some((k) => k.startsWith("effector-"))),
  );
  // A bearer of a file-body http is the Workspace's Effector's (ADR-0068): a file of its Secret, spent toward the
  // Effect's host; `proxy` holds nothing for it.
  const [, facts] = [...first.kube.objects].find(([k]) => k.startsWith("myinst/configmap/jr2-converged-"))!;
  const converged = JSON.parse((facts as unknown as { data: Record<string, string> }).data["converged.json"]!) as {
    workspaces: Record<string, WorkspaceFacts>;
  };
  const [ws] = Object.values(converged.workspaces);
  assert.deepEqual(
    ws!.secrets.effector?.map((f) => f.name),
    ["aws"],
  );
  assert.deepEqual(ws!.effector.targets, [{ scheme: "https", host: "files.example.com", port: 443, secrets: ["aws"] }]);
  assert.equal(ws!.proxy.held, undefined);
  assert.match(first.err.join("\n"), /Workspace of workflow "deploy": the Workspace's Effector holds aws\n/);

  // A Secret of a Workspace that no kept converged ConfigMap names goes; the one of a kept Workspace stays.
  const kept = items.find((i) => i.kind === "Secret" && i.metadata?.labels?.["jr2.dev/placement-secret"] !== undefined);
  const w = mkWorld(root);
  if (kept) w.kube.set("myinst", "secret", kept.metadata.name, { metadata: kept.metadata });
  w.kube.set("myinst", "secret", "jr2-effector-gone", {
    metadata: { name: "jr2-effector-gone", labels: { "jr2.dev/placement-secret": "gone" } },
  });
  assert.equal(await up(["--yes"], w.io), 0);
  assert.ok(w.kube.deleted.includes("myinst/secret/jr2-effector-gone"), "the stale Workspace's Secret goes");
  if (kept) assert.ok(!w.kube.deleted.includes(`myinst/secret/${kept.metadata.name}`), "the kept Workspace's stays");
});

test("the Orchestrator's Role writes no Service: a pod on the Fence has none (ADR-0068, ADR-0084)", async () => {
  const w = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  assert.equal(await up(["--yes"], w.io), 0);
  const role = appliedObjects(w).get("Role/jr2-orchestrator")!;
  const rules = role.rules.filter((r: { resources: string[] }) => r.resources.includes("services"));
  assert.deepEqual(rules, []);
});

// --- Chart wrappers (ADR-0070): the walk reads an Open body's declaration --------------------------

/** The Open body's constructor, by its module: the same module instance the kit's index loads. */
const OPEN_BODY_SRC = new URL("./chart/open-body-actor.ts", KIT_SRC).href;

/** A Chart wrapper lending `coder`, `tests` and a guard, allowing two models and `none`, with a
 * Chart door and one Chart file (`chart`: its TOML text, by default one the door admits). */
async function withChartWrapper(
  root: string,
  allows: { models: string[]; workspace: string[] },
  chart = 'initial = "a"\n\n[states.a]\ntype = "final"\n',
): Promise<string> {
  await writeFile(
    join(root, "workflows", "charted.ts"),
    `import { z } from ${JSON.stringify(import.meta.resolve("zod"))};\n` +
      `import { agent, chartSchema, command, jr2Setup } from ${JSON.stringify(KIT_SRC)};\n` +
      `import { openBody } from ${JSON.stringify(OPEN_BODY_SRC)};\n` +
      `export const machine = jr2Setup({ events: [], actors: {\n` +
      `  coder: agent({ model: "anthropic/claude-x", instructions: "i" }),\n` +
      `  tests: command(["pnpm", "test"]),\n` +
      `  body: openBody({ lends: { agents: ["coder"], effects: ["tests"], guards: ["ready"] }, allows: ${JSON.stringify(allows)},\n` +
      `    ceilings: { turns: 6, wallClock: "10m", transitions: 500, fanOut: 2, size: 65536 } }),\n` +
      `}, guards: { ready: () => true } })\n` +
      `  .createMachine({ id: "charted", on: { "agent.fault": {} }, input: z.object({ chart: chartSchema }), initial: "run",\n` +
      `    states: { run: { invoke: { src: "body", input: ({ event }) => event.input } } } });\n`,
  );
  await mkdir(join(root, "workflows", "charted"), { recursive: true });
  await writeFile(join(root, "workflows", "charted", "sample.chart.toml"), chart);
  return root;
}

test("a Chart wrapper is narrated with what it lends, its allowed models and its Chart files (ADR-0070)", async () => {
  const root = await withChartWrapper(await mkInstance(`export default { name: "myinst" };\n`), {
    models: ["anthropic/claude-x", "openai/gpt-5"],
    workspace: ["none"],
  });
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  const err = w.err.join("\n");
  assert.match(err, /chart wrapper "charted": lends coder, tests, ready; allows 2 model\(s\); 1 Chart file\(s\)/);
  // An Open body that allows "none" needs the Instance Custodian, as a "none" Agent does (ADR-0031); the line names
  // why. The Instance Custodian is applied, and no other pod of a Harness is.
  assert.match(err, /Instance Custodian: needed \(chart wrapper "charted" allows workspace: "none"\)/);
  assert.equal(findInstanceHarness(w).statefulSet, undefined);
  assert.ok(appliedObjects(w).get("StatefulSet/jr2-instance-custodian"), "the Instance Custodian");
  // The Orchestrator is told where its Harness is and the key that it proves (ADR-0058).
  const orch = appliedObjects(w).get("Deployment/jr2-orchestrator") as unknown as {
    spec: { template: { spec: { containers: Array<{ env: Array<{ name: string; value?: string }> }> } } };
  };
  const env = Object.fromEntries(orch.spec.template.spec.containers[0]!.env.map((e) => [e.name, e.value]));
  // An https URL: the Orchestrator's Harness client parses the address as a URL (ADR-0058).
  assert.equal(env.JR2_INSTANCE_HARNESS, "https://jr2-instance-custodian-0.jr2-instance-custodian.myinst.svc:8443");
  assert.match(env.JR2_INSTANCE_HARNESS_KEY ?? "", /^[A-Za-z0-9+/]{43}=$/);
});

test("a Chart file the door would refuse is refused by `jr2 up` before any cluster work (ADR-0070)", async () => {
  const root = await withChartWrapper(
    await mkInstance(`export default { name: "myinst" };\n`),
    { models: ["anthropic/claude-x"], workspace: ["write"] },
    'initial = "a"\n\n[states.a.invoke]\nsrc = "linter"\n',
  );
  await writeFile(join(root, "workflows", "loose.chart.toml"), "");
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 1);
  const err = w.err.join("\n");
  assert.match(err, /refusing: workflows\/charted\/sample\.chart\.toml: Chart refused: .*linter/);
  assert.match(err, /warning: workflows\/loose\.chart\.toml: ignored/, "a Chart file at the flat level is named");
  assert.equal(appliedObjects(w).size, 0, "nothing was applied");
});

test("an Open body that allows only a Workspace access converges no Instance Harness", async () => {
  const root = await withChartWrapper(await mkInstance(`export default { name: "myinst" };\n`), {
    models: ["anthropic/claude-x"],
    workspace: ["write"],
  });
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  assert.doesNotMatch(w.err.join("\n"), /Instance Custodian: needed/);
  assert.equal(findInstanceHarness(w).statefulSet, undefined);
});

// --- dispatch (ADR-0071) -------------------------------------------------------------------------

/** Workflows that dispatch: `intake` (door `{ ticket }`) and a `watch` whose slots are `slots`. */
async function withDispatch(root: string, slots: string): Promise<string> {
  const kit = JSON.stringify(KIT_SRC);
  await writeFile(
    join(root, "workflows", "intake.ts"),
    `import { z } from ${JSON.stringify(import.meta.resolve("zod"))};\n` +
      `import { jr2Setup } from ${kit};\n` +
      `export const machine = jr2Setup({ events: [] })\n` +
      `  .createMachine({ id: "intake", input: z.object({ ticket: z.string() }), initial: "idle", states: { idle: {} } });\n`,
  );
  await writeFile(
    join(root, "workflows", "watch.ts"),
    `import { z } from ${JSON.stringify(import.meta.resolve("zod"))};\n` +
      `import { dispatch, jr2Setup, secret } from ${kit};\n` +
      `export const machine = jr2Setup({ events: [], actors: { ${slots} } })\n` +
      `  .createMachine({ id: "watch", initial: "idle", states: { idle: {} } });\n`,
  );
  return root;
}

test("a cut is listed in the words of the other Effect lines, with no kit path (ADR-0075)", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  await mkdir(join(root, "workflows"), { recursive: true });
  await writeFile(
    join(root, "workflows", "cuts.ts"),
    `import { jr2Setup, worktree } from ${JSON.stringify(KIT_SRC)};\n` +
      `export const machine = jr2Setup({ events: [], actors: { cut: worktree(), named: worktree({ expect: "new", timeout: "2m" }) } })\n` +
      `  .createMachine({ id: "cuts", initial: "idle", states: { idle: {} } });\n`,
  );
  const w = mkWorld(root);
  await up(["--yes"], w.io);
  const out = w.err.join("\n");
  assert.match(out, /^ {2}cut: worktree — 600s, in the Sandbox$/m);
  assert.match(out, /^ {2}named: worktree \(expect new\) — 120s, in the Sandbox$/m);
  assert.doesNotMatch(out, /cut\.ts/);
});

test("a dispatch is listed with its Workflow, its wait and where it runs; a same-Instance miss refuses before any cluster work", async () => {
  const root = await withDispatch(
    await mkInstance(`export default { name: "myinst" };\n`),
    `next: dispatch("intake", { input: z.object({ ticket: z.string() }), wait: true })`,
  );
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);
  const out = w.err.join("\n");
  assert.match(out, /next: dispatch intake wait → this Orchestrator — 600s, in the Orchestrator's own process/);
  assert.doesNotMatch(out, /Instance Effector: converging/, "an in-process dispatch needs no Effector");

  const missRoot = await withDispatch(
    await mkInstance(`export default { name: "myinst" };\n`),
    `next: dispatch("intak"), bad: dispatch("intake", { input: z.object({ ticket: z.number() }) })`,
  );
  const miss = mkWorld(missRoot);
  assert.equal(await up(["--yes"], miss.io), 1);
  const said = miss.err.join("\n");
  assert.match(
    said,
    /refusing: workflow "watch" dispatches "intak" which no Workflow in the Assembly has — add workflows\/intak\.ts/,
  );
  assert.match(
    said,
    /refusing: workflow "watch" dispatches "intake" with input its door does not take: "ticket": the slot sends number, and the door takes string/,
  );
  assert.deepEqual(miss.kube.applied, [], "nothing applied");
});

test("a foreign dispatch is placed in the Instance Effector and preflighted from the host: every failure warns, none refuses", async () => {
  const config = `export default { name: "myinst", secrets: [{ name: "ops", value: "ops-instance-token-0123" }] };\n`;
  const slots =
    `away: dispatch("intake", { input: z.object({ ticket: z.string(), sha: z.string() }), ` +
    `target: { url: "https://ops.example.com", token: secret("ops") } })`;
  const asked: Array<{ url: string; auth?: string; redirect?: RequestInit["redirect"] }> = [];
  const world = async (
    answer: (url: string) => Promise<Response>,
    cfg = config,
    seed?: (w: ReturnType<typeof mkWorld>) => void,
  ) => {
    const w = mkWorld(await withDispatch(await mkInstance(cfg), slots));
    seed?.(w);
    const inner = w.io.fetch!;
    w.io.fetch = async (url: string, init?: RequestInit) => {
      if (!url.startsWith("https://ops.example.com/")) return inner(url, init);
      asked.push({ url, auth: new Headers(init?.headers).get("authorization") ?? undefined, redirect: init?.redirect });
      return answer(url);
    };
    return w;
  };

  // A door that strips the slot's `sha`: a mismatch, warned.
  const strips = await world(async () =>
    Response.json({
      name: "intake",
      input: { type: "object", properties: { ticket: { type: "string" } }, required: ["ticket"] },
    }),
  );
  assert.equal(await up(["--yes"], strips.io), 0);
  let out = strips.err.join("\n");
  assert.match(out, /away: dispatch intake → https:\/\/ops\.example\.com — 30s, in the Instance Effector, token "ops"/);
  assert.match(
    out,
    /warning: dispatch "intake" at https:\/\/ops\.example\.com: the door does not take the slot's input: the slot's field "sha" is not in the door, which strips it silently \(ADR-0071\)/,
  );
  assert.match(out, /Instance Effector: converging \(watch\/away; secrets `ops`/);
  // The route is open band: the token stays with the Effector, and never leaves this host.
  assert.deepEqual(asked[0], { url: "https://ops.example.com/workflows/intake", auth: undefined, redirect: "manual" });
  assert.ok(!out.includes("ops-instance-token-0123"), "the token is never printed");
  assert.deepEqual(instanceCustodianOf(strips)!.effectorJson.targets, [
    { scheme: "https", host: "ops.example.com", port: 443, secrets: ["ops"] },
  ]);

  // No answer, and a miss: warnings, exit 0.
  const down = await world(async () => {
    throw new Error("connect ECONNREFUSED");
  });
  assert.equal(await up(["--yes"], down.io), 0);
  out = down.err.join("\n");
  assert.match(
    out,
    /warning: dispatch "intake" at https:\/\/ops\.example\.com: no answer from this host \(connect ECONNREFUSED\)/,
  );
  const gone = await world(async () => Response.json({ error: 'no workflow "intake"' }, { status: 404 }));
  assert.equal(await up(["--yes"], gone.io), 0);
  assert.match(
    gone.err.join("\n"),
    /warning: dispatch "intake" at https:\/\/ops\.example\.com: no Workflow "intake" there/,
  );
  // A door outside the compared subset: not compared, warned.
  const anyOf = await world(async () =>
    Response.json({ input: { type: "object", properties: { ticket: { anyOf: [{ type: "string" }] } } } }),
  );
  assert.equal(await up(["--yes"], anyOf.io), 0);
  assert.match(
    anyOf.err.join("\n"),
    /warning: dispatch "intake" at https:\/\/ops\.example\.com: its input schema and the door are not compared/,
  );
  // Any other status: warned with it, exit 0.
  const refused = await world(async () => Response.json({ error: "unauthorized" }, { status: 401 }));
  assert.equal(await up(["--yes"], refused.io), 0);
  assert.match(
    refused.err.join("\n"),
    /warning: dispatch "intake" at https:\/\/ops\.example\.com: the door answered HTTP 401/,
  );
  // A page that is no Workflow detail (an ingress's HTML): not compared, never "strips".
  const page = await world(
    async () => new Response("<html>sign in</html>", { status: 200, headers: { "content-type": "text/html" } }),
  );
  assert.equal(await up(["--yes"], page.io), 0);
  out = page.err.join("\n");
  assert.match(
    out,
    /warning: dispatch "intake" at https:\/\/ops\.example\.com: the door's answer is not a Workflow detail \(no `input`\); not compared/,
  );
  assert.doesNotMatch(out, /strips it silently/);
  // A redirect is not followed, as the Effector follows none: warned with its status.
  const moved = await world(async () => new Response(null, { status: 302, headers: { location: "/login" } }));
  assert.equal(await up(["--yes"], moved.io), 0);
  assert.match(
    moved.err.join("\n"),
    /warning: dispatch "intake" at https:\/\/ops\.example\.com: the door redirected \(HTTP 302\); the Effector follows no redirect/,
  );
});

test("a short name of a cluster Service in an Effect url, a dispatch target or an mcp url is warned at the converge, never refused (ADR-0084)", async () => {
  const config =
    `export default { name: "myinst", secrets: [{ name: "ops", value: "ops-instance-token-0123" }], ` +
    `mcp: { local: { url: "http://mcp-server:8080/mcp" } } };\n`;
  const root = await mkInstance(config);
  await writeFile(
    join(root, "workflows", "reach.ts"),
    `import { dispatch, http, jr2Setup, secret } from ${JSON.stringify(KIT_SRC)};\n` +
      `export const machine = jr2Setup({ events: [], actors: {\n` +
      `  hook: http({ method: "POST", url: "http://hooks:8080/x" }),\n` +
      `  full: http({ method: "POST", url: "http://hooks.ops.svc.cluster.local:8080/x" }),\n` +
      `  away: dispatch("intake", { target: { url: "http://jr2-ops.ops.svc:7000", token: secret("ops") } }) } })\n` +
      `  .createMachine({ id: "reach", initial: "idle", states: { idle: {} } });\n`,
  );
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0, "a warning, never a refusal");
  const out = w.err.join("\n");
  assert.match(
    out,
    /warning: workflow "reach": http Effect "hook": the host "hooks" is a short name of a cluster Service — the dial guard looks a name up as it is written, with no search list, so a call there gets no answer; name its full form, hooks\.<namespace>\.svc\.cluster\.local \(ADR-0068, ADR-0084\)/,
  );
  assert.match(
    out,
    /warning: workflow "reach": dispatch "away": the host "jr2-ops\.ops\.svc" is a short name .* name its full form, jr2-ops\.ops\.svc\.cluster\.local \(ADR-0071, ADR-0084\)/,
  );
  assert.match(
    out,
    /warning: mcp\.local\.url: the host "mcp-server" is a short name .* mcp-server\.<namespace>\.svc\.cluster\.local \(ADR-0079, ADR-0084\)/,
  );
  assert.doesNotMatch(out, /http Effect "full"/, "a full name gets no warning");
});

// The state volume (ADR-0065): `runs.volume` sizes a new claim; a claim that exists keeps its size
// with no `runs.volume`, grows where its StorageClass allows expansion, and never shrinks.

/** The state volume claim's size in the instance List this converge applied. */
function claimSizeOf(w: World): string {
  const list = w.kube.applied.find(isInstanceList)!;
  const items = (JSON.parse(list) as { items: Array<Record<string, any>> }).items;
  return items.find((i) => i.kind === "PersistentVolumeClaim" && i.metadata.name === "jr2-state")!.spec.resources
    .requests.storage;
}

/** A world whose namespace is this Instance's and holds a state claim of `size` on `storageClass`. */
function withClaim(w: World, size: string, storageClass = "standard", expandable?: boolean): World {
  w.kube.set("", "namespace", "myinst", { metadata: { name: "myinst", labels: { "jr2.dev/instance": "myinst" } } });
  w.kube.set("myinst", "persistentvolumeclaim", "jr2-state", {
    spec: { storageClassName: storageClass, resources: { requests: { storage: size } } },
  });
  w.kube.set("", "storageclass", storageClass, {
    ...(expandable !== undefined ? { allowVolumeExpansion: expandable } : {}),
  });
  return w;
}

test("stateVolumePlan: a new claim, a kept one, a grown one, and the two refusals", () => {
  assert.deepEqual(stateVolumePlan(undefined), { size: "5Gi" });
  assert.deepEqual(stateVolumePlan("20Gi"), { size: "20Gi" });
  assert.deepEqual(stateVolumePlan(undefined, { size: "5Gi" }), { size: "5Gi" }, "the default claim says nothing");
  const kept = stateVolumePlan(undefined, { size: "1Gi" });
  assert.equal("size" in kept && kept.size, "1Gi");
  assert.match("line" in kept ? kept.line! : "", /keeping the claim jr2-state at 1Gi — runs.volume is not set/);
  assert.deepEqual(stateVolumePlan("5120Mi", { size: "5Gi" }), { size: "5Gi" }, "an equal size in other words");
  const grown = stateVolumePlan("10Gi", { size: "5Gi", storageClass: "fast", expandable: true });
  assert.deepEqual(grown, { size: "10Gi", line: "state volume: growing the claim jr2-state from 5Gi to 10Gi" });
  const smaller = stateVolumePlan("2Gi", { size: "5Gi", storageClass: "fast", expandable: true });
  assert.match(
    "refused" in smaller ? smaller.refused : "",
    /runs.volume is 2Gi, smaller than .* \(5Gi\) — Kubernetes never makes a claim smaller/,
  );
  const fixed = stateVolumePlan("10Gi", { size: "5Gi", storageClass: "standard", expandable: false });
  assert.match("refused" in fixed ? fixed.refused : "", /StorageClass "standard" does not allow expansion/);
});

test("up sizes a new state claim from runs.volume, and 5Gi with none", async () => {
  const sized = mkWorld(await mkInstance(`export default { name: "myinst", runs: { volume: "8Gi" } };\n`));
  assert.equal(await up(["--yes"], sized.io), 0);
  assert.equal(claimSizeOf(sized), "8Gi");
  const plain = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  assert.equal(await up(["--yes"], plain.io), 0);
  assert.equal(claimSizeOf(plain), "5Gi");
});

test("up keeps an existing claim's size when runs.volume is not set, and says so", async () => {
  const w = withClaim(mkWorld(await mkInstance(`export default { name: "myinst" };\n`)), "1Gi");
  assert.equal(await up(["--yes"], w.io), 0);
  assert.equal(claimSizeOf(w), "1Gi");
  assert.match(w.err.join("\n"), /state volume: keeping the claim jr2-state at 1Gi/);
});

test("up reads the claim when the namespace read gives nothing, and keeps the claim's size", async () => {
  // `getJson` reads a failure as absent: the claim read must not depend on it.
  const w = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  w.kube.set("myinst", "persistentvolumeclaim", "jr2-state", {
    spec: { storageClassName: "standard", resources: { requests: { storage: "1Gi" } } },
  });
  assert.equal(await up(["--yes"], w.io), 0);
  assert.equal(claimSizeOf(w), "1Gi");
});

test("up grows the claim on a StorageClass that expands, and refuses one that does not", async () => {
  const config = `export default { name: "myinst", runs: { volume: "10Gi" } };\n`;
  const grows = withClaim(mkWorld(await mkInstance(config)), "5Gi", "fast", true);
  assert.equal(await up(["--yes"], grows.io), 0);
  assert.equal(claimSizeOf(grows), "10Gi");
  assert.match(grows.err.join("\n"), /growing the claim jr2-state from 5Gi to 10Gi/);

  const fixed = withClaim(mkWorld(await mkInstance(config)), "5Gi", "standard");
  assert.equal(await up(["--yes"], fixed.io), 1);
  assert.match(
    fixed.err.join("\n"),
    /refusing: runs.volume is 10Gi, .*StorageClass "standard" does not allow expansion/s,
  );
  assert.deepEqual(fixed.kube.applied, [], "nothing is applied");
});

test("up refuses, and applies nothing, when it cannot read the state claim or its StorageClass", async () => {
  const claim = withClaim(mkWorld(await mkInstance(`export default { name: "myinst" };\n`)), "1Gi");
  claim.kube.listFails.add("persistentvolumeclaim");
  assert.equal(await up(["--yes"], claim.io), 1);
  assert.match(
    claim.err.join("\n"),
    /refusing: cannot read the state volume claim jr2-state in namespace "myinst" \(forbidden/,
  );
  assert.deepEqual(claim.kube.applied, [], "an unread claim is not applied over");

  const config = `export default { name: "myinst", runs: { volume: "10Gi" } };\n`;
  const cls = withClaim(mkWorld(await mkInstance(config)), "5Gi", "fast", true);
  cls.kube.listFails.add("storageclass");
  assert.equal(await up(["--yes"], cls.io), 1);
  const said = cls.err.join("\n");
  assert.match(said, /jr2 cannot read StorageClass "fast" to see if it allows expansion/);
  assert.doesNotMatch(said, /does not allow expansion/, "it does not say what it could not read");
  assert.deepEqual(cls.kube.applied, []);
});

test("up refuses a runs.volume smaller than the claim, and applies nothing", async () => {
  const w = withClaim(
    mkWorld(await mkInstance(`export default { name: "myinst", runs: { volume: "2Gi" } };\n`)),
    "5Gi",
  );
  assert.equal(await up(["--yes"], w.io), 1);
  assert.match(w.err.join("\n"), /refusing: runs.volume is 2Gi, smaller than the state volume claim jr2-state \(5Gi\)/);
  assert.deepEqual(w.kube.applied, []);
});

// ---- the Custodian of an Instance (ADR-0084) ------------------------------------------------------

/** The Orchestrator's env of a converge, by name. */
// --- the Requirements of a Sandbox at jr2 up (ADR-0089) ------------------------------------------------------------

const NODE = "kind-test-control-plane";
/** A guest read that shows the node's kernel, and one that shows no seccomp filter. */
const ON_NODE_KERNEL = guestLine({ kernel: "6.6.87", seccomp: "2" });
const NO_SECCOMP = guestLine({ kernel: "6.18.56", seccomp: "0" });
const REACHED = dialLine({ outcome: "connected", matched: true, why: "guest reached host" });
const twoNodes = () => ["a", "b"].map((n) => pooled(n, "x"));

test("each Trial passes: the pods, the Proofs on the node, and the report of ADR-0089, which the Orchestrator's Deployment holds", async () => {
  const w = mkWorld(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)));
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  assert.deepEqual(
    [...new Set(trialPodsIn(w, "jr2-system"))],
    [
      "jr2-node-read",
      "jr2-guest-trial",
      "jr2-kernel-control",
      "jr2-work-trial",
      "jr2-vsock-listen",
      // The cluster has no policy of Docker access, so the dialer has no privilege and runs here.
      "jr2-vsock-dial",
      "jr2-vsock-control",
      "jr2-fence-trial",
    ],
  );
  assert.ok(!w.kube.applied.some((a) => a.includes('"privileged":true')));
  assert.deepEqual([...new Set(trialPodsIn(w, "myinst"))], ["jr2-fence-trial"]);
  const { at, lines } = reportOf(w);
  const err = w.err
    .join("\n")
    .split("\n")
    .filter((l) => l !== "");
  const from = err.indexOf("requirements: 1 Sandbox node, RuntimeClass kata-jr2");
  assert.ok(from >= 0);
  assert.deepEqual(err.slice(from, from + lines.length), lines, "jr2 up prints what jr2 status shows");
  const text = lines.join("\n");
  for (const name of ["fence", "kernel", "node reach", "limits", "work", "operator"])
    assert.match(text, new RegExp(`^ {2}${name} +proven`, "m"));
  assert.doesNotMatch(text, /privilege/, "no Docker access, no row");
  const node = asReported(w.kube.nodes[0]!) as Parameters<typeof proofsOf>[0];
  const proofs = proofsOf(node).get("kata-jr2")!;
  assert.deepEqual([...proofs.keys()].sort(), ["fence", "kernel", "limits", "node-reach", "work"]);
  for (const p of proofs.values()) assert.equal(p.at, at);
  assert.doesNotMatch(w.err.join(""), /isolation:/i);
});

test("one node of two fails its Trial: the converge goes on, names the node and the cause, and leaves it out", async () => {
  const w = mkWorld(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)));
  w.kube.nodes = twoNodes();
  // The Proofs of an earlier converge do not stay on the node that fails now.
  await proveNode(w, "b");
  w.kube.kataTrial.b = NO_SECCOMP;
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  const err = w.err.join("\n");
  assert.match(err, /^sandbox nodes: a$/m);
  assert.match(reportOf(w).lines.join("\n"), /limits +proven +1 of 2 nodes/);
  assert.match(reportOf(w).lines.join("\n"), /^ {2}left out: b: limits: .*seccomp/m);
  assert.equal(w.kube.nodes[0]!.metadata.labels![proofLabel("limits", "kata-jr2")], "full");
  assert.equal(w.kube.nodes[1]!.metadata.labels![proofLabel("limits", "kata-jr2")], undefined);
  assert.equal(w.kube.nodes[1]!.metadata.labels![proofLabel("fence", "kata-jr2")], "full", "the Fence holds there");
});

test("no node passes: a refusal that names the Workspace, the Requirement, each node and the command, and nothing of the Instance is applied", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const kernel = mkWorld(root);
  kernel.kube.nodes = twoNodes();
  kernel.kube.kataTrial = { a: ON_NODE_KERNEL, b: ON_NODE_KERNEL };
  assert.equal(await up(["--yes"], kernel.io), 1);
  const err = kernel.err.join("\n");
  assert.match(
    err,
    /refusing: no Sandbox node proves what a Sandbox of workflow "ws" requires of its cluster \(ADR-0089\):/,
  );
  assert.match(err, /^ {2}a, with the RuntimeClass kata-jr2: kernel/m);
  assert.match(err, /^ {2}b, with the RuntimeClass kata-jr2: kernel/m);
  assert.match(err, /`jr2 cluster init` installs jr2's Kata on nodes with KVM/);
  assert.match(err, /`jr2 cluster init --runtime-class <name>` names a RuntimeClass that the cluster has/);
  assert.match(err, /`jr2 cluster accept kernel node`/);
  assert.ok(!kernel.kube.applied.some(isInstanceList));
  assert.ok(
    kernel.kube.fenceChecks.every((p) => p.metadata.namespace === "jr2-system"),
    "refused before the other images and the Fence of the namespace",
  );

  // The reach to the node: the lower Level that these nodes prove is offered.
  const reach = mkWorld(root);
  reach.kube.vsockDial[NODE] = REACHED;
  assert.equal(await up(["--yes"], reach.io), 1);
  assert.match(
    reach.err.join("\n"),
    /with the RuntimeClass kata-jr2: node reach[\s\S]*`jr2 cluster accept node-reach no-listeners`/,
  );

  // A node that is a container of its host reaches the host's listeners: `no-listeners` is not proven there.
  const container = mkWorld(root);
  container.kube.vsockDial[NODE] = REACHED;
  container.kube.topOfKernel = false;
  container.kube.clusterRecord({ runtimeClasses: "kata-jr2", "accepted.node-reach": "no-listeners 2026-12-26" });
  assert.equal(await up(["--yes"], container.io), 1);
  assert.match(container.err.join("\n"), /`jr2 cluster accept node-reach open`/);
  assert.doesNotMatch(container.err.join("\n"), /accept node-reach no-listeners/);

  // Accepted for the cluster: the same nodes serve, and the report says the Level.
  const accepted = mkWorld(root);
  accepted.kube.vsockDial[NODE] = REACHED;
  accepted.kube.clusterRecord({ runtimeClasses: "kata-jr2", "accepted.node-reach": "no-listeners 2026-12-26" });
  assert.equal(await up(["--yes"], accepted.io), 0, accepted.err.join(""));
  assert.match(reportOf(accepted).lines.join("\n"), /node reach .*no-listeners/);
});

test("a Proof of an earlier converge does not save a node whose Trial fails now, also when the converge refuses", async () => {
  const w = mkWorld(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)));
  await proveNode(w);
  w.kube.kataTrial[NODE] = ON_NODE_KERNEL;
  assert.equal(await up(["--yes"], w.io), 1);
  const labels = w.kube.nodes[0]!.metadata.labels!;
  assert.equal(labels[proofLabel("kernel", "kata-jr2")], undefined);
  assert.equal(labels[proofLabel("fence", "kata-jr2")], "full", "the Fence holds on each kernel");
});

test("a user with no patch on nodes gets a refusal that names the right, and nothing of the Instance is applied", async () => {
  const w = mkWorld(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)));
  w.kube.patchFails = true;
  await assert.rejects(up(["--yes"], w.io), /needs `patch` on nodes/);
  assert.ok(!w.kube.applied.some(isInstanceList));
});

test("an Instance with no Workspace runs no Trial, reads no node, and says so", async () => {
  const w = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  w.kube.clusterRecord(null);
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  assert.deepEqual(trialPods(w), []);
  assert.deepEqual(w.kube.patched, []);
  assert.match(reportOf(w).lines.join("\n"), /^requirements: no Machine has a Workspace[\s\S]*operator +proven/);
});

/** A Workflow with a Query and no Workspace, and with `script` a Workspace whose Machine has a Script. */
async function withFunctions(root: string, kinds: { query?: boolean; script?: boolean }): Promise<string> {
  const kit = `import { http, jr2Setup, query, script, workspace } from ${JSON.stringify(KIT_SRC)};\nimport { z } from ${JSON.stringify(import.meta.resolve("zod"))};\n`;
  const at = (name: string) => join(root, "workflows", `${name}.ts`);
  if (kinds.query === true) {
    await writeFile(
      at("ask"),
      `${kit}const uses = { runs: http({ method: "GET", url: "https://e.test", idempotent: true }) };\n` +
        `const read = query(async () => ({ n: 1 }), { output: z.object({ n: z.number() }), uses });\n` +
        `export const machine = jr2Setup({ events: [], actors: { read } })\n` +
        `  .createMachine({ id: "ask", initial: "idle", states: { idle: {} } });\n`,
    );
  }
  if (kinds.script === true) {
    await writeFile(
      at("verify"),
      `${kit}const verify = script(async () => ({ n: 1 }), { output: z.object({ n: z.number() }) });\n` +
        `const body = jr2Setup({ events: [], actors: { verify } })\n` +
        `  .createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
        `export const machine = workspace(body, { repos: { app: "https://e.test/a.git" } });\n`,
    );
  }
  return root;
}
const QUERY_LABEL = proofLabel("query", "query_pod");
const functionPods = (w: World) =>
  w.kube.applied.flatMap((m) => {
    if (!m.includes('"app":"jr2-function-trial"') || !m.includes('"kind":"Pod"')) return [];
    const [pod] = (JSON.parse(m) as { items: Array<Record<string, any>> }).items;
    return [`${pod!.metadata.namespace} ${pod!.metadata.labels["jr2.dev/role"]} ${pod!.spec.nodeName}`];
  });

test("a Query with no Workspace: the Trial of a query pod on each node, its Proof, and one run in the Instance's namespace (ADR-0089)", async () => {
  const w = mkWorld(await withFunctions(await mkInstance(`export default { name: "myinst" };\n`), { query: true }));
  w.kube.nodes = twoNodes();
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  assert.deepEqual(functionPods(w).sort(), ["jr2-system query a", "jr2-system query b", "myinst query a"]);
  assert.deepEqual([...new Set(trialPodsIn(w, "jr2-system"))], ["jr2-function-trial"], "nothing of a Sandbox");
  // The calls of the Query are the work of the Instance Effector (ADR-0068), so there is an Instance Custodian, and its
  // Fence is tried in the namespace.
  assert.deepEqual(new Set(trialPodsIn(w, "myinst")), new Set(["jr2-function-trial", "jr2-fence-trial"]));
  for (const n of w.kube.nodes) assert.equal(n.metadata.labels![QUERY_LABEL], "full");
  const lines = reportOf(w).lines.join("\n");
  assert.match(lines, /^requirements: no Machine has a Workspace/);
  assert.match(lines, /^ {2}query pod +proven +2 of 2 nodes \(needed by workflow "ask"\)$/m);
  assert.match(w.err.join("\n"), /Kit images orchestrator, operator, harness, pulled/, "the program of the Trial");
});

test("a query pod that is not closed refuses the converge, and names the node and the clause; one node of two is enough (ADR-0089)", async () => {
  const root = await withFunctions(await mkInstance(`export default { name: "myinst" };\n`), { query: true });
  const open = { verdict: "broken", answered: true, how: "connected" };
  const each = mkWorld(root);
  each.kube.nodes = twoNodes();
  each.kube.nodes[0]!.metadata.labels = { ...each.kube.nodes[0]!.metadata.labels, [QUERY_LABEL]: "full" };
  each.kube.functionDialed = (pod) => (pod.endsWith("-peer") ? open : undefined);
  assert.equal(await up(["--yes"], each.io), 1);
  assert.match(
    each.err.join("\n"),
    /refusing: no node proves that a query pod is closed, which a Query of workflow "ask" requires[^\n]*\n+ {2}a: query pod: a pod that is not the Orchestrator got an answer/,
  );
  assert.equal(each.kube.nodes[0]!.metadata.labels![QUERY_LABEL], undefined, "a Trial that fails takes the Proof");
  assert.ok(!each.kube.applied.some(isInstanceList));

  const one = mkWorld(root);
  one.kube.nodes = twoNodes();
  one.kube.says = {
    "jr2-function-trial": {
      a: 'jr2.function-trial {"dials":[],"calls":[{"call":"vsock","result":"allowed"}],"holds":[]}',
    },
  };
  assert.equal(await up(["--yes"], one.io), 0, one.err.join(""));
  assert.match(
    reportOf(one).lines.join("\n"),
    /query pod +proven +1 of 2 nodes[^\n]*\n+ {2}left out for a Query: a: query pod: .*AF_VSOCK/,
  );
  assert.equal(functionPods(one).at(-1), "myinst query b", "the run in the namespace is on a proven node");

  // The namespace of the Instance has a policy of another owner.
  const there = mkWorld(root);
  there.kube.policies = [{ metadata: { name: "theirs" } }];
  there.kube.functionDialed = (pod) =>
    pod.endsWith("-peer") && functionPods(there).at(-1)!.startsWith("myinst") ? open : undefined;
  assert.equal(await up(["--yes"], there.io), 1);
  assert.match(
    there.err.join("\n"),
    /refusing: "A query pod is closed" does not hold in the namespace myinst[^\n]*\n+ {2}kind-test-control-plane, with [^\n]*: a pod that is not the Orchestrator/,
  );
  assert.ok(!there.kube.applied.some(isInstanceList));
  assert.equal(there.kube.nodes[0]!.metadata.labels![QUERY_LABEL], "full", "the namespace says nothing of the node");
});

test("operator.manage: false with a Query goes by the Proofs on the nodes, and runs the Trial in the namespace alone (ADR-0089)", async () => {
  const root = await withFunctions(
    await mkInstance(`export default { name: "myinst", operator: { manage: false } };\n`),
    { query: true },
  );
  const none = mkWorld(root);
  adminCapabilityKey(none);
  assert.equal(await up(["--yes"], none.io), 1);
  assert.match(none.err.join("\n"), /kind-test-control-plane: query pod: no Proof on the node[^]*`jr2 cluster prove`/);
  assert.deepEqual(none.kube.applied, []);
  const w = mkWorld(root);
  adminCapabilityKey(w);
  const [n] = w.kube.nodes;
  const proven = [
    { runtimeClass: "query_pod", requirement: "query", level: "full", at: "2026-12-26T00:00:00Z" },
  ] as const;
  const change = { node: n!.metadata.name, uid: `uid-${n!.metadata.name}`, kernel: "6.6.87", proven, taken: [] };
  assert.equal(await writeProofs(w.kube, change, {}), "written");
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  assert.deepEqual(functionPods(w), ["myinst query kind-test-control-plane"]);
});

test("a Script gets a run of a script pod in the Instance's namespace on its RuntimeClass, and no Trial of a query pod (ADR-0084)", async () => {
  const root = await withFunctions(await mkInstance(`export default { name: "myinst" };\n`), { script: true });
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  assert.deepEqual(functionPods(w), ["myinst script kind-test-control-plane"]);
  assert.ok(
    w.kube.applied.some((m) => m.includes('"jr2-function-trial"') && m.includes('"runtimeClassName":"kata-jr2"')),
  );
  assert.doesNotMatch(reportOf(w).lines.join("\n"), /query pod/);
  const open = mkWorld(root);
  open.kube.says = {
    "jr2-function-trial": {
      "kind-test-control-plane":
        'jr2.function-trial {"dials":[{"name":"a public address","clause":"outside","verdict":"broken","answered":true,"how":"connected"}],"calls":[],"holds":[]}',
    },
  };
  assert.equal(await up(["--yes"], open.io), 1);
  assert.match(
    open.err.join("\n"),
    /refusing: the policy that closes a script pod does not hold in the namespace myinst[^\n]*\n+ {2}kind-test-control-plane, with the RuntimeClass kata-jr2: a pod of the role script[^\n]*a public address/,
  );
});

test("an Instance with a Query and no node that runs an ordinary pod warns, and the converge goes on (ADR-0052)", async () => {
  const w = mkWorld(
    await withFunctions(await mkInstance(`export default { name: "myinst", platforms: ["linux/amd64"] };\n`), {
      query: true,
    }),
  );
  w.kube.nodes = twoNodes().map((n) => ({ ...n, spec: { unschedulable: true } }));
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  assert.match(w.err.join("\n"), /warning: query pod: no node runs an ordinary pod right now/);
  assert.deepEqual(functionPods(w), []);
});

test("a live Sandbox on a node that no longer proves what it needs is named, and is not touched (ADR-0089)", async () => {
  const w = mkWorld(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)));
  w.kube.nodes = twoNodes();
  w.kube.set("", "namespace", "myinst", { metadata: { name: "myinst", labels: { "jr2.dev/instance": "myinst" } } });
  w.kube.kataTrial.b = NO_SECCOMP;
  w.kube.sandboxPods = [
    { metadata: { name: "sb-a" }, spec: { nodeName: "a", runtimeClassName: "kata-jr2" } },
    { metadata: { name: "sb-b" }, spec: { nodeName: "b", runtimeClassName: "kata-jr2" } },
    {
      metadata: { name: "sb-docker" },
      spec: { nodeName: "a", runtimeClassName: "kata-jr2", containers: [{ name: "dockerd" }] },
    },
    { metadata: { name: "sb-runc" }, spec: { nodeName: "a" } },
    // Its RuntimeClass left the cluster's record: this converge takes its Proofs away.
    { metadata: { name: "sb-old" }, spec: { nodeName: "a", runtimeClassName: "old" } },
  ];
  await proveNode(w, "a", "old");
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  const lines = w.err
    .join("\n")
    .split("\n")
    .filter((l) => l.includes("the live Sandbox"));
  assert.equal(lines.length, 4, lines.join("\n"));
  assert.match(lines[0]!, /sb-b is on b with the RuntimeClass kata-jr2, which has no Proof of limits/);
  assert.match(lines[1]!, /sb-docker is on a .*no Proof of/);
  assert.match(lines[2]!, /sb-runc is on a /);
  assert.match(lines[3]!, /sb-old is on a with the RuntimeClass old, which has no Proof of fence, kernel/);
  // The names in full: the random id of a Trial's pair can have the letters "sb" in it.
  assert.ok(!w.kube.deleted.some((d) => /(^|[^a-z])sb-(a|b|docker|runc|old)$/.test(d)), w.kube.deleted.join(", "));
});

test("sandbox.vsock is refused before anything is applied, with the command that replaces it (ADR-0089)", async () => {
  for (const vsock of ["isolated", "no-listeners", "warn"]) {
    const w = mkWorld(
      await withWorkspace(await mkInstance(`export default { name: "myinst", sandbox: { vsock: "${vsock}" } };\n`)),
    );
    await assert.rejects(
      up(["--yes"], w.io),
      /sandbox\.vsock is not accepted[\s\S]*`jr2 cluster accept node-reach no-listeners`/,
    );
    assert.deepEqual(w.kube.applied, []);
  }
});

test("a cluster's record that is not valid stops the converge before anything is applied (ADR-0089)", async () => {
  const w = mkWorld(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)));
  w.kube.clusterRecord({ runtimeClasses: "kata-jr2", "accepted.fence": "none 2026-12-26" });
  await assert.rejects(up(["--yes"], w.io), /jr2-system\/jr2-cluster/);
  assert.deepEqual(w.kube.applied, []);
});

test("the first converge says that it reads each Sandbox node, before the question; a later one does not", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const first = mkWorld(root, { confirm: false });
  assert.equal(await up([], first.io), 1);
  assert.match(first.err.join("\n"), /^jr2 up: .*(vsock_diag|node)/m);
  const later = mkWorld(root, { confirm: false });
  later.kube.set("", "namespace", "myinst", { metadata: { name: "myinst", labels: { "jr2.dev/instance": "myinst" } } });
  await up([], later.io);
  assert.doesNotMatch(later.err.join("\n"), /vsock_diag/);
});

test("agent-sandbox's controller image comes from kitRegistry when the config names one (ADR-0055)", async () => {
  const w = mkWorld(
    await withWorkspace(
      await mkInstance(`export default { name: "myinst", kitRegistry: "mirror.example.test/jr2" };\n`),
    ),
  );
  w.kube.objects.delete("/customresourcedefinition/sandboxes.agents.x-k8s.io");
  w.kube.objects.delete("agent-sandbox-system/deployment/agent-sandbox-controller");
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  const install = w.kube.applied.find((m) => m.includes('"jr2.dev/agent-sandbox":'))!;
  assert.match(install, /"image":"mirror\.example\.test\/jr2\//);
});

// --- Docker access (ADR-0085) --------------------------------------------------------------------

/** A workflow whose `workspace()` has Docker access: `docker: true` unless `docker` says otherwise. */
async function withDocker(root: string, docker = "true", name = "dockered"): Promise<string> {
  await writeFile(
    join(root, "workflows", `${name}.ts`),
    `import { jr2Setup, workspace } from ${JSON.stringify(KIT_SRC)};\n` +
      `const body = jr2Setup({ events: [] })\n` +
      `  .createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
      `export const machine = workspace(body, { repos: { app: "https://e.test/a.git" }, docker: ${docker} });\n`,
  );
  return root;
}

test("Docker access at jr2 up: the admission policy is asked for and applied after the namespace, checked by dry runs, and the daemon's image is in the map (ADR-0085)", async () => {
  const root = await withDocker(await mkInstance(`export default { name: "myinst" };\n`));
  // Declined: the first-contact question lists the policy, and nothing is applied.
  const declined = mkWorld(root, { confirm: false });
  assert.equal(await up([], declined.io), 1);
  assert.match(declined.confirms[0]!, /apply the admission policy of Docker access above/);
  assert.match(declined.err.join(""), /ValidatingAdmissionPolicy jr2-sandbox-privileged and its binding/);
  assert.deepEqual(declined.kube.applied, []);
  // On a cluster with no agent-sandbox: one question, one order of the layers — agent-sandbox with its policies, then
  // the policy of Docker access.
  const bare = mkWorld(root, { confirm: false });
  bare.kube.objects.delete("/customresourcedefinition/sandboxes.agents.x-k8s.io");
  bare.kube.objects.delete("agent-sandbox-system/deployment/agent-sandbox-controller");
  bare.kube.sandboxPolicies = false;
  assert.equal(await up([], bare.io), 1);
  assert.equal(bare.confirms.length, 1);
  assert.match(
    bare.confirms[0]!,
    /install agent-sandbox and its admission policies in the list above; apply the admission policy of Docker access above\)\?$/,
  );
  const listed = bare.err.join("");
  assert.ok(
    listed.indexOf("agent-sandbox: this converge installs") >= 0 &&
      listed.indexOf("agent-sandbox: this converge installs") < listed.indexOf("Docker access (ADR-0085): jr2 applies"),
    "the list names agent-sandbox before the policy of Docker access",
  );
  assert.deepEqual(bare.kube.applied, []);

  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  assert.match(w.err.join(""), /docker: workflow "dockered": Docker access \(ADR-0085\)/);
  // The proof says one line when it passes, as each layer does (ADR-0019).
  assert.match(
    w.err.join(""),
    /docker: jr2-sandbox-privileged is in force: a server-side dry run of a Sandbox pod with the daemon's privileged container on kata-jr2 was admitted, and it denied the same pod with no RuntimeClass and the same pod with no node affinity to the Proof of a kernel of its own \(ADR-0085\)/,
  );
  // After the namespace, before any pod of the Instance.
  const namespace = w.kube.applied.findIndex((m) => m.includes('"kind":"Namespace"'));
  const policy = w.kube.applied.findIndex((m) => m.includes('"name":"jr2-sandbox-privileged"'));
  const instanceList = w.kube.applied.findIndex(isInstanceList);
  assert.ok(namespace >= 0 && policy > namespace && policy < instanceList, "the policy follows");
  const objects = JSON.parse(w.kube.applied[policy]!) as { items: Array<Record<string, any>> };
  assert.deepEqual(
    objects.items.map((o) => `${o.kind}/${o.metadata.name}`),
    ["ValidatingAdmissionPolicy/jr2-sandbox-privileged", "ValidatingAdmissionPolicyBinding/jr2-sandbox-privileged"],
  );
  // The dry runs: a Sandbox's pod with the daemon's privileged container with no RuntimeClass, with no node affinity to
  // the Proof of the kernel, and with the two.
  const runs = w.kube.dryRuns
    .map((m) => JSON.parse(m))
    .filter((p) => p.metadata?.name === "jr2-docker-check" && p.metadata.namespace === "myinst");
  assert.deepEqual(
    runs.map((p) => [p.spec.runtimeClassName ?? null, p.spec.affinity !== undefined, Object.keys(p.metadata.labels)]),
    [
      [null, true, ["jr2.dev/role"]],
      ["kata-jr2", false, ["jr2.dev/role"]],
      ["kata-jr2", true, ["jr2.dev/role"]],
    ],
  );
  // The Trial of privilege ran in a namespace that jr2 made (ADR-0089).
  assert.equal(w.kube.nodes[0]!.metadata.labels![proofLabel("privilege", "kata-jr2")], "full");
  assert.match(reportOf(w).lines.join("\n"), /^ {2}privilege +proven.*\(needed by workflow "dockered"\)$/m);
  assert.equal(typeof imagesOf(w).dockerd, "string", "the map names the daemon's Kit image");
  assert.match(imagesOf(w).dockerd, /jr2-dockerd:/);
  // Installed from npm, the images line names the daemon's image among what the converge pulls.
  assert.match(
    w.err.join(""),
    /images: installed kit — the published v\S+ Kit images orchestrator, operator, harness, proxy, effector, guest, sandbox, repo-cache, dockerd, pulled from/,
  );

  // A converge that finds the policy asks nothing more for it.
  const again = mkWorld(root);
  again.kube.dockerGuard = true;
  assert.equal(await up([], again.io), 0, again.err.join(""));
  assert.ok(!again.confirms.some((q) => /admission policy of Docker access/.test(q)));
});

test("an Instance with no Docker access applies no Docker policy and names no daemon's image (ADR-0085)", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  assert.ok(!w.kube.applied.some((m) => m.includes("jr2-sandbox-privileged")));
  // The dry runs of the limits ask for a privileged pod on the node's kernel, never for one on a RuntimeClass.
  const asked = w.kube.dryRuns.map((m) => JSON.parse(m)).filter((p) => p.metadata?.name === "jr2-docker-check");
  assert.ok(asked.length > 0 && asked.every((p) => p.spec.runtimeClassName === undefined));
  assert.equal(imagesOf(w).dockerd, undefined);
  assert.match(
    w.err.join(""),
    /the published v\S+ Kit images orchestrator, operator, harness, proxy, effector, guest, sandbox, repo-cache, pulled from/,
  );
});

test("Docker access is refused, by Machine, where the cluster's record names no RuntimeClass and where no node proves a kernel of its own, whatever the admin accepted (ADR-0089, ADR-0085)", async () => {
  const root = await withDocker(await mkInstance(`export default { name: "myinst" };\n`));
  const unnamed = mkWorld(root);
  unnamed.kube.clusterRecord({ "accepted.kernel": "node 2026-12-26" });
  assert.equal(await up(["--yes"], unnamed.io), 1);
  assert.match(
    unnamed.err.join(""),
    /refusing: workflow "dockered" has a workspace\(\) with Docker access, and the cluster's record names no RuntimeClass.*`jr2 cluster init`.*or set `docker: false`/,
  );
  assert.deepEqual(unnamed.kube.applied, []);

  const kernel = mkWorld(root);
  kernel.kube.clusterRecord({
    runtimeClasses: "kata-jr2",
    "accepted.kernel": "node 2026-12-26",
    "accepted.node-reach": "open 2026-12-26",
  });
  kernel.kube.kataTrial[NODE] = ON_NODE_KERNEL;
  assert.equal(await up(["--yes"], kernel.io), 1);
  const err = kernel.err.join("\n");
  assert.match(err, /refusing: no Sandbox node proves what the Docker access of workflow "dockered" requires/);
  assert.match(err, /the kernel/);
  assert.match(err, /`docker: false`/);
  assert.doesNotMatch(err, /jr2 cluster accept/, "Docker access has no lower Level");
});

test("a node that serves a Sandbox and no Docker access is left out for Docker access alone, and the line says it (ADR-0089)", async () => {
  const w = mkWorld(await withDocker(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`))));
  w.kube.nodes = twoNodes();
  w.kube.clusterRecord({
    runtimeClasses: "kata-jr2",
    "accepted.kernel": "node 2026-12-26",
    "accepted.node-reach": "open 2026-12-26",
  });
  w.kube.kataTrial.b = ON_NODE_KERNEL;
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  const err = w.err.join("\n");
  assert.match(err, /^sandbox nodes for Docker access: a$/m);
  assert.match(err, /^ {2}privilege +proven +1 of 2 nodes \(needed by workflow "dockered"\)$/m);
  assert.match(err, /left out for Docker access: b: /);
  assert.ok(
    !trialPods(w).some((p) => p.startsWith("jr2-vsock")),
    "no Trial of a reach that the admin accepted as open",
  );
});

test("a namespace that refuses the daemon's privileged container stops a converge with Docker access, and says that jr2 set `privileged` (ADR-0085)", async () => {
  const root = await withDocker(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  w.kube.privilegedRefused = true;
  await assert.rejects(
    up(["--yes"], w.io),
    /docker: the namespace myinst refuses the pod of a Sandbox with Docker access, whose daemon's container is privileged .*the RuntimeClass kata-jr2: .*jr2 up set the Pod Security level `privileged` on the namespace/,
  );
});

test("Docker access with a User Container converges with one warning of the User Container, and an image's USER is no refusal (ADR-0085)", async () => {
  const root = await withDocker(
    await withImage(await mkInstance(`export default { name: "myinst" };\n`), "default"),
    'true, user: "registry.example.test/user:1"',
  );
  // The daemon is root in the guest: no uid of a seat is the daemon's.
  const w = mkWorld(root, { imageUser: "2375" });
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  const err = w.err.join("");
  assert.match(err, /docker: workflow "dockered": Docker access \(ADR-0085\)/);
  const warnings = err.split("\n").filter((l) => l.startsWith("warning: docker:"));
  assert.deepEqual(warnings, [
    'warning: docker: workflow "dockered" has a workspace() with Docker access and a User Container: Workspace code ' +
      "can be root in the Sandbox's kernel and reach the files and processes of the User Container, and so the " +
      "credentials of a person's session there, such as a forwarded ssh agent, which jr2 does not see (ADR-0085, ADR-0005)",
  ]);
  assert.ok(
    w.kube.applied.some((m) => m.includes('"name":"jr2-sandbox-privileged"')),
    "the policy is applied",
  );
  assert.equal(typeof imagesOf(w).dockerd, "string");
});

test("Docker access with no User Container converges with no warning of Docker access (ADR-0085)", async () => {
  const root = await withDocker(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  assert.doesNotMatch(w.err.join(""), /warning: docker:/);
});

test("a Docker daemon's share that leaves the Harness below its floor is refused at jr2 up, by name (ADR-0085, ADR-0060)", async () => {
  const root = await withDocker(
    await mkInstance(`export default { name: "myinst" };\n`),
    '{ enabled: true, resources: { limits: { memory: "1920Mi" } } }',
  );
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 1);
  assert.match(
    w.err.join(""),
    /refusing: workflow "dockered": the Size leaves the sandbox container 128Mi memory, below its 256Mi floor: .*the Docker daemon's 1920Mi \(its docker\.resources\.limits\.memory\)/,
  );
});

test("a value edited in the user's Secret behind a valueFrom rolls the Instance Effector at the next converge, and the digest shows no value (ADR-0068)", async () => {
  const root = await withHttpEffect(
    await mkInstance(
      `export default { name: "myinst", secrets: [{ name: "jira", valueFrom: { secretKeyRef: { name: "team", key: "jira" } } }] };\n`,
    ),
  );
  const w = mkWorld(root);
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  // The kept signing key: the digest is keyed with it, so every converge here keys with one.
  w.kube.set("myinst", "secret", "jr2-instance", {
    data: { JR2_INSTANCE_TOKEN: b64("tok"), JR2_SIGNING_KEY: b64(randomBytes(32).toString("base64")) },
  } as never);
  // The kept key of the Instance Custodian's Effector, as a converge after the first finds it.
  w.kube.set("myinst", "secret", "jr2-effector-instance", {
    data: { "effector.key": b64(newCustodianKey()) },
  } as never);
  const digest = async (): Promise<string> => {
    w.kube.applied.length = 0;
    assert.equal(await up(["--yes"], w.io), 0);
    return instanceCustodianOf(w)!.template.metadata.annotations["jr2.dev/effector-digest"];
  };
  w.kube.set("myinst", "secret", "team", { data: { jira: b64("team-jira-value-0123") } } as never);
  const first = await digest();
  assert.equal(await digest(), first, "the same value, the same pod");
  w.kube.set("myinst", "secret", "team", { data: { jira: b64("team-jira-value-4567") } } as never);
  const rotated = await digest();
  assert.notEqual(rotated, first, "a new value under the same key rolls it");
  assert.ok(!w.kube.applied.some((m) => m.includes("team-jira-value")), "no applied object holds the value");
});

// --- the wire of the Kit (ADR-0058, ADR-0084): the Role, the Fence's namespace policies, the listener, the CRDs ------

/** Each object one converge applied as JSON, in the order of the applies, with the index of its apply. */
function appliedItems(w: World): Array<{ at: number; item: Record<string, any> }> {
  return w.kube.applied.flatMap((manifest, at) => {
    if (!manifest.trimStart().startsWith("{")) return [];
    const doc = JSON.parse(manifest) as Record<string, any>;
    return (doc.kind === "List" ? (doc.items as Array<Record<string, any>>) : [doc]).map((item) => ({ at, item }));
  });
}

/** An Instance with each part that `jr2 up` deploys: a Workspace, Docker access and an http Effect. */
async function fullInstance(): Promise<string> {
  return withHttpEffect(
    await withDocker(
      await withWorkspace(
        await mkInstance(`export default { name: "myinst", secrets: [{ name: "jira", value: "jira-value-0123" }] };\n`),
      ),
    ),
  );
}

test("the Orchestrator's Role is exactly the Workspace, Command and Function kinds: create, get, list, watch, patch and delete (ADR-0084)", async () => {
  for (const root of [await mkInstance(`export default { name: "myinst" };\n`), await fullInstance()]) {
    const w = mkWorld(root);
    assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
    const objects = appliedObjects(w);
    assert.deepEqual(objects.get("Role/jr2-orchestrator")!.rules, [
      {
        apiGroups: ["jr2.dev"],
        resources: ["workspaces", "commands", "functions"],
        verbs: ["create", "get", "list", "watch", "patch", "delete"],
      },
    ]);
    // Its one binding binds it to the Orchestrator's own ServiceAccount, and no ClusterRole is the Orchestrator's.
    const binding = objects.get("RoleBinding/jr2-orchestrator")!;
    assert.deepEqual(binding.roleRef, {
      apiGroup: "rbac.authorization.k8s.io",
      kind: "Role",
      name: "jr2-orchestrator",
    });
    assert.deepEqual(
      appliedItems(w)
        .map(({ item }) => item)
        .filter((i) => /^(Cluster)?Role(Binding)?$/.test(i.kind) && !/^jr2-trial-/.test(i.metadata.namespace ?? ""))
        .map((i) => `${i.kind}/${i.metadata.name}`)
        .sort(),
      ["Role/jr2-orchestrator", "RoleBinding/jr2-orchestrator"],
      "no other Role of the Instance: no Custodian Role, no Repo cache Role, no proof of a policy",
    );
  }
});

test("the Fence's namespace policies: default deny for Workspace code and for each Custodian, the Custodians to the Orchestrator on 9443, the Orchestrator to the Custodians and to the pods of a function, before the operator and the instance List (ADR-0084)", async () => {
  for (const root of [await mkInstance(`export default { name: "myinst" };\n`), await fullInstance()]) {
    const w = mkWorld(root);
    assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
    const policies = appliedItems(w).filter(
      // The Repo cache's own policy is the operator's for its Shape (repo-cache.test.ts).
      ({ item }) =>
        item.kind === "NetworkPolicy" &&
        item.metadata.name !== "jr2-repo-cache" &&
        // Those of a Trial's pairs have a life of seconds (fence-trial.test.ts).
        item.metadata.labels?.["jr2.dev/trial"] === undefined,
    );
    const meta = (name: string) => ({
      name,
      namespace: "myinst",
      labels: { "jr2.dev/instance": "myinst", "app.kubernetes.io/managed-by": "jr2" },
    });
    assert.deepEqual(
      policies.map(({ item }) => item),
      [
        {
          apiVersion: "networking.k8s.io/v1",
          kind: "NetworkPolicy",
          metadata: meta("jr2-deny-workspace-code"),
          spec: {
            podSelector: {
              matchExpressions: [{ key: "jr2.dev/role", operator: "In", values: ["sandbox", "command"] }],
            },
            policyTypes: ["Ingress", "Egress"],
            ingress: [],
            egress: [],
          },
        },
        {
          apiVersion: "networking.k8s.io/v1",
          kind: "NetworkPolicy",
          metadata: meta("jr2-deny-custodian-ingress"),
          spec: {
            podSelector: { matchLabels: { "jr2.dev/role": "custodian" } },
            policyTypes: ["Ingress"],
            ingress: [],
          },
        },
        {
          apiVersion: "networking.k8s.io/v1",
          kind: "NetworkPolicy",
          metadata: meta("jr2-custodian-from-orchestrator"),
          spec: {
            podSelector: { matchLabels: { "jr2.dev/role": "custodian" } },
            policyTypes: ["Ingress"],
            ingress: [
              {
                from: [{ podSelector: { matchLabels: { app: "jr2-orchestrator" } } }],
                ports: [
                  { protocol: "TCP", port: 8443 },
                  { protocol: "TCP", port: 8444 },
                ],
              },
            ],
          },
        },
        {
          apiVersion: "networking.k8s.io/v1",
          kind: "NetworkPolicy",
          metadata: meta("jr2-close-function-pods"),
          spec: {
            podSelector: { matchExpressions: [{ key: "jr2.dev/role", operator: "In", values: ["script", "query"] }] },
            policyTypes: ["Ingress", "Egress"],
            ingress: [
              {
                from: [{ podSelector: { matchLabels: { app: "jr2-orchestrator" } } }],
                ports: [{ protocol: "TCP", port: 8445 }],
              },
            ],
            egress: [],
          },
        },
        {
          apiVersion: "networking.k8s.io/v1",
          kind: "NetworkPolicy",
          metadata: meta("jr2-orchestrator"),
          spec: {
            podSelector: { matchLabels: { app: "jr2-orchestrator" } },
            policyTypes: ["Ingress"],
            ingress: [
              {
                from: [{ podSelector: { matchLabels: { "jr2.dev/role": "custodian" } } }],
                ports: [{ protocol: "TCP", port: 9443 }],
              },
              {
                ports: [
                  { protocol: "TCP", port: 4000 },
                  { protocol: "TCP", port: 9464 },
                ],
              },
            ],
          },
        },
      ],
    );
    // One apply, before the operator's manifest and before the instance List whose Orchestrator makes the pairs.
    const at = policies[0]!.at;
    assert.ok(
      policies.every((p) => p.at === at),
      "the five policies are one apply",
    );
    const operator = w.kube.applied.findIndex((m) => m.includes("kind: CustomResourceDefinition"));
    const instanceList = w.kube.applied.findIndex(isInstanceList);
    assert.ok(at < instanceList, `the policies, then the instance List: ${[at, instanceList]}`);
    assert.ok(operator < 0 || at < operator, `the policies, then the operator: ${[at, operator]}`);
    // The Orchestrator's pod has the label that the policies select it by.
    assert.equal(deploymentOf(w).spec.template.metadata.labels.app, "jr2-orchestrator");
    assert.match(w.err.join(""), /fence: applying the namespace's NetworkPolicies jr2-deny-workspace-code, /);
  }
});

test("the Orchestrator's listeners: port 9443 for Harnesses and port 9464 for metrics on its container and its Service, with their env (ADR-0058, ADR-0087)", async () => {
  const w = mkWorld(await fullInstance());
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  const container = deploymentOf(w).spec.template.spec.containers[0];
  assert.deepEqual(container.ports, [
    { name: "api", containerPort: 4000 },
    { name: "harnesses", containerPort: 9443 },
    { name: "metrics", containerPort: 9464 },
  ]);
  assert.deepEqual(
    container.env.find((e: { name: string }) => e.name === "JR2_HARNESS_LISTENER_PORT"),
    { name: "JR2_HARNESS_LISTENER_PORT", value: "9443" },
  );
  assert.deepEqual(
    container.env.find((e: { name: string }) => e.name === "JR2_METRICS_PORT"),
    { name: "JR2_METRICS_PORT", value: "9464" },
  );
  const service = appliedObjects(w).get("Service/jr2-orchestrator")!;
  assert.deepEqual(
    service.spec.ports.map((p: { name: string; port: number; targetPort: number }) => [p.name, p.port, p.targetPort]),
    [
      ["api", 4000, 4000],
      ["harnesses", 9443, 9443],
      ["metrics", 9464, 9464],
    ],
  );
  // The Service's own label, which its ServiceMonitor selects (ADR-0087): no other Service of the namespace has it.
  assert.deepEqual(service.metadata.labels, {
    "jr2.dev/instance": "myinst",
    "app.kubernetes.io/managed-by": "jr2",
    app: "jr2-orchestrator",
  });
  // The Fence is NetworkPolicy (ADR-0084): no range, no segment and no case in the env.
  for (const name of ["JR2_FENCE_RANGE", "JR2_FENCE_SEGMENT", "JR2_ISOLATION_CASE"]) {
    assert.ok(!container.env.some((e: { name: string }) => e.name === name), `${name} is not set`);
  }
});

test("the operator's manifest has the CRDs workspaces.jr2.dev, commands.jr2.dev and functions.jr2.dev, and runs this converge's operator image (ADR-0084)", async () => {
  const w = mkWorld(await fullInstance());
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  const manifest = w.kube.applied.find((m) => m.includes("kind: CustomResourceDefinition"))!;
  assert.ok(manifest, "the operator's manifest is applied");
  for (const crd of ["workspaces.jr2.dev", "commands.jr2.dev", "functions.jr2.dev"]) {
    assert.match(manifest, new RegExp(`\\n  name: ${crd.replace(/\./g, "\\.")}\\n`), `the CRD ${crd}`);
  }
  assert.ok(manifest.includes(`image: ${imagesOf(w).operator}`), "the operator image of this converge");
  assert.doesNotMatch(manifest, /image: controller:latest/, "the placeholder of the scaffold is replaced");
  // The shipped manifest asks for no privilege, no host namespace and no host path.
  assert.doesNotMatch(manifest, /hostPath|privileged: true|hostNetwork|hostPID|hostIPC/);
});

test("no object that `jr2 up` applies is privileged, uses a host namespace or a host path, but the node read and the pods of the reach to the node (ADR-0084, ADR-0085)", async () => {
  // The forbidden fields, found at any depth of a JSON object.
  const forbidden = (value: unknown, path = ""): string[] => {
    if (Array.isArray(value)) return value.flatMap((v, i) => forbidden(v, `${path}[${i}]`));
    if (typeof value !== "object" || value === null) return [];
    return Object.entries(value).flatMap(([k, v]) => [
      ...((k === "privileged" || k === "hostNetwork" || k === "hostPID" || k === "hostIPC") && v === true
        ? [`${path}.${k}`]
        : []),
      ...(k === "hostPath" ? [`${path}.${k}`] : []),
      ...(k === "allowPrivilegeEscalation" && v === true ? [`${path}.${k}`] : []),
      ...forbidden(v, `${path}.${k}`),
    ]);
  };
  for (const [root, sandbox] of [
    [await mkInstance(`export default { name: "myinst" };\n`), false],
    [await fullInstance(), true],
  ] as const) {
    const w = mkWorld(root);
    assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
    const items = appliedItems(w).map(({ item }) => item);
    assert.ok(items.length > 10, "the converge applied its objects");
    // The short-pod exceptions that ADR-0085 names in jr2-system: the node read (hostNetwork + read-only /dev), and
    // the listener of the Trial of the reach to the node and its control (hostNetwork, no hostPath). Each runs non-root with no
    // capabilities.
    const isNodeRead = (i: Record<string, any>) =>
      i.kind === "Pod" && i.metadata.labels?.app === "jr2-node-read" && i.metadata.namespace === "jr2-system";
    // The Trials with the daemon's container run in a namespace that jr2 made for them.
    const inTrial = (i: Record<string, any>) =>
      i.kind === "Pod" && /^jr2-trial-privilege-/.test(i.metadata.namespace) && i.spec.runtimeClassName === "kata-jr2";
    const isVsockListen = (i: Record<string, any>) =>
      i.kind === "Pod" &&
      ["jr2-vsock-listen", "jr2-vsock-control"].includes(i.metadata.labels?.app) &&
      i.metadata.namespace === "jr2-system";
    for (const item of items.filter((i) => !isNodeRead(i) && !isVsockListen(i) && !inTrial(i))) {
      assert.deepEqual(forbidden(item), [], `${item.kind}/${item.metadata?.name}`);
    }
    assert.equal(items.some(isNodeRead), sandbox, "the node read runs for an Instance with a Workspace alone");
    for (const read of items.filter(isNodeRead)) {
      assert.deepEqual(forbidden(read), [".spec.hostNetwork", ".spec.hostPID", ".spec.volumes[0].hostPath"]);
      assert.equal(read.spec.volumes[0].hostPath.path, "/dev");
      assert.equal(read.spec.containers[0].volumeMounts[0].readOnly, true);
      assert.equal(read.spec.securityContext.runAsNonRoot, true);
    }
    for (const listen of items.filter(isVsockListen)) {
      assert.deepEqual(forbidden(listen), [".spec.hostNetwork"]);
      assert.equal(listen.spec.securityContext.runAsNonRoot, true);
      assert.deepEqual(listen.spec.containers[0].securityContext.capabilities.drop, ["ALL"]);
    }
  }
});

test("each pod that `jr2 up` applies or dry-runs in the Instance's namespace meets Pod Security `restricted` (ADR-0085, ADR-0005)", async () => {
  for (const root of [await mkInstance(`export default { name: "myinst" };\n`), await fullInstance()]) {
    const w = mkWorld(root);
    assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
    const pods = [
      ...appliedItems(w).map(({ item }) => item),
      ...w.kube.dryRuns.map((m) => JSON.parse(m) as Record<string, any>),
    ].flatMap((i): Array<[string, PodLike]> => {
      if ((i.metadata?.namespace ?? "myinst") !== "myinst") return [];
      // Two of the three dry runs of Docker access are a pod that the policy must deny.
      if (i.metadata?.name === "jr2-docker-check" && !(i.spec.runtimeClassName && i.spec.affinity)) return [];
      if (i.kind === "Pod") return [[`Pod/${i.metadata.name}`, i as PodLike]];
      if (i.spec?.template?.spec !== undefined) return [[`${i.kind}/${i.metadata.name}`, i.spec.template as PodLike]];
      return [];
    });
    assert.ok(
      pods.some(([n]) => n === "Deployment/jr2-orchestrator"),
      "the Orchestrator is among them",
    );
    for (const [name, pod] of pods) assert.deepEqual(restrictedViolations(pod), [], name);
  }
});

test("`jr2 up` sets Pod Security `restricted` on the Instance's namespace, and `privileged` with Docker access (ADR-0085)", async () => {
  for (const [root, level] of [
    [await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)), "restricted"],
    [await fullInstance(), "privileged"],
  ] as const) {
    const w = mkWorld(root);
    assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
    // The namespace is `restricted` first; with Docker access `privileged` later (the order: the test after this one).
    const levels = appliedItems(w).filter(({ item }) => item.kind === "Namespace");
    assert.equal(levels[0]!.item.metadata.labels["pod-security.kubernetes.io/enforce"], "restricted");
    const ns = levels.at(-1)!;
    assert.deepEqual(ns.item.metadata.labels, {
      "jr2.dev/instance": "myinst",
      "pod-security.kubernetes.io/enforce": level,
    });
    // The first level before any pod; the last one before the first pod in the namespace.
    const pods = appliedItems(w).filter(({ item }) => item.spec?.template?.spec !== undefined || item.kind === "Pod");
    assert.ok(levels[0]!.at < pods[0]!.at);
    assert.ok(ns.at < pods.find(({ item }) => item.metadata?.namespace === "myinst")!.at);
  }
});

test("`jr2 up` makes a Trial's pod again while the API refuses it because the Instance's namespace has no ServiceAccount default yet, and reads no ServiceAccount, so its user needs no right on ServiceAccounts (ADR-0085)", async () => {
  const w = mkWorld(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)));
  const trace: string[] = [];
  const get = w.kube.getJson.bind(w.kube);
  w.kube.getJson = (async (opts: { kind: string; name: string; namespace?: string }) => {
    // The user of `jr2 up` has no right to read a ServiceAccount: kubectl's get answers nothing.
    if (opts.kind === "serviceaccount") {
      trace.push(`serviceaccount ${opts.namespace}/${opts.name}`);
      return undefined;
    }
    return get(opts);
  }) as typeof w.kube.getJson;
  const apply = w.kube.apply.bind(w.kube);
  let refusals = 2;
  w.kube.apply = async (opts: { manifest: string; serverSide?: boolean }) => {
    if (opts.manifest.includes('"app":"jr2-guest-trial"')) {
      trace.push("guest trial");
      if (refusals-- > 0) {
        throw new Error(
          'kubectl apply -f - exited (1): Error from server (Forbidden): error when creating "STDIN": pods ' +
            '"jr2-guest-trial-x" is forbidden: error looking up service account myinst/default: serviceaccount ' +
            '"default" not found',
        );
      }
    }
    return apply(opts);
  };
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  assert.deepEqual(
    trace.filter((t) => t.startsWith("serviceaccount ")),
    [],
  );
  assert.equal(trace.filter((t) => t === "guest trial").length, 3, trace.join(", "));
});

/** The order of what `jr2 up` does to an Instance's Pod Security: each level that it sets on the namespace, the policy
 * of Docker access, the Trial of the runtime, the dry run of pod-level resources and each dry run of Docker access. */
function podSecurityTrace(w: World): string[] {
  const trace: string[] = [];
  const apply = w.kube.apply.bind(w.kube);
  w.kube.apply = async (opts: { manifest: string; serverSide?: boolean }) => {
    const doc = opts.manifest.trimStart().startsWith("{") ? (JSON.parse(opts.manifest) as Record<string, any>) : {};
    if (doc.kind === "Namespace") trace.push(`namespace ${doc.metadata.labels["pod-security.kubernetes.io/enforce"]}`);
    if (opts.manifest.includes('"name":"jr2-sandbox-privileged"')) trace.push("policy");
    if (opts.manifest.includes('"app":"jr2-guest-trial"')) trace.push("guest trial");
    return apply(opts);
  };
  const dryRun = w.kube.dryRunCreate.bind(w.kube);
  w.kube.dryRunCreate = async (opts: { manifest: string }) => {
    const pod = JSON.parse(opts.manifest) as Record<string, any>;
    // The Trials ask in namespaces of their own.
    if (pod.metadata?.namespace === "myinst") {
      trace.push(
        pod.metadata?.name === "jr2-docker-check"
          ? `docker dry run ${pod.spec.affinity ? (pod.spec.runtimeClassName ?? "with no RuntimeClass") : "with no affinity"}`
          : "pod resources dry run",
      );
    }
    return dryRun(opts);
  };
  return trace;
}

test("`jr2 up` keeps the namespace at `restricted` until the policy of Docker access is applied and the checks pass, sets `privileged` only for the dry runs of the policy, and sets `restricted` again when they fail (ADR-0085)", async () => {
  const root = await withDocker(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  const trace = podSecurityTrace(w);
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  assert.deepEqual(trace, [
    "namespace restricted",
    "pod resources dry run",
    "policy",
    "guest trial",
    "namespace privileged",
    "docker dry run with no RuntimeClass",
    "docker dry run with no affinity",
    "docker dry run kata-jr2",
  ]);
  // A namespace that refuses the daemon's privileged container: the check throws, and the level is `restricted` again.
  const refused = mkWorld(root);
  refused.kube.privilegedRefused = true;
  const refusedTrace = podSecurityTrace(refused);
  await assert.rejects(up(["--yes"], refused.io), /docker: the namespace myinst refuses the pod of a Sandbox/);
  assert.deepEqual(refusedTrace.slice(-3), [
    "docker dry run with no affinity",
    "docker dry run kata-jr2",
    "namespace restricted",
  ]);
  // The node's kernel: Docker access is refused, and the namespace was never `privileged`.
  const node = mkWorld(root);
  node.kube.kataTrial[NODE] = ON_NODE_KERNEL;
  const nodeTrace = podSecurityTrace(node);
  assert.equal(await up(["--yes"], node.io), 1);
  assert.ok(!nodeTrace.includes("namespace privileged"), nodeTrace.join(", "));
  // No Sandbox node right now: a Sandbox with Docker access waits for a node, so its pod must be admitted; the dry runs prove the policy before the namespace stays at `privileged`.
  const kept = mkWorld(
    await withDocker(
      await mkInstance(`export default { name: "myinst", sandbox: { nodeSelector: { pool: "agents" } } };\n`),
    ),
  );
  const keptTrace = podSecurityTrace(kept);
  assert.equal(await up(["--yes"], kept.io), 0, kept.err.join(""));
  assert.deepEqual(keptTrace.slice(-4), [
    "namespace privileged",
    "docker dry run with no RuntimeClass",
    "docker dry run with no affinity",
    "docker dry run kata-jr2",
  ]);
});

test("the Orchestrator runs as uid 65532 with a read-only root and a /tmp of its own, and its state volume is its group's (ADR-0085, ADR-0005)", () => {
  const list = JSON.parse(
    instanceObjects({
      name: "myinst",
      namespace: "myinst",
      image: "jr2-orchestrator:o",
      secretData: {},
      held: { pods: [] },
      imageRefs: {},
    }),
  ) as { items: Array<Record<string, any>> };
  const spec = list.items.find((i) => i.kind === "Deployment" && i.metadata.name === "jr2-orchestrator")!.spec.template
    .spec;
  assert.deepEqual(spec.securityContext, {
    runAsNonRoot: true,
    runAsUser: 65532,
    runAsGroup: 65532,
    fsGroup: 65532,
    fsGroupChangePolicy: "OnRootMismatch",
    seccompProfile: { type: "RuntimeDefault" },
  });
  const container = spec.containers[0];
  assert.equal(container.securityContext.readOnlyRootFilesystem, true);
  assert.ok(container.volumeMounts.some((m: { mountPath: string }) => m.mountPath === "/tmp"));
});

test("every env name that jr2 up sets on the Orchestrator's container has a reader in the Orchestrator's source (ADR-0058)", async () => {
  const list = JSON.parse(
    instanceObjects({
      name: "myinst",
      namespace: "myinst",
      image: "jr2-orchestrator:o",
      secretData: {},
      held: { pods: [] },
      imageRefs: {},
      instanceHarness: { address: "https://h:8443", key: "k" },
      instanceEffector: { address: "h:8444", key: "k" },
    }),
  ) as { items: Array<Record<string, any>> };
  const deployment = list.items.find((i) => i.kind === "Deployment" && i.metadata.name === "jr2-orchestrator")!;
  const names = (deployment.spec.template.spec.containers[0].env as Array<{ name: string }>).map((e) => e.name);
  assert.ok(names.includes("JR2_INSTANCE_HARNESS") && names.includes("JR2_INSTANCE_EFFECTOR"));
  const dir = join(REPO_ROOT, "packages/orchestrator/src");
  let source = "";
  for (const file of await readdir(dir, { recursive: true })) {
    if (file.endsWith(".ts")) source += await readFile(join(dir, file), "utf8");
  }
  // Read by Node itself, not by jr2's code.
  const node = new Set(["NODE_EXTRA_CA_CERTS"]);
  for (const name of names) {
    if (node.has(name)) continue;
    const read = new RegExp(`env\\.${name}\\b|env\\[["']${name}["']\\]`).test(source);
    assert.ok(read, `the Orchestrator's source reads no ${name}, which jr2 up sets`);
  }
});

test("an Egress entry that is an address, or on a port of the Custodian, is refused before anything is built or applied (ADR-0084)", async () => {
  const root = await withHeldWorkspace(
    await mkInstance(`export default { name: "myinst", egress: ["api.example.com", "10.1.2.3:443"] };\n`),
    [],
  );
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 1);
  assert.match(
    w.err.join("\n"),
    /refusing: jr2\.config\.ts at egress\[1\] "10\.1\.2\.3:443" is an address, and an address is never an entry/,
  );
  assert.deepEqual(w.built, [], "nothing was built");
  assert.deepEqual(w.kube.applied, [], "nothing was applied: not the namespace, not a policy");
  // `jr2 check` runs the same check, so it gives the same answer.
  const port = mkWorld(
    await withHeldWorkspace(
      await mkInstance(`export default { name: "myinst", egress: ["git.example.com:7443"] };\n`),
      [],
    ),
  );
  assert.equal(await up(["--yes"], port.io), 1);
  assert.match(port.err.join("\n"), /the port 7443 is a port of the Custodian/);
  assert.deepEqual(port.kube.applied, []);
});

test("jr2 up checks the Fence with a pod of the role sandbox, and refuses, naming the CNI, when a target answers it (ADR-0084)", async () => {
  const root = await withHeldWorkspace(await mkInstance(`export default { name: "myinst" };\n`), []);
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  assert.match(w.err.join("\n"), /^ {2}fence +proven/m);
  const [pod] = w.kube.fenceChecks;
  assert.ok(pod, "the check pod was applied");
  assert.equal(pod.metadata.labels["jr2.dev/role"], "sandbox", "the namespace's default deny selects it");
  assert.equal(pod.spec.dnsPolicy, "None");
  assert.equal(pod.spec.automountServiceAccountToken, false);
  assert.equal(pod.spec.containers[0].securityContext.privileged, false);
  // The static program of the Harness image, which starts in milliseconds, not node.
  assert.deepEqual(pod.spec.containers[0].command.slice(0, 2), ["/usr/local/bin/jr2-probe", "fence"]);
  assert.match(pod.spec.containers[0].image, /jr2-harness/);
  const targets = JSON.parse(pod.spec.containers[0].command[2]) as Array<{ host: string; proto: string; port: number }>;
  for (const want of [
    ["169.254.169.254", "tcp", 80],
    ["10.96.0.1", "tcp", 443],
    ["10.96.0.10", "udp", 53],
    ["10.96.0.10", "tcp", 53],
    ["1.1.1.1", "udp", 443],
    ["2606:4700:4700::1111", "tcp", 443],
  ] as const) {
    assert.ok(
      targets.some((t) => t.host === want[0] && t.proto === want[1] && t.port === want[2]),
      `the check dials ${want.join(" ")}`,
    );
  }
  assert.ok(w.kube.deleted.includes(`jr2-system/pod/${pod.metadata.name}`), "the check pod goes after");
  // The policies are in force before the check: it proves them, not the cluster with none.
  const policiesAt = w.kube.applied.findIndex((m) => m.includes('"name":"jr2-deny-workspace-code"'));
  const checkAt = w.kube.applied.findIndex(
    (m) => m.includes('"app":"jr2-fence-trial"') && m.includes('"namespace":"myinst"'),
  );
  assert.ok(policiesAt >= 0 && policiesAt < checkAt);

  // A CNI that enforces no NetworkPolicy: the API server answers, and jr2 up refuses before the Instance is applied.
  const open = mkWorld(root);
  open.kube.fenceAnswers = (t) => t.host === "10.96.0.1";
  open.kube.set("kube-system", "daemonset", "kindnet", { metadata: { name: "kindnet" } } as never);
  assert.equal(await up(["--yes"], open.io), 1);
  assert.match(
    open.err.join("\n"),
    /refusing: no Sandbox node proves[\s\S]*fence: .*reached the API server's Service 10\.96\.0\.1:443 \(connected, from 3 ms after its start to the end of the Trial\)\. The cluster's CNI \(kindnet\) does not enforce .*make the kind cluster again from the kind config file that jr2 ships, which turns kindnet off, and install a CNI that enforces a pod's policy from its first packet, such as Cilium\./,
  );
  assert.ok(!open.kube.applied.some(isInstanceList), "the Instance is not applied");

  // kindnet as measured: each target answers in the first part of a second, and none at the end. The refusal says that
  // the CNI enforces the policies only some time after a pod starts, and how long it saw.
  const late = mkWorld(root);
  late.kube.fenceAnswers = (t) => (t.host === "1.1.1.1" && t.proto === "tcp" ? { firstMs: 4, lastMs: 712 } : false);
  late.kube.set("kube-system", "daemonset", "kindnet", { metadata: { name: "kindnet" } } as never);
  assert.equal(await up(["--yes"], late.io), 1);
  assert.match(
    late.err.join("\n"),
    /refusing: no Sandbox node proves[\s\S]*fence: .*reached the public address 1\.1\.1\.1 on TCP 443 \(connected, from 4 ms to 712 ms after its start\)\. The cluster's CNI \(kindnet\) enforces the namespace's NetworkPolicies only some time after a pod starts \(here, for at least 712 ms\).*such as Cilium\./,
  );
  assert.ok(!late.kube.applied.some(isInstanceList), "the Instance is not applied");
});

test("the refusal of a Fence that does not hold names the fix of the CNI: the strict mode of the Amazon VPC CNI for a late policy, a CNI that enforces from a pod's first packet else (ADR-0084)", () => {
  const early = {
    name: "the public address 1.1.1.1 on TCP 443",
    clause: "outside",
    verdict: "broken",
    answered: true,
    how: "connected",
    firstMs: 2,
  } as const;
  const aws = fenceFault({ answered: [{ ...early, lastMs: 1830, atEnd: false }], cni: "the Amazon VPC CNI" });
  assert.match(aws, /only some time after a pod starts \(here, for at least 1830 ms\)/);
  assert.match(aws, /NETWORK_POLICY_ENFORCING_MODE=strict/);
  const none = fenceFault({ answered: [{ ...early, lastMs: 5004, atEnd: true }], cni: "the Amazon VPC CNI" });
  assert.match(none, /does not enforce the namespace's NetworkPolicies/);
  assert.match(none, /Run jr2 on a cluster whose CNI enforces NetworkPolicy from a pod's first packet\.$/);
  // A policy of another owner beside the Trial can be the cause, and no CNI is changed for it.
  const beside = fenceFault({ answered: [{ ...early, lastMs: 5004, atEnd: true }], cni: "Cilium", beside: ["theirs"] });
  assert.match(beside, /The likely cause is a NetworkPolicy of another owner in the Trial's namespace: theirs\./);
  // One target that answers to the end is not a late policy, whatever the others did.
  const mixed = fenceFault({
    answered: [
      { ...early, lastMs: 600, atEnd: false },
      { ...early, name: "the API server's Service 10.96.0.1:443", lastMs: 5004, atEnd: true },
    ],
    cni: "Calico",
  });
  assert.match(mixed, /The cluster's CNI \(Calico\) does not enforce/);
});

test("fenceSeenOf reads the line of jr2-probe fence: the times and the answer at the end, after the word (ADR-0084)", () => {
  const line =
    'jr2.fence-trial [{"name":"a","clause":"outside","verdict":"broken","answered":true,"how":"connected","firstMs":1,' +
    '"lastMs":640,"atEnd":false},{"name":"b","clause":"own","verdict":"holds","answered":false,"how":"timeout","atEnd":false}]';
  assert.deepEqual(fenceSeenOf(`some log\n${line}`), [
    {
      name: "a",
      clause: "outside",
      verdict: "broken",
      answered: true,
      how: "connected",
      firstMs: 1,
      lastMs: 640,
      atEnd: false,
    },
    { name: "b", clause: "own", verdict: "holds", answered: false, how: "timeout", atEnd: false },
  ]);
  assert.equal(fenceSeenOf("no line"), undefined);
});

test("the trust ConfigMap holds ca.crt and roots.crt, the roots and the caBundle, because proxy and the Effector read their roots from roots.crt (ADR-0020)", () => {
  // proxy of the Instance Custodian stopped with `roots: /etc/jr2/ca/roots.crt holds no PEM certificate` when the
  // ConfigMap held only ca.crt.
  const ca = "-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----";
  const root = "-----BEGIN CERTIFICATE-----\nROOT\n-----END CERTIFICATE-----\n";
  const cm = JSON.parse(trustObject({ name: "i", namespace: "ns", caBundle: ca, roots: [root] })!);
  assert.equal(cm.metadata.name, "jr2-ca");
  assert.equal(cm.data["ca.crt"], ca);
  assert.equal(cm.data["roots.crt"], `${root}${ca}\n`);
  const host = JSON.parse(trustObject({ name: "i", namespace: "ns", caBundle: ca })!);
  assert.ok((host.data["roots.crt"].match(/BEGIN CERTIFICATE/g) ?? []).length > 50, "the roots of this Node");
  assert.equal(trustObject({ name: "i", namespace: "ns" }), undefined);
});

/** Each request of the converge to the cluster that names the namespace `jr2-system`, as `<method> <kind>/<name>`: a
 * request whose `namespace` is it, and an apply, a create, a replace or a dry run of a manifest with an object there
 * (or of the namespace itself). The fake's own calls between its methods are not requests. */
function operatorNamespaceRequests(w: World): { requests: string[]; pods: string[] } {
  const requests: string[] = [];
  const pods: string[] = [];
  const kube = w.kube as unknown as Record<string, unknown>;
  const names = Object.getOwnPropertyNames(Object.getPrototypeOf(w.kube)).filter(
    // The methods of the API (each one async); the fake's own helpers are not requests.
    (n) =>
      n !== "constructor" &&
      typeof kube[n] === "function" &&
      (kube[n] as Function).constructor.name === "AsyncFunction",
  );
  let depth = 0;
  for (const name of names) {
    const real = (kube[name] as (...a: unknown[]) => unknown).bind(w.kube);
    kube[name] = async (...args: unknown[]) => {
      if (depth === 0) {
        const opts = (args[0] ?? {}) as {
          kind?: string;
          name?: string;
          namespace?: string;
          manifest?: string;
          fieldSelector?: string;
        };
        const one = opts.name ?? /^metadata\.name=(.+)$/.exec(opts.fieldSelector ?? "")?.[1] ?? "(each)";
        if (opts.namespace === "jr2-system") requests.push(`${name} ${opts.kind}/${one}`);
        // A manifest of YAML (or of another text) that names jr2-system at all is a request there.
        if (typeof opts.manifest === "string" && !opts.manifest.trimStart().startsWith("{")) {
          if (/\bjr2-system\b/.test(opts.manifest)) requests.push(`${name} (text) ${opts.manifest.slice(0, 200)}`);
        }
        if (typeof opts.manifest === "string" && opts.manifest.trimStart().startsWith("{")) {
          const doc = JSON.parse(opts.manifest) as { kind: string; items?: any[] };
          for (const o of doc.kind === "List" ? doc.items! : [doc]) {
            const ns = o.metadata?.namespace;
            if (ns === "jr2-system" || (o.kind === "Namespace" && o.metadata?.name === "jr2-system")) {
              requests.push(`${name} ${o.kind}/${o.metadata?.name}`);
            }
            if (o.kind === "Pod" && ["apply", "create", "createObject"].includes(name))
              pods.push(`${ns}/${o.metadata?.name}`);
          }
        }
      }
      depth++;
      try {
        return await real(...args);
      } finally {
        depth--;
      }
    };
  }
  return { requests, pods };
}

test("with operator.manage: false, each request of `jr2 up` that names jr2-system is a read of the ConfigMap jr2-capability-key, jr2-kata-nodes or jr2-cluster, and it makes no pod there (ADR-0085, ADR-0051)", async () => {
  for (const root of [
    await withWorkspace(await mkInstance(`export default { name: "myinst", operator: { manage: false } };\n`)),
    await withHttpEffect(
      await withDocker(
        await withWorkspace(
          await mkInstance(
            `export default { name: "myinst", operator: { manage: false }, secrets: [{ name: "jira", value: "jira-value-0123" }] };\n`,
          ),
        ),
      ),
    ),
  ]) {
    const w = mkWorld(root);
    adminCapabilityKey(w);
    recordedNodes(w);
    w.kube.dockerGuard = true;
    await proveNode(w, NODE, "kata-jr2", true);
    const { requests, pods } = operatorNamespaceRequests(w);
    assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
    assert.ok(requests.length > 0, "the converge reads the three ConfigMaps");
    for (const r of requests) {
      assert.match(r, /^(getJson|listJson) configmap\/(jr2-capability-key|jr2-kata-nodes|jr2-cluster)$/, r);
    }
    for (const p of pods) assert.doesNotMatch(p, /^jr2-system\/|^jr2-trial-|node-read/, p);
  }
});

test("with operator.manage: false and Docker access, jr2 up reads the policy jr2-sandbox-privileged and its binding, applies neither, and refuses before its first write while one does not hold (ADR-0085)", async () => {
  const root = await withDocker(await mkInstance(`export default { name: "myinst", operator: { manage: false } };\n`));
  const mk = async () => {
    const w = mkWorld(root);
    adminCapabilityKey(w);
    recordedNodes(w);
    await proveNode(w, NODE, "kata-jr2", true);
    return w;
  };
  const has = await mk();
  has.kube.dockerGuard = true;
  assert.equal(await up(["--yes"], has.io), 0, has.err.join("\n"));
  assert.ok(!has.kube.applied.some((m) => m.includes('"name":"jr2-sandbox-privileged"')));
  assert.match(has.err.join("\n"), /docker: jr2-sandbox-privileged is in force/);

  const none = await mk();
  assert.equal(await up(["--yes"], none.io), 1);
  assert.match(
    none.err.join("\n"),
    /refusing: the ValidatingAdmissionPolicy jr2-sandbox-privileged is absent.*`jr2 cluster init`.*Nothing was applied\./,
  );
  assert.deepEqual(none.kube.applied, []);

  const changed = await mk();
  changed.kube.dockerGuard = true;
  const list = changed.kube.listJson.bind(changed.kube);
  changed.kube.listJson = (async (opts: Parameters<typeof list>[0]) => {
    const found = structuredClone(await list(opts)) as Array<Record<string, any>>;
    for (const o of found) {
      if (o.kind === "ValidatingAdmissionPolicyBinding" && o.metadata.name === "jr2-sandbox-privileged")
        o.spec.validationActions = ["Audit"];
    }
    return found;
  }) as typeof changed.kube.listJson;
  assert.equal(await up(["--yes"], changed.io), 1);
  assert.match(
    changed.err.join("\n"),
    /refusing: .*Binding jr2-sandbox-privileged .*its spec\.validationActions is different/,
  );
  assert.deepEqual(changed.kube.applied, []);
});

// --- the check pod of the provider preflight: made as a Custodian is made (ADR-0019, ADR-0059, ADR-0079) -----------

// ADR-0059, ADR-0076: `harness.env` and `harness.envFrom` reach the `harness` container of each Custodian and the
// check container of the check pod, and no other container. A literal value is in a Secret of its own, never in a
// pod spec: `jr2-harness-env` for the Custodians, a Secret of the check pod's own for the check. jr2's own env comes
// after the user's, so a name of both is jr2's. Each key of `harness.envFrom` is an entry of its own, after the
// name checks, and no container has an `envFrom`: a key added to the source after `jr2 up` reaches no pod.
test("harness.env and harness.envFrom reach the Harness containers and the check container alone (ADR-0059, ADR-0076)", async () => {
  const root = await mkInstance(
    `export default { name: "myinst", harness: { env: [{ name: "E2E_HARNESS_MARK", value: "harness-mark-1" }, ` +
      `{ name: "TEAM_ZONE", valueFrom: { configMapKeyRef: { name: "team", key: "zone" } } }], ` +
      `envFrom: [{ secretRef: { name: "team-env" } }] } };\n`,
    "myinst",
    { coder: { model: "openai/gpt-x", workspace: "none" } },
  );
  const w = mkWorld(root);
  w.kube.set("myinst", "secret", "team-env", {
    metadata: { name: "team-env" },
    // TEAM_ZONE is an `env` entry too, which wins.
    data: { REGION: Buffer.from("eu").toString("base64"), TEAM_ZONE: Buffer.from("z").toString("base64") },
  });
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  const user = [
    { name: "E2E_HARNESS_MARK", valueFrom: { secretKeyRef: { name: "jr2-harness-env", key: "E2E_HARNESS_MARK" } } },
    { name: "TEAM_ZONE", valueFrom: { configMapKeyRef: { name: "team", key: "zone" } } },
    { name: "REGION", valueFrom: { secretKeyRef: { name: "team-env", key: "REGION" } } },
  ];
  const userFirst = (container: Record<string, any>, where: string) => {
    const env = container.env as Array<{ name: string }>;
    assert.deepEqual(env.slice(0, 3), user, `${where}: the user's env first`);
    assert.ok(
      env.slice(3).every((e) => e.name.startsWith("JR2_") || e.name === "OPENAI_API_KEY"),
      `${where}: jr2's own env after the user's: ${env.map((e) => e.name).join(", ")}`,
    );
    assert.equal(container.envFrom, undefined, `${where}: no envFrom`);
    assert.ok(!JSON.stringify(container).includes("harness-mark-1"), `${where}: no value in the pod spec`);
  };
  const none = (container: Record<string, any>, where: string) => {
    assert.ok(!JSON.stringify(container.env ?? []).includes("E2E_HARNESS_MARK"), `${where} gets harness.env`);
    assert.equal(container.envFrom, undefined, `${where} gets harness.envFrom`);
  };

  // The Instance Custodian: its `harness` container, and neither `proxy` nor `effector`.
  const objects = appliedObjects(w);
  const sts = objects.get("StatefulSet/jr2-instance-custodian")!;
  for (const c of sts.spec.template.spec.containers as Array<Record<string, any>>) {
    if (c.name === "harness") userFirst(c, "the Instance Custodian's harness");
    else none(c, `the Instance Custodian's ${c.name}`);
  }
  // The Secret of the literal values: the literal alone, never a ref's value.
  const secret = objects.get("Secret/jr2-harness-env")!;
  assert.deepEqual(secret.stringData, { E2E_HARNESS_MARK: "harness-mark-1" });
  assert.ok(!w.kube.deleted.includes("myinst/secret/jr2-harness-env"), "the Secret is kept");

  // The check pod: its check container, and not its `proxy`. Its literal values are in a Secret of its own.
  const seen = w.kube.checkPodsSeen[0]!;
  const [check] = seen.pod.spec.containers as Array<Record<string, any>>;
  const [proxy] = seen.pod.spec.initContainers as Array<Record<string, any>>;
  const own = `${seen.pod.metadata.name}-harness-env`;
  const checkUser = structuredClone(user);
  checkUser[0]!.valueFrom.secretKeyRef!.name = own;
  assert.deepEqual((check!.env as unknown[]).slice(0, 3), checkUser, "the check container: the user's env first");
  assert.equal(check!.envFrom, undefined, "the check container: no envFrom");
  none(proxy!, "the check pod's proxy");
  const list = (
    JSON.parse(seen.appliedBefore.find((m) => m.includes(`"name":"${own}"`))!) as { items: Array<Record<string, any>> }
  ).items;
  const checkSecret = list.find((i) => i.kind === "Secret" && i.metadata.name === own)!;
  assert.deepEqual(checkSecret.data, { E2E_HARNESS_MARK: Buffer.from("harness-mark-1").toString("base64") });

  // With no literal value left, the Secret goes.
  const w2 = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  assert.equal(await up(["--yes"], w2.io), 0, w2.err.join("\n"));
  assert.ok(w2.kube.deleted.includes("myinst/secret/jr2-harness-env"), "the Secret of no literal is deleted");
  assert.ok(!appliedObjects(w2).has("Secret/jr2-harness-env"));
});

test("sandbox.env and sandbox.envFrom reach the converged facts alone: no Harness container and no check container gets them (ADR-0059, ADR-0076)", async () => {
  const cfg =
    `export default { name: "myinst", sandbox: { env: [{ name: "E2E_SANDBOX_MARK", value: "sandbox-mark-1" }], ` +
    `envFrom: [{ secretRef: { name: "build-env" } }] } };\n`;
  const root = await mkInstance(cfg, "myinst", { coder: { model: "openai/gpt-x", workspace: "none" } });
  // A Secret that sandbox.envFrom names must exist, as for harness.envFrom (ADR-0019).
  const missing = mkWorld(root);
  await assert.rejects(
    up(["--yes"], missing.io),
    /sandbox\.envFrom references Secret "build-env", which does not exist/,
  );
  // Each key of it takes the name rules of sandbox.env.
  const bad = mkWorld(root);
  bad.kube.set("myinst", "secret", "build-env", {
    metadata: { name: "build-env" },
    data: { PATH: Buffer.from("/x").toString("base64") },
  });
  await assert.rejects(up(["--yes"], bad.io), /sandbox\.envFrom\[0\] loads Secret "build-env", which carries PATH/);

  const w = mkWorld(root);
  w.kube.set("myinst", "secret", "build-env", {
    metadata: { name: "build-env" },
    data: { REGISTRY: Buffer.from("r").toString("base64") },
  });
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  const objects = appliedObjects(w);
  // The Secret of the literal values: the literal alone, apart from the Harness's tier.
  assert.deepEqual(objects.get("Secret/jr2-sandbox-env")!.stringData, { E2E_SANDBOX_MARK: "sandbox-mark-1" });
  assert.ok(!w.kube.deleted.includes("myinst/secret/jr2-sandbox-env"), "the Secret is kept");
  assert.ok(w.kube.deleted.includes("myinst/secret/jr2-harness-env"), "the Harness's Secret of no literal is deleted");
  const sts = objects.get("StatefulSet/jr2-instance-custodian")!;
  for (const c of sts.spec.template.spec.containers as Array<Record<string, any>>) {
    assert.ok(!JSON.stringify(c).includes("E2E_SANDBOX_MARK"), `the Instance Custodian's ${c.name} gets sandbox.env`);
    assert.ok(!JSON.stringify(c).includes("build-env"), `the Instance Custodian's ${c.name} gets sandbox.envFrom`);
  }
  const seen = w.kube.checkPodsSeen[0]!;
  for (const c of [...seen.pod.spec.containers, ...(seen.pod.spec.initContainers ?? [])] as Array<
    Record<string, any>
  >) {
    assert.ok(!JSON.stringify(c).includes("E2E_SANDBOX_MARK"), `the check pod's ${c.name} gets sandbox.env`);
    assert.ok(!JSON.stringify(c).includes("build-env"), `the check pod's ${c.name} gets sandbox.envFrom`);
  }
  // With no literal value left, the Secret goes.
  const w2 = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  assert.equal(await up(["--yes"], w2.io), 0, w2.err.join("\n"));
  assert.ok(w2.kube.deleted.includes("myinst/secret/jr2-sandbox-env"), "the Secret of no literal is deleted");
});

// ADR-0019, ADR-0076: each key of an `envFrom` source becomes an entry of its own in each container, so `jr2 up` must
// know the keys of each source: a ConfigMap that does not exist fails the converge, as a Secret that does not exist does.
// Before, its keys read as none, and no name check and no model-key check saw them.
test("a ConfigMap that harness.envFrom or sandbox.envFrom names must exist, and its keys take the tier's name rules (ADR-0019, ADR-0076)", async () => {
  for (const tier of ["harness", "sandbox"] as const) {
    const root = await mkInstance(
      `export default { name: "myinst", ${tier}: { envFrom: [{ configMapRef: { name: "team-cm" } }] } };\n`,
      "myinst",
      { coder: { model: "openai/gpt-x", workspace: "none" } },
    );
    const missing = mkWorld(root);
    await assert.rejects(
      up(["--yes"], missing.io),
      new RegExp(
        `${tier}\\.envFrom references ConfigMap "team-cm", which does not exist in namespace "myinst" — create it ` +
          "first: kubectl -n myinst create configmap team-cm",
      ),
    );
    assert.equal(missing.kube.applied.find(isInstanceList), undefined, "nothing the Instance reads is applied");
    const loader = mkWorld(root);
    loader.kube.set("myinst", "configmap", "team-cm", {
      metadata: { name: "team-cm" },
      data: { NODE_OPTIONS: "x" },
    } as never);
    await assert.rejects(
      up(["--yes"], loader.io),
      new RegExp(`${tier}\\.envFrom\\[0\\] loads ConfigMap "team-cm", which carries NODE_OPTIONS`),
    );
    // A key that is not a variable name reaches no container, and jr2 up says so.
    const odd = mkWorld(root);
    odd.kube.set("myinst", "configmap", "team-cm", {
      metadata: { name: "team-cm" },
      data: { "tls.crt": "x", LEVEL: "1" },
    } as never);
    assert.equal(await up(["--yes"], odd.io), 0, odd.err.join("\n"));
    assert.match(
      odd.err.join("\n"),
      new RegExp(`warning: ${tier}\\.envFrom: the key "tls\\.crt" of ConfigMap "team-cm" is not a variable name`),
    );
  }
});

test("jr2 up refuses an Instance in jr2-system, the operator's namespace, before it applies anything", async () => {
  const named = mkWorld(await mkInstance(`export default { name: "jr2-system" };\n`, "jr2-system"));
  await assert.rejects(
    up(["--yes"], named.io),
    /the namespace jr2-system is the operator's, and no Instance converges there/,
  );
  assert.deepEqual(named.kube.applied, []);
  const flag = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  await assert.rejects(up(["--yes", "-n", "jr2-system"], flag.io), /the namespace jr2-system is the operator's/);
  assert.deepEqual(flag.kube.applied, []);
});

// ADR-0019: the leftover sweep keeps each object of a check pod that still lives, its Secret of the literals of
// `harness.env` too, and deletes an old object whose pod is gone.
test("the leftover sweep keeps the objects of a live check pod, each of its suffixes, and removes an orphan", async () => {
  const w = mkWorld(await mkInstance(CHECK_MCP_CONFIG, "myinst", checkAdvisor(["post"])));
  w.kube.checkAnswers["mcp=slack"] = 'listed=["post"]';
  const old = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
  const live = "jr2-provider-preflight-0a0a0a0a-0";
  w.kube.checkLeftovers = {
    pod: [
      {
        metadata: { name: live, creationTimestamp: old },
        spec: { activeDeadlineSeconds: 86_400 },
        status: { phase: "Running" },
      },
    ],
    configmap: [live, `${live}-trust`].map((name) => ({ metadata: { name, creationTimestamp: old } })),
    secret: [`${live}-held`, `${live}-harness-env`, "jr2-provider-preflight-0b0b0b0b-0-harness-env"].map((name) => ({
      metadata: { name, creationTimestamp: old },
    })),
  };
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  for (const name of [
    `configmap/${live}`,
    `configmap/${live}-trust`,
    `secret/${live}-held`,
    `secret/${live}-harness-env`,
  ]) {
    assert.ok(!w.kube.deleted.includes(`myinst/${name}`), `the live check pod's ${name} is kept`);
  }
  assert.ok(
    w.kube.deleted.includes("myinst/secret/jr2-provider-preflight-0b0b0b0b-0-harness-env"),
    "an old object whose pod is gone is deleted",
  );
});

// ADR-0019, ADR-0059: a check pod's Secrets can hold a literal model key, so a converge that a person stops (Ctrl-C) or
// a supervisor stops (SIGTERM) while the pod lives deletes its objects before the process ends, and does not leave
// them to the next `jr2 up`.
test("a stop signal while the check pod lives deletes each of its objects, then ends the process as the signal would", async (t) => {
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const) {
    const w = mkWorld(await mkInstance(CHECK_MCP_CONFIG, "myinst", checkAdvisor(["post"])));
    w.kube.checkAnswers["mcp=slack"] = 'listed=["post"]';
    const listeners = process.listenerCount(signal);
    const exits: Array<{ code: number; deleted: string[] }> = [];
    const exit = t.mock.method(process, "exit", ((c: number) => {
      exits.push({ code: c, deleted: [...w.kube.deleted] });
    }) as never);
    let object = "";
    w.kube.onCheckWait = async () => {
      object = /"kind":"Pod","metadata":\{"name":"([^"]+)"/.exec(w.kube.applied.at(-1)!)?.[1] ?? "";
      assert.equal(process.listenerCount(signal), listeners + 1, "a handler waits while the pod lives");
      process.emit(signal);
      await new Promise((resolve) => setTimeout(resolve, 50));
    };
    try {
      await up(["--yes"], w.io);
    } finally {
      exit.mock.restore();
    }
    assert.ok(object.startsWith("jr2-provider-preflight-"), object);
    assert.equal(exits.length, 1, `${signal}: one exit`);
    assert.equal(exits[0]!.code, code, `${signal}: the exit code is 128 + the signal's number`);
    for (const suffix of ["", "-trust", "-held", "-harness-env"]) {
      const kind = suffix === "-trust" ? "configmap" : suffix === "" ? "pod" : "secret";
      assert.ok(
        exits[0]!.deleted.includes(`myinst/${kind}/${object}${suffix}`),
        `${signal}: ${kind} ${object}${suffix}`,
      );
    }
    assert.equal(process.listenerCount(signal), listeners, `${signal}: no handler stays`);
  }
});

const CHECK_MCP_CONFIG =
  `export default { name: "myinst", secrets: [{ name: "SLACK_TOKEN", value: "xoxb-the-real-token" }], ` +
  `mcp: { slack: { url: "https://mcp.slack.example/mcp", secret: "SLACK_TOKEN", timeout: "90s" } } };\n`;
const checkAdvisor = (tools: string[] | "*"): Record<string, FixtureAgent> => ({
  advisor: { model: "vllm/qwen-x", workspace: "none", mcp: [{ server: "slack", tools }] },
});

test("the check pod is made as a Custodian is made: a proxy sidecar holds the value, the check container holds Stand-ins only, and the pod meets restricted (ADR-0019)", async () => {
  const w = mkWorld(await mkInstance(CHECK_MCP_CONFIG, "myinst", checkAdvisor(["post"])));
  w.kube.checkAnswers["mcp=slack"] = 'listed=["post","read"]';
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  assert.match(w.err.join("\n"), /mcp: "slack" lists 2 tool\(s\); every allowlisted name is there/);
  assert.equal(w.kube.checkPodsSeen.length, 1, "one check pod ran");
  const seen = w.kube.checkPodsSeen[0]!;
  const pod = seen.pod;
  const list = (
    JSON.parse(seen.appliedBefore.find((m) => m.includes(`"name":"${pod.metadata.name}"`))!) as {
      items: Array<Record<string, any>>;
    }
  ).items;

  // The check container: the stock Harness image's program, the models then the servers, under tini.
  const [check] = pod.spec.containers as Array<Record<string, any>>;
  assert.equal(check!.name, "check");
  assert.deepEqual(check!.command, [
    "/usr/local/bin/tini",
    "--",
    "/usr/local/bin/node",
    "/opt/jr2-harness/src/server/provider-preflight.ts",
    "vllm/qwen-x",
    PREFLIGHT_MCP_ARG,
    "slack",
  ]);
  // The env of a Harness in a Custodian, and the Stand-in by its name: never a value, never a Secret.
  const env = check!.env as Array<{ name: string; value?: string; valueFrom?: unknown }>;
  assert.deepEqual(
    env.find((e) => e.name === "SLACK_TOKEN"),
    { name: "SLACK_TOKEN", value: "jr2-held-SLACK_TOKEN" },
  );
  assert.deepEqual(
    env.find((e) => e.name === "JR2_HELD_SECRETS"),
    { name: "JR2_HELD_SECRETS", value: "SLACK_TOKEN" },
  );
  assert.deepEqual(
    env.find((e) => e.name === "JR2_PROXY_LOOPBACK"),
    { name: "JR2_PROXY_LOOPBACK", value: "http://127.0.0.1:9080" },
  );
  assert.ok(!JSON.stringify(check).includes("xoxb-the-real-token"), "no value in the check container");
  assert.ok(!JSON.stringify(check).includes("held-secrets"), "the check container mounts no Secret of values");

  // `proxy`: a native sidecar with its startup probe, the role `instance`, the target of the server with its secret.
  const [proxy] = pod.spec.initContainers as Array<Record<string, any>>;
  assert.equal(proxy!.name, "proxy");
  assert.equal(proxy!.restartPolicy, "Always");
  assert.deepEqual(proxy!.startupProbe.exec.command, ["/jr2-proxy", "healthcheck"]);
  const cm = list.find((i) => i.kind === "ConfigMap" && i.metadata.name === pod.metadata.name)!;
  const proxyFile = JSON.parse(cm.data["proxy.json"]) as Record<string, any>;
  assert.equal(proxyFile.role, "instance");
  assert.deepEqual(proxyFile.egress, []);
  assert.deepEqual(
    proxyFile.targets.find((t: { id: string }) => t.id === "mcp-slack"),
    { id: "mcp-slack", url: "https://mcp.slack.example/mcp", secrets: ["SLACK_TOKEN"] },
  );
  assert.deepEqual(JSON.parse(cm.data["harness.json"]).mcp, {
    slack: { url: "https://mcp.slack.example/mcp", secret: "SLACK_TOKEN", timeoutMs: 90_000 },
  });
  // The literal value is in the check pod's own Secret, which only `proxy` mounts, one file by the secret's name.
  const heldSecret = list.find((i) => i.kind === "Secret")!;
  assert.equal(heldSecret.metadata.name, `${pod.metadata.name}-held`);
  assert.equal(Buffer.from(heldSecret.data.SLACK_TOKEN, "base64").toString(), "xoxb-the-real-token");
  assert.deepEqual(proxyFile.secrets[0], {
    name: "SLACK_TOKEN",
    file: "/var/run/jr2/secrets/SLACK_TOKEN",
    hosts: ["mcp.slack.example"],
    headers: ["authorization"],
  });
  const heldVolume = (pod.spec.volumes as Array<Record<string, any>>).find((v) => v.name === "held-secrets")!;
  assert.deepEqual(heldVolume.projected.sources, [
    { secret: { name: heldSecret.metadata.name, items: [{ key: "SLACK_TOKEN", path: "SLACK_TOKEN" }] } },
  ]);
  for (const item of list.filter((i) => i.kind !== "Secret")) {
    assert.ok(!JSON.stringify(item).includes("xoxb-the-real-token"), `no value in the ${item.kind}`);
  }

  // Its labels are its own, it admits nothing in, it lands where an ordinary pod lands, and it meets restricted.
  assert.equal(pod.metadata.labels["jr2.dev/role"], undefined, "no policy of a pair or a Custodian selects it");
  const policy = list.find((i) => i.kind === "NetworkPolicy")!;
  assert.deepEqual(policy.spec.policyTypes, ["Ingress"]);
  assert.deepEqual(policy.spec.ingress, []);
  for (const [k, v] of Object.entries(policy.spec.podSelector.matchLabels as Record<string, string>)) {
    assert.equal(pod.metadata.labels[k], v, "its policy selects the check pod");
  }
  assert.equal(pod.spec.nodeSelector, undefined);
  assert.equal(pod.spec.tolerations, undefined);
  assert.equal(pod.spec.priorityClassName, "jr2-control");
  assert.deepEqual(restrictedViolations(pod as PodLike), []);

  // Before the operator and the instance List, and every object of it is deleted after the check.
  assert.ok(!seen.appliedBefore.some(isInstanceList), "the check runs before the instance List");
  for (const item of list) {
    assert.ok(
      w.kube.deleted.includes(`myinst/${String(item.kind).toLowerCase()}/${item.metadata.name}`),
      `the check pod's ${item.kind} ${item.metadata.name} is deleted`,
    );
  }
});

test("a converge whose Agent allowlists a tool the server does not list is refused before anything the Instance reads is written, and a refusal of the server fails it (ADR-0079)", async () => {
  const missing = mkWorld(await mkInstance(CHECK_MCP_CONFIG, "myinst", checkAdvisor(["post", "delete"])));
  missing.kube.checkAnswers["mcp=slack"] = 'listed=["post","read"]';
  await assert.rejects(
    up(["--yes"], missing.io),
    /mcp: workflow "work": Agent "advisor" allowlists the tool "delete", which "slack" does not list — it lists: post, read/,
  );
  assert.equal(missing.kube.applied.find(isInstanceList), undefined, "nothing the Instance reads is applied");

  const refused = mkWorld(await mkInstance(CHECK_MCP_CONFIG, "myinst", checkAdvisor(["post"])));
  refused.kube.checkAnswers["mcp=slack"] = "refused=403";
  await assert.rejects(
    up(["--yes"], refused.io),
    /mcp: "slack" at https:\/\/mcp\.slack\.example\/mcp refused the request from the check pod \(HTTP 403\) — a wrong or expired value of SLACK_TOKEN/,
  );

  const model = mkWorld(await mkInstance(CHECK_MCP_CONFIG, "myinst", checkAdvisor(["post"])));
  model.kube.checkAnswers["mcp=slack"] = 'listed=["post"]';
  model.kube.checkAnswers["vllm/qwen-x"] = "fault=401 Unauthorized";
  await assert.rejects(up(["--yes"], model.io), /provider preflight failed for model "vllm\/qwen-x"/);

  // Skipped: one warning line names the models and the servers that it did not check, and no check pod runs.
  const skipped = mkWorld(await mkInstance(CHECK_MCP_CONFIG, "myinst", checkAdvisor(["delete"])));
  assert.equal(await up(["--yes", "--skip-provider-preflight"], skipped.io), 0, skipped.err.join("\n"));
  assert.equal(skipped.kube.checkPodsSeen.length, 0);
  assert.match(
    skipped.err.join("\n"),
    /warning: provider: preflight skipped \(--skip-provider-preflight\) — these models were not checked: vllm\/qwen-x; these MCP servers' tool lists were not checked: slack/,
  );
});

// A guest harness (ADR-0086): `jr2 up` names each Agent that has one and states the exception of ADR-0076, the check pod
// resolves each one's models with the Harness's catalog and checks each one, and the `proxy` of each Sandbox's
// Custodian serves `model.jr2.internal`.

/** A `workspace()` whose `coder` has the guest harness `guestHarness` (a TS expression), on `model`. */
async function withGuestWorkspace(
  root: string,
  guestHarness = '"claude-code"',
  model = "anthropic/claude-sonnet-5-5",
): Promise<string> {
  await writeFile(
    join(root, "workflows", "coding.ts"),
    `import { agent, jr2Setup, workspace } from ${JSON.stringify(KIT_SRC)};\n` +
      `const body = jr2Setup({ events: [], actors: { coder: agent({ model: ${JSON.stringify(model)}, ` +
      `instructions: "i", guestHarness: ${guestHarness} }) } })\n` +
      `  .createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
      `export const machine = workspace(body, { repos: { app: "https://e.test/a.git" } });\n`,
  );
  return root;
}

const GUEST_CONFIG = `export default { name: "myinst", secrets: [{ name: "ANTHROPIC_API_KEY", value: "sk-ant-guest-value-0123" }] };\n`;

test("the guest harness check's lines: the CLI reads what the Harness writes (ADR-0019, ADR-0086)", () => {
  assert.equal(PREFLIGHT_GUEST_ARG, harnessLines.PREFLIGHT_GUEST_ARG);
  // A long reason is written in parts, and read back whole.
  const long = `the provider said: ${"é".repeat(200)} and the cause at the end`;
  const output = [
    "noise",
    harnessLines.guestPreflightLine(1, {
      kind: "models",
      models: ["anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"],
    }),
    harnessLines.guestPreflightLine(2, { kind: "fault", reason: "speaks\nopenai-completions" }),
    "jr2.preflight guest=3 result=models models=x",
    harnessLines.guestPreflightLine(4, { kind: "fault", reason: long }),
    // A place that is not a place is no verdict.
    'jr2.preflight guest="{}" result=models models=0',
  ].join("\n");
  assert.deepEqual(
    [...guestCheckVerdicts(output)],
    [
      [1, { kind: "models", models: ["anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"] }],
      [2, { kind: "fault", reason: "speaks openai-completions" }],
      [3, { kind: "fault", reason: "the check wrote a list of models that does not read — a jr2 defect" }],
      [4, { kind: "fault", reason: long }],
    ],
  );
});

test("checkPodsOf: a model of an extraModels record is checked as the Agent's model is, and each guest harness once (ADR-0086)", () => {
  const record = { name: "claude-code" as const, extraModels: { opus: "anthropic/claude-opus-5-5" } };
  const cheaper = { name: "claude-code" as const, extraModels: "cheaper" as const };
  const [pod] = checkPodsOf(
    {},
    walkOf(["anthropic/claude-sonnet-5-5"], undefined),
    [],
    [
      { agent: '"coder"', model: "anthropic/claude-sonnet-5-5", guestHarness: record },
      { agent: '"fixer"', model: "anthropic/claude-sonnet-5-5", guestHarness: cheaper },
      { agent: '"tester"', model: "anthropic/claude-sonnet-5-5", guestHarness: cheaper },
    ],
  );
  assert.deepEqual(pod!.providers[0]!.models, ["anthropic/claude-sonnet-5-5", "anthropic/claude-opus-5-5"]);
  assert.deepEqual(
    pod!.guests.map((g) => [g.word, g.agents]),
    [
      ['{"model":"anthropic/claude-sonnet-5-5","extraModels":{"opus":"anthropic/claude-opus-5-5"}}', ['"coder"']],
      ['{"model":"anthropic/claude-sonnet-5-5","extraModels":"cheaper"}', ['"fixer"', '"tester"']],
    ],
  );
});

test("jr2 up names each Agent with a guest harness and states the exception, preflights its models, and has each Sandbox's proxy serve the model host (ADR-0086, ADR-0076)", async () => {
  const root = await withGuestWorkspace(await mkInstance(GUEST_CONFIG));
  const w = mkWorld(root);
  const word = JSON.stringify({ model: "anthropic/claude-sonnet-5-5", extraModels: "cheaper" });
  w.kube.checkAnswers[`guest=${word}`] =
    `models=${JSON.stringify(["anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"])}`;
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  const said = w.err.join("");
  // The notice: one line for each Agent, then the statement, once.
  assert.match(
    said,
    /^guest harness: workflow "coding": Agent "coder" runs its Turns in claude-code, in its Sandbox, on anthropic\/claude-sonnet-5-5 \(ADR-0086\)$/m,
  );
  assert.equal(said.match(/^warning: guest harness: while a Turn of an Agent above is open/gm)?.length, 1);
  assert.match(
    said,
    /can spend the model key through the Turn's token\. Give no guest harness to an Agent whose pick must be its own, a reviewer above all \(ADR-0076\)/,
  );
  // The check pod resolves the guest harness, then checks the model that "cheaper" gave.
  const argv = w.kube.checkPodsSeen[0]!.pod.spec.containers[0].command as string[];
  assert.deepEqual(argv.slice(argv.indexOf(PREFLIGHT_GUEST_ARG)), [PREFLIGHT_GUEST_ARG, word]);
  assert.match(
    said,
    /provider: the guest harness of "coder" of workflow "coding", on anthropic\/claude-sonnet-5-5 with extraModels "cheaper": the check pod resolves its models/,
  );
  assert.match(
    said,
    /provider: the guest harness of "coder" of workflow "coding" uses anthropic\/claude-sonnet-5-5, anthropic\/claude-haiku-5-5/,
  );
  // W1: the converged facts of each Workspace name the model host.
  const [, cm] = [...w.kube.objects].find(([k]) => k.startsWith("myinst/configmap/jr2-converged-"))!;
  const facts = JSON.parse((cm as unknown as { data: Record<string, string> }).data["converged.json"]!) as {
    workspaces: Record<string, { proxy: { guestModel?: boolean } }>;
  };
  assert.ok(Object.keys(facts.workspaces).length > 0);
  for (const ws of Object.values(facts.workspaces)) assert.equal(ws.proxy.guestModel, true);
});

test("jr2 up reads the verdict of a guest harness whose argv word is longer than the bound of one value of the log form (ADR-0086, ADR-0087)", async () => {
  const fw = (id: string) => `fireworks/accounts/fireworks/${id}`;
  const record =
    `{ name: "claude-code", extraModels: { haiku: ${JSON.stringify(fw("models/deepseek-v4p1-flash-1017"))}, ` +
    `sonnet: ${JSON.stringify(fw("routers/deepseek-v4p1-flash-1017-spot"))}, ` +
    `opus: ${JSON.stringify(fw("models/nemotron-lightning-3p5-30b-a3b"))}, ` +
    `fable: ${JSON.stringify(fw("models/nemotron-3-ultra-nvfp4"))} } }`;
  const config = `export default { name: "myinst", secrets: [{ name: "FIREWORKS_API_KEY", value: "fw-guest-value-0123" }] };\n`;
  const root = await withGuestWorkspace(await mkInstance(config), record, fw("routers/deepseek-flash-latest"));
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  const argv = w.kube.checkPodsSeen[0]!.pod.spec.containers[0].command as string[];
  const word = argv[argv.indexOf(PREFLIGHT_GUEST_ARG) + 1]!;
  assert.ok(Buffer.byteLength(word) > 300, `the word has ${Buffer.byteLength(word)} bytes`);
  assert.match(
    w.err.join(""),
    /provider: the guest harness of "coder" of workflow "coding" uses fireworks\/accounts\/fireworks\/routers\/deepseek-flash-latest \(ADR-0086\)/,
  );
});

test("jr2 up shows the whole reason of a model fault that is longer than the bound of one value of the log form (ADR-0019, ADR-0087)", async () => {
  const root = await withGuestWorkspace(await mkInstance(GUEST_CONFIG));
  const w = mkWorld(root);
  const reason = `HTTP 400 ${"x".repeat(400)} the cause at the end`;
  w.kube.checkAnswers["anthropic/claude-sonnet-5-5"] = `fault=${reason}`;
  await assert.rejects(
    () => up(["--yes"], w.io),
    (err: Error) => err.message.includes(reason),
  );
});

test("jr2 up with no guest harness: no notice, no guest argv, and no Workspace's proxy serves the model host (ADR-0086)", async () => {
  const root = await withWorkspace(await mkInstance(GUEST_CONFIG));
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  assert.doesNotMatch(w.err.join(""), /guest harness/);
  const [, cm] = [...w.kube.objects].find(([k]) => k.startsWith("myinst/configmap/jr2-converged-"))!;
  assert.doesNotMatch((cm as unknown as { data: Record<string, string> }).data["converged.json"]!, /guestModel/);
});

test("jr2 up fails the converge when the check pod refuses a guest harness, with the Harness's text, and when the model that it gave fails (ADR-0086, ADR-0019)", async () => {
  const root = await withGuestWorkspace(await mkInstance(GUEST_CONFIG));
  const word = JSON.stringify({ model: "anthropic/claude-sonnet-5-5", extraModels: "cheaper" });
  const refused = mkWorld(root);
  refused.kube.checkAnswers[`guest=${word}`] = "fault=the model speaks openai-completions (ADR-0086)";
  await assert.rejects(
    () => up(["--yes"], refused.io),
    /provider preflight refused the guest harness of "coder" of workflow "coding": the model speaks openai-completions \(ADR-0086\) — give the Agent a model that its guest harness can use, or no guest harness/,
  );
  const failed = mkWorld(root);
  failed.kube.checkAnswers[`guest=${word}`] =
    `models=${JSON.stringify(["anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"])}`;
  failed.kube.checkAnswers["anthropic/claude-haiku-5-5"] = "fault=HTTP 404 model not found";
  await assert.rejects(() => up(["--yes"], failed.io), /anthropic\/claude-haiku-5-5[\s\S]*HTTP 404 model not found/);
});

test("--skip-provider-preflight says that the models of each guest harness were not resolved or checked (ADR-0086)", async () => {
  const root = await withGuestWorkspace(await mkInstance(GUEST_CONFIG));
  const w = mkWorld(root);
  assert.equal(await up(["--yes", "--skip-provider-preflight"], w.io), 0, w.err.join("\n"));
  assert.match(
    w.err.join(""),
    /the models of the guest harness of "coder" of workflow "coding" were not resolved or checked, and the Harness refuses a Turn whose models a guest harness cannot use, at its admission/,
  );
});

// The rates of a model of `harness.provider` (ADR-0087) reach the Harness in `JR2_HARNESS_JSON`, with
// the model's token limits: the Harness gives them to its engine as the model's cost.
test("the rates of a `harness.provider` model ride in the Harness's config, with the name of its secret", () => {
  const rates = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
  const json = JSON.parse(
    harnessConfigJson({
      provider: {
        id: "vllm",
        api: "openai-completions",
        baseUrl: "https://llm.example",
        secret: "VLLM_API_KEY",
        models: { "model-x": { contextWindow: 32768, rates }, "model-y": { maxTokens: 512 } },
      },
    }),
  ) as { provider: { models: Record<string, { rates?: unknown }>; secret?: unknown } };
  assert.deepEqual(json.provider.models["model-x"], { contextWindow: 32768, rates });
  assert.deepEqual(json.provider.models["model-y"], { maxTokens: 512 }, "a model with no rates has none");
  assert.equal(json.provider.secret, "VLLM_API_KEY", "a name, never a value");
});

// --- the ServiceMonitors (ADR-0087): written on request, after the Instance's List; the CRD read before any apply --

/** A world whose cluster has the Prometheus Operator's ServiceMonitor CRD. */
function withMonitorCrd(w: World): World {
  w.kube.set("", "customresourcedefinition", "servicemonitors.monitoring.coreos.com", {});
  return w;
}

/** The ServiceMonitors that this converge applied, by `<namespace>/<name>`, with the index of their apply. */
function monitorsOf(w: World): Map<string, { at: number; item: Record<string, any> }> {
  return new Map(
    appliedItems(w)
      .filter(({ item }) => item.kind === "ServiceMonitor")
      .map((a) => [`${a.item.metadata.namespace}/${a.item.metadata.name}`, a]),
  );
}

test("metrics.serviceMonitor: jr2 up writes the Orchestrator's ServiceMonitor and the operator's, with the user's labels, as their own List after the Instance's (ADR-0087)", async () => {
  const config = `export default { name: "myinst", metrics: { serviceMonitor: { labels: { release: "prometheus" } } } };\n`;
  const w = withMonitorCrd(mkWorld(await mkInstance(config)));
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  const monitors = monitorsOf(w);
  assert.deepEqual([...monitors.keys()], ["myinst/jr2-orchestrator", "jr2-system/jr2-operator"]);
  assert.deepEqual(monitors.get("myinst/jr2-orchestrator")!.item, {
    apiVersion: "monitoring.coreos.com/v1",
    kind: "ServiceMonitor",
    metadata: {
      name: "jr2-orchestrator",
      namespace: "myinst",
      labels: { release: "prometheus", "jr2.dev/instance": "myinst", "app.kubernetes.io/managed-by": "jr2" },
    },
    spec: {
      selector: { matchLabels: { app: "jr2-orchestrator", "jr2.dev/instance": "myinst" } },
      endpoints: [{ port: "metrics", path: "/metrics", scheme: "http" }],
    },
  });
  // The stock endpoint of the operator's metrics, and no Instance label: the operator is one for each cluster.
  assert.deepEqual(monitors.get("jr2-system/jr2-operator")!.item, {
    apiVersion: "monitoring.coreos.com/v1",
    kind: "ServiceMonitor",
    metadata: {
      name: "jr2-operator",
      namespace: "jr2-system",
      labels: { release: "prometheus", "app.kubernetes.io/managed-by": "jr2" },
    },
    spec: {
      selector: { matchLabels: { "control-plane": "controller-manager", "app.kubernetes.io/name": "operator" } },
      endpoints: [
        {
          port: "https",
          path: "/metrics",
          scheme: "https",
          bearerTokenFile: "/var/run/secrets/kubernetes.io/serviceaccount/token",
          tlsConfig: { insecureSkipVerify: true },
        },
      ],
    },
  });
  // The selector finds the Orchestrator's Service, and the endpoint names its port.
  const service = appliedObjects(w).get("Service/jr2-orchestrator")!;
  for (const [k, v] of Object.entries(monitors.get("myinst/jr2-orchestrator")!.item.spec.selector.matchLabels)) {
    assert.equal(service.metadata.labels[k], v, k);
  }
  assert.ok(service.spec.ports.some((p: { name: string }) => p.name === "metrics"));
  // One List, applied after the Instance's List, never inside it: a cluster with no CRD must accept that one.
  const { at } = monitors.get("myinst/jr2-orchestrator")!;
  assert.equal(monitors.get("jr2-system/jr2-operator")!.at, at, "one apply");
  assert.ok(at > w.kube.applied.findIndex(isInstanceList), "after the Instance's List");
  assert.ok(!w.kube.applied.find(isInstanceList)!.includes("ServiceMonitor"));
  assert.match(w.err.join(""), /metrics: applying the ServiceMonitor jr2-orchestrator and jr2-system\/jr2-operator/);
  assert.ok(!w.kube.deleted.some((d) => d.includes("servicemonitor")), "nothing of the ServiceMonitors is deleted");

  // `true` is the same with no label of the user's.
  const plain = withMonitorCrd(
    mkWorld(await mkInstance(`export default { name: "myinst", metrics: { serviceMonitor: true } };\n`)),
  );
  assert.equal(await up(["--yes"], plain.io), 0, plain.err.join(""));
  assert.deepEqual(monitorsOf(plain).get("jr2-system/jr2-operator")!.item.metadata.labels, {
    "app.kubernetes.io/managed-by": "jr2",
  });
});

test("metrics.serviceMonitor: the ServiceMonitors are applied after the publish, so a refusal of their apply leaves the Instance and its Assembly in place (ADR-0087, ADR-0019)", async () => {
  const config = `export default { name: "myinst", metrics: { serviceMonitor: true } };\n`;
  const w = withMonitorCrd(mkWorld(await mkInstance(config)));
  const apply = w.kube.apply.bind(w.kube);
  let putsAtApply: number | undefined;
  w.kube.apply = (async (opts: Parameters<typeof apply>[0]) => {
    if (opts.manifest.includes('"kind":"ServiceMonitor"')) {
      putsAtApply = w.orchestrator.puts.length;
      throw new Error("servicemonitors.monitoring.coreos.com is forbidden");
    }
    return apply(opts);
  }) as typeof w.kube.apply;
  await assert.rejects(up(["--yes"], w.io), /servicemonitors\.monitoring\.coreos\.com is forbidden/);
  assert.equal(putsAtApply, 1, "the Assembly was published before the ServiceMonitors' apply");
  assert.ok(w.kube.applied.some(isInstanceList), "the Instance's List was applied");
});

test("metrics.serviceMonitor with operator.manage: false: only the Orchestrator's ServiceMonitor, and one line that the operator's is the cluster admin's (ADR-0087)", async () => {
  const config = `export default { name: "myinst", operator: { manage: false }, metrics: { serviceMonitor: true } };\n`;
  const w = withMonitorCrd(mkWorld(await mkInstance(config)));
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  assert.deepEqual([...monitorsOf(w).keys()], ["myinst/jr2-orchestrator"]);
  const said = w.err.join("");
  assert.match(said, /metrics: applying the ServiceMonitor jr2-orchestrator\n/);
  assert.equal(
    said.match(/the operator's ServiceMonitor is the cluster admin's \(operator\.manage: false\)/g)?.length,
    1,
  );
  assert.ok(!w.kube.applied.some((m) => m.includes('"namespace":"jr2-system"')), "nothing is written in jr2-system");
});

test("metrics.serviceMonitor on a cluster with no ServiceMonitor CRD: jr2 up refuses in one line and applies nothing (ADR-0087)", async () => {
  const w = mkWorld(await mkInstance(`export default { name: "myinst", metrics: { serviceMonitor: true } };\n`));
  assert.equal(await up(["--yes"], w.io), 1);
  const refusals = w.err
    .join("")
    .split("\n")
    .filter((l) => l.startsWith("refusing:"));
  assert.deepEqual(refusals, [
    "refusing: metrics.serviceMonitor is set, and kind-test has no CRD servicemonitors.monitoring.coreos.com. " +
      "The Prometheus Operator brings it, and jr2 cluster init does not install it. If you meant another cluster, name " +
      "it with --context. If not, install the Prometheus Operator (or its CRDs) first, or remove " +
      "metrics.serviceMonitor from jr2.config.ts " +
      "(ADR-0087). Nothing was applied.",
  ]);
  assert.deepEqual(w.kube.applied, [], "nothing is applied");
  assert.deepEqual(w.kube.created, [], "nothing is created");
});

test("metrics.serviceMonitor: a CRD read that fails is an error that names the right it needs, not an absent CRD, and applies nothing (ADR-0087)", async () => {
  const w = withMonitorCrd(
    mkWorld(await mkInstance(`export default { name: "myinst", metrics: { serviceMonitor: true } };\n`)),
  );
  w.kube.listFails.add("customresourcedefinition");
  assert.equal(await up(["--yes"], w.io), 1);
  const said = w.err.join("");
  assert.match(
    said,
    /refusing: cannot read the CRD servicemonitors\.monitoring\.coreos\.com \(customresourcedefinitions\.apiextensions\.k8s\.io is forbidden: cannot list resource\)\. metrics\.serviceMonitor needs `list` on customresourcedefinitions, a cluster-scoped right, for the person who runs jr2 up \(ADR-0087\)\. Nothing was applied\./,
  );
  assert.doesNotMatch(said, /has no CRD/);
  assert.deepEqual(w.kube.applied, []);
});

test("with no metrics.serviceMonitor, jr2 up deletes the Orchestrator's ServiceMonitor that it finds, never the operator's, and reads no CRD (ADR-0087)", async () => {
  // One that an earlier converge wrote, and the operator's, which another Instance can have asked for.
  const w = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  w.kube.set("myinst", "servicemonitors.monitoring.coreos.com", "jr2-orchestrator", {});
  w.kube.set("jr2-system", "servicemonitors.monitoring.coreos.com", "jr2-operator", {});
  const reads: string[] = [];
  const list = w.kube.listJson.bind(w.kube);
  w.kube.listJson = (async (opts: Parameters<typeof list>[0]) => {
    reads.push(`${opts.kind} ${opts.fieldSelector ?? ""}`);
    return list(opts);
  }) as typeof w.kube.listJson;
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  const monitorDeletes = w.kube.deleted.filter((d) => d.includes("servicemonitors"));
  assert.deepEqual(monitorDeletes, ["myinst/servicemonitors.monitoring.coreos.com/jr2-orchestrator"]);
  assert.match(
    w.err.join(""),
    /metrics: deleted the ServiceMonitor jr2-orchestrator — metrics\.serviceMonitor is not set/,
  );
  assert.ok(!reads.some((r) => r.includes("servicemonitors")), "no CRD read");
  assert.equal(monitorsOf(w).size, 0, "no ServiceMonitor is applied");

  // None to find: nothing is deleted, and no line.
  const none = mkWorld(await mkInstance(`export default { name: "myinst", metrics: { serviceMonitor: false } };\n`));
  assert.equal(await up(["--yes"], none.io), 0, none.err.join(""));
  assert.ok(!none.kube.deleted.some((d) => d.includes("servicemonitors")));
  assert.doesNotMatch(none.err.join(""), /ServiceMonitor/);
});

/** The nodes that the applied pod of the Instance Custodian must stay off, by the form that the API takes: one term, and one
 * name in each expression. */
function offNodes(w: World): string[] {
  const { nodeAffinity } = instanceCustodianOf(w)!.pod.affinity;
  const terms = nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms;
  assert.equal(terms.length, 1, "the terms are alternatives, so there is one");
  assert.deepEqual(Object.keys(terms[0]), ["matchFields"]);
  return (terms[0].matchFields as Array<Record<string, any>>).map((f) => {
    assert.deepEqual([f.key, f.operator, f.values.length], ["metadata.name", "NotIn", 1]);
    return f.values[0];
  });
}

test("an Instance with Workspaces and an Instance Custodian tries the Fence with no RuntimeClass on each ordinary node that no Trial of the converge covered, and keeps the Custodian off the ones that fail (ADR-0084)", async () => {
  const root = await withWorkspace(
    await mkInstance(`export default { name: "myinst", sandbox: { nodeSelector: { pool: "agents" } } };\n`, "myinst", {
      coder: { model: "openai/gpt-x", workspace: "none" },
    }),
  );
  const world = (): World => {
    const w = mkWorld(root);
    const tainted = { ...pooled("tainted", "other"), spec: { taints: [{ key: "gpu", effect: "NoSchedule" }] } };
    const cordoned = { ...pooled("cordoned", "other"), spec: { unschedulable: true } };
    w.kube.nodes = [pooled("a", "agents"), pooled("b", "other"), pooled("c", "other"), tainted, cordoned];
    return w;
  };
  /** The Trials with no RuntimeClass: those of the Custodian. */
  const ordinary = (w: World) =>
    w.kube.fenceChecks.filter((p) => p.spec.runtimeClassName === undefined).map((p) => p.spec.nodeName as string);

  const holds = world();
  assert.equal(await up(["--yes"], holds.io), 0, holds.err.join("\n"));
  assert.deepEqual(
    ordinary(holds).sort(),
    ["b", "c"],
    "a has a Trial of a Sandbox, and the others run no ordinary pod",
  );
  assert.ok(holds.kube.fenceChecks.every((p) => p.spec.runtimeClassName || p.metadata.namespace === "myinst"));
  assert.equal(instanceCustodianOf(holds)!.pod.affinity, undefined);
  assert.ok(
    holds.kube.patched.every((p) => p.name === "a"),
    "the Trials of the Custodian give no Proof",
  );

  const two = world();
  two.kube.fenceUnreadThere = new Set(["b", "c"]);
  assert.equal(await up(["--yes"], two.io), 0, two.err.join("\n"));
  assert.match(two.err.join("\n"), /^fence: holds for the Instance Custodian on a$/m);
  assert.match(two.err.join("\n"), /^warning: fence: jr2 keeps the Instance Custodian off b, c, /m);
  assert.deepEqual(offNodes(two), ["b", "c"]);

  // The one node that holds has a taint that only the Sandboxes tolerate, so it does not serve the Custodian.
  const none = mkWorld(
    await withWorkspace(
      await mkInstance(
        `export default { name: "myinst", sandbox: { nodeSelector: { pool: "agents" }, tolerations: [{ operator: "Exists" }] } };\n`,
        "myinst",
        { coder: { model: "openai/gpt-x", workspace: "none" } },
      ),
    ),
  );
  none.kube.nodes = [
    { ...pooled("a", "agents"), spec: { taints: [{ key: "x", effect: "NoSchedule" }] } },
    pooled("b", "other"),
  ];
  none.kube.fenceUnreadThere.add("b");
  assert.equal(await up(["--yes"], none.io), 1);
  assert.match(none.err.join("\n"), /refusing: the Fence holds on no node, and the Instance Custodian needs it/);
  assert.equal(instanceCustodianOf(none), undefined);
  assert.ok(
    none.kube.fenceChecks.some((p) => p.spec.nodeName === "a" && p.metadata.namespace === "myinst"),
    "the Trials of the Sandboxes ran on a, and passed",
  );
});

test("operator.manage: false: a Proof of the Fence is no Trial of this converge, so the Custodian's runs on each ordinary node but the one that the Trial in the namespace covered (ADR-0084)", async () => {
  const root = await withWorkspace(
    await mkInstance(`export default { name: "myinst", operator: { manage: false } };\n`, "myinst", {
      coder: { model: "openai/gpt-x", workspace: "none" },
    }),
  );
  const w = mkWorld(root);
  w.kube.nodes = ["a", "b"].map((n) => pooled(n, "x"));
  adminCapabilityKey(w);
  recordedNodes(w);
  await proveNode(w, "a");
  await proveNode(w, "b");
  w.kube.fenceUnreadThere.add("b");
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  assert.deepEqual(trialPodsIn(w, "jr2-system"), []);
  assert.deepEqual(
    [...new Set(w.kube.fenceChecks.map((p) => `${p.spec.nodeName} ${p.spec.runtimeClassName ?? "none"}`))],
    ["a kata-jr2", "b none"],
  );
  assert.deepEqual(offNodes(w), ["b"], "also where the node has the Proof of an earlier command");
  assert.deepEqual(w.kube.patched, []);
});

test("an Instance with an Instance Custodian and no Workspace has the Trial of the Fence with no RuntimeClass: a node where it fails is named, and the converge refuses when it holds on none (ADR-0084)", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`, "myinst", {
    coder: { model: "openai/gpt-x", workspace: "none" },
  });
  const world = (): World => {
    const w = mkWorld(root);
    w.kube.nodes = ["a", "b"].map((n) => pooled(n, "x"));
    return w;
  };
  const holds = world();
  assert.equal(await up(["--yes"], holds.io), 0, holds.err.join(""));
  assert.match(holds.err.join("\n"), /^fence: holds for the Instance Custodian on a, b$/m);
  assert.equal(instanceCustodianOf(holds)!.pod.affinity, undefined, "the pod can land on each node");
  assert.deepEqual(holds.kube.fenceChecks.map((p) => p.spec.nodeName).sort(), ["a", "b"]);
  for (const p of holds.kube.fenceChecks) {
    assert.equal(p.metadata.namespace, "myinst");
    assert.equal(p.spec.runtimeClassName, undefined);
  }
  assert.deepEqual(holds.kube.patched, [], "it gives no Proof");

  const one = world();
  one.kube.fenceAnswers = (t) => t.host === "10.96.0.1" && one.kube.fenceChecks.at(-1)!.spec.nodeName === "b";
  assert.equal(await up(["--yes"], one.io), 0, one.err.join(""));
  assert.match(one.err.join("\n"), /warning: fence: jr2 keeps the Instance Custodian off b, where[\s\S]*^ {2}b: /m);
  assert.deepEqual(offNodes(one), ["b"]);

  // A Trial with no result shows no Fence, so the pod stays off that node too.
  const unread = world();
  unread.kube.fenceUnreadThere.add("a");
  assert.equal(await up(["--yes"], unread.io), 0, unread.err.join(""));
  assert.match(unread.err.join("\n"), /keeps the Instance Custodian off a, where no Trial showed that the Fence holds/);
  assert.deepEqual(offNodes(unread), ["a"]);

  // The next converge, with the node cordoned for its repair: the template stays, so the pod does not restart (ADR-0060).
  const template = instanceCustodianOf(unread)!.template;
  const cordoned = { ...pooled("a", "x"), spec: { unschedulable: true } };
  const next = world();
  next.kube.set("myinst", "statefulset", "jr2-instance-custodian", { spec: { template } } as object);
  next.kube.nodes = [cordoned, pooled("b", "x")];
  assert.equal(await up(["--yes"], next.io), 0, next.err.join(""));
  assert.deepEqual(offNodes(next), ["a"]);
  assert.match(next.err.join("\n"), /^fence: the Instance Custodian also stays off a, as an earlier converge stated/m);

  // A new node fails, so the list changes: the cordoned node had no Trial, and stays in it. One that is no node now goes.
  const more = world();
  const terms = template.spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms;
  terms[0].matchFields.push({ key: "metadata.name", operator: "NotIn", values: ["gone"] });
  more.kube.set("myinst", "statefulset", "jr2-instance-custodian", { spec: { template } } as object);
  more.kube.nodes = [cordoned, pooled("b", "x"), pooled("c", "x")];
  more.kube.fenceUnreadThere.add("c");
  assert.equal(await up(["--yes"], more.io), 0, more.err.join(""));
  assert.deepEqual(offNodes(more), ["a", "c"]);

  const none = world();
  none.kube.fenceHoldsThere = false;
  assert.equal(await up(["--yes"], none.io), 1);
  assert.match(none.err.join("\n"), /refusing: the Fence holds on no node, and the Instance Custodian needs it/);
  assert.ok(!none.kube.applied.some(isInstanceList));
});
