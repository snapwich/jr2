// `jr2 up` (ADR-0019): the one converging command. These tests drive the LAYER DECISIONS — ownership
// guardrails, operator never-downgrade, image staleness/delivery, Secret idempotence, preflights —
// through injected kube/build/confirm fakes; the real subprocess ports stay thin and are exercised
// by the @kind tier. Manifest shapes are asserted incidentally via what the fake kube captures.

import { test } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import {
  CUSTODIAN_PROGRAM,
  imageContextDigest,
  custodianRef,
  effectorKey,
  gitPushSecretName,
  gitPushTokenSecretName,
  gitTokenSecretName,
  KIT_VERSION,
  harnessTokenDigest,
  leafStem,
  controlStandIn,
  controlToken,
  custodianDialToken,
  heldStandIn,
  workspaceHeldPod,
  type HeldManifest,
  type JR2Config,
  type PlacementWalk,
} from "@jr2/orchestrator/internal";
import { linkKit } from "./_kit.ts";
import { MAP_PROPAGATION, mountedDigests } from "../src/mount-wait.ts";
import {
  checkPodsOf,
  trustDigest,
  podFault,
  CHECK_MCP_SECONDS,
  CHECK_MODEL_SECONDS,
  checkVerdicts,
  mcpCheckVerdicts,
  mcpVerdictLines,
  envFromHeldRefusal,
  tlsCauses,
  up,
} from "../src/commands/up.ts";
import {
  ANNOTATION_HARNESS_CONFIG_DIGEST,
  checkPodObjectNames,
  checkPodObjects,
  instanceObjects,
  stateVolumePlan,
  LABEL_PROVIDER_PREFLIGHT,
  PREFLIGHT_MCP_ARG,
  custodianValueSecrets,
  type HeldObjects,
} from "../src/deploy.ts";
import { readSlotSecret } from "@jr2/orchestrator/internal";
// The Harness's own result-line writer, from beside it, so the CLI's parser is held to its format.
// Loaded at run time: it is another package's source, outside this one's compiled tree.
type PreflightVerdict = { kind: "ok" } | { kind: "fault" | "busy" | "warn"; reason: string };
type McpPreflightVerdict = { kind: "listed"; tools: string[] } | { kind: "refused" | "warn" | "fault"; reason: string };
const harnessLines = (await import(new URL("../../harness/src/preflight-line.ts", import.meta.url).href)) as {
  preflightLine: (specifier: string, verdict: PreflightVerdict) => string;
  mcpPreflightLine: (server: string, verdict: McpPreflightVerdict) => string;
  PREFLIGHT_MODEL_BUDGET_SECONDS: number;
  PREFLIGHT_MCP_BUDGET_SECONDS: number;
  PREFLIGHT_MCP_ARG: string;
};
const { preflightLine, PREFLIGHT_MODEL_BUDGET_SECONDS } = harnessLines;
import type { KubeAdmin, KubeObject, PodEnd } from "../src/kube.ts";
import type { BuildPort, ObservedImage } from "../src/build.ts";
import type { Io } from "../src/output.ts";
import { MULTUS_VERSION } from "../src/fence-install.ts";
import { agentSandboxManifest, agentSandboxQuestion } from "../src/agent-sandbox-install.ts";
import { KATA_ANNOTATION, KATA_NODE_LABEL, KATA_RUNTIME_CLASS, kataManifest } from "../src/kata-install.ts";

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
function asReported<N extends { status?: { nodeInfo?: object } }>(n: N): N {
  const info = (n.status?.nodeInfo ?? {}) as { kernelVersion?: string };
  if (info.kernelVersion !== undefined) return n;
  return { ...n, status: { ...n.status, nodeInfo: { ...info, kernelVersion: "6.6.87" } } };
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
    // The Fence's prerequisites (ADR-0084), as an earlier `jr2 up` installed them: Multus of this
    // CLI's manifest, and the DaemonSet of the fence node. And the API Service, which the probe dials.
    this.set("kube-system", "daemonset", "kube-multus-ds", {
      metadata: {
        name: "kube-multus-ds",
        labels: { app: "multus" },
        annotations: { "jr2.dev/multus": MULTUS_VERSION },
      },
    });
    this.set("jr2-system", "daemonset", "jr2-fence-node", {
      metadata: {
        name: "jr2-fence-node",
        uid: "fence-node-uid",
        labels: { app: "jr2-fence-node", "jr2.dev/version": KIT_VERSION },
        annotations: { "deprecated.daemonset.template.generation": "1" },
      } as KubeObject["metadata"],
    });
    this.set("default", "service", "kubernetes", {
      spec: { clusterIP: "10.96.0.1", ports: [{ name: "https", port: 443 }] },
    } as Partial<KubeObject>);
    // The lifecycle controller (ADR-0001, ADR-0019), as an earlier `jr2 up` installed it: jr2's agent-sandbox of
    // this CLI's manifest, and jr2's policies of it (`sandboxPolicies`).
    this.setAgentSandbox(AGENT_SANDBOX_VERSION);
  }

  /** jr2's agent-sandbox of `version` (its CRD with jr2's annotation, and its controller), or another owner's CRD
   * (`foreign`) with the spec fields that `fields` names. */
  setAgentSandbox(
    version: string | "foreign",
    fields = ["podTemplate", "service", "shutdownPolicy", "shutdownTime"],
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
    return this.objects.get(`${opts.namespace ?? ""}/${opts.kind.toLowerCase()}/${opts.name}`) as T | undefined;
  }
  /** The names of the objects applied server-side (ADR-0059's trust bundles). */
  serverSide: string[] = [];
  /** An apply this answers true for is refused, as a quota or an admission webhook refuses it. */
  refuseApply?: (manifest: string) => boolean | string;
  async apply(opts: { manifest: string; serverSide?: boolean }): Promise<void> {
    const refused = this.refuseApply?.(opts.manifest);
    if (refused) throw new Error(typeof refused === "string" ? refused : 'pods "x" is forbidden: exceeded quota');
    this.applied.push(opts.manifest);
    // The shipped Multus manifest makes Multus's CustomResourceDefinition.
    if (opts.manifest.includes("name: network-attachment-definitions.k8s.cni.cncf.io")) this.attachmentCrd = true;
    // jr2's admission policies of the Fence (ADR-0084).
    if (opts.manifest.includes('"name":"jr2-fence-guard-pods"')) this.guard = true;
    // jr2's admission policies of agent-sandbox (ADR-0021, ADR-0051), and jr2's agent-sandbox.
    if (opts.manifest.includes('"name":"jr2-sandbox-created-once"')) this.sandboxPolicies = true;
    if (opts.manifest.includes('"jr2.dev/agent-sandbox":')) {
      this.agentSandboxApplies.push(opts.serverSide === true ? "server-side" : "client-side");
      this.setAgentSandbox(AGENT_SANDBOX_VERSION);
    }
    // jr2's admission policy of Docker access (ADR-0085).
    if (opts.manifest.includes('"name":"jr2-sandbox-privileged"')) this.dockerGuard = true;
    // The DaemonSet jr2-fence-node: kept, with the uid and the generation of the one there, as the API does.
    if (
      opts.manifest.startsWith("{") &&
      opts.manifest.includes('"kind":"DaemonSet","metadata":{"name":"jr2-fence-node"')
    ) {
      const ds = JSON.parse(opts.manifest) as KubeObject;
      const was = this.objects.get("jr2-system/daemonset/jr2-fence-node");
      this.set("jr2-system", "daemonset", "jr2-fence-node", {
        ...ds,
        metadata: {
          ...ds.metadata,
          uid: (was?.metadata as { uid?: string } | undefined)?.uid ?? "fence-node-uid",
          annotations: { "deprecated.daemonset.template.generation": "1" },
        } as KubeObject["metadata"],
      });
    }
    this.runFenceProbes(opts.manifest);
    this.runKataPods(opts.manifest);
    // The cache agent's DaemonSet of the instance List: kept, so that a later converge reads it (ADR-0085's view).
    if (isInstanceList(opts.manifest)) {
      for (const item of (JSON.parse(opts.manifest) as { items: Array<Record<string, any>> }).items) {
        if (item.kind === "DaemonSet" && item.metadata.name === "jr2-repo-cache") {
          this.set(item.metadata.namespace, "daemonset", item.metadata.name, item as Partial<KubeObject>);
        }
      }
    }
    // A check pod's List is applied server-side too (ADR-0019); this records the named objects.
    const doc = opts.serverSide
      ? (JSON.parse(opts.manifest) as { kind: string; metadata?: { name: string } })
      : undefined;
    if (doc && doc.kind !== "List") this.serverSide.push(doc.metadata!.name);
  }
  async label(opts: Record<string, unknown>): Promise<void> {
    this.labeled.push(opts);
  }
  /** The Fence's probe pods (ADR-0084): each one has ended when it is applied, with the result that
   * `fenceProbeResults` scripts for its node (default: passed). */
  fenceProbeResults: Record<string, { ok: boolean; part?: string; why?: string }> = {};
  /** The probe pods applied, as `<node> fence`. */
  fenceProbes: string[] = [];
  private runFenceProbes(manifest: string): void {
    if (!manifest.includes(`"app":"jr2-fence-probe"`)) return;
    const items = (JSON.parse(manifest) as { items: Array<Record<string, any>> }).items;
    for (const pod of items) {
      const node = pod.spec.nodeName as string;
      const probe = "fence";
      this.fenceProbes.push(`${node} ${probe}`);
      const result = this.fenceProbeResults[node] ?? { ok: true };
      const message = `jr2.fence-probe ${JSON.stringify({ probe, ...result })}`;
      this.set(pod.metadata.namespace, "pod", pod.metadata.name, {
        metadata: { name: pod.metadata.name },
        spec: { nodeName: node },
        status: {
          phase: result.ok ? "Succeeded" : "Failed",
          containerStatuses: [{ state: { terminated: { message, exitCode: result.ok ? 0 : 1 } } }],
        },
      } as Partial<KubeObject>);
    }
  }
  /** The kernel boundary (ADR-0085): each node read and trial pod has ended when it is applied. `kvm` is what the
   * node read finds on each node (default: KVM), and `kataTrial` what the trial pod prints (default: a guest kernel
   * with seccomp mode 2). The cluster has jr2's Kata of this CLI's version, as an earlier `jr2 up` installed it. */
  kvm: Record<string, "yes" | "no"> = {};
  kataTrial: Record<string, string> = {};
  /** The uid that the trial pod's status reports for its container (the kubelet's `user.linux.uid`); undefined for a
   * kubelet or container runtime that reports none. */
  trialUid: number | undefined = 1000;
  kataReads: string[] = [];
  kataTrials: string[] = [];
  /** Each install of Kata, as its node list. */
  kataInstalls: string[] = [];
  runtimeClasses: Array<Record<string, any>> = [
    {
      metadata: { name: KATA_RUNTIME_CLASS, annotations: { [KATA_ANNOTATION]: KATA_VERSION } },
      handler: KATA_RUNTIME_CLASS,
      overhead: { podFixed: { memory: "640Mi", cpu: "250m" } },
    },
  ];
  /** The live Sandbox pods of the namespace, as `jr2 up` reads them for the Isolation case. */
  sandboxPods: Array<{ metadata: { name: string }; spec?: { runtimeClassName?: string } }> = [];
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
    const check = manifest.includes(`"app":"jr2-kata-trial"`);
    if (!read && !check) return;
    for (const pod of (JSON.parse(manifest) as { items: Array<Record<string, any>> }).items) {
      const node = pod.spec.nodeName as string;
      const kvm = this.kvm[node] ?? "yes";
      const message = read
        ? `jr2.node-read ${JSON.stringify({ kvm, ...(kvm === "no" ? { kvmWhy: "the node has no /dev/kvm" } : {}), vsockOk: true })}`
        : (this.kataTrial[node] ??
          'jr2.kata-trial {"kernel":"6.18.56","seccomp":"2","landlock":7,"emptyDirFs":"ext4","emptyDirSource":"/dev/sda"}');
      (read ? this.kataReads : this.kataTrials).push(node);
      this.set(pod.metadata.namespace, "pod", pod.metadata.name, {
        metadata: { name: pod.metadata.name },
        spec: { nodeName: node },
        status: {
          phase: "Succeeded",
          containerStatuses: [
            {
              state: { terminated: { message, exitCode: 0 } },
              ...(check && this.trialUid !== undefined ? { user: { linux: { uid: this.trialUid } } } : {}),
            },
          ],
        },
      } as Partial<KubeObject>);
    }
  }
  /** Whether the cluster has Multus's CustomResourceDefinition (ADR-0084), and whether it carries
   * jr2's annotation (jr2's own Multus made it). */
  attachmentCrd = true;
  attachmentCrdJr2 = true;
  /** Whether the cluster has jr2's admission policies and their bindings (ADR-0084); when it has
   * them, the guard's server-side dry runs are denied by them. */
  guard = true;
  /** Whether the cluster has jr2's admission policies of agent-sandbox and their bindings (ADR-0021, ADR-0051); when
   * it has them, the proof's dry run of jr2-repo-gate is denied by it. */
  sandboxPolicies = true;
  /** Each apply of jr2's agent-sandbox, by its kind of apply. */
  agentSandboxApplies: string[] = [];
  /** Each dry run of a status write, as `<as> <namespace>/<pod> <patch>` (the proof of jr2-repo-gate). */
  statusDryRuns: string[] = [];
  async dryRunPatchStatus(opts: { namespace: string; name: string; patch: string; as: string }): Promise<void> {
    this.statusDryRuns.push(`${opts.as} ${opts.namespace}/${opts.name} ${opts.patch}`);
    if (this.sandboxPolicies) {
      throw new Error(
        "The pods \"x\" is invalid: : ValidatingAdmissionPolicy 'jr2-repo-gate' with binding 'jr2-repo-gate' denied request: no",
      );
    }
  }
  /** Whether the cluster has jr2's admission policy of Docker access and its binding (ADR-0085). */
  dockerGuard = false;
  /** A namespace whose Pod Security refuses a privileged container (ADR-0085): the first Docker dry run. */
  privilegedRefused = false;
  /** The nodes with no Ready Multus pod; each other node has one. */
  nodesWithoutMultus = new Set<string>();
  /** What the install init container of the fence node's pod says on each node (ADR-0084): unset, it passed. */
  pluginsResults: Record<string, string> = {};
  /** Each object `create` made, as `<namespace>/<kind>/<name>` (ADR-0084's range claims). */
  created: string[] = [];
  private keyOf(manifest: string): { key: string; obj: KubeObject & { metadata: { resourceVersion?: string } } } {
    const obj = JSON.parse(manifest);
    return { key: `${obj.metadata.namespace ?? ""}/${String(obj.kind).toLowerCase()}/${obj.metadata.name}`, obj };
  }
  async create(opts: { manifest: string }): Promise<"created" | "exists"> {
    const { key, obj } = this.keyOf(opts.manifest);
    if (this.objects.has(key)) return "exists";
    if (obj.kind === "Job" && obj.metadata.name === "kata-deploy-install-dispatcher") {
      this.runKataPods(opts.manifest);
      this.created.push(key);
      return "created";
    }
    this.objects.set(key, {
      ...obj,
      metadata: { ...obj.metadata, resourceVersion: "1", uid: `uid-${obj.metadata.name}` },
    } as KubeObject);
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
  /** How many times a node's pod of jr2-fence-node was deleted: the DaemonSet makes it again under a new
   * name, as a pod that started after the delete. */
  fenceNodeRestarts = new Map<string, number>();
  async deleteObject(opts: { kind: string; name: string; namespace?: string }): Promise<void> {
    this.deleted.push(`${opts.namespace ?? ""}/${opts.kind}/${opts.name}`);
    const fenceNode =
      opts.kind === "pod"
        ? this.nodes.find((n) => opts.name.startsWith(`jr2-fence-node-${n.metadata.name}`))
        : undefined;
    if (fenceNode) {
      this.fenceNodeRestarts.set(
        fenceNode.metadata.name,
        (this.fenceNodeRestarts.get(fenceNode.metadata.name) ?? 0) + 1,
      );
    }
    // A range claim goes from the store, so a later converge can claim it again.
    if (opts.kind === "lease") this.objects.delete(`${opts.namespace ?? ""}/lease/${opts.name}`);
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
  /** Live Sandbox CRs, as `jr2 up`'s closing report reads them (ADR-0038: report, never re-image). */
  sandboxes: Array<{ metadata: { name: string; namespace?: string }; spec?: { image?: string; network?: unknown } }> =
    [];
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
    metadata: { name: string; labels?: Record<string, string> };
    spec?: { unschedulable?: boolean; taints?: Array<{ key: string; value?: string; effect: string }> };
    status?: { nodeInfo?: { architecture?: string }; allocatable?: Record<string, string> };
  }> = [
    {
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
      // agent-sandbox's CR carries the Sandbox Image as the Harness container of its pod template.
      if (opts.kind === "sandboxes.agents.x-k8s.io") {
        return this.sandboxes.map(({ metadata, spec }) => ({
          metadata,
          spec: { podTemplate: { spec: { containers: [{ name: "harness", image: spec?.image }] } } },
        })) as T[];
      }
      return this.sandboxes as T[];
    }
    if (opts.selector?.startsWith("jr2.dev/provider-preflight")) {
      this.leftoverSelectors.push(opts.selector);
      return (this.checkLeftovers[opts.kind] ?? []) as T[];
    }
    if (opts.kind === "node") return this.nodes.map(asReported) as T[];
    if (opts.kind === "runtimeclass") return this.runtimeClasses as T[];
    if (opts.kind === "pod" && opts.selector === "sandbox.jr2.dev/name") return this.sandboxPods as T[];
    if (opts.kind === "customresourcedefinition" && opts.fieldSelector === "metadata.name=sandboxes.agents.x-k8s.io") {
      const crd = this.objects.get("/customresourcedefinition/sandboxes.agents.x-k8s.io");
      return (crd ? [crd] : []) as T[];
    }
    if (opts.kind === "deployment" && opts.fieldSelector?.startsWith("metadata.name=") && opts.namespace) {
      const one = this.objects.get(`${opts.namespace}/deployment/${opts.fieldSelector.slice(14)}`);
      return (one ? [one] : []) as T[];
    }
    if (opts.kind === "customresourcedefinition") {
      const name = "network-attachment-definitions.k8s.cni.cncf.io";
      const annotations = this.attachmentCrdJr2 ? { "jr2.dev/multus": MULTUS_VERSION } : {};
      return (
        this.attachmentCrd && opts.fieldSelector === `metadata.name=${name}`
          ? [{ metadata: { name, annotations } }]
          : []
      ) as T[];
    }
    if (opts.kind === "validatingadmissionpolicy" || opts.kind === "validatingadmissionpolicybinding") {
      return [
        ...(this.guard ? ["jr2-fence-guard-pods", "jr2-fence-guard-attachments"] : []),
        ...(this.sandboxPolicies ? ["jr2-sandbox-created-once", "jr2-repo-gate"] : []),
        ...(this.dockerGuard ? ["jr2-sandbox-privileged"] : []),
      ].map((name) => ({ metadata: { name, labels: { "jr2.dev/version": KIT_VERSION } } })) as T[];
    }
    // One DaemonSet by name (the read of jr2-fence-node, which tells NotFound from a failure).
    if (opts.kind === "daemonset" && opts.fieldSelector?.startsWith("metadata.name=") && opts.namespace) {
      const found = this.objects.get(`${opts.namespace}/daemonset/${opts.fieldSelector.slice(14)}`);
      return (found ? [found] : []) as T[];
    }
    // The DaemonSets by label (ADR-0084's read of Multus): what `set` and the applies put there.
    // With no selector: each DaemonSet of the cluster (the read of each Multus, of Cilium and of jr2-fence-node).
    if (opts.kind === "daemonset" && (opts.selector || opts.allNamespaces)) {
      const [key, value] = (opts.selector ?? "").split("=");
      return [...this.objects]
        .filter(
          ([k, o]) => k.includes("/daemonset/") && (opts.selector === undefined || o.metadata.labels?.[key!] === value),
        )
        .map(([k, o]) => ({ ...o, metadata: { ...o.metadata, namespace: k.split("/")[0] } })) as T[];
    }
    // The pods of the fence node's DaemonSet (ADR-0084): one Ready pod on each node.
    if (opts.kind === "pod" && opts.selector === "app=jr2-fence-node") {
      return this.nodes.map((n) => {
        const message =
          this.pluginsResults[n.metadata.name] ?? "jr2.fence-node ok wrote= kept=bridge static tuning bridge=v1.10.0";
        const ok = message.includes(" ok ");
        return {
          metadata: {
            name: `jr2-fence-node-${n.metadata.name}${this.fenceNodeRestarts.has(n.metadata.name) ? `-r${this.fenceNodeRestarts.get(n.metadata.name)}` : ""}`,
            labels: { "pod-template-generation": "1" },
            ownerReferences: [{ uid: "fence-node-uid" }],
          },
          spec: { nodeName: n.metadata.name },
          status: {
            conditions: [{ type: "Ready", status: ok ? "True" : "False" }],
            initContainerStatuses: [
              { name: "rules", state: { terminated: { exitCode: 0, message: "jr2.fence-node ok rules=loaded" } } },
              { name: "install", state: { terminated: { exitCode: ok ? 0 : 1, message } } },
            ],
          },
        };
      }) as T[];
    }
    if (opts.kind === "pod" && opts.selector === "app=multus") {
      return this.nodes
        .filter((n) => !this.nodesWithoutMultus.has(n.metadata.name))
        .map((n) => ({
          metadata: { name: `multus-${n.metadata.name}` },
          spec: { nodeName: n.metadata.name },
          status: { conditions: [{ type: "Ready", status: "True" }] },
        })) as T[];
    }
    // A read of one namespace by name (the range claim's holder, ADR-0084): what `set` put there.
    if (opts.kind === "namespace" && opts.fieldSelector) {
      const name = /^metadata\.name=(.+)$/.exec(opts.fieldSelector)?.[1];
      const found = this.objects.get(`/namespace/${name}`);
      return (found ? [found] : []) as T[];
    }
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
    if (opts.kind === "networkpolicy") {
      this.policySelectors.push(opts.selector ?? "");
      return this.policies as T[];
    }
    // The cluster-wide pod read is the sweep's; the selected one is a layer's image verification.
    // Distinguished explicitly, because falling through to the verification branch would answer a
    // keep-set question with whatever the last apply happened to name.
    if (opts.kind === "pod" && opts.allNamespaces) return this.clusterPods as T[];
    if (opts.kind === "event") return this.events as T[];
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
  async dryRunCreate(opts: { manifest: string }): Promise<{ spec?: { resources?: unknown } }> {
    this.dryRuns.push(opts.manifest);
    const pod = JSON.parse(opts.manifest);
    // The guard's dry runs (ADR-0084): jr2's policies deny them while the cluster has them.
    const policy =
      pod.kind === "NetworkAttachmentDefinition"
        ? "jr2-fence-guard-attachments"
        : pod.metadata?.name === "jr2-fence-guard-check"
          ? "jr2-fence-guard-pods"
          : undefined;
    // The dry runs of Docker access (ADR-0085): a privileged pod on jr2's RuntimeClass, admitted unless the
    // namespace refuses privilege; a Sandbox pod with no RuntimeClass, denied by jr2's policy while it is there.
    if (pod.metadata?.name === "jr2-docker-check") {
      if (pod.spec?.runtimeClassName === "kata-jr2") {
        if (this.privilegedRefused) {
          throw new Error(
            'Error from server (Forbidden): pods "jr2-docker-check" is forbidden: violates PodSecurity "baseline:latest": privileged',
          );
        }
        return pod;
      }
      if (this.dockerGuard) {
        throw new Error(
          "Error from server (Forbidden): ValidatingAdmissionPolicy 'jr2-sandbox-privileged' with binding " +
            "'jr2-sandbox-privileged' denied request: no",
        );
      }
      return pod;
    }
    if (policy !== undefined) {
      if (this.guard) {
        throw new Error(
          `Error from server (Forbidden): ValidatingAdmissionPolicy '${policy}' with binding '${policy}' denied request: no`,
        );
      }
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
  async awaitPodEnd(opts: {
    name: string;
    onPending?: (line: string) => void;
    onLog?: (log: string) => void;
  }): Promise<PodEnd> {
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
    const models = cut < 0 ? argv : argv.slice(0, cut);
    const servers = cut < 0 ? [] : argv.slice(cut + 1);
    const said = (m: string) => this.checkAnswers[m] ?? "ok";
    // An MCP server's line after its `mcp=<server>` key (`listed=[…]`, `refused=401`, `warn=…`).
    const listed = (s: string) => this.checkAnswers[`mcp=${s}`] ?? "listed=[]";
    const lines = [
      ...models.flatMap((m) => [`jr2.preflight model=${m} start`, `jr2.preflight model=${m} ${said(m)}`]),
      ...servers.flatMap((s) => [`jr2.preflight mcp=${s} start`, `jr2.preflight mcp=${s} ${listed(s)}`]),
    ];
    // While the pod runs: the log so far, with the first model's result, as the real wait reads it.
    opts.onLog?.(lines.slice(0, 2).join("\n"));
    const failed = models.some((m) => said(m).startsWith("fault="));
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
    /** What a Sandbox Effector's image holds (ADR-0068), by image ref: which paths, and /etc/passwd.
     * Default: every path asked for, and a passwd entry for uid 1000 — an image a push can use. */
    imageFiles?: (image: string, paths: readonly string[]) => { present: string[]; passwd: string };
    /** The image user's context folder that a Sandbox Image has (ADR-0062). Default: none. */
    userContext?: string;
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
    imageUserContext: async (image, _platforms, user) => {
      record.push(`inspect-user-context ${image} ${JSON.stringify(user)}`);
      return opts.userContext !== undefined ? { dir: opts.userContext } : { none: "the image has no ~/.pi/agent" };
    },
    imageFiles: async (image, _platforms, paths) => {
      record.push(`inspect-files ${image}`);
      return (
        opts.imageFiles?.(image, paths) ?? {
          present: [...paths],
          passwd: "root:x:0:0:root:/root:/bin/sh\nuser:x:1000:1000::/home/user:/bin/sh\n",
        }
      );
    },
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
    "deploy/harness/Dockerfile": "FROM node:24-slim\n",
    "operator/Dockerfile": "FROM golang:1.23\n",
    // The Harness image builds `jr2-upload-pack` and `jr2-lfs` out of the operator module too (ADR-0053).
    "operator/go.mod": "module github.com/snapwich/jr2/operator\n",
    "operator/go.sum": "",
    "operator/cmd/jr2-upload-pack/main.go": "package main\n",
    "operator/internal/uploadpack/uploadpack.go": "package uploadpack\n",
    "operator/cmd/jr2-lfs/main.go": "package main\n",
    "operator/internal/lfstransfer/lfstransfer.go": "package lfstransfer\n",
    // And the Effector (ADR-0068), on /opt/jr2 beside it.
    "effector/go.mod": "module github.com/snapwich/jr2/effector\n",
    "effector/cmd/effector/main.go": "package main\n",
    "effector/internal/wire/wire.go": "package wire\n",
    "packages/harness/package.json": `{"name":"@jr2/harness"}`,
    // The Orchestrator Kit image (ADR-0069): its Dockerfile, its package and the kit packages it
    // depends on.
    "deploy/orchestrator/Dockerfile": "FROM node:24-slim\n",
    "packages/orchestrator/package.json": `{"name":"@jr2/orchestrator"}`,
    "packages/agent-protocol/package.json": `{"name":"@jr2/agent-protocol"}`,
    // The Docker daemon's Kit image (ADR-0085).
    "deploy/dockerd/Dockerfile": "FROM docker:29.9.3-dind-rootless\n",
    "deploy/dockerd/jr2-dockerd": "#!/bin/sh\n",
    // The other Kit images of ADR-0038's set: each one's own folder, and the Go programs it builds.
    "deploy/proxy/Dockerfile": "FROM scratch\n",
    "deploy/effector/Dockerfile": "FROM alpine:3.21\n",
    "deploy/guest/Dockerfile": "FROM scratch\n",
    "deploy/sandbox/Dockerfile": "FROM node:24-slim\n",
    "deploy/repo-cache/Dockerfile": "FROM alpine:3.21\n",
    "effector/cmd/jr2-probe/main.go": "package main\n",
    "effector/cmd/jr2-proxy/main.go": "package main\n",
    "effector/cmd/jr2-guest/main.go": "package main\n",
    "effector/cmd/jr2-install/main.go": "package main\n",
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
    imageFiles?: (image: string, paths: readonly string[]) => { present: string[]; passwd: string };
    userContext?: string;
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
      imageFiles: over.imageFiles,
      userContext: over.userContext,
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

test("up refuses a cluster that drops pod-level resources, naming the version (ADR-0060)", async () => {
  // A Workspace's whole Size is one pod-level ceiling (KEP-2837). A server whose PodLevelResources
  // gate is off drops `spec.resources` at admission and says nothing: every Sandbox would run
  // Burstable, a User Container with no split unbounded. A server-side dry-run of a pod that states
  // them is the one read that shows it.
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const off = mkWorld(root);
  off.kube.podResourcesDropped = true;
  assert.equal(await up(["--yes"], off.io), 1);
  const said = off.err.join("\n");
  assert.match(said, /refusing: .*kind-test.*drops pod-level resources/);
  assert.match(said, /v1\.35\.0/, "the version the server reported");
  assert.match(said, /PodLevelResources/, "and the gate the owner turned off");
  assert.deepEqual(off.built, ["bundle"], "the Assembly was staged (ADR-0069); nothing was built");
  // The refusal says that only the namespace was applied, and it is so: also for an Instance on the Fence with Docker
  // access, whose admission policies are cluster-wide.
  assert.match(said, /The namespace was created; nothing else was applied\./);
  const docker = mkWorld(await withDocker(await mkInstance(`export default { name: "myinst" };\n`)));
  docker.kube.podResourcesDropped = true;
  assert.equal(await up(["--yes"], docker.io), 1);
  assert.deepEqual(
    docker.kube.applied.map((m) => (JSON.parse(m) as { kind: string }).kind),
    ["Namespace"],
    "the namespace alone",
  );
  const probe = JSON.parse(off.kube.dryRuns[0]!);
  assert.equal(probe.kind, "Pod");
  assert.ok(probe.spec.resources?.limits?.memory, "the probe states pod-level limits");

  const on = mkWorld(root);
  assert.equal(await up(["--yes"], on.io), 0);
  assert.equal(on.kube.dryRuns.length, 1, "one dry-run per converge");
});

test("a pod-level resources probe that cannot answer is said, and the converge goes on (ADR-0060)", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`);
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
  // A Sandbox's /opt/jr2 is an `image` volume, on by default from 1.35, and there is no fallback
  // mechanism below it — so a cluster under the floor would converge and then leave every Sandbox
  // Pending on a volume type its kubelet does not know. The refusal comes before first contact:
  // nothing to confirm, nothing applied, nothing built.
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const old = mkWorld(root);
  old.kube.version = "v1.34.2";

  assert.equal(await up([], old.io), 1);
  const said = old.err.join("\n");
  assert.match(said, /refusing: .*v1\.34\.2/, "the version the server reported");
  assert.match(said, /1\.35/, "and the floor");
  assert.match(said, /kind-test/, "on which context — the one fact the user can change");
  assert.deepEqual(old.kube.applied, [], "not even the namespace");
  assert.deepEqual(old.built, ["bundle"], "staged before any cluster spend, and nothing built");
  assert.deepEqual(old.confirms, [], "no first-contact ask for a cluster that cannot host it");

  const current = mkWorld(root);
  assert.equal(await up(["--yes"], current.io), 0);
  assert.equal(current.kube.versionReads, 1, "one read per converge");
  assert.match(current.err.join("\n"), /kubernetes: v1\.35\.0/, "the layer narrates itself either way");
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

test("jr2 up installs the Fence's prerequisites that the cluster lacks, before the Custodian, asking under first contact; a second converge asks nothing and prints one line (ADR-0084)", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  // A stock cluster: no Multus, no DaemonSet of the fence node.
  const stock = () => {
    const w = mkWorld(root, { confirm: false });
    w.kube.objects.delete("kube-system/daemonset/kube-multus-ds");
    w.kube.objects.delete("jr2-system/daemonset/jr2-fence-node");
    w.kube.attachmentCrd = false;
    w.kube.guard = false;
    return w;
  };

  // Declined: nothing applied.
  const declined = stock();
  assert.equal(await up([], declined.io), 1);
  assert.equal(declined.confirms.length, 1, "one question for the namespace and the Fence");
  assert.equal(
    declined.confirms[0],
    'first contact: deploy instance "myinst" to context kind-test (create namespace "myinst"; install the ' +
      "Fence's prerequisites in the list above)?",
  );
  // The list comes before the question: each part, and what it can do on a node.
  const said = declined.err.join("");
  assert.match(said, /fence: this converge installs the Fence's prerequisites \(ADR-0084\):\n/);
  assert.match(
    said,
    /\n {2}- the DaemonSet jr2-system\/jr2-fence-node, on each Linux node\. Its pod runs as root on the node's network\./,
  );
  assert.match(
    said,
    /\n {2}- the ValidatingAdmissionPolicies jr2-fence-guard-pods and jr2-fence-guard-attachments, each with a ValidatingAdmissionPolicyBinding of the same name: cluster-wide objects\./,
  );
  assert.match(
    said,
    /\n {2}- Multus v4\.3\.2 \(thick\), from the manifest that the CLI ships: a cluster-wide CustomResourceDefinition and ClusterRole, and a privileged DaemonSet kube-system\/kube-multus-ds\./,
  );
  assert.match(
    said,
    / On each node it also writes the files multus-shim and passthru in \/opt\/cni\/bin, the folders \/etc\/cni\/multus and \/var\/lib\/cni\/multus, and in \/run the folder multus with its socket and the folder k8s\.cni\.cncf\.io\.\n/,
  );
  assert.match(
    said,
    / The plugin files, the files of Multus on each node \(those in \/run until the node restarts\) and the kernel module 8021q stay on the nodes\./,
  );
  assert.doesNotMatch(said, /namespaceIsolation|global namespace/);
  assert.ok(said.indexOf("this converge installs") < said.indexOf("aborted"));
  assert.deepEqual(declined.kube.applied, []);

  // --yes: the fence node, then Multus and its rollout, then the Custodian.
  const w = stock();
  assert.equal(await up(["--yes"], w.io), 0);
  assert.equal(w.confirms.length, 0);
  const err = w.err.join("");
  assert.match(
    err,
    /fence: applying the DaemonSet jr2-system\/jr2-fence-node \(ghcr\.io\/snapwich\/jr2-operator:[0-9.]+\)\n/,
  );
  assert.match(err, /fence: kind-test-control-plane: rules=loaded wrote= kept=bridge static tuning bridge=v1\.10\.0\n/);
  assert.match(err, /fence: applying Multus v4\.3\.2 \(thick\) to kube-system\n/);
  assert.match(
    err,
    /fence: applying the admission policies jr2-fence-guard-pods and jr2-fence-guard-attachments, each with its binding\n/,
  );
  const namespace = w.kube.applied.findIndex((m) => m.includes('"kind":"Namespace","metadata":{"name":"myinst"'));
  const guard = w.kube.applied.findIndex((m) => m.includes('"name":"jr2-fence-guard-pods"'));
  const plugins = w.kube.applied.findIndex((m) => m.includes('"name":"jr2-fence-node"'));
  const multus = w.kube.applied.findIndex((m) => m.includes("name: kube-multus-ds"));
  const custodian = w.kube.applied.findIndex((m) => m.includes('"name":"jr2-custodian"'));
  assert.ok(
    namespace >= 0 && guard === namespace + 1 && plugins > guard && multus > plugins && custodian > multus,
    "the namespace, the policies at once, the fence node, Multus, then the Custodian",
  );
  // The guard's dry runs, each denied, before the Custodian's attachments.
  const guardRuns = w.kube.dryRuns.filter(
    (m) => m.includes("jr2-fence-guard-check") || m.includes("NetworkAttachmentDefinition"),
  );
  assert.equal(guardRuns.length, 3);
  assert.ok(w.kube.rollouts.includes("kube-system/daemonset/kube-multus-ds"));
  // The DaemonSet runs the operator image of this converge, and its namespace was made first.
  const ds = JSON.parse(w.kube.applied[plugins]!) as {
    spec: { template: { spec: { containers: [{ image: string }] } } };
  };
  assert.equal(ds.spec.template.spec.containers[0].image, imagesOf(w).operator);
  assert.ok(w.kube.created.includes("/namespace/jr2-system"));

  // A second converge with both there: no question, Multus untouched, the DaemonSet applied again
  // (an apply that changes nothing), one line.
  w.kube.set("kube-system", "daemonset", "kube-multus-ds", {
    metadata: { name: "kube-multus-ds", labels: { app: "multus" }, annotations: { "jr2.dev/multus": MULTUS_VERSION } },
  });
  w.kube.set("", "namespace", "myinst", { metadata: { name: "myinst", labels: { "jr2.dev/instance": "myinst" } } });
  w.err.length = 0;
  w.kube.applied.length = 0;
  assert.equal(await up([], w.io), 0);
  assert.equal(w.confirms.length, 0, "no question: the namespace is home and nothing is installed");
  assert.match(
    w.err.join(""),
    /fence: prerequisites in place — jr2's Multus, the admission policies, and the rule table and the CNI plugins on 1 Sandbox node\n/,
  );
  assert.equal(w.kube.applied.filter((m) => m.includes('"name":"jr2-fence-node"')).length, 1);
  assert.equal(w.kube.applied.filter((m) => m.includes('"name":"jr2-fence-guard-pods"')).length, 1, "applied again");
  assert.ok(!w.kube.applied.some((m) => m.includes("kube-multus-ds")));

  // Home already, but the cluster has no DaemonSet of the fence node: the Fence alone is asked about.
  const home = stock();
  home.kube.set("", "namespace", "myinst", { metadata: { name: "myinst", labels: { "jr2.dev/instance": "myinst" } } });
  // Its cache agent has the read-only view already (ADR-0085), so the view is not asked about again.
  home.kube.set("myinst", "daemonset", "jr2-repo-cache", {
    spec: { template: { spec: { initContainers: [{ name: "view" }] } } },
  } as Partial<KubeObject>);
  assert.equal(await up([], home.io), 1);
  assert.match(
    home.confirms[0]!,
    /^first setup of the Fence on context kind-test: install the Fence's prerequisites in the list above\?$/,
  );
});

test("an Instance with no Harness pod reads and installs nothing of the Fence, and no probe runs (ADR-0084)", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const w = mkWorld(root, { confirm: false });
  w.kube.objects.delete("kube-system/daemonset/kube-multus-ds");
  w.kube.objects.delete("jr2-system/daemonset/jr2-fence-node");
  assert.equal(await up([], w.io), 1);
  assert.doesNotMatch(w.confirms[0]!, /Fence|Multus|plugins/);
  assert.equal(await up(["--yes"], w.io), 0);
  assert.ok(!w.kube.applied.some((m) => m.includes("jr2-fence-node") || m.includes("kube-multus-ds")));
  assert.doesNotMatch(w.err.join(""), /fence:/);
  assert.deepEqual(w.kube.fenceProbes, [], "no Harness pod: nothing on the Fence to probe");
});

test("jr2 up uses a Multus of another owner as it is: it reads none of its settings, applies no Multus, and its own policies are the guard (ADR-0084)", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root, { confirm: false });
  // The upstream thick Multus with no isolation: its DaemonSet and its definition, neither of jr2's.
  w.kube.set("kube-system", "daemonset", "kube-multus-ds", {
    metadata: { name: "kube-multus-ds", labels: { app: "multus" } },
  } as Partial<KubeObject>);
  w.kube.set("kube-system", "configmap", "multus-daemon-config", {
    data: { "daemon-config.json": JSON.stringify({ cniConfigDir: "/host/etc/cni/net.d" }) },
  } as Partial<KubeObject>);
  w.kube.attachmentCrdJr2 = false;
  assert.equal(await up(["--yes"], w.io), 0);
  const err = w.err.join("");
  assert.match(err, /fence: prerequisites in place — the cluster's Multus, the admission policies, and the rule table/);
  assert.ok(!w.kube.applied.some((m) => m.includes("name: kube-multus-ds")), "jr2 applies no Multus");
  assert.doesNotMatch(err, /namespaceIsolation/);
  assert.equal(w.kube.dryRuns.filter((m) => m.includes("jr2-fence-guard-check")).length, 2);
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
    !w.kube.applied.some((m) => m.includes("controller-manager")),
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
  const operatorApply = w.kube.applied.find((m) => m.includes("controller-manager"))!;
  assert.match(operatorApply, new RegExp(`image: ghcr.io/snapwich/jr2-operator:`));
  assert.ok(!operatorApply.includes("controller:latest"), "the placeholder image ref was substituted");

  const drifted = mkWorld(root);
  drifted.kube.podImages = { "control-plane=controller-manager": "jr2-operator:ancient" };
  await assert.rejects(
    () => up(["--yes"], drifted.io),
    /operator.*jr2-operator:ancient.*expected ghcr\.io\/snapwich\/jr2-operator:/s,
  );
});

test("operator: the converge removes jr2's Sandbox kind of before agent-sandbox once no object of it is left, and keeps it while one is (ADR-0001)", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const w = mkWorld(root);
  w.kube.set("", "customresourcedefinition", "sandboxes.core.jr2.dev", {
    metadata: { name: "sandboxes.core.jr2.dev" },
  });
  w.kube.oldSandboxes = [{ metadata: { name: "sb-old", namespace: "team" } }];
  assert.equal(await up(["--yes"], w.io), 0);
  assert.ok(!w.kube.deleted.some((d) => d.includes("sandboxes.core.jr2.dev")), "an object is left");
  assert.match(
    w.err.join("\n"),
    /warning: 1 Sandbox of jr2's kind of before agent-sandbox is left \(team\/sb-old\), so jr2 keeps the CRD/,
  );

  const empty = mkWorld(root);
  empty.kube.set("", "customresourcedefinition", "sandboxes.core.jr2.dev", {
    metadata: { name: "sandboxes.core.jr2.dev" },
  });
  assert.equal(await up(["--yes"], empty.io), 0);
  assert.ok(empty.kube.deleted.includes("/customresourcedefinition/sandboxes.core.jr2.dev"));
  assert.ok(empty.kube.deleted.includes("/clusterrole/jr2-sandbox-viewer-role"));
  // After the operator's apply, so the operator that served the kind is replaced first.
  const said = empty.err.join("\n");
  assert.ok(said.indexOf("removing the CRD sandboxes.core.jr2.dev") > said.indexOf("operator: applying"));

  // A cluster with no such CRD hears nothing of it.
  const fresh = mkWorld(root);
  assert.equal(await up(["--yes"], fresh.io), 0);
  assert.ok(!fresh.err.join("\n").includes("sandboxes.core.jr2.dev"));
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

// --- kit images (ADR-0038): built from source in a checkout, published when installed -----------

test("a kit checkout builds the Harness, operator and Orchestrator; installed from npm builds none; the Custodian is never built", async () => {
  const kit = await mkKit();
  const root = await mkInstance(`export default { name: "myinst" };\n`);

  const checkout = mkWorld(root, { kitDir: kit });
  assert.equal(await up(["--yes"], checkout.io), 0);
  assert.match(checkout.err.join("\n"), /kit checkout/, "the mode is narrated once, not inferred");
  for (const repo of ["jr2-harness", "jr2-operator", "jr2-orchestrator"]) {
    const built = checkout.built.find((b) => b.startsWith(`build ${repo}:`))!;
    assert.ok(built, `${repo} is built (got: ${checkout.built.join(", ")})`);
    const ref = built.slice("build ".length);
    assert.match(
      ref,
      new RegExp(`^${repo}:[0-9a-f]{12}-amd64$`),
      "…at a content address of (inputs × platform), never a moving tag",
    );
    // The SAME transport branch every image uses — one story, no per-layer drift.
    assert.ok(checkout.built.includes(`kind-load ${ref} → test`), `${repo} is delivered by kind load`);
    assert.ok(
      checkout.built.some((b) => b.startsWith(`build-with -f ${kit}/`)),
      "…from its committed Dockerfile",
    );
  }

  const installed = mkWorld(root);
  assert.equal(await up(["--yes"], installed.io), 0);
  assert.match(installed.err.join("\n"), /installed kit/);
  assert.ok(
    !installed.built.some((b) => /^build /.test(b)),
    `installed from npm, kit images are pulled, never built (got: ${installed.built.join(", ")})`,
  );
  // The published <kitversion> refs are what the map names, and what the Instance Harness runs —
  // at the canonical home, because a bare tag is `docker.io/library/` and nothing is there
  // (ADR-0044).
  assert.equal(imagesOf(installed).harness, `ghcr.io/snapwich/jr2-harness:${KIT_VERSION}`);
  assert.equal(imagesOf(installed).orchestrator, `ghcr.io/snapwich/jr2-orchestrator:${KIT_VERSION}`);
  assert.match(installed.err.join("\n"), /the published v\S+ Harness, operator and Orchestrator, pulled from ghcr\.io/);
  // The Custodian's image is deployed and never built, in either world (ADR-0038, ADR-0059): the
  // pinned upstream Envoy, by digest.
  for (const world of [checkout, installed]) {
    assert.equal(imagesOf(world).custodian, custodianRef());
    assert.ok(!world.built.some((b) => /envoy/.test(b)), "nothing builds or delivers Envoy");
  }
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
  assert.equal(images.custodian, custodianRef("zot.example.test"));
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
  const pushRoot = await mkInstance(`export default { name: "r", registry: "reg.example.com/jr2" };\n`, "r");
  const w = mkWorld(pushRoot, { kitDir: kit });
  assert.equal(await up(["--yes"], w.io), 0);
  for (const repo of ["jr2-harness", "jr2-operator", "jr2-orchestrator"]) {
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

  // The same for the image user's context folder (ADR-0062): a record without it is read again.
  const { sandboxUserContext: _noContext, ...older } = images;
  const noContext = mkWorld(root, { kitDir: kit });
  noContext.kube.set("", "namespace", "myinst", {
    metadata: { name: "myinst", labels: { "jr2.dev/instance": "myinst" } },
  });
  noContext.kube.set("myinst", "deployment", "jr2-orchestrator", {
    metadata: { name: "jr2-orchestrator", annotations: { "jr2.dev/images": JSON.stringify(older, null, 2) } },
  });
  assert.equal(await up([], noContext.io), 0);
  assert.ok(noContext.built.includes(`inspect-user-context ${images.sandbox.default} ""`), "the folder is read again");
  assert.deepEqual(imagesOf(noContext).sandboxUserContext, { default: "" });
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
  const refs = [images.harness, images.operator, images.orchestrator, images.sandbox.default] as string[];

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
  const refs = [images.harness, images.operator, images.orchestrator, images.sandbox.default] as string[];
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
  // The image user's context folder rides the same record (ADR-0062): `""` for none, the folder
  // when the image has it, read off the image with the USER it declares.
  assert.deepEqual(imagesOf(w).sandboxUserContext, { default: "" });
  assert.ok(declared.built.includes(`inspect-user-context ${ref} "app"`));
  assert.match(w.err.join("\n"), /user context: none \(the image has no ~\/\.pi\/agent\)/);
  const withContext = mkWorld(root, { kitDir: kit, imageUser: "app", userContext: "/home/app/.pi/agent" });
  assert.equal(await up(["--yes", "--force"], withContext.io), 0);
  assert.deepEqual(imagesOf(withContext).sandboxUserContext, { default: "/home/app/.pi/agent" });
  assert.match(withContext.err.join("\n"), /user context: \/home\/app\/\.pi\/agent, mounted read-only from the image/);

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

test("a bound Repo is narrated as the boot's to create; each token git.credentials names goes into its entry's clone Secret, never the Orchestrator's (ADR-0068)", async () => {
  // `jr2 up` clones nothing (ADR-0051): the Orchestrator creates a Repo resource per bound identity
  // at boot and the cache agent clones on first need, on the node that needs it. What the
  // converge does hold is the credential: each entry's token, when set, lands in that entry's own
  // clone Secret (`jr2-git-<hash>`, Flux's key names) and `git-clone.json` names it — and the
  // Orchestrator's Secret and env hold no git token (ADR-0068).
  const root = await withWorkspace(
    await mkInstance(
      `export default { name: "myinst", git: { credentials: [` +
        `{ match: "github.com/acme/", token: "GH_TOKEN" }, { match: "*", token: "JR2_GIT_TOKEN" }, { match: "gitlab.com/", token: "GL_TOKEN" }` +
        `] } };\n`,
    ),
  );
  const w = mkWorld(root, { env: { GH_TOKEN: "gh-secret", JR2_GIT_TOKEN: "wild-secret", STRAY: "no" } });
  assert.equal(await up(["--yes"], w.io), 0);
  assert.match(
    w.err.join("\n"),
    /repos: 1 bound Repo\(s\) — the Orchestrator creates their Repo resources at boot and at each publish/,
  );
  assert.match(w.err.join("\n"), /cache agent clones on first need/);

  const list = w.kube.applied.find(isInstanceList)!;
  const items = (JSON.parse(list) as { items: Array<Record<string, any>> }).items;
  const instance = items.find((i) => i.kind === "Secret" && i.metadata.name === "jr2-instance")!;
  for (const name of ["GH_TOKEN", "JR2_GIT_TOKEN", "GL_TOKEN", "STRAY"]) {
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
    "one clone Secret per entry whose token is set; an unset one writes none",
  );
  assert.deepEqual(clone.find((s) => s.metadata.name === gitTokenSecretName("github.com/acme/"))!.stringData, {
    username: "x-access-token",
    password: "gh-secret",
  });
  const held = items.find((i) => i.kind === "ConfigMap" && i.metadata.name === "jr2-held")!;
  assert.deepEqual(JSON.parse(held.data["git-clone.json"]).secrets.sort(), clone.map((s) => s.metadata.name).sort());
  const orchSecrets = items
    .find((i) => i.kind === "Deployment" && i.metadata.name === "jr2-orchestrator")!
    .spec.template.spec.containers[0].envFrom.map((e: { secretRef?: { name: string } }) => e.secretRef?.name);
  assert.deepEqual(orchSecrets, ["jr2-instance"], "the Orchestrator's env reads the instance Secret alone");
  // The Orchestrator neither clones nor holds a key: its one claim is its state, its mounts are
  // state, the image map, the held-secret manifest (names and hosts, never a value — ADR-0059) and
  // the named Caller tokens' and the token Hooks' digests (never a value — ADR-0078), and its env is its namespace — the credential rides the Secret above and is
  // read only by the cache agent. The one addition is the API server's trust, for its own client
  // (ADR-0063).
  assert.deepEqual(
    items.filter((i) => i.kind === "PersistentVolumeClaim").map((i) => i.metadata.name),
    ["jr2-state"],
  );
  const orch = items.find((i) => i.kind === "Deployment" && i.metadata.name === "jr2-orchestrator")!;
  const podSpec = orch.spec.template.spec;
  // This Instance has a Sandbox, so it is on the Fence (ADR-0084): the VLAN range it claimed, and
  // the trust texts of each Sandbox (`jr2-fence`, certificates only).
  assert.deepEqual(
    podSpec.volumes.map((v: { name: string }) => v.name),
    ["state", "images", "held", "callers", "hooks", "fence"],
  );
  assert.deepEqual(podSpec.volumes.at(-1), { name: "fence", configMap: { name: "jr2-fence" } });
  assert.deepEqual(
    podSpec.containers[0].env.map((e: { name: string }) => e.name),
    [
      "JR2_NAMESPACE",
      "NODE_EXTRA_CA_CERTS",
      "JR2_STATE_VOLUME",
      "JR2_FENCE_RANGE",
      "JR2_ISOLATION_CASE",
      "JR2_RUNTIME_CLASS",
    ],
  );
  // The Isolation case that the converge found (ADR-0085): the Kata case, with jr2's RuntimeClass.
  assert.equal(podSpec.containers[0].env.find((e: { name: string }) => e.name === "JR2_ISOLATION_CASE").value, "kata");
  assert.equal(
    podSpec.containers[0].env.find((e: { name: string }) => e.name === "JR2_RUNTIME_CLASS").value,
    "kata-jr2",
  );
  // The space guard measures against the claim's size as this converge applied it (ADR-0065).
  assert.equal(podSpec.containers[0].env.find((e: { name: string }) => e.name === "JR2_STATE_VOLUME").value, "5Gi");
  // Built-in `fetch` trusts the API server through the ServiceAccount's own CA (ADR-0063).
  assert.equal(
    podSpec.containers[0].env.find((e: { name: string }) => e.name === "NODE_EXTRA_CA_CERTS").value,
    "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt",
  );
});

// --- the data plane (ADR-0051): the cache agent DaemonSet, converged with the same switch --------

/** The cache agent's objects, as this converge applied them — or nothing, when it did not. */
function findRepoCache(w: World): Record<string, Record<string, any>> {
  const out: Record<string, Record<string, any>> = {};
  for (const manifest of w.kube.applied) {
    if (!manifest.trimStart().startsWith("{")) continue;
    const doc = JSON.parse(manifest) as { kind?: string; items?: Array<Record<string, any>> };
    for (const i of doc.kind === "List" ? (doc.items ?? []) : []) {
      if (i.metadata?.name === "jr2-repo-cache") out[i.kind] = i;
    }
  }
  return out;
}

test("a Machine composing a Sandbox converges the cache agent: one root-seated pod per node over the node's cache directory", async () => {
  // The data plane's node half (ADR-0051, ADR-0004): a DaemonSet running the operator image as
  // `/manager repo-cache`, the one writer of `/var/lib/jr2/<namespace>/repos` on its node — the
  // hostPath that each Sandbox there mounts a leaf of, read-only. The switch is
  // the walk's, exactly as for the Sandbox Images: a Machine composes a Sandbox, so the cluster
  // needs somewhere to clone from.
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);

  const objects = findRepoCache(w);
  assert.deepEqual(Object.keys(objects).sort(), ["DaemonSet", "Role", "RoleBinding", "ServiceAccount"]);
  const ds = objects.DaemonSet!;
  const podSpec = ds.spec.template.spec;
  assert.equal(ds.spec.selector.matchLabels.app, "jr2-repo-cache");
  assert.equal(ds.metadata.labels["jr2.dev/instance"], "myinst", "owned like every other object");

  // The same binary as the operator, at the ref THIS converge resolved (installed here, so the
  // published one at the kit version), dispatched into its second entrypoint.
  const agent = podSpec.containers[0];
  assert.equal(agent.name, "agent");
  assert.equal(agent.image, imagesOf(w).operator, "the record and the pod name one operator ref");
  assert.match(agent.image, /^ghcr\.io\/snapwich\/jr2-operator:/);
  // The Kata case (this world's): Workspace code runs on the guest's kernel, which the trial pod
  // checks, so the agent does not probe the node's Landlock (ADR-0085, ADR-0077).
  assert.deepEqual(agent.command, ["/manager", "repo-cache", "--landlock=false"]);

  // The node directory, created by the kubelet, mounted where `--cache-dir` defaults.
  const cache = podSpec.volumes.find((v: { name: string }) => v.name === "cache");
  assert.deepEqual(cache.hostPath, { path: "/var/lib/jr2/myinst/repos", type: "DirectoryOrCreate" });
  assert.equal(agent.volumeMounts.find((m: { name: string }) => m.name === "cache").mountPath, "/cache");
  // The seat is root — the kubelet creates that directory root-owned — and nothing else is loose:
  // no capabilities, no escalation, a read-only root with $HOME and /tmp on emptyDirs.
  assert.equal(agent.securityContext.runAsUser, 0);
  assert.equal(agent.securityContext.allowPrivilegeEscalation, false);
  assert.deepEqual(agent.securityContext.capabilities, { drop: ["ALL"] });
  assert.equal(agent.securityContext.readOnlyRootFilesystem, true);
  assert.ok(agent.env.some((e: { name: string; value?: string }) => e.name === "HOME" && e.value === "/home/jr2"));
  assert.ok(podSpec.volumes.some((v: { name: string; emptyDir?: unknown }) => v.name === "home" && v.emptyDir));
  assert.ok(podSpec.volumes.some((v: { name: string; emptyDir?: unknown }) => v.name === "tmp" && v.emptyDir));
  // The read-only view of the cache (ADR-0085): one init container, the pod's only privileged part, sees the
  // Instance's folder with Bidirectional propagation, binds `repos` read-only at `view`, and ends. The agent keeps its
  // own rights and never mounts that folder.
  assert.equal(podSpec.initContainers.length, 1);
  const view = podSpec.initContainers[0];
  assert.equal(view.name, "view");
  assert.equal(view.image, agent.image);
  assert.deepEqual(view.command, ["/manager", "repo-view", "--source", "/host/repos", "--view", "/host/view"]);
  assert.deepEqual(view.securityContext, { privileged: true, runAsUser: 0, runAsGroup: 0 });
  assert.deepEqual(view.volumeMounts, [{ name: "instance", mountPath: "/host", mountPropagation: "Bidirectional" }]);
  assert.deepEqual(podSpec.volumes.find((v: { name: string }) => v.name === "instance").hostPath, {
    path: "/var/lib/jr2/myinst",
    type: "DirectoryOrCreate",
  });
  assert.ok(!agent.volumeMounts.some((m: { name: string }) => m.name === "instance"));
  assert.equal(agent.securityContext.privileged, undefined);
  // The first converge of the Instance lists the view under its question.
  assert.match(
    w.err.join(""),
    /repo cache: this converge adds a privileged init container `view` to the DaemonSet myinst\/jr2-repo-cache/,
  );
  // Only `jr2 down` removes the view; the question says what another delete of the namespace leaves, and the fix.
  assert.match(
    w.err.join(""),
    /Only `jr2 down` removes it: when the namespace is deleted in another way, the mount stays on each node until the node restarts \(to remove it by hand, as root: `umount \/var\/lib\/jr2\/myinst\/view`, then `rmdir \/var\/lib\/jr2\/myinst\/view`\)/,
  );
  // Which node it writes for, and whose Repos it watches, come off the downward API.
  const env = Object.fromEntries(agent.env.map((e: { name: string }) => [e.name, e]));
  assert.deepEqual(env.NODE_NAME.valueFrom, { fieldRef: { fieldPath: "spec.nodeName" } });
  assert.deepEqual(env.JR2_NAMESPACE.valueFrom, { fieldRef: { fieldPath: "metadata.namespace" } });
  // Exactly the Sandbox nodes (ADR-0052): no placement configured, so no tolerations, and the one
  // label of the Kata case (ADR-0085: the world's node has jr2's Kata) — the agent lands where a
  // Sandbox lands.
  assert.equal(podSpec.tolerations, undefined);
  assert.deepEqual(podSpec.nodeSelector, { "katacontainers.io/kata-runtime": "true" });
  assert.match(w.err.join("\n"), /^sandbox nodes: kind-test-control-plane$/m);
  // It is an API client (its own status entry, the Repos, the pods on its node that mount a
  // cache and their Repo readiness gate, the credential Secret a Repo names) — read-mostly, and
  // never a creator or deleter of anything. Its write of pods/status is one that jr2-repo-gate
  // limits (ADR-0051), with no `get` on it: the agent patches with no read.
  assert.equal(podSpec.serviceAccountName, "jr2-repo-cache");
  assert.equal(podSpec.automountServiceAccountToken, true);
  assert.deepEqual(objects.Role!.rules, [
    { apiGroups: ["core.jr2.dev"], resources: ["repos"], verbs: ["get", "list", "watch"] },
    { apiGroups: ["core.jr2.dev"], resources: ["repos/status"], verbs: ["get", "patch", "update"] },
    { apiGroups: [""], resources: ["pods"], verbs: ["get", "list", "watch"] },
    { apiGroups: [""], resources: ["pods/status"], verbs: ["patch"] },
    { apiGroups: [""], resources: ["secrets"], verbs: ["get"] },
  ]);
  // Demand is a pod's mount, so the agent never reads a Sandbox — nor `status.node`, which is
  // published for a reader of the Sandbox, not for the agent.
  assert.ok(
    !objects.Role!.rules.some((r: { resources: string[] }) => r.resources.includes("sandboxes")),
    "the cache agent's Role names no Sandbox resource",
  );

  // Waited on and verified like every other layer: a DaemonSet that never scheduled is a data
  // plane every provision would park on.
  assert.ok(w.kube.rollouts.includes("myinst/daemonset/jr2-repo-cache"), `got: ${w.kube.rollouts.join(", ")}`);
  assert.match(w.err.join("\n"), /repo cache: verified — 1 pod\(s\) running ghcr\.io\/snapwich\/jr2-operator:/);
  assert.ok(!w.kube.deleted.some((d) => d.includes("jr2-repo-cache")), "nothing of its own is deleted");
  // The detector (ADR-0077): its exit message reaches the pod's status, where `jr2 up` reads it.
  assert.equal(agent.terminationMessagePolicy, "FallbackToLogsOnError");
});

test("a Sandbox node without Landlock: jr2 up refuses to converge and names the node, the reason and the fix (ADR-0077)", async () => {
  // The cache agent on each Sandbox node probes Landlock at start; without it, it exits with a
  // termination message and never gets Ready, so its rollout does not complete. The refusal is an
  // ordinary converge failure inside that wait: one list call of the DaemonSet's pods.
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  w.kube.rolloutFails.add("myinst/jr2-repo-cache");
  const agentPod = (name: string, node: string, message: string) => ({
    metadata: { name },
    spec: { nodeName: node, containers: [{ name: "agent", image: "op" }] },
    status: {
      phase: "Running",
      containerStatuses: [
        {
          name: "agent",
          ready: false,
          state: { waiting: { reason: "CrashLoopBackOff", message: "back-off 10s restarting failed container" } },
          lastState: { terminated: { reason: "Error", exitCode: 1, message } },
        },
      ],
    },
  });
  w.kube.failedPods["app=jr2-repo-cache"] = [
    agentPod(
      "jr2-repo-cache-a",
      "old-node",
      "no Landlock on node old-node: the kernel has no Landlock (ENOSYS) — jr2 needs Landlock on every Sandbox node (ADR-0077)",
    ),
    {
      metadata: { name: "jr2-repo-cache-b" },
      spec: { nodeName: "good-node" },
      status: { containerStatuses: [{ ready: true }] },
    },
  ];
  await assert.rejects(
    () => up(["--yes"], w.io),
    (err: Error) => {
      assert.match(err.message, /a Sandbox node has no Landlock, and jr2 needs it on every Sandbox node \(ADR-0077\)/);
      assert.match(err.message, /^ {2}old-node: the kernel has no Landlock \(ENOSYS\)$/m);
      assert.doesNotMatch(err.message, /good-node/, "a node with Landlock is not named");
      assert.match(err.message, /sandbox\.nodeSelector or a taint \(ADR-0052\), or enable Landlock/);
      assert.match(err.message, /run `jr2 up` again/);
      return true;
    },
  );
  // Nothing that comes after the cache agent was converged on a guess.
  assert.ok(!w.kube.rollouts.some((r) => r.includes("jr2-instance-harness")));
});

test("`sandbox.nodeSelector`/`tolerations` ride the cache agent verbatim, and the Sandbox nodes are reported (ADR-0052)", async () => {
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

  const podSpec = findRepoCache(w).DaemonSet!.spec.template.spec;
  // The Instance's own selector, and in the Kata case the label of jr2's Kata (ADR-0085).
  assert.deepEqual(podSpec.nodeSelector, { pool: "agents", "katacontainers.io/kata-runtime": "true" });
  assert.deepEqual(podSpec.tolerations, [{ key: "gpu", operator: "Exists", effect: "NoSchedule" }]);
  const err = w.err.join("\n");
  // The admitted pool joins the build set beside the Orchestrator's own node; the control plane,
  // tainted and untolerated, is not a platform this instance owes an image.
  assert.match(err, /platforms: linux\/amd64 \(from 2 schedulable node\(s\)\)/);
  assert.match(err, /^sandbox nodes: gpu-1$/m);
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
  assert.ok(findRepoCache(p).DaemonSet, "the data plane converges regardless");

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
  assert.doesNotMatch(q.err.join("\n"), /sandbox nodes|no Sandbox node/);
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
  assert.ok(findRepoCache(s).DaemonSet, "the data plane converges regardless");
  assert.deepEqual(findRepoCache(s).DaemonSet!.spec.template.spec.nodeSelector, { pool: "agents" });
});

test("the Orchestrator's Role reaches the Repo resources it creates", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);
  const list = w.kube.applied.find(isInstanceList)!;
  const items = (JSON.parse(list) as { items: Array<Record<string, any>> }).items;
  const role = items.find((i) => i.kind === "Role" && i.metadata.name === "jr2-orchestrator")!;
  const crds = role.rules.find((r: { apiGroups: string[] }) => r.apiGroups.includes("core.jr2.dev"));
  assert.ok(
    crds.resources.includes("repos"),
    `the Orchestrator creates, labels, and lists Repos (got: ${crds.resources})`,
  );
  // …and on Pods a read alone (ADR-0063): the Pod watch reads them, and the attach is the Harness's own
  // route, so `pods/exec` is not the Orchestrator's, nor `pods/status` or `pods/log`.
  const podRules = role.rules.filter((r: { resources: string[] }) => r.resources.some((x) => x.startsWith("pods")));
  assert.deepEqual(podRules, [{ apiGroups: [""], resources: ["pods"], verbs: ["get", "list", "watch"] }]);
  // agent-sandbox's Sandbox CRs, with no right to its status, and none on jr2's own Sandbox kind.
  assert.deepEqual(
    role.rules.find((r: { apiGroups: string[] }) => r.apiGroups.includes("agents.x-k8s.io")),
    {
      apiGroups: ["agents.x-k8s.io"],
      resources: ["sandboxes"],
      verbs: ["create", "get", "list", "watch", "patch", "delete"],
    },
  );
  assert.deepEqual(crds.resources, ["repos"]);
});

/** The agent-sandbox install, as applied: its List of objects. */
function agentSandboxApplied(w: World): Array<Record<string, any>> | undefined {
  const m = w.kube.applied.find((a) => a.includes('"jr2.dev/agent-sandbox":'));
  return m ? (JSON.parse(m) as { items: Array<Record<string, any>> }).items : undefined;
}

test("a first converge with a Workspace installs agent-sandbox and its two policies under the question, and proves jr2-repo-gate before the cache agent's right (ADR-0019, ADR-0051)", async () => {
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
  assert.match(said, /jr2-sandbox-created-once and jr2-repo-gate/);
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
    [
      ["jr2-sandbox-created-once", { matchExpressions: [{ key: "jr2.dev/instance", operator: "Exists" }] }],
      ["jr2-repo-gate", { matchExpressions: [{ key: "jr2.dev/instance", operator: "Exists" }] }],
    ],
  );
  // The proof: as jr2's own ServiceAccount, on the proof's own pod, before the instance List gives the cache agent
  // its right. Its objects go after it.
  assert.equal(w.kube.statusDryRuns.length, 1);
  assert.match(
    w.kube.statusDryRuns[0]!,
    /^system:serviceaccount:myinst:jr2-repo-gate-check myinst\/jr2-repo-gate-check /,
  );
  const proofObjects = w.kube.applied.findIndex((a) => a.includes('"name":"jr2-repo-gate-check"'));
  const instanceList = w.kube.applied.findIndex(isInstanceList);
  const policyApply = w.kube.applied.indexOf(policies);
  assert.ok(
    policyApply < proofObjects && proofObjects < instanceList,
    `policies, then the proof, then the right: ${[policyApply, proofObjects, instanceList]}`,
  );
  assert.ok(w.kube.deleted.includes("(manifest)"), "the proof's ServiceAccount and its Role go");
  // The proof passed, in one line, as each layer is narrated (ADR-0019).
  assert.match(said, /agent-sandbox: jr2-repo-gate is in force: a server-side dry run .* was denied/);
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
  assert.ok(w.kube.applied.some((a) => a.includes('"name":"jr2-repo-gate"')));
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

test("the proof of jr2-repo-gate needs no pod of the Custodian: with no Sandbox node, the converge goes on (ADR-0052, ADR-0051)", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  // No Sandbox node right now: the Custodian's DaemonSet has no pod, and a terminating one is no target either.
  w.kube.failedPods["app=jr2-custodian"] = [];
  assert.equal(await up(["--yes"], w.io), 0);
  assert.deepEqual(
    w.kube.statusDryRuns.map((d) => d.split(" ")[1]),
    ["myinst/jr2-repo-gate-check"],
    "the dry run writes to the proof's own pod",
  );
  assert.ok(!w.kube.deleted.includes("myinst/role/jr2-repo-cache"), "the cache agent keeps its Role");
  assert.match(w.err.join("\n"), /agent-sandbox: jr2-repo-gate is in force/);
});

test("jr2-repo-gate not seen in force: the converge stops before the cache agent's right, and removes the cache agent's Role (ADR-0051)", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  // A dry run that something else refuses: the proof cannot see the policy in force. (The admitted dry run, which
  // is tried again for 30 s, is `sandbox-policies.test.ts`'s.)
  w.kube.dryRunPatchStatus = async () => {
    throw new Error('admission webhook "other.example.com" denied the request: no');
  };
  await assert.rejects(up(["--yes"], w.io), (err: Error) => {
    assert.match(err.message, /jr2 cannot see its admission policy jr2-repo-gate in force/);
    assert.match(err.message, /other\.example\.com/);
    assert.match(err.message, /jr2 removed the cache agent's Role jr2-repo-cache/);
    return true;
  });
  assert.ok(w.kube.deleted.includes("myinst/role/jr2-repo-cache"));
  assert.equal(w.kube.applied.findIndex(isInstanceList), -1, "the cache agent's Role never got the right");
});

test("an Instance with no Workspace installs nothing of agent-sandbox and makes no proof", async () => {
  const w = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  w.kube.objects.delete("/customresourcedefinition/sandboxes.agents.x-k8s.io");
  w.kube.sandboxPolicies = false;
  assert.equal(await up(["--yes"], w.io), 0);
  assert.equal(agentSandboxApplied(w), undefined);
  assert.ok(!w.kube.applied.some((a) => a.includes('"name":"jr2-repo-gate"')));
  assert.deepEqual(w.kube.statusDryRuns, []);
});

test("no Machine composing a Sandbox → no cache agent, and a stale one is deleted on converge", async () => {
  // The switch converges both ways (ADR-0051): a Machine that dropped its `workspace()` leaves no
  // DaemonSet writing the node's disk — nor the ServiceAccount and Role that existed only for it.
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);
  assert.deepEqual(findRepoCache(w), {});
  assert.ok(!w.kube.rollouts.some((r) => r.includes("daemonset/")), "nothing to wait on");
  for (const kind of ["daemonset", "serviceaccount", "role", "rolebinding"]) {
    assert.ok(w.kube.deleted.includes(`myinst/${kind}/jr2-repo-cache`), `stale ${kind} deleted`);
  }
  assert.equal(imagesOf(w).operator !== undefined, true, "the operator layer still resolved its image");
});

test("operator.manage: false with a data plane still resolves the operator image — the cache agent runs it", async () => {
  // The controller loop may be somebody else's (manage: false), but the cache agent is THIS
  // instance's DaemonSet and it is the same binary — so the image is built, delivered, recorded,
  // and run, while the operator manifest itself stays untouched.
  const kit = await mkKit();
  const root = await withWorkspace(
    await mkInstance(`export default { name: "myinst", operator: { manage: false } };\n`),
  );
  const w = mkWorld(root, { kitDir: kit });
  assert.equal(await up(["--yes"], w.io), 0);

  assert.ok(!w.kube.applied.some((m) => m.includes("controller-manager")), "the operator layer is skipped");
  assert.match(w.err.join("\n"), /operator: skipped \(operator\.manage: false/);
  const built = w.built.find((b) => b.startsWith("build jr2-operator:"));
  assert.ok(built, `the operator image is built for the cache agent (got: ${w.built.join(", ")})`);
  const ref = built.slice("build ".length);
  assert.equal(imagesOf(w).operator, ref, "…and recorded, so the next converge can skip the build");
  assert.equal(findRepoCache(w).DaemonSet!.spec.template.spec.containers[0].image, ref);
});

test("live workspaces on an older image are reported, and nothing re-images them", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  w.kube.sandboxes = [
    { metadata: { name: "ws-1" }, spec: { image: "jr2-sandbox-myinst-default:0ldc0ntent" } },
    { metadata: { name: "ws-2" }, spec: { image: "jr2-sandbox-myinst-default:0ldc0ntent" } },
  ];
  assert.equal(await up(["--yes"], w.io), 0);
  assert.match(w.err.join("\n"), /2 running workspace\(s\) keep `jr2-sandbox-myinst-default:0ldc0ntent`/);
  assert.match(w.err.join("\n"), /delete those runs to re-image/);
  assert.ok(!w.kube.deleted.some((d) => d.includes("ws-")), "a running Workspace is never touched (ADR-0021)");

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
    said.indexOf("assembly: publishing") > said.indexOf("instance effector:"),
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
  // A publish rolls no pod, so `jr2-images` and `jr2-held` reach the process on the kubelet's
  // period. The PUT waits for the digests `GET /assembly` reports to be the applied ones.
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const saved = { ...MAP_PROPAGATION };
  MAP_PROPAGATION.stepMs = 1;
  try {
    const w = mkWorld(root);
    // The first two reads see the old held manifests; the third sees this converge's.
    w.orchestrator.mounts = (n) => (n < 2 ? { ...appliedMounts(w), "jr2-held": "0ld" } : appliedMounts(w));
    assert.equal(await up(["--yes"], w.io), 0);
    assert.deepEqual(
      w.orchestrator.requests.map((r) => r.method),
      ["GET", "GET", "GET", "PUT"],
      "the PUT waits for the mount",
    );
    assert.match(w.err.join("\n"), /assembly: waiting for the kubelet to deliver jr2-held to the Orchestrator/);
    assert.deepEqual(Object.keys(appliedMounts(w)).sort(), [
      "jr2-caller-digests",
      "jr2-held",
      "jr2-hook-digests",
      "jr2-images",
    ]);

    // A mount that never refreshes refuses the converge, and nothing is sent.
    MAP_PROPAGATION.budgetMs = 5;
    const never = mkWorld(root);
    never.orchestrator.mounts = () => ({ ...appliedMounts(never), "jr2-images": "0ld", "jr2-held": "0ld" });
    assert.equal(await up(["--yes"], never.io), 1);
    assert.deepEqual(never.orchestrator.puts, []);
    assert.match(
      never.err.join("\n"),
      /refusing: after 0s the Orchestrator still reads an older jr2-images, jr2-held from its mount — the kubelet has not refreshed it; nothing was published, and the previous Assembly is still current\. Run `jr2 up` again/,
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
    imageFiles: docker("create"),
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

  // The ADR-0013 boundary: harness env lands in its OWN Secret — the Harness container envFroms
  // jr2-harness-env, and the Instance token/signing key must be unreachable from Agent code.
  const harnessEnv = items.find((i) => i.kind === "Secret" && i.metadata.name === "jr2-harness-env")!;
  assert.ok(harnessEnv, "a separate jr2-harness-env Secret is applied");
  assert.equal(harnessEnv.stringData.API_KEY, "k123", "config env values materialize there");
  assert.equal(instance.stringData.API_KEY, undefined, "…and not beside the Instance token");
  assert.equal(harnessEnv.stringData.JR2_INSTANCE_TOKEN, undefined, "the token never rides the harness Secret");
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
const MCP_CONFIG =
  `export default { name: "myinst", secrets: [{ name: "SLACK_TOKEN", value: "xoxb-the-real-token" }], ` +
  `mcp: { slack: { url: "https://mcp.slack.example/mcp", secret: "SLACK_TOKEN", timeout: "90s" } } };\n`;
const mcpAdvisor = (tools: string[] | "*"): Record<string, FixtureAgent> => ({
  advisor: { model: "vllm/qwen-x", workspace: "none", mcp: [{ server: "slack", tools }] },
});

test("an MCP server's secret is held where its Agents run, the ConfigMap names the server, and a check pod lists its tools first (ADR-0079)", async () => {
  const root = await mkInstance(MCP_CONFIG, "myinst", mcpAdvisor(["post"]));
  const w = mkWorld(root);
  w.kube.checkAnswers["mcp=slack"] = 'listed=["post","read"]';
  let hostFetched = false;
  const orchestrator = w.io.fetch!;
  w.io.fetch = (url, init) => {
    if (url.includes("mcp.slack.example")) hostFetched = true;
    return orchestrator(url, init);
  };
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  assert.equal(hostFetched, false, "the host never calls the server");
  assert.match(
    w.err.join("\n"),
    /mcp: listing the tools of "slack" at https:\/\/mcp\.slack\.example\/mcp on the Instance Harness, through the Custodian, which holds SLACK_TOKEN, with its Stand-in/,
  );
  assert.match(w.err.join("\n"), /mcp: "slack" lists 2 tool\(s\); every allowlisted name is there/);
  assert.match(w.err.join("\n"), /the Instance Harness: Custodian holds SLACK_TOKEN \(mcp slack\)/);

  // The check pod: the server after the models in its argv, its harness config carries `mcp`, and
  // the Custodian holds the server's secret for its slot as it does for the Instance Harness.
  const seen = w.kube.checkPodsSeen.at(-1)!;
  const command = seen.pod.spec.containers[0].command as string[];
  assert.deepEqual(command.slice(command.indexOf(PREFLIGHT_MCP_ARG)), ["--mcp", "slack"]);
  const checkList = (JSON.parse(seen.appliedBefore.at(-1)!) as { items: Array<Record<string, any>> }).items;
  const checkCm = checkList.find((i) => i.kind === "ConfigMap" && i.data?.["harness.json"] !== undefined)!;
  assert.deepEqual(JSON.parse(checkCm.data["harness.json"]).mcp, {
    slack: { url: "https://mcp.slack.example/mcp", secret: "SLACK_TOKEN", timeoutMs: 90_000 },
  });
  const env = seen.pod.spec.containers[0].env as Array<{ name: string }>;
  assert.ok(
    env.some((e) => e.name === "SLACK_TOKEN"),
    "the check container holds the Stand-in, in env",
  );

  const items = (JSON.parse(w.kube.applied.find(isInstanceList)!) as { items: Array<Record<string, any>> }).items;
  const heldCm = items.find((i) => i.kind === "ConfigMap" && i.metadata.name === "jr2-held")!;
  assert.deepEqual((JSON.parse(heldCm.data["held-instance.json"]) as HeldManifest).secrets, [
    {
      name: "SLACK_TOKEN",
      source: { kind: "literal" },
      hosts: [{ host: "mcp.slack.example", port: 443, leaf: leafStem("mcp.slack.example", 443) }],
      headers: ["authorization"],
    },
  ]);
  const cm = items.find((i) => i.kind === "ConfigMap" && i.metadata.name === "jr2-harness")!;
  assert.deepEqual(JSON.parse(cm.data["harness.json"]).mcp, {
    slack: { url: "https://mcp.slack.example/mcp", secret: "SLACK_TOKEN", timeoutMs: 90_000 },
  });
  for (const cmItem of items.filter((i) => i.kind === "ConfigMap")) {
    assert.ok(!JSON.stringify(cmItem).includes("xoxb-the-real-token"), `no value in ${cmItem.metadata.name}`);
  }
  for (const line of w.err) assert.ok(!line.includes("xoxb-the-real-token"), "names, never a value");
});

test("jr2 up refuses an allowlisted tool the server does not list, fails on a refusal, and warns on no answer (ADR-0079)", async () => {
  const missing = mkWorld(await mkInstance(MCP_CONFIG, "myinst", mcpAdvisor(["post", "delete"])));
  missing.kube.checkAnswers["mcp=slack"] = 'listed=["post","read"]';
  await assert.rejects(
    up(["--yes"], missing.io),
    /mcp: workflow "work": Agent "advisor" allowlists the tool "delete", which "slack" does not list — it lists: post, read/,
  );
  assert.equal(missing.kube.applied.find(isInstanceList), undefined, "nothing the Instance reads is applied");

  const refused = mkWorld(await mkInstance(MCP_CONFIG, "myinst", mcpAdvisor(["post"])));
  refused.kube.checkAnswers["mcp=slack"] = "refused=403";
  await assert.rejects(
    up(["--yes"], refused.io),
    /mcp: "slack" at https:\/\/mcp\.slack\.example\/mcp refused the request from a pod on the Instance Harness \(HTTP 403\) — a wrong or expired value of SLACK_TOKEN, or a binding of it/,
  );

  const down = mkWorld(await mkInstance(MCP_CONFIG, "myinst", mcpAdvisor(["post"])));
  down.kube.checkAnswers["mcp=slack"] = "warn=connect ECONNREFUSED";
  assert.equal(await up(["--yes"], down.io), 0, down.err.join("\n"));
  assert.match(
    down.err.join("\n"),
    /warning: mcp: "slack" at https:\/\/mcp\.slack\.example\/mcp did not answer from a pod on the Instance Harness \(connect ECONNREFUSED\)/,
  );

  // Skipped: one warning line names the models and the servers it did not check.
  const skipped = mkWorld(await mkInstance(MCP_CONFIG, "myinst", mcpAdvisor(["delete"])));
  assert.equal(await up(["--yes", "--skip-provider-preflight"], skipped.io), 0, skipped.err.join("\n"));
  const skipLines = skipped.err.filter((l) => l.includes("--skip-provider-preflight"));
  assert.equal(skipLines.length, 1, skipLines.join("\n"));
  assert.match(
    skipLines[0]!,
    /warning: provider: preflight skipped \(--skip-provider-preflight\) — these models were not checked: vllm\/qwen-x; these MCP servers' tool lists were not checked: slack/,
  );
});

test("a changed mcp block rolls the Instance Harness: its pod template carries the harness config's digest (ADR-0079)", async () => {
  const templateDigest = async (config: string) => {
    const w = mkWorld(await mkInstance(config, "myinst", mcpAdvisor("*")));
    assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
    const items = (
      JSON.parse(w.kube.applied.find((m) => m.includes(`"kind":"StatefulSet"`))!) as {
        items: Array<Record<string, any>>;
      }
    ).items;
    const sts = items.find((i) => i.kind === "StatefulSet")!;
    return sts.spec.template.metadata.annotations[ANNOTATION_HARNESS_CONFIG_DIGEST] as string;
  };
  const before = await templateDigest(MCP_CONFIG);
  assert.equal(await templateDigest(MCP_CONFIG), before, "the same config, the same digest");
  const longer = await templateDigest(MCP_CONFIG.replace(`timeout: "90s"`, `timeout: "120s"`));
  assert.notEqual(longer, before);
  const added = await templateDigest(MCP_CONFIG.replace(` } } };`, ` }, notes: { command: "notes-mcp" } } };`));
  assert.notEqual(added, before);
});

test("the MCP check's lines: the CLI reads what the Harness writes, and holds each list to the allowlists (ADR-0079)", () => {
  assert.equal(CHECK_MCP_SECONDS, harnessLines.PREFLIGHT_MCP_BUDGET_SECONDS, "one budget for each server");
  assert.equal(PREFLIGHT_MCP_ARG, harnessLines.PREFLIGHT_MCP_ARG);
  const output = [
    "noise",
    "jr2.preflight mcp=slack start",
    harnessLines.mcpPreflightLine("slack", { kind: "listed", tools: ["a.b", "post"] }),
    harnessLines.mcpPreflightLine("down", { kind: "warn", reason: "connect\nECONNREFUSED" }),
    harnessLines.mcpPreflightLine("gone", { kind: "refused", reason: "401" }),
    "jr2.preflight mcp=bent listed=not json",
  ].join("\n");
  assert.deepEqual(
    [...mcpCheckVerdicts(output)],
    [
      ["slack", { kind: "listed", tools: ["a.b", "post"] }],
      ["down", { kind: "warn", reason: "connect ECONNREFUSED" }],
      ["gone", { kind: "refused", reason: "401" }],
      [
        "bent",
        { kind: "fault", reason: "the check wrote a tool list that is not a JSON list of names — a jr2 defect" },
      ],
    ],
  );
  const slack = { server: "slack", url: "https://mcp.slack.example/mcp", secret: "SLACK_TOKEN" };
  const uses = [
    { workflow: "t", slot: "coder", server: "slack", tools: ["post", "delete"] },
    { workflow: "t", slot: "triage", server: "slack", tools: ["delete"] },
    { workflow: "t", slot: "all", server: "slack", tools: "*" as const },
    { workflow: "t", slot: "other", server: "notes", tools: ["x"] },
  ];
  assert.deepEqual(mcpVerdictLines(slack, { kind: "listed", tools: ["post", "read"] }, uses, "the Sandbox nodes"), {
    said: [],
    faults: [
      'mcp: workflow "t": Agent "coder", workflow "t": Agent "triage" allowlists the tool "delete", which "slack" ' +
        "does not list — it lists: post, read (ADR-0079)",
    ],
  });
  assert.deepEqual(
    mcpVerdictLines(slack, { kind: "listed", tools: ["delete", "post"] }, uses, "the Sandbox nodes").faults,
    [],
  );
  const open = { server: "open", url: "https://mcp.example/mcp" };
  assert.match(
    mcpVerdictLines(open, { kind: "refused", reason: "401" }, uses, "the Sandbox nodes").faults[0]!,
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
  const [checkPod, ...rest] = checkPodsOf(config, walk, [
    { pod, manifest: { version: 1, secrets: [binding] }, values: {} } as never,
  ]);
  assert.equal(rest.length, 0);
  assert.deepEqual(checkPod!.mcp, [
    { server: "open", url: "https://open.example/mcp" },
    { server: "slack", url: "https://mcp.slack.example/mcp", secret: "SLACK_TOKEN" },
  ]);
  assert.deepEqual(
    checkPod!.manifest.secrets.map((s) => s.name),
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

test("provider apiKey is a held secret: the Custodian's Secret holds it, the Harness's never does (ADR-0059)", async () => {
  const root = await mkInstance(
    `export default { name: "myinst", harness: { provider: { id: "vllm", api: "openai-completions", baseUrl: "https://10.0.0.5:8000/v1", apiKey: "sk-secret", contextWindow: 131072, maxTokens: 32768, models: { "qwen-x": { contextWindow: 40960 } } } } };\n`,
    "myinst",
    VLLM_ADVISOR,
  );
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);

  const list = w.kube.applied.find(isInstanceList)!;
  const items = (JSON.parse(list) as { items: Array<Record<string, any>> }).items;
  const harnessEnv = items.find((i) => i.kind === "Secret" && i.metadata.name === "jr2-harness-env")!;
  assert.equal(harnessEnv.stringData.JR2_PROVIDER_API_KEY, undefined, "the Agent can read that Secret");
  // The pod whose Agent names the provider holds it: the Instance Harness's own Secret.
  const held = items.find((i) => i.kind === "Secret" && i.metadata.name === "jr2-held-secrets-instance")!;
  assert.deepEqual(held.stringData, { JR2_PROVIDER_API_KEY: "sk-secret" }, "written as given, no newline added");
  assert.equal(held.metadata.labels["jr2.dev/held-pod"], "instance");

  // The binding: the endpoint's own host and port, the default credential headers.
  const heldCm = items.find((i) => i.kind === "ConfigMap" && i.metadata.name === "jr2-held")!;
  const manifest = JSON.parse(heldCm.data["held-instance.json"]) as HeldManifest;
  assert.deepEqual(manifest.secrets, [
    {
      name: "JR2_PROVIDER_API_KEY",
      source: { kind: "literal" },
      hosts: [{ host: "10.0.0.5", port: 8000, leaf: leafStem("10.0.0.5", 8000) }],
      headers: ["authorization", "x-api-key", "x-goog-api-key", "api-key"],
    },
  ]);
  // A leaf for that target and for jr2's own name (ADR-0084), from a CA no pod mounts; the CA's key
  // rides only its own Secret.
  const tls = items.find((i) => i.kind === "Secret" && i.metadata.name === "jr2-held-tls")!;
  assert.deepEqual(
    Object.keys(tls.stringData).sort(),
    [
      `${leafStem("10.0.0.5", 8000)}.crt`,
      `${leafStem("10.0.0.5", 8000)}.key`,
      `${leafStem("custodian.jr2.internal", 443)}.crt`,
      `${leafStem("custodian.jr2.internal", 443)}.key`,
    ].sort(),
  );
  const ca = items.find((i) => i.kind === "Secret" && i.metadata.name === "jr2-held-ca")!;
  assert.ok(
    new X509Certificate(tls.stringData[`${leafStem("10.0.0.5", 8000)}.crt`]).verify(
      new X509Certificate(ca.stringData["ca.crt"]).publicKey,
    ),
  );
  assert.match(w.err.join("\n"), /held secret JR2_PROVIDER_API_KEY → 10\.0\.0\.5:8000 \(literal\)/);
  for (const line of w.err) assert.ok(!line.includes("sk-secret"), "the converge narrates names, never a value");

  const cm = items.find((i) => i.kind === "ConfigMap" && i.metadata.name === "jr2-harness")!;
  for (const cmItem of items.filter((i) => i.kind === "ConfigMap")) {
    assert.ok(
      !JSON.stringify(cmItem).includes("sk-secret"),
      `the key never lands in a ConfigMap (${cmItem.metadata.name})`,
    );
  }
  assert.match(cm.data["harness.json"], /baseUrl/, "the rest of the provider config does ride the ConfigMap");
  // Token limits are model properties, not credentials — they DO ride the ConfigMap.
  const spec = JSON.parse(cm.data["harness.json"]) as { provider: Record<string, unknown>; agents?: unknown };
  assert.equal(spec.provider.contextWindow, 131072);
  assert.equal(spec.provider.maxTokens, 32768);
  assert.deepEqual(spec.provider.models, { "qwen-x": { contextWindow: 40960 } });
  // What this ConfigMap is NOT any more (ADR-0049): a roster. The definition rides each Turn, so
  // deployment facts are all that is left to mount.
  assert.equal(spec.agents, undefined, "no Agent roster rides the deployment");

  // No caBundle: no jr2-ca, held secret or not (ADR-0020). Each Harness pod's bundles are in its own
  // trust ConfigMap, and the Custodian's upstream.crt in its own.
  assert.ok(!w.kube.applied.some((m) => m.includes(`"name":"jr2-ca"`)), "no jr2-ca without a caBundle");
  assert.ok(w.kube.deleted.includes("myinst/configmap/jr2-ca"), "a jr2-ca of an earlier converge goes");
  // The Orchestrator's trust texts of each Sandbox on the Fence: the roots and no jr2 CA.
  const fence = JSON.parse(w.kube.applied.find((m) => m.includes(`"name":"jr2-fence"`))!);
  assert.ok(fence.data["upstream.crt"].includes("BEGIN CERTIFICATE"), "the roots");
  assert.ok(
    !fence.data["upstream.crt"].includes(ca.stringData["ca.crt"]),
    "the Custodian never trusts its own CA upstream",
  );
  assert.equal(fence.data["ca.crt"], undefined, "no caBundle, no ca.crt");
  assert.deepEqual(w.kube.serverSide, ["jr2-fence"]);
});

test("the CA is kept, a leaf that still fits is reused, and a converge holding nothing drops the Custodian's Secrets", async () => {
  const config = `export default { name: "myinst", harness: { provider: { id: "vllm", api: "openai-completions", baseUrl: "https://llm.corp.example/v1", apiKey: "sk-1" } } };\n`;
  const root = await mkInstance(config, "myinst", VLLM_ADVISOR);
  const first = mkWorld(root);
  assert.equal(await up(["--yes"], first.io), 0);
  const items = (JSON.parse(first.kube.applied.find(isInstanceList)!) as { items: Array<Record<string, any>> }).items;
  const ca = items.find((i) => i.metadata.name === "jr2-held-ca")!;
  const tls = items.find((i) => i.metadata.name === "jr2-held-tls")!;

  // The next converge finds both in the cluster: same CA, same leaf.
  const second = mkWorld(root);
  const b64 = (data: Record<string, string>) =>
    Object.fromEntries(Object.entries(data).map(([k, v]) => [k, Buffer.from(v).toString("base64")]));
  second.kube.set("myinst", "secret", "jr2-held-ca", { data: b64(ca.stringData) } as never);
  second.kube.set("myinst", "secret", "jr2-held-tls", { data: b64(tls.stringData) } as never);
  assert.equal(await up(["--yes"], second.io), 0);
  const again = (JSON.parse(second.kube.applied.find(isInstanceList)!) as { items: Array<Record<string, any>> }).items;
  assert.deepEqual(again.find((i) => i.metadata.name === "jr2-held-ca")!.stringData, ca.stringData);
  assert.deepEqual(again.find((i) => i.metadata.name === "jr2-held-tls")!.stringData, tls.stringData);

  // Nothing held: each pod's values and the leaves go; the CA stays for the next time.
  const none = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  none.kube.set("myinst", "secret", "jr2-held-secrets-instance", {
    metadata: { name: "jr2-held-secrets-instance", labels: { "jr2.dev/held-pod": "instance" } },
  });
  assert.equal(await up(["--yes"], none.io), 0);
  assert.ok(none.kube.deleted.includes("myinst/secret/jr2-held-secrets-instance"));
  assert.ok(none.kube.deleted.includes("myinst/secret/jr2-held-tls"));
  assert.ok(!none.kube.deleted.includes("myinst/secret/jr2-held-ca"));
  const cm = (JSON.parse(none.kube.applied.find(isInstanceList)!) as { items: Array<Record<string, any>> }).items.find(
    (i) => i.kind === "ConfigMap" && i.metadata.name === "jr2-held",
  )!;
  assert.deepEqual(cm.data ?? {}, {}, "the ConfigMap is applied always — here with no Harness pod to hold for");
  // No Instance Harness: the objects of its Custodian of before the Fence go.
  assert.ok(none.kube.deleted.includes("myinst/configmap/jr2-held-custodian"));
  assert.ok(!none.kube.applied.some((m) => m.includes(`"jr2-held-custodian"`)), "nothing rendered for no pod");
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
  // custom provider's key is held as JR2_PROVIDER_API_KEY, and it is no model key, so R1 is silent.
  const config = (envFrom: string) =>
    `export default { name: "myinst", harness: { envFrom: [${envFrom}], provider: { id: "vllm", ` +
    `api: "openai-completions", baseUrl: "https://llm.corp.example/v1", apiKey: "sk-provider-value" } } };\n`;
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
      // A JR2_ name from envFrom is refused first: JR2_ names are jr2's own (ADR-0076). R14 for a
      // held name of the user's own is the test below.
      assert.match(err.message, /harness\.envFrom\[1\] loads Secret "keys", which carries JR2_PROVIDER_API_KEY/);
      assert.match(err.message, /JR2_ names are jr2's own/);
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

test("caBundle: the PEM rides a jr2-ca ConfigMap and the provider preflight; a missing file fails loudly", async () => {
  const config =
    `export default { name: "myinst", egress: ["vllm.internal"], harness: { caBundle: "ca.crt", ` +
    `provider: { id: "vllm", api: "openai-completions", baseUrl: "https://vllm.internal/v1" } } };\n`;
  const pem = "-----BEGIN CERTIFICATE-----\nfake\n-----END CERTIFICATE-----\n";

  const root = await mkInstance(config, "myinst", { coder: { model: "vllm/qwen-x", workspace: "none" } });
  await writeFile(join(root, "ca.crt"), pem);
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);

  // A ConfigMap, not a Secret — CA certs are public data (ADR-0020). Its own manifest, applied
  // server-side and FIRST, and it holds the caBundle alone: a held secret adds nothing to it.
  const cm = JSON.parse(w.kube.applied[w.kube.applied.findIndex((m) => m.includes(`"name":"jr2-ca"`))]!);
  assert.equal(cm.kind, "ConfigMap");
  assert.deepEqual(cm.data, { "ca.crt": pem });
  assert.ok(!w.kube.deleted.includes("myinst/configmap/jr2-ca"));
  assert.ok(
    w.kube.applied.findIndex((m) => m.includes(`"name":"jr2-ca"`)) < w.kube.applied.findIndex(isInstanceList),
    "the trust exists before any pod of the Instance that mounts it",
  );
  // The check pod trusts the same files the Harness will — else it fails where pods succeed: the
  // caBundle and the Instance's CA (`extra.crt`), and the caBundle itself as `ca.crt`.
  const checkSpec = w.kube.checkPodsSeen[0]!.pod.spec;
  const caEnv = checkSpec.containers[0].env.find((e: { name: string }) => e.name === "NODE_EXTRA_CA_CERTS");
  assert.equal(caEnv?.value, "/etc/jr2/ca/extra.crt");
  // …from its own copy of the trust, written for its life (ADR-0019).
  const own = `${w.kube.checkPodsSeen[0]!.pod.metadata.name}-trust`;
  const sources = checkSpec.volumes.find((v: { name: string }) => v.name === "ca").projected.sources;
  assert.deepEqual(
    sources.map((x: { configMap: { name: string } }) => x.configMap.name),
    [own, own],
  );
  const trust = appliedObjects(w).get(`ConfigMap/${own}`)!;
  assert.equal(trust.data["ca.crt"], pem);
  assert.ok(trust.data["extra.crt"].startsWith(pem), "the caBundle, then the Instance's CA");

  const missing = mkWorld(await mkInstance(config, "missing"));
  await assert.rejects(() => up(["--yes"], missing.io), /caBundle.*relative to the instance folder/s);
});

test("egress (ADR-0084): each pod's held manifest carries its Egress list, reported per pod; a keyless endpoint with no entry refuses", async () => {
  const provider = `provider: { id: "vllm", api: "openai-completions", baseUrl: "http://10.0.0.5:8000/v1" }`;
  const config = `export default { name: "myinst", egress: ["github.com", "10.0.0.5:8000"], harness: { ${provider} } };\n`;
  const root = await mkInstance(config, "myinst", { coder: { model: "vllm/qwen-x", workspace: "none" } });
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  // The Instance Harness takes no entry of the author's: only the host it needs, from the list.
  assert.match(w.err.join("\n"), /the Instance Harness: Egress list Tunneled 10\.0\.0\.5:8000/);
  const items = (JSON.parse(w.kube.applied.find(isInstanceList)!) as { items: Array<Record<string, any>> }).items;
  const heldCm = items.find((i) => i.kind === "ConfigMap" && i.metadata.name === "jr2-held")!;
  assert.deepEqual((JSON.parse(heldCm.data["held-instance.json"]) as HeldManifest).egress, [
    { host: "10.0.0.5", port: 8000, match: "address", intercept: false, from: ["entry"] },
  ]);
  // A check pod reaches what each pod of its class reaches: the rules of both, once.
  const rules = (pod: string, host: string) => ({
    ...heldPod(pod, []),
    manifest: {
      version: 1 as const,
      secrets: [],
      egress: [{ host, port: 443, match: "name" as const, intercept: false, from: ["entry" as const] }],
    },
  });
  const [check] = checkPodsOf({}, walkOf(["openai/gpt-x"], ["openai/gpt-x"]), [
    rules(WS_POD, "github.com"),
    rules("instance", "api.openai.com"),
  ]);
  assert.deepEqual(
    check?.manifest.egress.map((r) => r.host),
    ["github.com", "api.openai.com"],
  );

  const bare = `export default { name: "myinst", harness: { ${provider} } };\n`;
  const refused = mkWorld(await mkInstance(bare, "myinst", { coder: { model: "vllm/qwen-x", workspace: "none" } }));
  await assert.rejects(
    () => up(["--yes"], refused.io),
    /the Instance Harness reaches 10\.0\.0\.5:8000 for the "vllm\/…" models .* add egress: \["10\.0\.0\.5:8000"\]/,
  );
  assert.ok(!refused.kube.applied.some(isInstanceList), "nothing of the Instance is applied");
});

test("no caBundle → no jr2-ca ConfigMap, and one that an earlier converge applied is deleted", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);
  assert.ok(!w.kube.applied.some((m) => m.includes(`"name":"jr2-ca"`)));
  assert.ok(w.kube.deleted.includes("myinst/configmap/jr2-ca"));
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

test("provider preflight: the custom provider's models go the same path, its key held and never in a pod spec", async () => {
  const config =
    `export default { name: "myinst", harness: { ` +
    `provider: { id: "vllm", api: "openai-completions", baseUrl: "https://vllm.lan:8000/v1", apiKey: "sk-vllm-real" } } };\n`;
  // Two slots on the endpoint, one repeat, one on another provider: each DISTINCT model is checked.
  const agents: Record<string, FixtureAgent> = {
    coder: { model: "vllm/qwen-x", workspace: "none" },
    reviewer: { model: "vllm/qwen-small", workspace: "none" },
    scribe: { model: "vllm/qwen-x", workspace: "none" },
    judge: { model: "anthropic/claude-haiku-5-5", workspace: "none" },
  };
  const ok = mkWorld(await mkInstance(config, "myinst", agents));
  assert.equal(await up(["--yes"], ok.io), 0);
  const { pod } = ok.kube.checkPodsSeen[0]!;
  // In the walk's order (sorted), each once.
  assert.deepEqual(pod.spec.containers[0].command.slice(4), [
    "anthropic/claude-haiku-5-5",
    "vllm/qwen-small",
    "vllm/qwen-x",
  ]);
  const env = pod.spec.containers[0].env as Array<{ name: string; value?: string; valueFrom?: any }>;
  // The check pod's own secret Stand-in (ADR-0019, ADR-0059): in its env by reference to its own
  // Stand-in Secret, never a value in the pod spec, and never the public form.
  const providerEnv = env.find((e) => e.name === "JR2_PROVIDER_API_KEY")!;
  assert.equal(providerEnv.value, undefined);
  assert.deepEqual(providerEnv.valueFrom, {
    secretKeyRef: { name: `${pod.metadata.name}-standins`, key: "standin-JR2_PROVIDER_API_KEY" },
  });
  const objects = appliedObjects(ok);
  const standIns = objects.get(`Secret/${pod.metadata.name}-standins`)!;
  const standIn = Buffer.from(standIns.data["standin-JR2_PROVIDER_API_KEY"], "base64").toString();
  assert.match(standIn, /^jr2-held-JR2_PROVIDER_API_KEY\.[A-Za-z0-9_-]{43}$/);
  // The key is in slot 1's Secret, which the Custodian alone reads, for the check pod's life — not
  // in its pod spec, argv or script, and not in its Stand-in Secret.
  const slot = readSlotSecret(objects.get("Secret/jr2-custodian-slot-1")!.data);
  assert.deepEqual(slot.spec.owner, { pod: pod.metadata.name });
  assert.equal(slot.spec.heldPod, undefined, "the slot holds the value itself");
  assert.equal(slot.files.get("values/JR2_PROVIDER_API_KEY")!.toString(), "sk-vllm-real");
  assert.equal(slot.files.get("values/JR2_PROVIDER_API_KEY.standin")!.toString(), standIn);
  assert.ok(!JSON.stringify(pod).includes("sk-vllm-real"));
  assert.ok(ok.kube.deleted.includes("myinst/secret/jr2-custodian-slot-1"), "and it goes after the check");
  assert.ok(
    ok.orchestrator.slotPosts.some((p) => p.slot === 1),
    "its rules were made live first",
  );
  assert.match(
    ok.err.join("\n"),
    /provider: checking vllm\/qwen-small, vllm\/qwen-x on the Instance Harness, through the Custodian, which holds JR2_PROVIDER_API_KEY for vllm\.lan:8000/,
  );

  const bad = mkWorld(await mkInstance(config, "bad", agents));
  bad.kube.checkAnswers["vllm/qwen-small"] = 'fault=the answer carried no tool call (stop reason "length")';
  await assert.rejects(
    () => up(["--yes"], bad.io),
    (err: Error) => {
      assert.match(err.message, /^provider preflight failed for model "vllm\/qwen-small" against vllm\.lan:8000/);
      for (const hint of [
        /localhost never works from a pod/,
        /exactly what the endpoint serves/,
        /--enable-auto-tool-choice and a matching --tool-call-parser/,
        /stop reason "length" means the model ran out of tokens/,
        /held secret JR2_PROVIDER_API_KEY may be wrong/,
      ])
        assert.match(err.message, hint);
      assert.ok(!/add its key to `secrets`/.test(err.message), "a custom provider's key is optional");
      return true;
    },
  );
});

test("provider preflight: the custom provider's refused key lists the key first, and not the reach", async () => {
  const config =
    `export default { name: "myinst", harness: { ` +
    `provider: { id: "vllm", api: "openai-completions", baseUrl: "https://vllm.lan:8000/v1", apiKey: "sk-vllm-real" } } };\n`;
  const w = mkWorld(await mkInstance(config, "myinst", { coder: { model: "vllm/qwen-x", workspace: "none" } }));
  w.kube.checkAnswers["vllm/qwen-x"] =
    "fault=openai-completions call to https://vllm.lan:8000/v1 failed: 401 Unauthorized";
  await assert.rejects(
    () => up(["--yes"], w.io),
    (err: Error) => {
      const lines = err.message.split("\n").slice(1);
      assert.match(lines[0]!, /^ {2}- the held secret JR2_PROVIDER_API_KEY may be wrong/);
      assert.ok(!lines.some((l) => /localhost never works/.test(l)));
      return true;
    },
  );
});

test("provider preflight: configured but no carried Agent names its models → skipped, not a silent pass", async () => {
  const config =
    `export default { name: "myinst", harness: { ` +
    `provider: { id: "vllm", api: "openai-completions", baseUrl: "http://10.0.0.5:8000/v1" } } };\n`;
  const w = mkWorld(await mkInstance(config, "myinst", { judge: { model: "anthropic/claude-x", workspace: "none" } }));
  assert.equal(await up(["--yes"], w.io), 0);
  assert.ok(!w.kube.checkPodsSeen[0]!.pod.spec.containers[0].command.some((m: string) => m.startsWith("vllm/")));
  assert.match(w.err.join("\n"), /no carried Agent names a "vllm\/…" model/);
});

// --- the catalog provider preflight (ADR-0019, ADR-0059) -----------------------------------------

/** A held pod as `resolveHeld` makes it: its key, and the bindings of the names it holds. */
function heldPod(pod: string, names: string[], hosts: Record<string, string> = {}) {
  return {
    pod,
    manifest: {
      version: 1 as const,
      egress: [],
      secrets: names.map((name) => ({
        name,
        source: { kind: "literal" as const },
        hosts: [{ host: hosts[name] ?? "api.anthropic.com", port: 443, leaf: "l" }],
        headers: ["x-api-key"],
      })),
    },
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

test("checkPodsOf: every model a Harness pod runs, in one check pod with the Sandbox placement, with the keys a pod holds (ADR-0084)", () => {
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
  // Every Harness pod is on the Fence on a Sandbox node, the Instance Harness too: one check pod.
  assert.deepEqual(
    listed.map((p) => [p.where, p.placement, p.manifest.secrets.map((b) => b.name)]),
    [["the Sandbox nodes and the Instance Harness", { nodeSelector: { pool: "sandbox" } }, ["ANTHROPIC_API_KEY"]]],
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
      // The custom provider goes the same way; it has no key here (`apiKey` is optional).
      ["vllm", ["vllm/qwen-x"], [], ["10.0.0.5:8000"]],
      ["antropic", ["antropic/typo"], [], []],
    ],
  );
});

test("checkPodsOf: one check pod when the Sandbox nodes have no predicate of their own, and a gateway is the host", () => {
  const listed = checkPodsOf(
    { harness: { catalog: { anthropic: { baseUrl: "https://litellm.corp.example" } } } },
    walkOf(["anthropic/claude-sonnet-5-5"], ["anthropic/claude-haiku-5-5"]),
    [],
  );
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.where, "the Sandbox nodes and the Instance Harness");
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
  const output = ["noise", ...verdicts.map((v, i) => preflightLine(`p/m${i}`, v))].join("\n");
  assert.deepEqual(
    [...checkVerdicts(output)],
    [
      ["p/m0", { kind: "ok" }],
      ["p/m1", { kind: "fault", reason: "HTTP 401 invalid key" }],
      ["p/m2", { kind: "busy", reason: "provider limit (anthropic/m): Overloaded" }],
      ["p/m3", { kind: "warn", reason: "no tool call" }],
    ],
  );
});

test("podFault: the hint follows the kubelet's reason", () => {
  const images = { harnessImage: "ghcr.io/x/jr2-harness:1" };
  const where = { where: "the Sandbox nodes" };
  const end = (over: Partial<PodEnd>): PodEnd => ({
    phase: "stuck",
    started: false,
    output: "",
    reasons: [],
    ...over,
  });
  assert.match(
    podFault(end({ stuck: "check: ErrImagePull" }), where, images),
    /cannot pull ghcr\.io\/x\/jr2-harness:1/,
  );
  assert.match(podFault(end({ stuck: "check: CreateContainerConfigError" }), where, images), /harness\.envFrom/);
  assert.match(
    podFault(end({ stuck: 'FailedMount: MountVolume.SetUp failed for volume "ca"' }), where, images),
    /its trust ConfigMap or its Stand-in Secret is missing; a jr2 defect/,
  );
  assert.match(
    podFault(end({ phase: "Failed", reasons: ["check: terminated OOMKilled"] }), where, images),
    /the check container's limit is 512Mi/,
  );
  assert.match(
    podFault(end({ phase: "timeout" }), where, images),
    /did not start in 300s .*no node on the Sandbox nodes fits it/,
  );
});

test("checkPodObjects: the check pod is on slot 1 of the Fence with the Sandbox placement, labels that select no Harness pod, and no Custodian in it", () => {
  const object = "jr2-provider-preflight-ab12cd34-0";
  const list = JSON.parse(
    checkPodObjects({
      name: "myinst",
      namespace: "myinst",
      object,
      run: "ab12cd34",
      harnessImage: "h",
      held: heldPod("instance", ["ANTHROPIC_API_KEY"]).manifest,
      ranges: { segment: "198.19.0.0/20", placeholders: "198.18.0.0/16" },
      harnessEnvData: {},
      models: ["anthropic/m"],
      priorityClassName: "jr2-sandbox",
      placement: {
        nodeSelector: { pool: "sandbox" },
        tolerations: [{ key: "k", operator: "Exists", effect: "NoSchedule" }],
      },
      caBundle: true,
      deadlineSeconds: 500,
    }),
  ) as { items: Array<Record<string, any>> };
  const pod = list.items.find((i) => i.kind === "Pod")!;
  assert.deepEqual(pod.spec.nodeSelector, { pool: "sandbox" });
  assert.equal(pod.spec.tolerations.length, 1);
  assert.equal(pod.spec.activeDeadlineSeconds, 500);
  assert.equal(pod.spec.priorityClassName, "jr2-sandbox", "the Sandbox tier's class, as the pods it stands for");
  assert.deepEqual(pod.metadata.labels, {
    "jr2.dev/instance": "myinst",
    "app.kubernetes.io/managed-by": "jr2",
    "jr2.dev/provider-preflight": "ab12cd34",
    app: "jr2-provider-preflight",
  });
  // On slot 1's attachment, with the uplink as its one nameserver (ADR-0084).
  assert.deepEqual(pod.metadata.annotations, { "v1.multus-cni.io/default-network": "myinst/jr2-fence-1" });
  assert.equal(pod.spec.dnsPolicy, "None");
  assert.deepEqual(pod.spec.dnsConfig.nameservers, ["198.19.0.1"]);
  // One container, and no Custodian in the pod: it is the Instance's, outside it.
  assert.equal(pod.spec.initContainers, undefined);
  assert.deepEqual(
    pod.spec.containers.map((c: { name: string }) => c.name),
    ["check"],
  );
  const env = pod.spec.containers[0].env as Array<{ name: string; value?: string; valueFrom?: any }>;
  assert.equal(env.find((e) => e.name === "JR2_CUSTODIAN_URL")?.value, "https://custodian.jr2.internal");
  assert.ok(!env.some((e) => /_PROXY$|^JR2_CUSTODIAN_SOCKET$/i.test(e.name)), "no proxy variable");
  assert.deepEqual(env.find((e) => e.name === "ANTHROPIC_API_KEY")?.valueFrom, {
    secretKeyRef: { name: `${object}-standins`, key: "standin-ANTHROPIC_API_KEY" },
  });
  // Its own trust files, its caBundle among them.
  const sources = pod.spec.volumes.find((v: { name: string }) => v.name === "ca").projected.sources;
  assert.deepEqual(
    sources.map((x: { configMap: { name: string; items: Array<{ key: string }> } }) => [
      x.configMap.name,
      x.configMap.items.map((i) => i.key),
    ]),
    [
      [`${object}-trust`, ["extra.crt", "bundle.crt"]],
      [`${object}-trust`, ["ca.crt"]],
    ],
  );

  // No NetworkPolicy: the pod is on the Fence (ADR-0084). The name stays among the leftovers that
  // a later run deletes, for a check pod of before the Fence.
  assert.ok(!list.items.some((i) => i.kind === "NetworkPolicy"));
  const names = checkPodObjectNames(object).map((o) => `${o.kind}/${o.name}`);
  for (const name of [
    `pod/${object}`,
    `networkpolicy/${object}`,
    `configmap/${object}-trust`,
    `secret/${object}-standins`,
  ]) {
    assert.ok(names.includes(name), name);
  }
});

const CATALOG_CONFIG = `export default { name: "myinst", secrets: [{ name: "ANTHROPIC_API_KEY", value: "sk-ant-real-value" }] };\n`;

/** Every object an apply put in `namespace`, by name, off the manifests a fake cluster recorded. */
function namespaced(applied: readonly string[], namespace: string): string[] {
  return applied.flatMap((m) => {
    if (!m.trimStart().startsWith("{")) return [];
    const doc = JSON.parse(m) as { kind: string; items?: Array<Record<string, any>>; metadata?: Record<string, any> };
    const items = doc.kind === "List" ? (doc.items ?? []) : [doc as Record<string, any>];
    return items.filter((i) => i.metadata?.namespace === namespace).map((i) => `${i.kind}/${i.metadata.name}`);
  });
}

test("provider preflight: a Harness-shaped pod on slot 1 with its own objects, after the Custodian and before anything else the Instance reads is written (ADR-0019, ADR-0084)", async () => {
  const w = mkWorld(
    await mkInstance(CATALOG_CONFIG, "myinst", {
      coder: { model: "anthropic/claude-haiku-5-5", workspace: "none" },
      reviewer: { model: "anthropic/claude-sonnet-5-5", workspace: "none" },
    }),
  );
  assert.equal(await up(["--yes"], w.io), 0);
  assert.equal(w.kube.checkPodsSeen.length, 1, "one check pod");
  const { pod, rolloutsBefore, appliedBefore } = w.kube.checkPodsSeen[0]!;
  const o = pod.metadata.name as string;
  assert.match(o, /^jr2-provider-preflight-[0-9a-f]{8}-0$/, "a name for this run alone");
  // The Custodian first: the check pod reaches a provider only through it (ADR-0084). Nothing else
  // of the Instance's waits before it, so before the publish.
  assert.deepEqual(
    rolloutsBefore.filter((r) => r.startsWith("myinst/")),
    ["myinst/daemonset/jr2-custodian"],
    "the Custodian's rollout alone",
  );
  // A failed check writes no other object the Instance reads: before it, the namespace holds the
  // Custodian's, the probe pods of the Fence, and the check pod's own.
  const before = namespaced(appliedBefore, "myinst").filter(
    (n) => !/^(NetworkAttachmentDefinition\/jr2-fence-|Pod\/jr2-fence-probe-)/.test(n) && !n.endsWith("/jr2-custodian"),
  );
  assert.deepEqual(
    before.sort(),
    [
      `ConfigMap/${o}`,
      `ConfigMap/${o}-trust`,
      `Pod/${o}`,
      `Secret/${o}-env`,
      `Secret/${o}-standins`,
      "Secret/jr2-custodian-dial",
      "Secret/jr2-custodian-slot-1",
    ].sort(),
  );

  // The check container: the stock Harness image's provider-preflight.ts, EVERY carried model in argv, the Harness's env.
  const [check] = pod.spec.containers;
  assert.deepEqual(check.command, [
    "/opt/jr2/bin/tini",
    "--",
    "/opt/jr2/bin/node",
    "/opt/jr2/src/provider-preflight.ts",
    "anthropic/claude-haiku-5-5",
    "anthropic/claude-sonnet-5-5",
  ]);
  const harnessPod = findInstanceHarness(w).statefulSet!.spec.template.spec;
  assert.equal(check.image, harnessPod.containers[0].image);
  const env = check.env as Array<{ name: string; value?: string; valueFrom?: any }>;
  // Its own secret Stand-in, by reference to its own Stand-in Secret (ADR-0019): it runs no
  // Workspace code.
  assert.deepEqual(env.find((e) => e.name === "ANTHROPIC_API_KEY")?.valueFrom, {
    secretKeyRef: { name: `${o}-standins`, key: "standin-ANTHROPIC_API_KEY" },
  });
  assert.ok(!env.some((e) => e.value?.startsWith("jr2-held-")), "no Stand-in is a literal of the pod spec");
  assert.equal(
    env.find((e) => e.name === "HTTPS_PROXY"),
    undefined,
    "no proxy variable on the Fence",
  );
  assert.equal(env.find((e) => e.name === "NODE_EXTRA_CA_CERTS")?.value, "/etc/jr2/ca/extra.crt");
  assert.equal(env.find((e) => e.name === "JR2_HARNESS_JSON")?.valueFrom.configMapKeyRef.name, o);
  assert.deepEqual(check.envFrom, [{ secretRef: { name: `${o}-env` } }]);
  // The same Fence env as the Instance Harness's: the Custodian at jr2's own name.
  const fenceEnv = (c: { env: Array<{ name: string; value?: string }> }) =>
    c.env.filter((e) => ["JR2_CUSTODIAN_URL", "SSL_CERT_FILE", "GIT_SSL_CAINFO"].includes(e.name));
  assert.deepEqual(fenceEnv(check), fenceEnv(harnessPod.containers[0]));
  assert.equal(pod.spec.initContainers, undefined, "no Custodian in the pod");
  // It reads its own copies, never the Instance's.
  const volumes = JSON.stringify(pod.spec.volumes);
  for (const shared of [
    '"jr2-held"',
    '"jr2-held-tls"',
    '"jr2-ca"',
    '"jr2-held-secrets-instance"',
    '"jr2-harness"',
    '"jr2-instance-harness-standins"',
    '"jr2-instance-harness-trust"',
  ]) {
    assert.ok(!volumes.includes(shared) && !JSON.stringify(check).includes(shared), `the check pod reads no ${shared}`);
  }
  assert.equal(pod.spec.restartPolicy, "Never");
  assert.equal(pod.spec.automountServiceAccountToken, false);

  // The literal value is in slot 1's Secret alone, and only for the check pod's life.
  const objects = appliedObjects(w);
  const slot = readSlotSecret(objects.get("Secret/jr2-custodian-slot-1")!.data);
  assert.equal(slot.files.get("values/ANTHROPIC_API_KEY")!.toString(), "sk-ant-real-value");
  const checkList = w.kube.applied.find((m) => m.includes(`"name":"${o}"`) && m.includes('"kind":"Pod"'))!;
  assert.ok(!checkList.includes("sk-ant-real-value"));
  for (const { kind, name } of [
    { kind: "pod", name: o },
    { kind: "configmap", name: o },
    { kind: "configmap", name: `${o}-trust` },
    { kind: "secret", name: `${o}-standins` },
    { kind: "secret", name: `${o}-env` },
    { kind: "secret", name: "jr2-custodian-slot-1" },
  ]) {
    assert.ok(w.kube.deleted.includes(`myinst/${kind}/${name}`), `the check pod's ${kind} ${name} is deleted`);
  }
  const said = w.err.join("\n");
  assert.match(
    said,
    /provider: checking anthropic\/claude-haiku-5-5, anthropic\/claude-sonnet-5-5 on the Instance Harness, through the Custodian, which holds ANTHROPIC_API_KEY for api\.anthropic\.com/,
  );
  assert.match(said, /provider: anthropic\/claude-sonnet-5-5 reachable, and it completed a tool call/);
});

test("provider preflight: before the first check, only the namespace, the PriorityClasses, the Fence's prerequisites, the Custodian and the check's own objects are written — no operator, no deploy key (ADR-0019, ADR-0084)", async () => {
  const { home } = await mkSshHome();
  const root = await withWorkspace(
    await mkInstance(
      `export default { name: "myinst", git: { credentials: [{ match: "*", sshKey: "jr2-git-ssh" }] }, ` +
        `secrets: [{ name: "ANTHROPIC_API_KEY", value: "sk-ant-real-value" }] };\n`,
      "myinst",
      { coder: { model: "anthropic/claude-haiku-5-5", workspace: "none" } },
    ),
    SSH_URL,
  );
  const w = mkWorld(root, { choose: 0, env: { HOME: home } });
  w.io.prompt = async () => "";
  w.io.sshKeygen = async () => ({ privateKey: PRIVATE_KEY, publicKey: `${PUBLIC_KEY}\n` });
  assert.equal(await up([], w.io), 0);
  const { pod, appliedBefore, labeledBefore } = w.kube.checkPodsSeen[0]!;
  const kinds = appliedBefore.map((m) => {
    if (!m.trimStart().startsWith("{")) return `yaml: ${m.slice(0, 40)}`;
    const doc = JSON.parse(m) as { kind: string; metadata?: { name: string }; items?: Array<Record<string, any>> };
    return doc.kind === "List"
      ? `List ${doc.items!.map((i) => `${i.kind}/${i.metadata.name}`).join(",")}`
      : `${doc.kind}/${doc.metadata!.name}`;
  });
  const o = pod.metadata.name as string;
  // The namespace and, at once, the admission policies of the Fence (applied at each converge).
  assert.deepEqual(kinds.slice(0, 4), [
    "Namespace/myinst",
    "List ValidatingAdmissionPolicy/jr2-fence-guard-pods,ValidatingAdmissionPolicyBinding/jr2-fence-guard-pods," +
      "ValidatingAdmissionPolicy/jr2-fence-guard-attachments,ValidatingAdmissionPolicyBinding/jr2-fence-guard-attachments",
    "PriorityClass/jr2-control",
    "PriorityClass/jr2-sandbox",
  ]);
  // The DaemonSet of the fence node (applied at each converge), the
  // Custodian (its attachments, its DaemonSet and the rest), then the probe of each Sandbox node.
  assert.equal(kinds[4], "DaemonSet/jr2-fence-node");
  // The kernel boundary (ADR-0085): the node read of each Sandbox node, and the trial pod on jr2's RuntimeClass.
  // Both are short pods in jr2-system; nothing of the Instance.
  assert.match(kinds[5]!, /^List Pod\/jr2-node-read-[0-9a-f]+-[0-9a-f]+$/);
  assert.match(kinds[6]!, /^List Pod\/jr2-kata-trial-[0-9a-f]+-[0-9a-f]+$/);
  assert.match(kinds[7]!, /^List NetworkAttachmentDefinition\/jr2-fence-0,.*,DaemonSet\/jr2-custodian$/);
  assert.match(kinds[8]!, /^List Pod\/jr2-fence-probe-[0-9a-f]+$/);
  assert.deepEqual(kinds.slice(9), [
    `List Secret/jr2-custodian-slot-1,ConfigMap/${o}-trust,Secret/${o}-standins`,
    `List ConfigMap/${o},Secret/${o}-env,Pod/${o}`,
  ]);
  assert.deepEqual(labeledBefore, [], "no label either: the operator's comes after the check");
  // …and both come after it.
  assert.ok(
    w.kube.applied.some((m) => m.includes('"name":"jr2-git-ssh"')),
    "the deploy key, after the check",
  );
  assert.ok(
    w.kube.applied.some((m) => /^\s*image:/m.test(m)),
    "the operator, after the check",
  );
});

test("provider preflight: a failed TLS handshake that the Custodian names puts the TLS cause first (ADR-0059)", async () => {
  const w = mkWorld(
    await mkInstance(CATALOG_CONFIG, "myinst", {
      coder: { model: "anthropic/claude-haiku-5-5", workspace: "none" },
      reviewer: { model: "anthropic/claude-sonnet-5-5", workspace: "none" },
    }),
  );
  const t = "jr2 custodian: api.anthropic.com:443 could not be reached:";
  w.kube.checkAnswers["anthropic/claude-haiku-5-5"] =
    `fault=502 ${t} the host closed the connection before the TLS handshake ended: the host may not accept TLS 1.2 ` +
    "with an ECDHE cipher suite and AES-GCM or ChaCha20-Poly1305, which is all that the Custodian offers: " +
    "upstream_reset_before_response_started{remote_connection_failure} -";
  w.kube.checkAnswers["anthropic/claude-sonnet-5-5"] =
    `fault=502 ${t} the TLS handshake failed: the Custodian does not trust the certificate of the host, or the ` +
    "certificate is not for this name (a private CA must be in harness.caBundle): upstream_reset_before_response_started" +
    "{remote_connection_failure|TLS_error:|268435581:SSL_routines:OPENSSL_internal:CERTIFICATE_VERIFY_FAILED:TLS_error_end}";
  await assert.rejects(
    () => up(["--yes"], w.io),
    (err: Error) => {
      const [haiku, sonnet] = err.message.split(/(?=provider preflight failed for model "anthropic\/claude-sonnet)/);
      assert.match(
        haiku!,
        /TLS handshake ended[^\n]*\n {2}- the host may not accept TLS 1\.2 with an ECDHE cipher suite and AES-GCM or ChaCha20-Poly1305, which is all that the Custodian offers: put a TLS terminator, such as nginx, in front of a host that does not\n {2}- the pods may have no egress/,
      );
      assert.match(
        sonnet!,
        /TLS_error_end\}\n {2}- the Custodian does not trust the certificate of the host, or the certificate is not for the host's name: a private CA on that path must be in harness\.caBundle\n {2}- the pods may have no egress/,
      );
      assert.doesNotMatch(sonnet!, /may not accept TLS 1\.2\n/);
      // The certificate's cause names harness.caBundle; the list does not say it again.
      assert.equal(sonnet!.match(/harness\.caBundle/g)!.length, 2, "the Custodian's text and the cause");
      assert.match(haiku!, /\n {2}- a private CA on that path must be in harness\.caBundle\n/);
      return true;
    },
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

test("provider preflight: every failure in one error, and the Instance as it was — nothing of it applied, no publish, no sweep", async () => {
  const w = mkWorld(
    await mkInstance(CATALOG_CONFIG, "myinst", {
      coder: { model: "anthropic/claude-haiku-5-5", workspace: "none" },
      reviewer: { model: "anthropic/claude-sonnet-5-5", workspace: "none" },
    }),
  );
  w.kube.set("myinst", "secret", "jr2-held-secrets-gone", {
    metadata: { name: "x", labels: { "jr2.dev/held-pod": "gone" } },
  });
  w.kube.checkAnswers["anthropic/claude-haiku-5-5"] = "fault=anthropic-messages call failed: 401 invalid x-api-key";
  w.kube.checkAnswers["anthropic/claude-sonnet-5-5"] = "fault=404 model not found";
  await assert.rejects(
    () => up(["--yes"], w.io),
    (err: Error) => {
      assert.match(
        err.message,
        /^provider preflight failed for model "anthropic\/claude-haiku-5-5" toward api\.anthropic\.com \(from a pod on the Instance Harness/,
      );
      assert.match(err.message, /401 invalid x-api-key/);
      assert.match(err.message, /no egress to api\.anthropic\.com/);
      assert.match(err.message, /held secret ANTHROPIC_API_KEY may be empty, wrong/);
      assert.match(err.message, /model "anthropic\/claude-sonnet-5-5".*404 model not found/s, "the second failure too");
      assert.ok(!/harness\.catalog/.test(err.message), "no gateway, so no gateway cause");
      return true;
    },
  );
  const o = w.kube.checkPodsSeen[0]!.pod.metadata.name as string;
  // The check pod's own objects, its slot, and the Custodian with the probe of the Fence that it
  // needs (ADR-0084): nothing that the Orchestrator or a pod of the Instance reads.
  const own = (n: string) =>
    n.split("/")[1]!.startsWith(o) ||
    n === "Secret/jr2-custodian-slot-1" ||
    /^(NetworkAttachmentDefinition\/jr2-fence-|Pod\/jr2-fence-probe-)/.test(n) ||
    n.split("/")[1]!.startsWith("jr2-custodian");
  assert.ok(
    namespaced(w.kube.applied, "myinst").every(own),
    `only the check pod's own objects and the Custodian were applied: ${namespaced(w.kube.applied, "myinst").join(", ")}`,
  );
  assert.ok(!w.kube.applied.some((m) => m.includes('"name":"jr2-ca"')), "no trust bundle either");
  assert.ok(!w.orchestrator.requests.some((r) => r.url.includes("orchestrator.test")), "no Assembly is published");
  assert.deepEqual(
    w.kube.rollouts.filter((r) => r.startsWith("myinst/")),
    ["myinst/daemonset/jr2-custodian"],
  );
  assert.ok(w.kube.deleted.includes("myinst/secret/jr2-custodian-slot-1"), "its slot goes, pass or fail");
  assert.ok(!w.kube.deleted.some((d) => d.includes("jr2-held-secrets-")), "no stale held Secret is deleted");
  assert.ok(w.kube.deleted.includes(`myinst/pod/${o}`), "the pod goes, pass or fail");
});

test("provider preflight: a check pod the cluster refuses is the check's fault, for each model it would check", async () => {
  const root = await mkInstance(
    `export default { name: "myinst", sandbox: { nodeSelector: { pool: "sandbox" } }, ` +
      `secrets: [{ name: "ANTHROPIC_API_KEY", value: "sk-ant-real-value" }] };\n`,
    "myinst",
    { reviewer: { model: "anthropic/claude-sonnet-5-5", workspace: "none" } },
  );
  await writeFile(
    join(root, "workflows", "ws.ts"),
    `import { agent, jr2Setup, workspace } from ${JSON.stringify(KIT_SRC)};\n` +
      `const body = jr2Setup({ events: [], actors: { coder: agent({ model: "anthropic/claude-haiku-5-5", instructions: "i" }) } })\n` +
      `  .createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
      `export const machine = workspace(body, { repos: { app: "https://e.test/a.git" } });\n`,
  );
  const w = mkWorld(root);
  w.kube.refuseApply = (m) => m.includes('"kind":"Pod"') && m.includes('"jr2.dev/provider-preflight"');
  await assert.rejects(
    () => up(["--yes"], w.io),
    (err: Error) => {
      // One check pod, with the Sandbox placement, for the Workspace's model and the Instance Harness's.
      for (const model of ["anthropic/claude-haiku-5-5", "anthropic/claude-sonnet-5-5"]) {
        assert.match(
          err.message,
          new RegExp(
            `model "${model.replace(/[/.]/g, "\\$&")}" .*on the Sandbox nodes and the Instance Harness.*the cluster refused the check pod's objects: .*exceeded quota`,
            "s",
          ),
        );
      }
      return true;
    },
  );
  assert.equal(w.kube.checkPodsSeen.length, 0, "no check pod ran");
  assert.ok(w.kube.deleted.includes("myinst/secret/jr2-custodian-slot-1"), "its slot goes");
});

test("catalog provider preflight: a busy provider and an unforced answer in text warn, and the converge goes on", async () => {
  const w = mkWorld(
    await mkInstance(CATALOG_CONFIG, "myinst", {
      coder: { model: "anthropic/claude-haiku-5-5", workspace: "none" },
      reviewer: { model: "anthropic/claude-sonnet-5-5", workspace: "none" },
    }),
  );
  w.kube.checkAnswers["anthropic/claude-haiku-5-5"] = "busy=provider limit (anthropic/claude-haiku-5-5): Overloaded";
  w.kube.checkAnswers["anthropic/claude-sonnet-5-5"] = "warn=the answer carried no tool call";
  assert.equal(await up(["--yes"], w.io), 0);
  const said = w.err.join("\n");
  assert.match(
    said,
    /warning: provider: anthropic\/claude-haiku-5-5 answered with the key, but is busy — provider limit/,
  );
  assert.match(
    said,
    /warning: provider: anthropic\/claude-sonnet-5-5 answered with the key — the answer carried no tool call/,
  );
});

test("catalog provider preflight: a provider no pod holds a key for is checked with none, and its failure names the key to add", async () => {
  const w = mkWorld(
    await mkInstance(`export default { name: "myinst" };\n`, "myinst", {
      coder: { model: "anthropic/claude-haiku-5-5", workspace: "none" },
      typo: { model: "antropic/claude-haiku-5-5", workspace: "none" },
    }),
  );
  w.kube.checkAnswers["anthropic/claude-haiku-5-5"] = "fault=Provider is not configured: anthropic";
  w.kube.checkAnswers["antropic/claude-haiku-5-5"] = 'fault=model "antropic/claude-haiku-5-5" resolves to nothing';
  await assert.rejects(
    () => up(["--yes"], w.io),
    (err: Error) => {
      assert.match(
        err.message,
        /not configured: anthropic\n.*\n {2}- no Harness pod on the Instance Harness holds a key of "anthropic": add its key to `secrets` \(ANTHROPIC_AUTH_TOKEN or ANTHROPIC_OAUTH_TOKEN or ANTHROPIC_API_KEY\)/,
      );
      assert.match(
        err.message,
        /resolves to nothing\n.*jr2 knows no key name of "antropic" \(when pi does not know the id either/s,
      );
      return true;
    },
  );
  const { pod } = w.kube.checkPodsSeen[0]!;
  assert.ok(
    !pod.spec.containers[0].env.some((e: { name: string }) => e.name === "HTTPS_PROXY"),
    "nothing held: direct",
  );
});

test("catalog provider preflight: a pod that never ran says why, from the kubelet's reason", async () => {
  const w = mkWorld(
    await mkInstance(CATALOG_CONFIG, "myinst", { coder: { model: "anthropic/claude-haiku-5-5", workspace: "none" } }),
  );
  w.kube.checkEnd = {
    phase: "stuck",
    started: false,
    stuck: "check: ErrImagePull",
    output: "",
    reasons: [],
  };
  await assert.rejects(
    () => up(["--yes"], w.io),
    /the check pod cannot start: check: ErrImagePull — a node on the Instance Harness cannot pull/,
  );
});

test("checkPodsOf: on the Fence one check pod stands for every Harness pod, holds the keys its check uses alone, and reaches what each pod reaches (ADR-0084)", () => {
  // A Workspace that holds a workspace() secret, and an Instance Harness that holds nothing: each
  // reaches a provider through the Custodian, so whether a pod holds a secret no longer splits them.
  const pods = [heldPod(WS_POD, ["JIRA_TOKEN"], { JIRA_TOKEN: "jira.example" }), heldPod("instance", [])];
  pods[0]!.manifest.egress = [
    { host: "jira.example", port: 443, match: "name", intercept: true, from: ["held"] },
  ] as never;
  pods[1]!.manifest.egress = [
    { host: "10.0.0.5", port: 8000, match: "address", intercept: false, from: ["entry"] },
  ] as never;
  const one = checkPodsOf({}, walkOf(["openai/gpt-x"], ["anthropic/claude-haiku-5-5"]), pods);
  assert.deepEqual(
    one.map((p) => [p.where, p.manifest.secrets.map((b) => b.name), p.providers.map((v) => [v.id, v.keys])]),
    [
      [
        "the Sandbox nodes and the Instance Harness",
        [],
        [
          ["openai", []],
          ["anthropic", []],
        ],
      ],
    ],
    "no JIRA_TOKEN: the check uses no key of it",
  );
  assert.deepEqual(
    one[0]!.manifest.egress.map((r) => `${r.host}:${r.port}`),
    ["jira.example:443", "10.0.0.5:8000"],
  );
});

test("provider preflight: a new namespace's missing default ServiceAccount is waited for, and a pod that waits to start says why", async () => {
  const w = mkWorld(
    await mkInstance(CATALOG_CONFIG, "myinst", { coder: { model: "anthropic/claude-haiku-5-5", workspace: "none" } }),
  );
  let refusals = 1;
  w.kube.refuseApply = (m) =>
    m.includes('"kind":"Pod"') && m.includes('"jr2.dev/provider-preflight"') && refusals-- > 0
      ? 'pods "jr2-provider-preflight-x" is forbidden: error looking up service account myinst/default: serviceaccount "default" not found'
      : false;
  w.kube.checkPending = ["Unschedulable: 0/3 nodes are available"];
  assert.equal(await up(["--yes"], w.io), 0);
  assert.equal(w.kube.checkPodsSeen.length, 1, "applied on the second try");
  assert.match(
    w.err.join("\n"),
    /provider: the check pod is not running yet — Unschedulable: 0\/3 nodes are available/,
  );
});

test("provider preflight: each result is said as it comes, with the worst-case time first; a pod that stops names the models it never reached", async () => {
  const w = mkWorld(
    await mkInstance(CATALOG_CONFIG, "myinst", {
      coder: { model: "anthropic/claude-haiku-5-5", workspace: "none" },
      reviewer: { model: "anthropic/claude-sonnet-5-5", workspace: "none" },
    }),
  );
  assert.equal(await up(["--yes"], w.io), 0);
  const said = w.err.join("\n");
  assert.match(said, /provider: the check pod has up to 5 min to start, then up to 6 min for each of its 2 models/);
  assert.equal(said.split("provider: anthropic/claude-haiku-5-5 reachable").length - 1, 1, "said once, as it came");

  const stopped = mkWorld(
    await mkInstance(CATALOG_CONFIG, "myinst", {
      coder: { model: "anthropic/claude-haiku-5-5", workspace: "none" },
      reviewer: { model: "anthropic/claude-sonnet-5-5", workspace: "none" },
    }),
  );
  stopped.kube.checkEnd = {
    phase: "Failed",
    started: true,
    output: "jr2.preflight model=anthropic/claude-haiku-5-5 start",
    reasons: ["check: terminated DeadlineExceeded"],
  };
  await assert.rejects(
    () => up(["--yes"], stopped.io),
    (err: Error) => {
      assert.match(
        err.message,
        /model "anthropic\/claude-haiku-5-5".*the check pod stopped while it checked this model/s,
      );
      assert.match(
        err.message,
        /model "anthropic\/claude-sonnet-5-5".*not checked: the check pod stopped before it reached this model/s,
      );
      return true;
    },
  );
});

test("provider preflight: no answer in time gets the hint that a model loads on first use — behind a gateway, not at pi's own host", async () => {
  const gateway = mkWorld(
    await mkInstance(
      `export default { name: "myinst", harness: { catalog: { anthropic: { baseUrl: "https://litellm.corp.example" } } }, ` +
        `secrets: [{ name: "ANTHROPIC_API_KEY", value: "sk-litellm" }] };\n`,
      "myinst",
      { coder: { model: "anthropic/claude-haiku-5-5", workspace: "none" } },
    ),
  );
  gateway.kube.checkAnswers["anthropic/claude-haiku-5-5"] = "fault=no answer in 120 s";
  await assert.rejects(
    () => up(["--yes"], gateway.io),
    /no answer in 120 s\n {2}- a model that loads on first use can take longer than the check waits: run `jr2 up` again/,
  );
  const direct = mkWorld(
    await mkInstance(CATALOG_CONFIG, "myinst", { coder: { model: "anthropic/claude-haiku-5-5", workspace: "none" } }),
  );
  direct.kube.checkAnswers["anthropic/claude-haiku-5-5"] = "fault=no answer in 120 s";
  await assert.rejects(
    () => up(["--yes"], direct.io),
    (err: Error) => !/loads on first use/.test(err.message),
  );
});

test("provider preflight: a refused key lists the key first and no egress; a connection failure lists the egress first", async () => {
  const run = async (fault: string) => {
    const w = mkWorld(
      await mkInstance(CATALOG_CONFIG, "myinst", { coder: { model: "anthropic/claude-haiku-5-5", workspace: "none" } }),
    );
    w.kube.checkAnswers["anthropic/claude-haiku-5-5"] = `fault=${fault}`;
    return up(["--yes"], w.io).then(
      () => assert.fail("the converge failed"),
      (err: Error) => err.message.split("\n").slice(1),
    );
  };
  const refused = await run(
    'anthropic-messages call to https://api.anthropic.com failed: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
  );
  assert.match(refused[0]!, /^ {2}- the held secret ANTHROPIC_API_KEY may be empty, wrong/);
  assert.ok(!refused.some((l) => /no egress/.test(l)), "the provider answered: not the egress");
  const unreachable = await run("anthropic-messages call to https://api.anthropic.com failed: Connection error.");
  assert.match(unreachable[0]!, /^ {2}- the pods may have no egress to api\.anthropic\.com/);
  assert.match(unreachable[1]!, /^ {2}- the held secret ANTHROPIC_API_KEY/);
  const silent = await run("no answer in 120 s");
  assert.match(silent[0]!, /no egress/);
});

test("CHECK_MODEL_SECONDS is the check's own budget for a model (PREFLIGHT_MODEL_BUDGET_SECONDS in @jr2/harness)", () => {
  assert.equal(CHECK_MODEL_SECONDS, PREFLIGHT_MODEL_BUDGET_SECONDS);
});

test("provider preflight: an empty last log read still knows which model the check was on, from the log read while it ran", async () => {
  const w = mkWorld(
    await mkInstance(CATALOG_CONFIG, "myinst", {
      coder: { model: "anthropic/claude-haiku-5-5", workspace: "none" },
      reviewer: { model: "anthropic/claude-sonnet-5-5", workspace: "none" },
    }),
  );
  w.kube.checkEnd = { phase: "Failed", started: true, output: "", reasons: [] };
  w.kube.checkLive = "jr2.preflight model=anthropic/claude-haiku-5-5 start";
  await assert.rejects(
    () => up(["--yes"], w.io),
    (err: Error) => {
      assert.match(err.message, /"anthropic\/claude-haiku-5-5".*stopped while it checked this model/s);
      assert.match(err.message, /"anthropic\/claude-sonnet-5-5".*not checked/s);
      return true;
    },
  );
});

test("provider preflight: a result said while the pod ran stands when the last log read comes back empty", async () => {
  const w = mkWorld(
    await mkInstance(CATALOG_CONFIG, "myinst", { coder: { model: "anthropic/claude-haiku-5-5", workspace: "none" } }),
  );
  w.kube.checkEnd = { phase: "Succeeded", started: true, output: "", reasons: [] };
  w.kube.checkLive =
    "jr2.preflight model=anthropic/claude-haiku-5-5 start\njr2.preflight model=anthropic/claude-haiku-5-5 ok";
  assert.equal(await up(["--yes"], w.io), 0);
  assert.match(w.err.join("\n"), /provider: anthropic\/claude-haiku-5-5 reachable/);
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

test("provider preflight: a check pod whose log cannot be read says so, and is not called a check that did not run", async () => {
  const w = mkWorld(
    await mkInstance(CATALOG_CONFIG, "myinst", { coder: { model: "anthropic/claude-haiku-5-5", workspace: "none" } }),
  );
  w.kube.checkEnd = { phase: "Succeeded", started: true, output: "", reasons: [] };
  await assert.rejects(() => up(["--yes"], w.io), /the check pod ended Succeeded, and jr2 up could not read its log/);
});

test("provider preflight: an earlier run's leftovers go even when this converge has nothing to check", async () => {
  const w = mkWorld(await mkInstance(`export default { name: "myinst" };\n`, "myinst"));
  const ago = new Date(Date.now() - 7200 * 1000).toISOString();
  w.kube.checkLeftovers = {
    pod: [
      {
        metadata: { name: "jr2-provider-preflight-old00000-0", creationTimestamp: ago },
        spec: { activeDeadlineSeconds: 510 },
        status: { phase: "Pending" },
      },
    ],
    configmap: [],
    secret: [],
  };
  assert.equal(await up(["--yes"], w.io), 0);
  assert.equal(w.kube.checkPodsSeen.length, 0, "no check to run");
  assert.ok(
    w.kube.deleted.includes("myinst/secret/jr2-provider-preflight-old00000-0"),
    "its Secret, which can hold a key, goes",
  );
});

test("--skip-provider-preflight: a model that two check pods would check is named once", async () => {
  const root = await mkInstance(
    `export default { name: "myinst", sandbox: { nodeSelector: { pool: "sandbox" } }, ` +
      `secrets: [{ name: "ANTHROPIC_API_KEY", value: "sk-ant-real-value" }] };\n`,
    "myinst",
    { reviewer: { model: "anthropic/claude-haiku-5-5", workspace: "none" } },
  );
  await writeFile(
    join(root, "workflows", "ws.ts"),
    `import { agent, jr2Setup, workspace } from ${JSON.stringify(KIT_SRC)};\n` +
      `const body = jr2Setup({ events: [], actors: { coder: agent({ model: "anthropic/claude-haiku-5-5", instructions: "i" }) } })\n` +
      `  .createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
      `export const machine = workspace(body, { repos: { app: "https://e.test/a.git" } });\n`,
  );
  const w = mkWorld(root);
  assert.equal(await up(["--yes", "--skip-provider-preflight"], w.io), 0);
  assert.deepEqual(
    w.err.filter((l) => /preflight skipped/.test(l)),
    [
      "warning: provider: preflight skipped (--skip-provider-preflight) — these models were not checked: anthropic/claude-haiku-5-5\n",
    ],
  );
});

test("--skip-provider-preflight: no check pod runs, a check that would fail stops nothing, and one line says which models were not checked", async () => {
  const w = mkWorld(
    await mkInstance(CATALOG_CONFIG, "myinst", {
      coder: { model: "anthropic/claude-haiku-5-5", workspace: "none" },
      reviewer: { model: "anthropic/claude-sonnet-5-5", workspace: "none" },
    }),
  );
  // A check that fails when the model works: without the flag, this converge stops.
  w.kube.checkAnswers["anthropic/claude-haiku-5-5"] = "fault=no answer in 120 s";
  w.kube.checkLeftovers = {
    pod: [
      {
        metadata: { name: "jr2-provider-preflight-old00000-0", creationTimestamp: new Date(0).toISOString() },
        spec: { activeDeadlineSeconds: 510 },
        status: { phase: "Pending" },
      },
    ],
    configmap: [],
    secret: [],
  };
  assert.equal(await up(["--yes", "--skip-provider-preflight"], w.io), 0);
  assert.equal(w.kube.checkPodsSeen.length, 0, "no check pod runs");
  assert.ok(
    !w.kube.applied.some((m) => m.includes(`"${LABEL_PROVIDER_PREFLIGHT}"`)),
    "no object of a check pod is applied",
  );
  assert.ok(
    w.kube.deleted.includes("myinst/secret/jr2-provider-preflight-old00000-0"),
    "an earlier run's leftovers still go: their Secret can hold a key",
  );
  const skipped = w.err.filter((l) => /preflight skipped/.test(l));
  assert.deepEqual(skipped.length, 1, "one line, never silent");
  assert.match(
    skipped[0]!,
    /^warning: provider: preflight skipped \(--skip-provider-preflight\) — these models were not checked: anthropic\/claude-haiku-5-5, anthropic\/claude-sonnet-5-5\n$/,
  );
  assert.ok(!w.err.some((l) => /provider: checking/.test(l)), "and no line says that a model was checked");
  assert.ok(
    w.kube.applied.some((m) => m.includes('"name":"jr2-orchestrator"')),
    "the converge goes on",
  );
});

test("provider preflight: this Instance's check pods that ended over 10 minutes ago, and old orphans, go first; the rest stay", async () => {
  const w = mkWorld(
    await mkInstance(CATALOG_CONFIG, "myinst", { coder: { model: "anthropic/claude-haiku-5-5", workspace: "none" } }),
  );
  const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
  const ended = (name: string, s: number, container = "check", created = s + 60) => ({
    metadata: { name, creationTimestamp: ago(created) },
    status: {
      phase: "Failed",
      containerStatuses: [{ name: container, state: { terminated: { finishedAt: ago(s) } } }],
    },
  });
  w.kube.checkLeftovers = {
    pod: [
      ended("jr2-provider-preflight-dead0000-0", 11 * 60),
      // Ended a short time ago: its run may still be reading its log.
      ended("jr2-provider-preflight-just0000-0", 60),
      // An older `jr2 up` named the check container `probe`: its end time still counts.
      ended("jr2-provider-preflight-older000-0", 11 * 60, "probe"),
      { ...ended("jr2-provider-preflight-justold0-0", 60, "probe", 20 * 60), spec: { activeDeadlineSeconds: 3600 } },
      { metadata: { name: "jr2-provider-preflight-live0000-0" }, status: { phase: "Running" } },
      // No node took it: no start time, so its deadline never fired, and its Secret holds a key.
      {
        metadata: { name: "jr2-provider-preflight-stuck000-0", creationTimestamp: ago(7200) },
        spec: { activeDeadlineSeconds: 510 },
        status: { phase: "Pending" },
      },
    ],
    configmap: [
      { metadata: { name: "jr2-provider-preflight-live0000-0-ca", creationTimestamp: ago(7200) } },
      { metadata: { name: "jr2-provider-preflight-orphan00-0-ca", creationTimestamp: ago(7200) } },
      { metadata: { name: "jr2-provider-preflight-young000-0", creationTimestamp: ago(10) } },
    ],
    secret: [],
  };
  assert.equal(await up(["--yes"], w.io), 0);
  assert.deepEqual(
    w.kube.leftoverSelectors,
    [
      "jr2.dev/provider-preflight,jr2.dev/instance=myinst",
      "jr2.dev/provider-preflight,jr2.dev/instance=myinst",
      "jr2.dev/provider-preflight,jr2.dev/instance=myinst",
      "jr2.dev/provider-preflight,jr2.dev/instance=myinst",
    ],
    "this Instance's alone",
  );
  const mine = w.kube.checkPodsSeen[0]!.pod.metadata.name as string;
  const gone = w.kube.deleted.filter((d) => d.includes("jr2-provider-preflight-") && !d.includes(mine));
  // Each object of a check pod that goes (`checkPodObjectNames`): those of a check pod on the Fence,
  // and those of a check pod before it.
  assert.deepEqual(
    gone.sort(),
    [
      ...["dead0000", "older000", "stuck000"].flatMap((run) =>
        checkPodObjectNames(`jr2-provider-preflight-${run}-0`).map((o) => `myinst/${o.kind}/${o.name}`),
      ),
      "myinst/configmap/jr2-provider-preflight-orphan00-0-ca",
    ].sort(),
  );
});

test("catalog provider preflight: behind a gateway, the gateway is a cause", async () => {
  const w = mkWorld(
    await mkInstance(
      `export default { name: "myinst", harness: { catalog: { anthropic: { baseUrl: "https://litellm.corp.example" } } }, ` +
        `secrets: [{ name: "ANTHROPIC_API_KEY", value: "sk-litellm" }] };\n`,
      "myinst",
      { reviewer: { model: "anthropic/claude-sonnet-5-5", workspace: "none" } },
    ),
  );
  w.kube.checkAnswers["anthropic/claude-sonnet-5-5"] = "fault=model not found";
  await assert.rejects(
    () => up(["--yes"], w.io),
    /model "anthropic\/claude-sonnet-5-5" toward litellm\.corp\.example.*harness\.catalog\.anthropic\.baseUrl \(https:\/\/litellm\.corp\.example\) may not answer, or may not serve "claude-sonnet-5-5"/s,
  );
});

// --- git over ssh: the key source is the user's choice (ADR-0047) --------------------------------

/** The scaffold's wildcard, minus the token: every ssh url's key is the `jr2-git-ssh` Secret. */
const SSH_CONFIG = `export default { name: "myinst", git: { credentials: [{ match: "*", sshKey: "jr2-git-ssh" }] } };\n`;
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

  // The end of the converge repeats it: the key, what will not sync, and who retries (ADR-0048).
  const tail = w.err.join("");
  const notice = tail.slice(tail.indexOf("converged —"));
  assert.match(notice, /ssh-ed25519 AAAAC3/, "the public key is repeated last");
  assert.match(notice, /generated into "jr2-git-ssh"/, "…and the Secret it landed in");
  assert.match(notice, /git@github\.com:o\/app will not sync/, "the url, never a name");
  assert.match(notice, /cache agent retries on its own/);
});

test("git ssh: the Secret is the matched entry's `sshKey`; an ssh url no entry keys is warned, not asked", async () => {
  // Matched by prefix on the identity (ADR-0051): the entry decides the Secret NAME, so two entries
  // can hold two deploy keys and the ask is per Secret. An ssh url whose entry names no `sshKey`
  // — or that matches nothing — has no key to ask for: its cache clone fails unless the host allows
  // anonymous ssh, and the fix is a config line, so it is said once and the converge proceeds.
  const { home } = await mkSshHome();
  const config =
    `export default { name: "myinst", git: { credentials: [` +
    `{ match: "github.com/o/", sshKey: "acme-deploy" }, { match: "github.com/x/" }` +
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
  // The bail spells the scripted escape, and it must name the key the cache agent reads — `identity`
  // (Flux's names, ADR-0051). A Secret under any other key is refused by every clone.
  await assert.rejects(() => up([], decline.io), /jr2-git-ssh.*--from-file=identity=<path>/s);
  assert.equal(gitSshSecret(decline), undefined);

  const has = mkWorld(await sshInstance("has"));
  has.kube.set("myinst", "secret", "jr2-git-ssh", { metadata: { name: "jr2-git-ssh" } });
  has.io.sshKeygen = async () => assert.fail("Secret exists — no key may be generated");
  assert.equal(await up(["--yes"], has.io), 0);
  assert.equal(has.choices.length, 0);
});

test("git ssh: every documented kubectl escape names a Secret key the cache agent accepts", async () => {
  // The scripted path (ADR-0047) hands the user a `kubectl create secret generic` line, and the
  // cache agent reads Flux's key names only (ADR-0051) — a line naming any other key builds a
  // Secret every clone refuses, reported as a credential error that never blames the key name. So
  // the prose and the agent are held to one list: whatever creds.go keys.
  const creds = await readFile(join(REPO_ROOT, "operator/internal/repocache/creds.go"), "utf8");
  const accepted = [...creds.matchAll(/secretKey\w+ += +"([^"]+)"/g)].map((m) => m[1]!);
  assert.ok(accepted.includes("identity") && accepted.includes("password"), "creds.go still keys both shapes");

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

test('a workspace: "none" definition converges the Instance Harness — the Harness alone, on slot 0 of the Fence (ADR-0031, ADR-0084)', async () => {
  const root = await mkInstance(
    `export default { name: "myinst", harness: { env: [{ name: "K", value: "v" }] } };\n`,
    "myinst",
    DECISIONER_AGENTS,
  );
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);

  const { statefulSet, service } = findInstanceHarness(w);
  assert.ok(statefulSet, "the StatefulSet is applied");
  assert.equal(service, undefined, "no Service routes to it (ADR-0084)");
  assert.ok(w.kube.deleted.includes("myinst/service/jr2-instance-harness"), "the ClusterIP Service of before goes");
  assert.ok(w.kube.rollouts.includes("myinst/statefulset/jr2-instance-harness"), "and the rollout is waited for");

  // The one Harness shape, minus the Workspace (ADR-0031): one container, no /work, no user, and no
  // container of the Custodian, which is outside the pod (ADR-0084).
  const podSpec = statefulSet.spec.template.spec;
  assert.deepEqual(
    podSpec.containers.map((c: { name: string }) => c.name),
    ["harness"],
  );
  assert.equal(podSpec.initContainers, undefined, "no Custodian in the pod");
  assert.deepEqual(
    podSpec.volumes.map((v: { name: string }) => v.name),
    ["ca", "harness-credentials"],
    "no /work — nothing to attach; its trust files and its Stand-ins alone",
  );
  // On slot 0's attachment, with the uplink as its one nameserver, as a Sandbox is.
  assert.equal(
    statefulSet.spec.template.metadata.annotations["v1.multus-cni.io/default-network"],
    "myinst/jr2-fence-0",
  );
  assert.equal(podSpec.dnsPolicy, "None");
  assert.deepEqual(podSpec.dnsConfig, {
    nameservers: ["198.19.0.1"],
    searches: [],
    options: [{ name: "ndots", value: "1" }],
  });
  assert.equal(podSpec.enableServiceLinks, false);
  assert.deepEqual(podSpec.volumes[0].projected.sources[0].configMap, {
    name: "jr2-instance-harness-trust",
    items: [
      { key: "extra.crt", path: "extra.crt" },
      { key: "bundle.crt", path: "bundle.crt" },
    ],
  });

  // Same wiring a Sandbox's Harness container gets: the harness-config ConfigMap + the env Secret.
  const harness = podSpec.containers[0];
  // This world is NOT a kit checkout (mkWorld's default kitDir is the instance folder), so the
  // resolved ref is the published one — the branch a real instance takes (ADR-0038), at the
  // canonical home (ADR-0044).
  assert.equal(harness.image, `ghcr.io/snapwich/jr2-harness:${KIT_VERSION}`, "the stock image at the kit version");
  assert.deepEqual(harness.env[0], {
    name: "JR2_HARNESS_JSON",
    valueFrom: { configMapKeyRef: { name: "jr2-harness", key: "harness.json" } },
  });
  assert.ok(
    harness.envFrom.some((e: { secretRef?: { name: string } }) => e.secretRef?.name === "jr2-harness-env"),
    "the Harness envFroms its own Secret",
  );
  // The placement gate (ADR-0031): every admission carries its own definition (ADR-0049), so the
  // Harness itself must refuse any non-Menu-only one — no code execution in this pod is a claim
  // this env makes checkable.
  assert.ok(
    harness.env.some((e: { name: string; value?: string }) => e.name === "JR2_MENU_ONLY" && e.value === "1"),
    "the Harness is told it is the Instance Harness",
  );
  // The Custodian at jr2's own name, under the pod's trust; no proxy variable and no socket.
  const env = Object.fromEntries(harness.env.map((e: { name: string; value?: string }) => [e.name, e.value]));
  assert.equal(env.JR2_CUSTODIAN_URL, "https://custodian.jr2.internal");
  assert.equal(env.NODE_EXTRA_CA_CERTS, "/etc/jr2/ca/extra.crt");
  assert.equal(env.SSL_CERT_FILE, "/etc/jr2/ca/bundle.crt");
  for (const name of ["JR2_CUSTODIAN_SOCKET", "HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "JR2_CONTROL_TOKEN"]) {
    assert.ok(!(name in env), `${name} is not set`);
  }
  // An exec probe: no HTTP probe of the kubelet reaches a pod on the Fence.
  assert.deepEqual(harness.readinessProbe.exec.command, [
    "/opt/jr2/bin/effector",
    "healthcheck",
    "http://127.0.0.1:8080/healthz",
  ]);

  // Slot 0's Secret, which the Custodian alone reads: the PLACEMENT's own signed CONTROL token, not
  // the Instance token (tokens.ts, ADR-0013/0031, ADR-0076), and its Stand-in, and a leaf of the
  // Instance's CA for jr2's own name. The pod mounts its Stand-in alone.
  const objects = appliedObjects(w);
  const signing = Buffer.from(
    (objects.get("Secret/jr2-instance")!.stringData as Record<string, string>).JR2_SIGNING_KEY!,
    "base64",
  );
  const slot = readSlotSecret(objects.get("Secret/jr2-custodian-slot-0")!.data);
  assert.deepEqual(slot.spec.owner, { pod: "jr2-instance-harness" });
  assert.equal(slot.files.get("values/JR2_CONTROL_TOKEN")!.toString(), controlToken(signing, "jr2-instance-harness"));
  assert.equal(
    slot.files.get("values/JR2_CONTROL_TOKEN.standin")!.toString(),
    controlStandIn(signing, "jr2-instance-harness"),
  );
  const leaf = slot.files.get(`tls/${leafStem("custodian.jr2.internal", 443)}.crt`)!.toString();
  const ca = Buffer.from(objects.get("Secret/jr2-held-ca")!.stringData["ca.crt"]);
  assert.ok(new X509Certificate(leaf).verify(new X509Certificate(ca).publicKey), "a leaf of the Instance's CA");
  assert.match(new X509Certificate(leaf).subjectAltName ?? "", /DNS:custodian\.jr2\.internal/);
  const standIns = objects.get("Secret/jr2-instance-harness-standins")!;
  assert.deepEqual(Object.keys(standIns.data), ["control-standin"]);
  assert.match(objects.get("ConfigMap/jr2-instance-harness-trust")!.data["extra.crt"], /BEGIN CERTIFICATE/);
  assert.ok(!JSON.stringify(podSpec).includes('"jr2-instance"'), "no container of this pod mounts jr2-instance");
  assert.ok(!JSON.stringify(podSpec).includes("jr2-custodian-slot"), "no container of this pod mounts its slot");
  // Slot 0 is written before the pod, and its rules are live on each Custodian pod before it starts
  // (ADR-0084): `jr2 up` asks each one with the Instance's dial token, over a port-forward.
  const at = (needle: string) => w.kube.applied.findIndex((m) => m.includes(needle));
  assert.ok(at('"jr2-custodian-slot-0"') < at('"kind":"StatefulSet"'));
  assert.deepEqual(
    w.orchestrator.slotPosts.filter((p) => p.slot === 0),
    [{ slot: 0, dial: custodianDialToken(signing) }],
  );
  assert.ok(w.orchestrator.forwards.includes("myinst/pod/pod-1:18081"), w.orchestrator.forwards.join(", "));
  // What the pod had before the Fence goes.
  assert.ok(w.kube.deleted.includes("myinst/configmap/jr2-held-custodian"));
  assert.ok(w.kube.deleted.includes("myinst/secret/jr2-instance-harness-token"));
  assert.equal(objects.get("ConfigMap/jr2-held-custodian"), undefined);
  // `jr2-held` DECLARES: each pod's manifest — nothing rendered per pod. The program is the
  // Custodian's, in its own ConfigMap (ADR-0084).
  const heldCm = objects.get("ConfigMap/jr2-held")!;
  const keys = Object.keys(heldCm.data);
  assert.deepEqual(keys, ["held-instance.json"]);
  assert.ok(statefulSet.spec.template.metadata.annotations["jr2.dev/held-digest"], "a new trust rolls this pod");
});

test("the Instance Harness checks the bearer derived for ITS placement — a digest, never the Instance token's (ADR-0058)", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`, "myinst", DECISIONER_AGENTS);
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);

  const list = w.kube.applied.find((m) => isInstanceList(m) && m.includes(`"jr2-instance"`))!;
  const secret = (JSON.parse(list) as { items: Array<Record<string, any>> }).items.find(
    (i) => i.kind === "Secret" && i.metadata.name === "jr2-instance",
  )!;
  const key = Buffer.from(secret.stringData.JR2_SIGNING_KEY, "base64");
  const env = findInstanceHarness(w).statefulSet!.spec.template.spec.containers[0].env as Array<{
    name: string;
    value?: string;
  }>;
  // Last of the names a `harness.env` entry could take, so none chooses it. Only the list of the
  // container's names, for the Harness's start (ADR-0076), comes after it.
  assert.equal(env.at(-1)?.name, "JR2_HARNESS_ENV_NAMES");
  assert.deepEqual(env.at(-2), {
    name: "JR2_HARNESS_TOKEN_SHA256",
    value: harnessTokenDigest(key, "jr2-instance-harness"),
  });
  assert.ok(!env.some((e) => e.name === "JR2_ECHO_TOKEN_SHA256"), "the Instance token's digest is gone");
});

/** The NetworkPolicies the instance List carries, by name. */
function policiesOf(w: World): Record<string, Record<string, any>> {
  const list = w.kube.applied.find((m) => isInstanceList(m) && m.includes(`"jr2-orchestrator"`))!;
  const items = (JSON.parse(list) as { items: Array<Record<string, any>> }).items;
  return Object.fromEntries(items.filter((i) => i.kind === "NetworkPolicy").map((i) => [i.metadata.name, i]));
}

test("no NetworkPolicy selects a Harness pod, and each one jr2 made before the Fence goes on an upgrade (ADR-0084)", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`, "myinst", DECISIONER_AGENTS);
  const w = mkWorld(root);
  // What an Instance of before the Fence has: the four Harness pod policies, beside the two that
  // jr2 still makes (the Custodian's, the Instance Effector's).
  const before = [
    "jr2-sandbox-ingress",
    "jr2-sandbox-egress",
    "jr2-instance-harness-ingress",
    "jr2-instance-harness-egress",
  ];
  w.kube.policies = [...before, "jr2-custodian", "jr2-instance-effector"].map((name) => ({ metadata: { name } }));
  assert.equal(await up(["--yes"], w.io), 0);
  // A Harness pod is on the Fence, with no address on the cluster's network: no policy is for it.
  assert.deepEqual(Object.keys(policiesOf(w)), []);
  // Read by jr2's own labels, so a policy of the user's is never listed.
  assert.deepEqual(w.kube.policySelectors, ["jr2.dev/instance=myinst,app.kubernetes.io/managed-by=jr2"]);
  for (const name of before) {
    assert.ok(w.kube.deleted.includes(`myinst/networkpolicy/${name}`), `${name} is deleted`);
  }
  assert.ok(!w.kube.deleted.includes("myinst/networkpolicy/jr2-custodian"), "the Custodian's stays");
  // The Instance Effector's goes only by its own converge (no http Effect here), never by the sweep.
  assert.ok(w.kube.deleted.filter((d) => d === "myinst/networkpolicy/jr2-instance-effector").length <= 1);
});

test("a Sandbox made before the Fence keeps the two Sandbox policies until it goes, and the converge after deletes them (ADR-0084)", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`, "myinst", DECISIONER_AGENTS);
  const w = mkWorld(root);
  const before = ["jr2-sandbox-ingress", "jr2-sandbox-egress", "jr2-instance-harness-ingress"];
  w.kube.policies = [...before, "jr2-custodian"].map((name) => ({ metadata: { name } }));
  // One Sandbox of jr2's own kind of before agent-sandbox, made by an Orchestrator of before the Fence (no
  // spec.network), and one of the same kind on the Fence.
  w.kube.set("", "customresourcedefinition", "sandboxes.core.jr2.dev", {
    metadata: { name: "sandboxes.core.jr2.dev" },
  });
  w.kube.oldSandboxes = [
    { metadata: { name: "ws-old", namespace: "myinst" }, spec: {} },
    { metadata: { name: "ws-new", namespace: "myinst" }, spec: { network: {} } },
  ];
  assert.equal(await up(["--yes"], w.io), 0);
  assert.ok(!w.kube.deleted.includes("myinst/networkpolicy/jr2-sandbox-ingress"), "kept while ws-old runs");
  assert.ok(!w.kube.deleted.includes("myinst/networkpolicy/jr2-sandbox-egress"), "kept while ws-old runs");
  assert.ok(w.kube.deleted.includes("myinst/networkpolicy/jr2-instance-harness-ingress"), "no Sandbox needs it");
  assert.match(w.err.join("\n"), /1 Sandbox\(es\) made before the Fence \(ws-old\) keep their NetworkPolicies/);

  // ws-old is gone: the next converge deletes the two policies.
  w.kube.oldSandboxes = [w.kube.oldSandboxes[1]!];
  assert.equal(await up(["--yes"], w.io), 0);
  assert.ok(w.kube.deleted.includes("myinst/networkpolicy/jr2-sandbox-ingress"));
  assert.ok(w.kube.deleted.includes("myinst/networkpolicy/jr2-sandbox-egress"));
});

test("both readiness probes set a period — a ~1s boot must not be billed as a 10s rollout wait", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`, "myinst", DECISIONER_AGENTS);
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);

  const list = w.kube.applied.find(isInstanceList)!;
  const orchestrator = (JSON.parse(list) as { items: Array<Record<string, any>> }).items.find(
    (i) => i.kind === "Deployment" && i.metadata.name === "jr2-orchestrator",
  )!;
  const { statefulSet: harness } = findInstanceHarness(w);

  // Measured on kind: the Orchestrator answers /healthz 1.1s after its container starts, and the
  // omitted period (k8s default 10s) made the rollout 11.0s. The period is the rollout wait.
  //
  // The threshold is pinned BESIDE it, because the period alone would have paid for the faster
  // rollout with the stall tolerance: one knob sets both, and these pods are single-replica, so
  // dropping the only endpoint is an outage rather than a failover. 15 × 2s holds the 30s that the
  // default 3 × 10s gave. A future edit that shortens the period must move this too.
  for (const probe of [
    orchestrator.spec.template.spec.containers[0].readinessProbe,
    harness!.spec.template.spec.containers[0].readinessProbe,
  ]) {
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

test("the Instance Harness is a StatefulSet of one: its conversations on a claim, a drain for a grace, a headless Service that names its node (ADR-0031, ADR-0084)", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`, "myinst", DECISIONER_AGENTS);
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);
  const { statefulSet } = findInstanceHarness(w);

  assert.equal(statefulSet!.spec.replicas, 1, "N is 1 until a measured need");
  assert.equal(statefulSet!.spec.serviceName, "jr2-instance-harness-pods", "governed by the headless Service");
  // The volume is the value: one claim per ordinal, and it goes with the StatefulSet, not a scale.
  assert.deepEqual(
    statefulSet!.spec.volumeClaimTemplates.map((t: Record<string, any>) => [
      t.metadata.name,
      t.spec.accessModes,
      t.spec.resources.requests.storage,
    ]),
    [["conversations", ["ReadWriteOnce"], "1Gi"]],
  );
  assert.deepEqual(statefulSet!.spec.persistentVolumeClaimRetentionPolicy, {
    whenDeleted: "Delete",
    whenScaled: "Retain",
  });

  const pod = statefulSet!.spec.template.spec;
  // The drain: a Turn's worst case, so a deploy loses no Turn.
  assert.equal(pod.terminationGracePeriodSeconds, 600);
  assert.equal(pod.securityContext.fsGroup, 2000, "the claim is writable by the Harness's group");
  const [harness] = pod.containers;
  // Under `/run/jr2`, with every other path that the Harness holds alone (ADR-0076).
  assert.deepEqual(harness.volumeMounts[0], { name: "conversations", mountPath: "/run/jr2/conversations" });
  assert.ok(
    harness.env.some(
      (e: { name: string; value?: string }) =>
        e.name === "JR2_CONVERSATIONS_DIR" && e.value === "/run/jr2/conversations",
    ),
    "the Harness is told where its conversations persist",
  );

  // No address routes to it: the Orchestrator dials slot 0 through the Custodian pod on its node,
  // and finds the node in the EndpointSlices of the headless Service, also while the pod drains.
  const governing = appliedObjects(w).get("Service/jr2-instance-harness-pods")!;
  assert.equal(governing.spec.clusterIP, "None");
  assert.equal(governing.spec.publishNotReadyAddresses, true);
  assert.deepEqual(governing.spec.selector, { app: "jr2-instance-harness" });
  assert.equal(appliedObjects(w).get("Service/jr2-instance-harness"), undefined);

  // `jr2 up` waits out a rollout as long as the old pod may drain, then its start.
  assert.equal(w.kube.rolloutTimeouts["myinst/jr2-instance-harness"], 600 + 180);
});

test("the Instance Harness takes the Sandbox placement: a Custodian pod is on its node (ADR-0031, ADR-0084)", async () => {
  const root = await mkInstance(
    `export default { name: "myinst", sandbox: { nodeSelector: { pool: "agents" }, tolerations: [{ key: "agents", operator: "Exists" }] } };\n`,
    "myinst",
    DECISIONER_AGENTS,
  );
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);
  const pod = findInstanceHarness(w).statefulSet!.spec.template.spec;
  assert.deepEqual(pod.nodeSelector, { pool: "agents" });
  assert.deepEqual(pod.tolerations, [{ key: "agents", operator: "Exists" }]);
});

test('no "none" definitions → nothing new deploys, and a stale Instance Harness is deleted on converge', async () => {
  // Agents exist, none of them Menu-only: the feature stays invisible (ADR-0031).
  const root = await mkInstance(`export default { name: "myinst" };\n`, "myinst", {
    coder: { model: "anthropic/claude-x" },
  });
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);

  const { statefulSet, service } = findInstanceHarness(w);
  assert.equal(statefulSet, undefined);
  assert.equal(service, undefined);
  // Idempotent converge: a definition that dropped its "none" must not leave a stale StatefulSet —
  // nor its conversations (ADR-0031), nor either Service.
  assert.ok(w.kube.deleted.includes("myinst/statefulset/jr2-instance-harness"));
  assert.ok(w.kube.deleted.includes("myinst/persistentvolumeclaim/conversations-jr2-instance-harness-0"));
  assert.ok(w.kube.deleted.includes("myinst/service/jr2-instance-harness"));
  assert.ok(w.kube.deleted.includes("myinst/service/jr2-instance-harness-pods"));
});

test("the Instance Harness runs the refs THIS converge resolved — the same ones the map names", async () => {
  // There is no `images` block to override them with (ADR-0038): in a kit checkout the Instance
  // Harness runs the content-addressed images just built here, and nothing else can be pointed at.
  // The accepted asymmetry: this StatefulSet names its images in the pod template (it is SUPPOSED
  // to roll when they move), while a Sandbox's refs travel through the jr2-images ConfigMap.
  const kit = await mkKit();
  const root = await mkInstance(`export default { name: "myinst" };\n`, "myinst", DECISIONER_AGENTS);
  const w = mkWorld(root, { kitDir: kit });
  assert.equal(await up(["--yes"], w.io), 0);

  const images = imagesOf(w);
  assert.match(images.harness, /^jr2-harness:[0-9a-f]{12}-amd64$/);
  const { statefulSet } = findInstanceHarness(w);
  assert.equal(statefulSet!.spec.template.spec.containers[0].image, images.harness);
  assert.equal(statefulSet!.spec.template.spec.initContainers, undefined, "the Custodian is outside the pod");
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

test("the Instance Harness with two held secrets: the Custodian alone mounts what it holds (ADR-0059)", async () => {
  // The LiteLLM shape (ADR-0059's example): a catalog provider moved to a gateway, its key held
  // with no hosts (the gateway's host is its default), and a second key referenced from a Secret
  // the user manages.
  const root = await mkInstance(
    `export default { name: "myinst", harness: { catalog: { anthropic: { baseUrl: "https://litellm.corp.example" } } }, ` +
      `secrets: [{ name: "ANTHROPIC_API_KEY", value: "sk-litellm-secret", paths: ["/v1/messages"] }, ` +
      `{ name: "OPENAI_API_KEY", valueFrom: { secretKeyRef: { name: "team", key: "openai" } }, hosts: ["api.openai.com"] }] };\n`,
    "myinst",
    { ...DECISIONER_AGENTS, critic: { model: "openai/gpt-x", workspace: "none" } },
  );
  const w = mkWorld(root);
  w.kube.set("myinst", "secret", "team", { data: { openai: "c2stb3Blbg==" } } as never);
  assert.equal(await up(["--yes"], w.io), 0);

  const list = w.kube.applied.find((m) => isInstanceList(m) && m.includes(`"jr2-held"`))!;
  const items = (JSON.parse(list) as { items: Array<Record<string, any>> }).items;
  const manifest = JSON.parse(
    items.find((i) => i.metadata.name === "jr2-held")!.data["held-instance.json"],
  ) as HeldManifest;
  assert.deepEqual(
    manifest.secrets.map((s) => [s.name, s.source.kind, s.hosts.map((h) => h.host)]),
    [
      ["ANTHROPIC_API_KEY", "literal", ["litellm.corp.example"]],
      ["OPENAI_API_KEY", "secret", ["api.openai.com"]],
    ],
  );
  // The catalog rides the Harness's config: the gateway is where pi sends `anthropic/…` turns.
  const harnessCm = items.find((i) => i.kind === "ConfigMap" && i.metadata.name === "jr2-harness")!;
  assert.deepEqual(JSON.parse(harnessCm.data["harness.json"]).catalog, {
    anthropic: { baseUrl: "https://litellm.corp.example" },
  });

  const pod = findInstanceHarness(w).statefulSet!.spec.template.spec;
  const env = pod.containers[0].env as Array<{ name: string; value?: string }>;
  // The Stand-ins are SECRET and FILES (ADR-0059, ADR-0076): minted by `jr2 up` for this pod
  // (`instance`), in the pod's Stand-in Secret, mounted under `/run/jr2/standins/` — never env.
  assert.ok(!env.some((e) => e.name === "ANTHROPIC_API_KEY" || e.name === "OPENAI_API_KEY"), "no Stand-in in env");
  const objects = appliedObjects(w);
  const signing = Buffer.from(
    (objects.get("Secret/jr2-instance")!.stringData as Record<string, string>).JR2_SIGNING_KEY!,
    "base64",
  );
  const decode = (data: Record<string, string>) =>
    Object.fromEntries(Object.entries(data).map(([k, v]) => [k, Buffer.from(v, "base64").toString()]));
  const minted = decode(objects.get("Secret/jr2-instance-harness-standins")!.data);
  const slot = readSlotSecret(objects.get("Secret/jr2-custodian-slot-0")!.data);
  for (const name of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) {
    assert.equal(minted[`standin-${name}`], heldStandIn(signing, "instance", name));
    assert.match(minted[`standin-${name}`]!, new RegExp(`^jr2-held-${name}\\.[A-Za-z0-9_-]{43}$`));
    assert.ok(!minted[`standin-${name}`]!.includes("sk-ant-oat"), "never pi's OAuth mark (ADR-0059)");
    // The Custodian compares the same Stand-in, from slot 0's Secret.
    assert.equal(slot.files.get(`values/${name}.standin`)!.toString(), minted[`standin-${name}`]);
  }
  // The literal's value is where the Custodian reads it: `jr2-held-secrets-instance`, which slot 0
  // names. The slot Secret holds no value.
  assert.equal(slot.spec.heldPod, "instance");
  assert.equal(slot.files.get("values/ANTHROPIC_API_KEY"), undefined);
  const credentials = pod.volumes.find((v: { name: string }) => v.name === "harness-credentials");
  assert.deepEqual(credentials.projected.sources[0].secret, {
    name: "jr2-instance-harness-standins",
    items: [
      { key: "control-standin", path: "control/standin" },
      { key: "standin-ANTHROPIC_API_KEY", path: "standins/ANTHROPIC_API_KEY" },
      { key: "standin-OPENAI_API_KEY", path: "standins/OPENAI_API_KEY" },
    ],
  });
  assert.equal(
    env.find((e) => e.name === "HTTPS_PROXY"),
    undefined,
    "no proxy variable on the Fence",
  );
  assert.deepEqual(env.at(-2)?.name, "JR2_HARNESS_TOKEN_SHA256", "the gate still rides after harness.env");
  assert.deepEqual(env.at(-1)?.name, "JR2_HARNESS_ENV_NAMES", "the list of the container's names, last (ADR-0076)");

  // No container of the pod references what the Custodian holds, or the CA.
  const held = ["jr2-held-secrets-instance", "jr2-held-tls", "jr2-held-ca", "team"];
  const podRefs = JSON.stringify(pod);
  for (const name of held) assert.ok(!podRefs.includes(`"${name}"`), `the pod references ${name}`);
  // The Custodian's Role names them, and no other Secret of the user's.
  const role = objects.get("Role/jr2-custodian")!;
  for (const name of ["jr2-held-secrets-instance", "team"]) assert.ok(role.rules[0].resourceNames.includes(name));
  // The provider preflight's check pod holds its own copy for its life (ADR-0019); it is left out here.
  const everything = w.kube.applied.filter((m) => !m.includes(`"jr2.dev/provider-preflight"`)).join("\n");
  const caMentions = everything.split('"jr2-held-ca"').length - 1;
  assert.equal(caMentions, 1, "jr2-held-ca is named once: by its own Secret, and by no pod");
  assert.ok(
    !everything.replace(/"sk-litellm-secret"/, "").includes("sk-litellm-secret"),
    "the value is in one place alone",
  );
  assert.ok(
    items.find((i) => i.metadata.name === "jr2-held-secrets-instance")!.stringData.ANTHROPIC_API_KEY ===
      "sk-litellm-secret",
    "…the Custodian's Secret",
  );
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
    /refusing: workflow "sized" \(on the Machine composed as "review"\): the Size leaves the Harness container 224Mi/,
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
    // The Kata case (this world's): each Sandbox pod also holds its VM's overhead on the node (ADR-0085, ADR-0064).
    /warning: no Sandbox node right now has the allocatable for a Size of memory 64Gi, cpu 2, and the VM's memory \S+ and cpu \S+ on top \(workflow "sized"\)/,
  );

  // A node that holds the Size and not the VM's overhead on top of it is no node for it.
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
    /no Sandbox node right now has the allocatable for a Size of memory 64Gi, cpu 2, and the VM's/,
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
    /no Sandbox node right now has the allocatable for a Size of memory 64Gi, cpu 2, and the VM's memory 2Gi and cpu 1 on top/,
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
  const cache = objects.get("DaemonSet/jr2-repo-cache")!.spec.template.spec;
  assert.equal(cache.priorityClassName, "jr2-control");
  // The one exception: `git index-pack` spikes, and its OOM costs only a refetch.
  assert.deepEqual(cache.containers[0].resources, {
    requests: { cpu: "50m", memory: "128Mi" },
    limits: { memory: "1Gi" },
  });
});

test("the Instance Harness: kit-sized, the sandbox class, and the two disruption opt-outs (ADR-0060)", async () => {
  const root = await mkInstance(
    `export default { name: "myinst", priorityClasses: { sandbox: "batch-low" } };\n`,
    "myinst",
    {
      triager: { model: "anthropic/claude-haiku-x", workspace: "none" },
    },
  );
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);
  const deploy = appliedObjects(w).get("StatefulSet/jr2-instance-harness")!;
  const pod = deploy.spec.template;
  assert.equal(pod.spec.priorityClassName, "batch-low");
  assert.equal(pod.metadata.annotations["cluster-autoscaler.kubernetes.io/safe-to-evict"], "false");
  assert.equal(pod.metadata.annotations["karpenter.sh/do-not-disrupt"], "true");
  const [harness] = pod.spec.containers;
  assert.deepEqual(harness.resources, { requests: { cpu: "250m", memory: "1Gi" }, limits: { memory: "1Gi" } });
  assert.equal(pod.spec.initContainers, undefined, "the Custodian is outside the pod (ADR-0084)");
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

test("a mac Hook alone converges the Instance Effector: its secret placed there, its kind's posts in the fence, the Hook reported (ADR-0068)", async () => {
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
    /instance effector: converging \(hook forge, hook chat; secrets `GH_HOOK`, `SLACK_SIGNING`; grace 30s\)/,
  );
  const list = w.kube.applied.find(
    (m) => m.includes(`"name":"jr2-instance-effector"`) && m.includes(`"kind":"Deployment"`),
  )!;
  const [secret] = (JSON.parse(list) as { items: Array<Record<string, any>> }).items;
  assert.equal(secret!.stringData["secret.GH_HOOK"], "gh-hook-value-0123");
  assert.deepEqual(JSON.parse(secret!.stringData["effector.json"]).targets, [
    { scheme: "https", host: "hooks.slack.com", port: 443, secrets: [] },
  ]);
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
  assert.match(out, /instance effector: none/, "a token Hook needs no Instance Effector");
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
  const list = w.kube.applied.find(
    (m) => m.includes(`"name":"jr2-instance-effector"`) && m.includes(`"kind":"Deployment"`),
  )!;
  const [secret, deployment] = (JSON.parse(list) as { items: Array<Record<string, any>> }).items;
  assert.equal(secret!.stringData["secret.SLACK_TOKEN"], "xoxb-token-value-0123");
  assert.deepEqual(JSON.parse(secret!.stringData["effector.json"]), {
    version: 1,
    placement: "instance",
    targets: [{ scheme: "https", host: "mcp.slack.example", port: 443, secrets: ["SLACK_TOKEN"] }],
    mcp: { "slack-acme": { url: "https://mcp.slack.example/mcp", secret: "SLACK_TOKEN", timeoutMs: 90_000 } },
  });
  assert.equal(
    deployment!.spec.template.spec.terminationGracePeriodSeconds,
    120,
    "the server's timeout, plus the read margin",
  );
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

test("an http Effect places its secret in the Instance Effector: the four objects, the key, the report (ADR-0068)", async () => {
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
  assert.match(out, /instance effector: converging \(notify\/comment; secrets `jira`; grace 150s\)/);

  const list = w.kube.applied.find(
    (m) => m.includes(`"name":"jr2-instance-effector"`) && m.includes(`"kind":"Deployment"`),
  )!;
  const items = (JSON.parse(list) as { items: Array<Record<string, any>> }).items;
  assert.deepEqual(
    items.map((i) => i.kind),
    ["Secret", "Deployment", "Service", "NetworkPolicy"],
  );
  const [secret, deployment, service, policy] = items;
  assert.equal(secret!.stringData["secret.jira"], "jira-token-value-0123");
  assert.equal(secret!.stringData.orphan, undefined, "a secret nothing names goes nowhere");
  const instanceList = w.kube.applied.find((m) => isInstanceList(m) && m.includes(`"jr2-instance"`))!;
  const instanceSecret = (JSON.parse(instanceList) as { items: Array<Record<string, any>> }).items.find(
    (i) => i.kind === "Secret" && i.metadata.name === "jr2-instance",
  )!;
  const signing = Buffer.from(instanceSecret.stringData.JR2_SIGNING_KEY, "base64");
  assert.equal(secret!.stringData.key, effectorKey(signing, "instance"), "the placement's key, derived");
  assert.deepEqual(JSON.parse(secret!.stringData["effector.json"]), {
    version: 1,
    placement: "instance",
    targets: [{ scheme: "https", host: "jira.example.com", port: 443, secrets: ["jira"] }],
  });
  const pod = deployment!.spec.template.spec;
  assert.equal(deployment!.spec.strategy.rollingUpdate.maxSurge, 1);
  assert.equal(pod.terminationGracePeriodSeconds, 150, "the longest Effect timeout, plus the read margin");
  assert.deepEqual(pod.containers[0].command, ["/opt/jr2/bin/effector"]);
  assert.match(pod.containers[0].image, /jr2-harness/);
  assert.equal(pod.containers[0].securityContext.readOnlyRootFilesystem, true);
  assert.equal(pod.containers[0].securityContext.runAsNonRoot, true);
  assert.equal(pod.automountServiceAccountToken, false);
  assert.ok(deployment!.spec.template.metadata.annotations["jr2.dev/effector-digest"]);
  assert.deepEqual(pod.volumes.find((v: { name: string }) => v.name === "secrets").projected.sources, [
    { secret: { name: "jr2-instance-effector", items: [{ key: "secret.jira", path: "jira" }] } },
  ]);
  assert.equal(service!.spec.clusterIP, "None");
  assert.equal(service!.spec.publishNotReadyAddresses, true);
  // The policy guards the Effector's own pods: its selector is exactly theirs, and every label it
  // asks for is on the pod template — a selector that matches no pod would guard nothing (ADR-0068).
  assert.deepEqual(policy!.spec.podSelector, { matchLabels: { app: "jr2-instance-effector" } });
  const podLabels = deployment!.spec.template.metadata.labels as Record<string, string>;
  for (const [k, v] of Object.entries(policy!.spec.podSelector.matchLabels as Record<string, string>)) {
    assert.equal(podLabels[k], v, `the Effector's pods carry ${k}=${v}, so the policy selects them`);
  }
  assert.deepEqual(policy!.spec.policyTypes, ["Ingress"]);
  assert.deepEqual(policy!.spec.ingress, [
    { from: [{ podSelector: { matchLabels: { app: "jr2-orchestrator", "jr2.dev/instance": "myinst" } } }] },
  ]);
  assert.ok(
    !JSON.stringify(w.kube.applied.filter((m) => !m.includes("jr2-instance-effector"))).includes(
      "jira-token-value-0123",
    ),
    "the value lands in the Effector's Secret alone",
  );
});

test("the Instance Effector trusts the instance's caBundle: the jr2-ca ConfigMap mounted, JR2_CA_FILE naming its file (ADR-0068, ADR-0020)", async () => {
  const effectorPod = async (config: string, pem?: string) => {
    const root = await withHttpEffect(await mkInstance(config));
    if (pem) await writeFile(join(root, "ca.crt"), pem);
    const w = mkWorld(root);
    assert.equal(await up(["--yes"], w.io), 0);
    const list = w.kube.applied.find(
      (m) => m.includes(`"name":"jr2-instance-effector"`) && m.includes(`"kind":"Deployment"`),
    )!;
    const items = (JSON.parse(list) as { items: Array<Record<string, any>> }).items;
    return { pod: items.find((i) => i.kind === "Deployment")!.spec.template.spec, w };
  };
  const secrets = `secrets: [{ name: "jira", value: "jira-token-value-0123" }]`;
  const pem = "-----BEGIN CERTIFICATE-----\nfake\n-----END CERTIFICATE-----\n";
  const { pod, w } = await effectorPod(
    `export default { name: "myinst", harness: { caBundle: "ca.crt" }, ${secrets} };\n`,
    pem,
  );
  const [container] = pod.containers;
  const caFile = container.env.find((e: { name: string }) => e.name === "JR2_CA_FILE");
  const caMount = container.volumeMounts.find((m: { name: string }) => m.name === "ca");
  assert.deepEqual(
    pod.volumes.find((v: { name: string }) => v.name === "ca"),
    { name: "ca", configMap: { name: "jr2-ca" } },
  );
  assert.equal(caMount.readOnly, true);
  assert.equal(caFile.value, `${caMount.mountPath}/ca.crt`, "the env names the mounted file");
  const cm = JSON.parse(w.kube.applied.find((m) => m.includes(`"name":"jr2-ca"`))!);
  assert.equal(cm.data["ca.crt"], pem, "…and the ConfigMap holds the bundle under that key");

  const none = (await effectorPod(`export default { name: "myinst", ${secrets} };\n`)).pod;
  assert.ok(!none.volumes.some((v: { name: string }) => v.name === "ca"), "no caBundle, no mount");
  assert.ok(!none.containers[0].env.some((e: { name: string }) => e.name === "JR2_CA_FILE"));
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
    assert.equal(await up(["--yes"], w.io), 0);
    const list = w.kube.applied.find(
      (m) => m.includes(`"name":"jr2-instance-effector"`) && m.includes(`"kind":"Deployment"`),
    )!;
    const items = (JSON.parse(list) as { items: Array<Record<string, any>> }).items;
    return items.find((i) => i.kind === "Deployment")!.spec.template.metadata.annotations["jr2.dev/effector-digest"];
  };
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
  const digest = async (): Promise<string> => {
    w.kube.applied.length = 0;
    assert.equal(await up(["--yes"], w.io), 0);
    const list = w.kube.applied.find(
      (m) => m.includes(`"name":"jr2-instance-effector"`) && m.includes(`"kind":"Deployment"`),
    )!;
    const items = (JSON.parse(list) as { items: Array<Record<string, any>> }).items;
    return items.find((i) => i.kind === "Deployment")!.spec.template.metadata.annotations["jr2.dev/effector-digest"];
  };
  w.kube.set("myinst", "secret", "team", { data: { jira: b64("team-jira-value-0123") } } as never);
  const first = await digest();
  assert.equal(await digest(), first, "the same value, the same pod");
  w.kube.set("myinst", "secret", "team", { data: { jira: b64("team-jira-value-4567") } } as never);
  const rotated = await digest();
  assert.notEqual(rotated, first, "a new value under the same key rolls it");
  assert.ok(!w.kube.applied.some((m) => m.includes("team-jira-value")), "no applied object holds the value");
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

test("a value edited in the user's Secret behind a valueFrom reaches the Custodian with no roll of the Instance Harness, and slot 0's Secret stays the same (ADR-0059, ADR-0084)", async () => {
  const root = await mkInstance(
    `export default { name: "myinst", secrets: [` +
      `{ name: "ANTHROPIC_API_KEY", valueFrom: { secretKeyRef: { name: "team", key: "anthropic" } } }] };\n`,
    "myinst",
    DECISIONER_AGENTS,
  );
  const w = mkWorld(root);
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  // The kept signing key: the digest is keyed with it, so every converge here keys with one.
  w.kube.set("myinst", "secret", "jr2-instance", {
    data: { JR2_INSTANCE_TOKEN: b64("tok"), JR2_SIGNING_KEY: b64(randomBytes(32).toString("base64")) },
  } as never);
  const digest = async (): Promise<string> => {
    w.kube.applied.length = 0;
    assert.equal(await up(["--yes"], w.io), 0);
    // The cluster keeps the CA and the leaves this converge applied, as a real one does.
    const items = (
      JSON.parse(w.kube.applied.find((m) => isInstanceList(m) && m.includes(`"jr2-held-ca"`))!) as {
        items: Array<Record<string, any>>;
      }
    ).items;
    for (const name of ["jr2-held-ca", "jr2-held-tls"]) {
      const kept = items.find((i) => i.metadata.name === name)!.stringData as Record<string, string>;
      w.kube.set("myinst", "secret", name, {
        data: Object.fromEntries(Object.entries(kept).map(([k, v]) => [k, b64(v)])),
      } as never);
    }
    // …and slot 0's Secret, whose placeholder table the next converge keeps.
    const slot = appliedObjects(w).get("Secret/jr2-custodian-slot-0")!;
    w.kube.set("myinst", "secret", "jr2-custodian-slot-0", { data: slot.data } as never);
    return JSON.stringify([
      findInstanceHarness(w).statefulSet!.spec.template.metadata.annotations["jr2.dev/held-digest"],
      slot.data,
    ]);
  };
  w.kube.set("myinst", "secret", "team", { data: { anthropic: b64("sk-ant-first-value") } } as never);
  const first = await digest();
  assert.equal(await digest(), first, "the same value, the same pod and slot");
  // The Custodian reads the user's Secret itself (ADR-0059): nothing that `jr2 up` writes changes.
  w.kube.set("myinst", "secret", "team", { data: { anthropic: b64("sk-ant-rotated-value") } } as never);
  assert.equal(await digest(), first, "a new value under the same key rolls nothing");
  assert.ok(!w.kube.applied.some((m) => m.includes("sk-ant-")), "no applied object holds the value");
});

test("no Effect placed there: no Instance Effector, and a stale one is deleted (ADR-0068)", async () => {
  const w = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  assert.equal(await up(["--yes"], w.io), 0);
  assert.match(w.err.join("\n"), /instance effector: none \(no Effect is placed there, and no Hook needs it\)/);
  for (const kind of ["deployment", "service", "networkpolicy", "secret"]) {
    assert.ok(w.kube.deleted.includes(`myinst/${kind}/jr2-instance-effector`), kind);
  }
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
  assert.ok(!w.kube.applied.some((m) => m.includes(`"name":"jr2-instance-effector"`)), "no Effector is applied");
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
  // The Workspace's pod has its own manifest and its own values' Secret; the Effector its own.
  const objects = appliedObjects(w);
  const pod = workspaceHeldPod({ workflow: "coding", route: [] });
  assert.deepEqual(objects.get(`Secret/jr2-held-secrets-${pod}`)?.stringData, { JIRA_TOKEN: "jira-token-value-0123" });
  const cm = objects.get("ConfigMap/jr2-held")!;
  assert.deepEqual(
    (JSON.parse(cm.data[`held-${pod}.json`]) as HeldManifest).secrets.map((s) => s.name),
    ["JIRA_TOKEN"],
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
    const cm = appliedObjects(w).get("ConfigMap/jr2-held")!;
    for (const [key, manifest] of Object.entries(cm.data as Record<string, string>)) {
      if (key.startsWith("held-")) assert.deepEqual(JSON.parse(manifest).secrets, [], `${name} in ${key}`);
    }
    assert.equal(appliedObjects(w).get(`Secret/jr2-held-secrets-instance`), undefined);
    assert.match(w.err.join("\n"), new RegExp(`secret ${name}: an Effect secret in the Instance Effector`));
  }
});

/** A Workspace pod's manifest as the walk places it: two bound secrets, each its own host. */
function wsManifest(i: number): HeldManifest {
  return {
    version: 1,
    egress: [],
    secrets: [
      {
        name: "ANTHROPIC_API_KEY",
        source: { kind: "secret", secret: "team", key: "anthropic" },
        hosts: [{ host: "api.anthropic.com", port: 443, leaf: leafStem("api.anthropic.com", 443) }],
        headers: ["x-api-key"],
        paths: ["/v1/messages"],
      },
      {
        name: `JIRA_TOKEN_${i}`,
        source: { kind: "literal" },
        hosts: [{ host: `jira-${i}.example.com`, port: 443, leaf: leafStem(`jira-${i}.example.com`, 443) }],
        headers: ["authorization"],
      },
    ],
  };
}

test("jr2-held grows by one manifest per Workspace — 40 Workspaces stay under the apply limit (ADR-0059)", () => {
  // The @kind failure this pins: nine pods' rendered Envoy files in one ConfigMap passed client-side
  // apply's 256 KiB annotation. `jr2 up` DECLARES; a pod's maker renders its own files.
  const heldOf = (n: number): HeldObjects => ({
    pods: Array.from({ length: n }, (_, i) => ({
      pod: workspaceHeldPod({ workflow: `w${i}`, route: [] }),
      manifest: wsManifest(i),
      values: {},
    })),
    leaves: {},
  });
  const heldCm = (n: number): { text: string; data: Record<string, string> } => {
    const list = JSON.parse(
      instanceObjects({
        name: "myinst",
        namespace: "myinst",
        image: "jr2-orchestrator:o",
        secretData: {},
        harnessEnvData: {},
        held: heldOf(n),
        imageRefs: {},
      }),
    ) as { items: Array<Record<string, any>> };
    const cm = list.items.find((i) => i.kind === "ConfigMap" && i.metadata.name === "jr2-held")!;
    // The whole List, too: no object carries a rendered file or the program, which is the
    // Custodian's (ADR-0084).
    assert.equal(JSON.stringify(list).split("function envoy_on_request").length - 1, 0, "no program");
    assert.ok(!list.items.some((i) => i.metadata.name === "jr2-held-custodian"), "no Instance Harness, no files");
    return { text: JSON.stringify(cm), data: cm.data };
  };

  const forty = heldCm(40);
  assert.ok(forty.text.length < 256 * 1024, `jr2-held for 40 Workspaces: ${forty.text.length} bytes`);
  assert.equal(Object.keys(forty.data).length, 40, "forty manifests");
  for (const key of Object.keys(forty.data)) {
    assert.ok(/^held-ws-[0-9a-f]+\.json$/.test(key), `no rendered file: ${key}`);
  }

  // One more Workspace adds its manifest, and nothing else.
  const fortyOne = heldCm(41);
  const added = Object.keys(fortyOne.data).filter((k) => !(k in forty.data));
  assert.equal(added.length, 1);
  const entry = JSON.stringify({ [added[0]!]: fortyOne.data[added[0]!] }).length - 2 + 1; // `,"k":"v"`
  assert.equal(fortyOne.text.length - forty.text.length, entry);
});

test("a Workspace's Sandbox Effector: its manifest rides jr2-held with names only; its Secret holds its literals and effector.json (ADR-0068)", () => {
  const pod = workspaceHeldPod({ workflow: "ticket", route: [] });
  const list = JSON.parse(
    instanceObjects({
      name: "myinst",
      namespace: "myinst",
      image: "jr2-orchestrator:o",
      secretData: {},
      harnessEnvData: {},
      held: { pods: [], leaves: {} },
      imageRefs: {},
      sandboxEffectors: [
        {
          placement: "sandbox",
          pod,
          label: 'Workspace of workflow "ticket"',
          secrets: [
            { name: "aws", source: { kind: "literal" } },
            { name: "kube", source: { kind: "secret", secret: "team", key: "kubeconfig" } },
          ],
          values: { aws: "aws-secret-value-0123" },
          targets: [],
          pushes: [{ slot: "app", sign: true, url: "https://github.com/acme/app.git", match: "*" }],
          commands: true,
          custodian: [],
          custodianValues: {},
          effects: ["ticket/deploy", "ticket/publish"],
        },
      ],
      gitPush: {
        secrets: [
          {
            name: "jr2-git-push-0a1b2c3d",
            data: { "entry.json": "e30=", password: Buffer.from("ghp_token_value_0123").toString("base64") },
          },
        ],
        manifest: {
          version: 1,
          entries: [{ match: "*", order: 0, secret: "jr2-git-push-0a1b2c3d", push: ["token"], sign: "ssh" }],
        },
      },
    }),
  ) as { items: Array<Record<string, any>> };
  const cm = list.items.find((i) => i.kind === "ConfigMap" && i.metadata.name === "jr2-held")!;
  const manifest = JSON.parse(cm.data[`effector-${pod}.json`]);
  assert.deepEqual(manifest, {
    version: 1,
    secret: `jr2-effector-${pod}`,
    sources: [
      { secret: { name: `jr2-effector-${pod}`, items: [{ key: "secret.aws", path: "aws" }] } },
      { secret: { name: "team", items: [{ key: "kubeconfig", path: "kube" }] } },
    ],
    // Its pushes by Repo Slot (ADR-0051): the provision matches each url and names the entry's Secret.
    pushes: [{ slot: "app", sign: true }],
  });
  // The push manifest: names only.
  assert.deepEqual(JSON.parse(cm.data["git-push.json"]), {
    version: 1,
    entries: [{ match: "*", order: 0, secret: "jr2-git-push-0a1b2c3d", push: ["token"], sign: "ssh" }],
  });
  assert.ok(!JSON.stringify(cm).includes("aws-secret-value") && !JSON.stringify(cm).includes("ghp_token"), "no value");
  const secret = list.items.find((i) => i.kind === "Secret" && i.metadata.name === `jr2-effector-${pod}`)!;
  assert.equal(secret.metadata.labels["jr2.dev/effector-pod"], pod);
  assert.equal(secret.stringData["secret.aws"], "aws-secret-value-0123");
  assert.ok(!JSON.stringify(secret).includes("ghp_token"), "no push token in the Workspace's Secret");
  assert.deepEqual(JSON.parse(secret.stringData["effector.json"]), {
    version: 1,
    placement: "sandbox",
    targets: [],
    commands: true,
  });
  // The entry's own push Secret, labeled so a stale one is found.
  const push = list.items.find((i) => i.kind === "Secret" && i.metadata.name === "jr2-git-push-0a1b2c3d")!;
  assert.equal(push.metadata.labels["jr2.dev/git-push"], "true");
  assert.equal(Buffer.from(push.data.password, "base64").toString(), "ghp_token_value_0123");
  assert.equal("kube" in secret.stringData || "secret.kube" in secret.stringData, false, "a valueFrom is never copied");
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

test("no ADR and no glossary entry says `jr2 up` writes a Sandbox's Custodian configuration (ADR-0059)", async () => {
  // `jr2 up` DECLARES; a pod's maker renders its files — the Orchestrator a Sandbox's at provision.
  // A sentence that gives `jr2 up` the whole of Envoy's configuration tells a reader the
  // Orchestrator renders nothing: ADR-0059, -0005, -0010, -0013 and GLOSSARY.md said so once.
  const stale = [
    /`jr2 up` writes Envoy's whole configuration/,
    /`jr2 up` writes into the Custodian's configuration/,
    /Envoy,? (?:a Pinned image, )?configured by `jr2 up`/,
    /bootstrap and script `jr2 up` writes/,
    /its pod's config \(`jr2-held`\)/,
  ];
  const texts: Array<[string, string]> = [["GLOSSARY.md", await readFile(join(REPO_ROOT, "GLOSSARY.md"), "utf8")]];
  for (const file of await readdir(join(REPO_ROOT, "docs/adr"))) {
    if (file.endsWith(".md")) texts.push([file, await readFile(join(REPO_ROOT, "docs/adr", file), "utf8")]);
  }
  assert.ok(texts.length > 1, "the ADRs were read");
  for (const [file, raw] of texts) {
    const text = raw.replace(/\s+/g, " ");
    for (const re of stale) assert.equal(re.exec(text)?.[0], undefined, `${file} still says the old placement`);
  }
});

test("the Instance Harness's held digest covers its trust files alone: a new CA or caBundle rolls it, and a held value does not (ADR-0084, ADR-0059)", () => {
  // The Harness reads its trust files once, at start; the Custodian takes a held value, a leaf and an
  // Egress list live, through slot 0's Secret, so those roll nothing.
  const trust = { extra: "EXTRA", bundle: "BUNDLE" };
  const first = trustDigest(trust);
  assert.equal(trustDigest({ ...trust }), first, "the same trust, the same pod");
  assert.notEqual(trustDigest({ ...trust, extra: "EXTRA2" }), first, "extra.crt (a new CA)");
  assert.notEqual(trustDigest({ ...trust, bundle: "BUNDLE2" }), first, "bundle.crt (new roots)");
  assert.notEqual(trustDigest({ ...trust, ca: "CA" }), first, "a caBundle");
});

test("the Orchestrator may apply a Sandbox's Custodian ConfigMap — and may not read, list or delete one (ADR-0059)", async () => {
  // It renders a Sandbox's two files at provision with a server-side apply (create + patch); the
  // CR's ownerReference takes them away with the pod, so the Orchestrator needs no delete.
  const w = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  assert.equal(await up(["--yes"], w.io), 0);
  const role = appliedObjects(w).get("Role/jr2-orchestrator")!;
  const rules = role.rules.filter((r: { resources: string[] }) => r.resources.includes("configmaps"));
  assert.deepEqual(rules, [{ apiGroups: [""], resources: ["configmaps"], verbs: ["create", "patch"] }]);
});

/** An instance whose one workflow pushes Repo Slot `app`, bound to `url`. */
async function pushingInstance(url: string, credentials: string, sign: boolean | string = false): Promise<string> {
  const root = await mkInstance(`export default { name: "myinst", git: { credentials: ${credentials} } };\n`);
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

test("jr2 up reads the Sandbox Effector's image for what each push form owes, and refuses with the fix before it applies anything (ADR-0068)", async () => {
  const sshPushing = async () =>
    withImage(
      await pushingInstance(
        "git@github.com:ourorg/app.git",
        `[{ match: "*", sshKey: "deploy", sign: { sshKey: "signer", name: "n", email: "e@x.test" } }]`,
        true,
      ),
      "default",
    );
  const keys = (w: World) => {
    const b64 = (v: string) => Buffer.from(v).toString("base64");
    w.kube.set("myinst", "secret", "deploy", {
      metadata: { name: "deploy" },
      data: { identity: b64("K"), known_hosts: b64("h") },
    } as never);
  };
  // The image holds git and nothing of ssh: the push over ssh is refused, naming the tool.
  const bare = mkWorld(await sshPushing(), { imageFiles: () => ({ present: [], passwd: "" }) });
  keys(bare);
  await assert.rejects(
    () => up(["--yes"], bare.io),
    /over ssh needs ssh, and its Sandbox Effector's image .* holds none/,
  );
  // Nothing of the Instance: the Fence's admission policies, a cluster prerequisite, come with the namespace.
  assert.ok(
    !bare.kube.applied.some(
      (m) =>
        m.includes(`"kind":"List"`) &&
        !m.includes("jr2-fence-guard-pods") &&
        // The node read and the check of Kata (ADR-0085): short pods in jr2-system, not of the Instance.
        !m.includes(`"app":"jr2-node-read"`) &&
        !m.includes(`"app":"jr2-kata-trial"`),
    ),
    "nothing applied",
  );
  // ssh, but no passwd entry for uid 1000 (the image declares no USER): adduser is the fix.
  const nobody = mkWorld(await sshPushing(), {
    imageFiles: (_image, paths) => ({ present: [...paths], passwd: "root:x:0:0::/root:/bin/sh\n" }),
  });
  keys(nobody);
  await assert.rejects(
    () => up(["--yes"], nobody.io),
    /passwd entry for the uid 1000 .*RUN adduser -D -u 1000 <name>/s,
  );
  // ssh-keygen missing for the signed push.
  const unsigned = mkWorld(await sshPushing(), {
    imageFiles: (_image, paths) => ({
      present: paths.filter((p) => !p.endsWith("/ssh-keygen")),
      passwd: "u:x:1000:1000::/h:/bin/sh\n",
    }),
  });
  keys(unsigned);
  await assert.rejects(() => up(["--yes"], unsigned.io), /signed with an ssh key needs ssh-keygen/);
  // Everything there: the converge goes on, and the image was read.
  const ok = mkWorld(await sshPushing());
  keys(ok);
  assert.equal(await up(["--yes"], ok.io), 0);
  assert.ok(
    ok.built.some((l) => l.startsWith("inspect-files ")),
    "the Effector's image was read",
  );
  // The image was delivered and then swept off the host before the read (ADR-0039): it is built
  // again and read, and the converge goes on.
  let lost = false;
  const swept = mkWorld(await sshPushing(), {
    imageFiles: (image, paths) => {
      if (!lost) {
        lost = true;
        throw new Error(`Unable to find image '${image}' locally\npull access denied for ${image.split(":")[0]}`);
      }
      return { present: [...paths], passwd: "u:x:1000:1000::/h:/bin/sh\n" };
    },
  });
  keys(swept);
  assert.equal(await up(["--yes"], swept.io), 0);
  const read = swept.built.find((l) => l.startsWith("inspect-files "))!.slice("inspect-files ".length);
  assert.equal(swept.built.filter((l) => l === `build ${read}`).length, 2, "built, swept, built again");
  assert.equal(swept.built.filter((l) => l === `inspect-files ${read}`).length, 2, "…and read again");
  // No image named and no images/default: the Effector runs in the stock Harness image, which the
  // kit built with git alone — an ssh push is refused before anything is applied, and no image is
  // read for it.
  const stock = mkWorld(
    await pushingInstance(
      "git@github.com:ourorg/app.git",
      `[{ match: "*", sshKey: "deploy", sign: { sshKey: "signer", name: "n", email: "e@x.test" } }]`,
      true,
    ),
    { imageFiles: () => assert.fail("the stock Harness image is known, not read") },
  );
  keys(stock);
  await assert.rejects(
    () => up(["--yes"], stock.io),
    /over ssh needs ssh, and its Sandbox Effector runs in the stock Harness image .*, which holds git alone/,
  );
  assert.ok(
    !stock.kube.applied.some(
      (m) =>
        m.includes(`"kind":"List"`) &&
        !m.includes("jr2-fence-guard-pods") &&
        !m.includes(`"app":"jr2-node-read"`) &&
        !m.includes(`"app":"jr2-kata-trial"`),
    ),
    "nothing applied",
  );
  // A token over https owes nothing beyond git: the image is not read.
  const https = mkWorld(
    await withImage(
      await pushingInstance("https://github.com/ourorg/app.git", `[{ match: "*", token: "GH_TOKEN" }]`),
      "default",
    ),
    { env: { GH_TOKEN: "ghp_0123456789abcdef" }, imageFiles: () => assert.fail("an https token push reads no image") },
  );
  assert.equal(await up(["--yes"], https.io), 0);
  // …in the stock Harness image too.
  const stockHttps = mkWorld(
    await pushingInstance("https://github.com/ourorg/app.git", `[{ match: "*", token: "GH_TOKEN" }]`),
    { env: { GH_TOKEN: "ghp_0123456789abcdef" }, imageFiles: () => assert.fail("an https token push reads no image") },
  );
  assert.equal(await up(["--yes"], stockHttps.io), 0);
});

test("jr2 up refuses an unsigned squash only when the matched entry has neither sign nor committer, and names both fixes (ADR-0067)", async () => {
  const env = { GH_TOKEN: "ghp_0123456789abcdef" };
  const url = "https://git.example.com/acme/app.git";
  const bare = mkWorld(await pushingInstance(url, `[{ match: "*", token: "GH_TOKEN" }]`, "{ squash: true }"), { env });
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
    { env },
  );
  assert.equal(await up(["--yes"], committed.io), 0);
  const secret = appliedObjects(committed).get(`Secret/${gitPushSecretName("*")}`)!;
  assert.deepEqual(JSON.parse(Buffer.from(secret.data["entry.json"], "base64").toString()).committer, {
    name: "jr2 bot",
    email: "bot@example.test",
  });
  // A signed squash needs no committer: the signer commits (in an image that holds ssh-keygen).
  const signed = mkWorld(
    await withImage(
      await pushingInstance(
        url,
        `[{ match: "*", token: "GH_TOKEN", sign: { sshKey: "signer", name: "n", email: "e@x.test" } }]`,
        "{ squash: true, sign: true }",
      ),
      "default",
    ),
    { env },
  );
  assert.equal(await up(["--yes"], signed.io), 0);
});

test("jr2 up writes one push Secret per git.credentials entry — the token, the keys copied as data — and names none per Workspace (ADR-0051)", async () => {
  const root = await withImage(
    await pushingInstance(
      "https://github.com/ourorg/app.git",
      `[{ match: "*", token: "GH_TOKEN", sshKey: "jr2-git-ssh", sign: { sshKey: "signer", name: "jr2 bot", email: "bot@example.test" } }]`,
      true,
    ),
    "default",
  );
  const w = mkWorld(root, { env: { GH_TOKEN: "ghp_0123456789abcdef" } });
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
  const data = Object.fromEntries(
    Object.entries(secret.data as Record<string, string>).map(([k, v]) => [k, Buffer.from(v, "base64").toString()]),
  );
  assert.equal(data.username, "x-access-token");
  // The Orchestrator's pod template projects `password`, the entry's Stand-in, into the Effector. The token is in the
  // entry's token Secret alone, which only the Custodian reads: its Role names that Secret and
  // never the push Secret, which holds the ssh push key and the signing key (ADR-0068).
  assert.match(data.password!, /^jr2-held-password\./);
  assert.equal(data.token, undefined, "the push Secret holds no token");
  const tokenSecret = objects.get(`Secret/${gitPushTokenSecretName(name)}`)!;
  assert.ok(tokenSecret, "the entry's token Secret");
  assert.equal(tokenSecret.metadata.labels?.["jr2.dev/git-push"], "true", "labelled, so a stale one is deleted");
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(tokenSecret.data as Record<string, string>).map(([k, v]) => [
        k,
        Buffer.from(v, "base64").toString(),
      ]),
    ),
    { token: "ghp_0123456789abcdef" },
  );
  const role = [...objects.values()].find((o) => o.kind === "Role" && o.metadata.name === "jr2-custodian");
  const readable = (role as { rules: Array<{ resourceNames: string[] }> } | undefined)?.rules[0]!.resourceNames ?? [];
  assert.ok(readable.includes(gitPushTokenSecretName(name)), "the Custodian may read the entry's token Secret");
  assert.ok(!readable.includes(name), "the Custodian may not read the entry's push Secret");
  assert.equal(data.identity, "PRIVATE-PUSH");
  assert.equal(data.known_hosts, "github.com ssh-ed25519 AAAA");
  assert.equal(data["sign.identity"], "PRIVATE-SIGN");
  assert.deepEqual(JSON.parse(data["entry.json"]!), {
    match: "*",
    order: 0,
    push: ["ssh", "token"],
    sign: { format: "ssh", name: "jr2 bot", email: "bot@example.test" },
  });
  const held = objects.get("ConfigMap/jr2-held")!;
  assert.deepEqual(JSON.parse(held.data["git-push.json"]).entries, [
    { match: "*", order: 0, secret: name, push: ["ssh", "token"], sign: "ssh" },
  ]);
  assert.ok(!JSON.stringify(held).includes("ghp_"), "the manifest holds no value");
  const own = [...objects.values()].find(
    (o) => o.kind === "Secret" && String(o.metadata.name).startsWith("jr2-effector-"),
  );
  assert.ok(!JSON.stringify(own ?? {}).includes("ghp_"), "no push token in the Workspace's Secret");
  assert.ok(w.kube.deleted.includes("myinst/secret/jr2-git-push-stale"), "a stale entry's Secret goes");
  assert.match(w.err.join("\n"), /pushes Repo Slot "app" with git\.credentials "\*"/, "the report names the entry");
});

test("a key's Secret absent at jr2 up is a warning, and the entry's Secret is written without it — the provision refuses the push that needs it (ADR-0051)", async () => {
  const root = await withImage(
    await pushingInstance(
      "git@github.com:ourorg/app.git",
      `[{ match: "*", sshKey: "deploy", sign: { sshKey: "signer", name: "n", email: "e@x.test" } }]`,
      true,
    ),
    "default",
  );
  const w = mkWorld(root);
  w.kube.set("myinst", "secret", "deploy", {
    metadata: { name: "deploy" },
    data: { identity: Buffer.from("K").toString("base64"), known_hosts: Buffer.from("h").toString("base64") },
  } as never);
  assert.equal(await up(["--yes"], w.io), 0);
  assert.match(
    w.err.join("\n"),
    /warning: git\.credentials "\*": the Secret "signer" does not exist in namespace myinst/,
  );
  assert.equal(
    w.err.filter((l) => l.includes('the Secret "signer" does not exist')).length,
    1,
    "one warning for the absent Secret, not one for each key it was to give",
  );
  const held = appliedObjects(w).get("ConfigMap/jr2-held")!;
  assert.deepEqual(JSON.parse(held.data["git-push.json"]).entries, [
    { match: "*", order: 0, secret: gitPushSecretName("*"), push: ["ssh"] },
  ]);
});

test("jr2 up refuses, before it applies anything, a token over http, and a token whose variable is unset — and the fix works (ADR-0051)", async () => {
  const http = mkWorld(
    await pushingInstance("http://git.example.com/acme/app.git", `[{ match: "*", token: "GH_TOKEN" }]`),
    {
      env: { GH_TOKEN: "ghp_0123456789abcdef" },
    },
  );
  await assert.rejects(
    () => up(["--yes"], http.io),
    /over http:\/\/, and jr2 sends a push credential over https or ssh only/,
  );
  assert.deepEqual(http.kube.applied, [], "nothing applied");
  // The fix it names: the https url.
  const https = mkWorld(
    await pushingInstance("https://git.example.com/acme/app.git", `[{ match: "*", token: "GH_TOKEN" }]`),
    {
      env: { GH_TOKEN: "ghp_0123456789abcdef" },
    },
  );
  assert.equal(await up(["--yes"], https.io), 0);
  const unset = mkWorld(
    await pushingInstance("https://git.example.com/acme/app.git", `[{ match: "*", token: "GH_TOKEN" }]`),
  );
  await assert.rejects(
    () => up(["--yes"], unset.io),
    /the push of Repo Slot "app" \(https:\/\/git\.example\.com\/acme\/app\.git\): git\.credentials entry "\*" cannot push — its token's variable GH_TOKEN is not set — set it in \.env/,
  );
});

test("a Workspace that no longer places an Effect in its Sandbox Effector loses its Secret; one that does keeps it (ADR-0068)", async () => {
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
  // An http whose body is a Worktree file is the Sandbox Effector's (ADR-0067): its body places it.
  assert.match(
    first.err.join("\n"),
    /deploy: http PUT https:\/\/files\.example\.com — 30s, in the Sandbox Effector, a Worktree file as its body, secrets "aws"/,
  );
  const items = first.kube.applied
    .filter((m) => m.startsWith("{"))
    .flatMap(
      (m) => ((JSON.parse(m) as { items?: Array<Record<string, any>> }).items ?? []) as Array<Record<string, any>>,
    );
  const own = items.find((i) => i.kind === "Secret" && String(i.metadata.name).startsWith("jr2-effector-"))!;
  assert.ok(own, "the Workspace's Effector Secret");
  const pod = own.metadata.labels["jr2.dev/effector-pod"] as string;
  // A bearer of a file-body http is the Custodian's (ADR-0068): its value is in the pod's held
  // values, bound toward the Effect's host; the Effector's own Secret holds none of it, and its
  // manifest names the Stand-in to project.
  assert.ok(!JSON.stringify(own).includes(Buffer.from("aws-secret-value-0123").toString("base64")));
  assert.ok(!JSON.stringify(own).includes("aws-secret-value-0123"));
  const values = items.find((i) => i.kind === "Secret" && i.metadata.name === `jr2-held-secrets-${pod}`)!;
  const value = values.stringData?.effector_aws ?? Buffer.from(values.data.effector_aws, "base64").toString();
  assert.equal(value, "aws-secret-value-0123");
  const heldMap = appliedObjects(first).get("ConfigMap/jr2-held")!;
  const manifest = JSON.parse(heldMap.data[`held-${pod}.json`]) as {
    secrets: Array<{ name: string; holder?: string; hosts: Array<{ host: string; port: number }>; headers: string[] }>;
  };
  assert.deepEqual(
    manifest.secrets.map((b) => [b.name, b.holder, b.hosts.map((h) => `${h.host}:${h.port}`), b.headers]),
    [["effector_aws", "effector", ["files.example.com:443"], ["authorization"]]],
  );
  assert.deepEqual(JSON.parse(heldMap.data[`effector-${pod}.json`]).standIns, [
    { name: "aws", binding: "effector_aws" },
  ]);
  assert.match(first.err.join("\n"), /holds no Effect secret; the Custodian holds aws for it/);

  const w = mkWorld(root);
  w.kube.set("myinst", "secret", own.metadata.name, {
    metadata: { name: own.metadata.name, labels: { "jr2.dev/effector-pod": pod } },
  });
  w.kube.set("myinst", "secret", "jr2-effector-gone", {
    metadata: { name: "jr2-effector-gone", labels: { "jr2.dev/effector-pod": "gone" } },
  });
  assert.equal(await up(["--yes"], w.io), 0);
  assert.ok(w.kube.deleted.includes("myinst/secret/jr2-effector-gone"), "the stale Workspace's Secret goes");
  assert.ok(!w.kube.deleted.includes(`myinst/secret/${own.metadata.name}`), "the placing Workspace's stays");
});

test("the Orchestrator's Role reads no Secret: create and patch only, and ConfigMaps for the trust ConfigMap (ADR-0068, ADR-0084)", async () => {
  // It applies its own per-Sandbox slot Secret, `<sandbox>-standins`, `<sandbox>-effector` and
  // `<sandbox>-trust`, server-side, and holds no value (ADR-0068): no get, no list, no watch, no
  // delete, no update on a Secret.
  const w = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  assert.equal(await up(["--yes"], w.io), 0);
  const role = appliedObjects(w).get("Role/jr2-orchestrator")!;
  const on = (resource: string) =>
    role.rules.filter((r: { apiGroups: string[]; resources: string[] }) => r.resources.includes(resource));
  assert.deepEqual(on("secrets"), [{ apiGroups: [""], resources: ["secrets"], verbs: ["create", "patch"] }]);
  assert.deepEqual(on("configmaps"), [{ apiGroups: [""], resources: ["configmaps"], verbs: ["create", "patch"] }]);
  assert.ok(
    !role.rules.some((r: { resources: string[] }) => r.resources.includes("*")),
    "no wildcard resource reaches a Secret",
  );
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
const OPEN_BODY_SRC = new URL("./open-body.ts", KIT_SRC).href;

/** A Chart wrapper lending `coder`, `tests` and a guard, allowing two models and `none`, with a
 * Chart door and one Chart file (`chart`: its text, by default one the door admits). */
async function withChartWrapper(
  root: string,
  allows: { models: string[]; workspace: string[] },
  chart: unknown = { initial: "a", states: { a: { type: "final" } } },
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
  await writeFile(join(root, "workflows", "charted", "sample.chart.json"), JSON.stringify(chart));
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
  // An Open body that allows "none" converges the Instance Harness, as a "none" Agent does (ADR-0031).
  assert.match(err, /instance harness: converging \(chart wrapper "charted" allows workspace: "none"\)/);
  assert.ok(findInstanceHarness(w).statefulSet, "the Instance Harness is applied");
});

test("a Chart file the door would refuse is refused by `jr2 up` before any cluster work (ADR-0070)", async () => {
  const root = await withChartWrapper(
    await mkInstance(`export default { name: "myinst" };\n`),
    { models: ["anthropic/claude-x"], workspace: ["write"] },
    { initial: "a", states: { a: { invoke: { src: "linter" } } } },
  );
  await writeFile(join(root, "workflows", "loose.chart.json"), "{}");
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 1);
  const err = w.err.join("\n");
  assert.match(err, /refusing: workflows\/charted\/sample\.chart\.json: Chart refused: .*linter/);
  assert.match(err, /warning: workflows\/loose\.chart\.json: ignored/, "a Chart file at the flat level is named");
  assert.equal(appliedObjects(w).size, 0, "nothing was applied");
});

test("an Open body that allows only a Workspace access converges no Instance Harness", async () => {
  const root = await withChartWrapper(await mkInstance(`export default { name: "myinst" };\n`), {
    models: ["anthropic/claude-x"],
    workspace: ["write"],
  });
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0, w.err.join("\n"));
  assert.doesNotMatch(w.err.join("\n"), /instance harness: converging/);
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
  assert.match(out, /^ {2}cut: worktree — 600s, in the Harness$/m);
  assert.match(out, /^ {2}named: worktree \(expect new\) — 120s, in the Harness$/m);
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
  assert.doesNotMatch(out, /instance effector: converging/, "an in-process dispatch needs no Effector");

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
  assert.match(out, /instance effector: converging \(watch\/away; secrets `ops`/);
  // The route is open band: the token stays with the Effector, and never leaves this host.
  assert.deepEqual(asked[0], { url: "https://ops.example.com/workflows/intake", auth: undefined, redirect: "manual" });
  assert.ok(!out.includes("ops-instance-token-0123"), "the token is never printed");
  const list = strips.kube.applied.find(
    (m) => m.includes(`"name":"jr2-instance-effector"`) && m.includes(`"kind":"Deployment"`),
  )!;
  const secretObj = (JSON.parse(list) as { items: Array<Record<string, any>> }).items[0]!;
  assert.deepEqual(JSON.parse(secretObj.stringData["effector.json"]).targets, [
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

/** The Custodian's List of a converge: the one with its DaemonSet. */
function custodianList(w: World): Array<Record<string, any>> | undefined {
  const list = w.kube.applied.find((m) => m.includes(`"kind":"List"`) && m.includes(`"name":"jr2-custodian"`));
  return list === undefined ? undefined : (JSON.parse(list) as { items: Array<Record<string, any>> }).items;
}

test("an Instance with a Harness pod claims a VLAN range and converges the Custodian on each Sandbox node (ADR-0084)", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);

  // The lowest free range, claimed by an atomic create in jr2-system, held by the namespace.
  assert.deepEqual(w.kube.created, ["/namespace/jr2-system", "jr2-system/lease/jr2-fence-range-0"]);
  const claim = (await w.kube.getJson({ kind: "lease", name: "jr2-fence-range-0", namespace: "jr2-system" })) as any;
  assert.equal(claim.spec.holderIdentity, "myinst");
  assert.match(w.err.join("\n"), /custodian: converging on each Sandbox node \(VLAN range 0\)/);

  const items = custodianList(w)!;
  const of = (kind: string) => items.filter((i) => i.kind === kind);
  // One attachment for each slot and the trunk; nothing in the List names another namespace.
  assert.equal(of("NetworkAttachmentDefinition").length, 129);
  assert.ok(
    items.every((i) => i.metadata.namespace === "myinst" && i.metadata.labels["jr2.dev/instance"] === "myinst"),
  );

  const ds = of("DaemonSet")[0]!;
  const pod = ds.spec.template.spec;
  assert.equal(ds.metadata.name, "jr2-custodian");
  assert.deepEqual(ds.spec.updateStrategy, {
    type: "RollingUpdate",
    rollingUpdate: { maxUnavailable: 1, maxSurge: 0 },
  });
  // The text form with the pod's own namespace: the only form that jr2's admission policy admits.
  assert.equal(ds.spec.template.metadata.annotations["k8s.v1.cni.cncf.io/networks"], "myinst/jr2-fence-uplink@net1");
  assert.equal(pod.hostNetwork, undefined, "no jr2 pod has the node's network");
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.priorityClassName, "jr2-control");
  assert.deepEqual(
    pod.nodeSelector,
    { "katacontainers.io/kata-runtime": "true" },
    "the Sandbox placement: none configured, and the nodes of jr2's Kata (ADR-0085)",
  );
  // The uplink: root with NET_ADMIN alone, in the pod's own network namespace.
  const [uplink] = pod.initContainers;
  assert.equal(uplink.name, "uplink");
  assert.equal(uplink.image, imagesOf(w).orchestrator);
  assert.deepEqual(uplink.securityContext.capabilities, { drop: ["ALL"], add: ["NET_ADMIN"] });
  assert.equal(uplink.securityContext.allowPrivilegeEscalation, false);
  assert.equal(uplink.securityContext.privileged, undefined);
  assert.deepEqual(uplink.command.slice(3, 6), ["uplink", "0", "198.19.0.0/20"]);
  // `envoy` and `control`: no capability, not root; only `control` has the API token.
  const byName = Object.fromEntries(pod.containers.map((c: { name: string }) => [c.name, c]));
  assert.deepEqual(Object.keys(byName), ["control", "envoy"]);
  for (const c of Object.values(byName) as any[]) {
    assert.deepEqual(c.securityContext.capabilities, { drop: ["ALL"] });
    assert.equal(c.securityContext.runAsNonRoot, true);
    assert.equal(c.securityContext.readOnlyRootFilesystem, true);
  }
  assert.equal(byName.envoy.image, custodianRef());
  assert.equal(byName.control.image, imagesOf(w).orchestrator);
  assert.deepEqual(byName.control.command, ["tsx", "node_modules/@jr2/orchestrator/bin/custodian-control.ts"]);
  const env = Object.fromEntries(byName.control.env.map((e: { name: string }) => [e.name, e]));
  assert.equal(env.JR2_FENCE_RANGE.value, "0");
  assert.equal(env.JR2_FENCE_SEGMENT, undefined, "the default segment needs no variable");
  const mounts = (c: any) => c.volumeMounts.map((m: { name: string }) => m.name);
  assert.ok(mounts(byName.control).includes("kube-api"));
  assert.ok(!mounts(byName.envoy).includes("kube-api"));
  assert.deepEqual(
    pod.volumes.find((v: { name: string }) => v.name === "state").emptyDir,
    { medium: "Memory", sizeLimit: "64Mi" },
    "the slots' values are in the pod's memory",
  );

  // The Role: get on a fixed list of Secret names, never `jr2-instance`.
  const role = of("Role")[0]!;
  assert.equal(role.rules.length, 1);
  assert.deepEqual(role.rules[0].verbs, ["get"]);
  const names: string[] = role.rules[0].resourceNames;
  assert.equal(names.filter((n) => n.startsWith("jr2-custodian-slot-")).length, 128);
  assert.ok(names.includes("jr2-custodian-dial"));
  assert.ok(!names.includes("jr2-instance"));
  // The dial token: the one the Orchestrator derives again from the kept key.
  const instance = (JSON.parse(w.kube.applied.find(isInstanceList)!) as { items: Array<Record<string, any>> }).items;
  const key = instance.find((i) => i.kind === "Secret" && i.metadata.name === "jr2-instance")!.stringData
    .JR2_SIGNING_KEY;
  const dial = of("Secret")[0]!;
  assert.equal(dial.metadata.name, "jr2-custodian-dial");
  assert.equal(dial.stringData.token, custodianDialToken(Buffer.from(key, "base64")));
  // The inbound and control ports admit this Instance's Orchestrator only.
  const policy = of("NetworkPolicy")[0]!;
  assert.deepEqual(policy.spec.ingress[0], {
    from: [{ podSelector: { matchLabels: { app: "jr2-orchestrator", "jr2.dev/instance": "myinst" } } }],
    ports: [
      { protocol: "TCP", port: 18080 },
      { protocol: "TCP", port: 18081 },
    ],
  });
  assert.deepEqual(policy.spec.ingress[1], { ports: [{ protocol: "TCP", port: 15021 }] });
  const service = of("Service")[0]!;
  assert.equal(service.spec.clusterIP, "None");
  // Its bootstrap names the Orchestrator's Service; its trust is the roots, never a jr2 CA.
  const config = of("ConfigMap")[0]!;
  assert.match(config.data["envoy.json"], /jr2-orchestrator\.myinst\.svc/);
  assert.equal(config.data["program.lua"], CUSTODIAN_PROGRAM);
  assert.match(config.data["upstream.crt"], /BEGIN CERTIFICATE/);

  // Applied server-side, and waited on like each other layer: before the provider preflight, whose
  // check pod reaches a provider through it, and so before the Orchestrator (ADR-0019, ADR-0084).
  const rollouts = w.kube.rollouts.filter((r) => r.startsWith("myinst/"));
  assert.ok(rollouts.indexOf("myinst/daemonset/jr2-custodian") >= 0);
  assert.ok(rollouts.indexOf("myinst/daemonset/jr2-custodian") < rollouts.indexOf("myinst/jr2-orchestrator"));

  // The Orchestrator may list and watch EndpointSlices, and may not exec into or forward to a pod.
  const orchestratorRole = instance.find((i) => i.kind === "Role" && i.metadata.name === "jr2-orchestrator")!;
  assert.ok(
    orchestratorRole.rules.some(
      (r: any) => r.apiGroups.includes("discovery.k8s.io") && r.resources.includes("endpointslices"),
    ),
  );
  assert.ok(
    !orchestratorRole.rules.some((r: any) => r.resources.some((x: string) => /^pods\/(exec|portforward)$/.test(x))),
  );

  // A converge again keeps its range and claims no other.
  const again = mkWorld(root);
  again.kube.objects = w.kube.objects;
  assert.equal(await up(["--yes"], again.io), 0);
  assert.deepEqual(again.kube.created, []);
  assert.equal(
    custodianList(again)!.find((i) => i.kind === "DaemonSet")!.spec.template.spec.initContainers[0].command[4],
    "0",
  );
});

test("the Custodian's pod template moves with its config, and not with a converge that changes nothing", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);
  const template = (x: World) => custodianList(x)!.find((i) => i.kind === "DaemonSet")!.spec.template;
  const again = mkWorld(root);
  again.kube.objects = w.kube.objects;
  assert.equal(await up(["--yes"], again.io), 0);
  assert.deepEqual(template(again), template(w));
  // Another Instance folder: a config module loads once in a process.
  const movedRoot = await withWorkspace(
    await mkInstance(`export default { name: "myinst", fence: { segment: "100.64.0.0/16" } };\n`),
  );
  const moved = mkWorld(movedRoot);
  moved.kube.objects = w.kube.objects;
  assert.equal(await up(["--yes"], moved.io), 0);
  const t = template(moved);
  assert.notEqual(
    t.metadata.annotations["jr2.dev/custodian-config-digest"],
    template(w).metadata.annotations["jr2.dev/custodian-config-digest"],
  );
  assert.ok(t.spec.containers[0].env.some((e: any) => e.name === "JR2_FENCE_SEGMENT" && e.value === "100.64.0.0/16"));
});

test("an Instance with no Harness pod claims no range and installs no Custodian; one left from before goes once no Harness pod is left, and its range stays claimed until jr2 down", async () => {
  const root = await mkInstance(`export default { name: "myinst" };\n`);
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);
  assert.equal(custodianList(w), undefined);
  assert.deepEqual(w.kube.created, []);
  assert.ok(!w.kube.deleted.includes("(manifest)"), "nothing to delete");

  // A Custodian from a converge that had a Harness pod. A pod of the Instance can still be on a VLAN
  // of its range: a held run's Sandbox (ADR-0069), or the Instance Harness pod, which drains.
  const stale = () => {
    const s = mkWorld(root);
    s.kube.set("myinst", "daemonset", "jr2-custodian", {});
    s.kube.set("jr2-system", "lease", "jr2-fence-range-4", rangeClaim(4, "myinst"));
    s.kube.set("jr2-system", "lease", "jr2-fence-range-5", rangeClaim(5, "other"));
    return s;
  };
  const held = stale();
  held.kube.sandboxes = [{ metadata: { name: "ticket-a1b2c", namespace: "myinst" } }];
  assert.equal(await up(["--yes"], held.io), 0);
  assert.ok(!held.kube.deleted.includes("(manifest)"), "a held run's Sandbox keeps the Custodian");
  assert.match(held.err.join("\n"), /custodian: kept — 1 Sandbox still on the Fence; a later `jr2 up` deletes it/);
  const draining = stale();
  draining.kube.podImages["app=jr2-instance-harness"] = "jr2-harness:old";
  assert.equal(await up(["--yes"], draining.io), 0);
  assert.ok(!draining.kube.deleted.includes("(manifest)"), "a draining Instance Harness pod keeps the Custodian");
  assert.match(draining.err.join("\n"), /custodian: kept — the Instance Harness pod still on the Fence/);

  const gone = stale();
  assert.equal(await up(["--yes"], gone.io), 0);
  assert.ok(gone.kube.deleted.includes("(manifest)"), "with no Harness pod left, the Custodian's objects go");
  assert.match(gone.err.join("\n"), /custodian: none \(no Harness pod\) — deleting the Custodian/);
  for (const s of [held, draining, gone]) {
    assert.ok(
      !s.kube.deleted.some((d) => d.includes("/lease/")),
      "`jr2 up` gives no range back: the claim stays until `jr2 down`",
    );
    assert.doesNotMatch(s.err.join("\n"), /gave back/);
  }
  // A Harness pod again: the Instance keeps the range it held, and claims no other.
  const again = mkWorld(await withWorkspace(root));
  again.kube.set("jr2-system", "lease", "jr2-fence-range-4", rangeClaim(4, "myinst"));
  assert.equal(await up(["--yes"], again.io), 0);
  assert.match(again.err.join("\n"), /custodian: converging on each Sandbox node \(VLAN range 4\)/);
  assert.ok(!again.kube.created.some((c) => c.includes("/lease/")));
});

/** The Orchestrator's env of a converge, by name. */
function orchestratorEnv(w: World): Record<string, { value?: string }> {
  const list = w.kube.applied.find((m) => m.includes(`"kind":"List"`) && m.includes(`"name":"jr2-orchestrator"`))!;
  const items = (JSON.parse(list) as { items: Array<Record<string, any>> }).items;
  const orch = items.find((i) => i.kind === "Deployment")!;
  return Object.fromEntries(orch.spec.template.spec.containers[0].env.map((e: { name: string }) => [e.name, e]));
}

test("the Orchestrator gets the Instance's VLAN range, claimed before it is applied, while a Custodian is kept (ADR-0084)", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0);
  // The claim comes first: the Orchestrator that dials through the Custodian starts with its range.
  assert.equal(orchestratorEnv(w).JR2_FENCE_RANGE?.value, "0");

  // A converge with no Harness pod that keeps the Custodian for a held run's Sandbox keeps the range
  // on the Orchestrator, which still dials that Sandbox through it.
  const bare = await mkInstance(`export default { name: "myinst" };\n`);
  const held = mkWorld(bare);
  held.kube.set("myinst", "daemonset", "jr2-custodian", {});
  held.kube.set("jr2-system", "lease", "jr2-fence-range-4", rangeClaim(4, "myinst"));
  held.kube.sandboxes = [{ metadata: { name: "ticket-a1b2c", namespace: "myinst" } }];
  assert.equal(await up(["--yes"], held.io), 0);
  assert.equal(orchestratorEnv(held).JR2_FENCE_RANGE?.value, "4");
  assert.ok(held.kube.applied.some((m) => m.includes(`"name":"jr2-fence"`)));

  // With no Harness pod left, the Custodian goes, and the Orchestrator has no Fence.
  const gone = mkWorld(bare);
  gone.kube.set("myinst", "daemonset", "jr2-custodian", {});
  gone.kube.set("jr2-system", "lease", "jr2-fence-range-4", rangeClaim(4, "myinst"));
  assert.equal(await up(["--yes"], gone.io), 0);
  assert.equal(orchestratorEnv(gone).JR2_FENCE_RANGE, undefined);
  assert.ok(gone.kube.deleted.includes("myinst/configmap/jr2-fence"));
  assert.ok(!gone.kube.applied.some((m) => m.includes(`"name":"jr2-fence"`)));
});

test("after the Custodian is Ready, jr2 up probes the bridge on each node of a Custodian pod (ADR-0084)", async () => {
  const w = mkWorld(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)));
  assert.equal(await up(["--yes"], w.io), 0);
  assert.deepEqual(w.kube.fenceProbes, ["kind-test-control-plane fence"]);
  const err = w.err.join("\n");
  assert.match(err, /fence: probing the bridge on 1 Sandbox node\(s\): kind-test-control-plane/);
  assert.match(
    err,
    /fence: verified on each Sandbox node — a pod on the Fence has its slot's address, the Custodian answers its DNS query, and only the Custodian answers its dials to the API Service's address and to the node's kubelet port/,
  );
  assert.doesNotMatch(err, /rule set|unreachable route|warning: fence/);
  // The probe pods come after the Custodian's rollout, and go again.
  const at = (needle: string) => w.kube.applied.findIndex((m) => m.includes(needle));
  assert.ok(at(`"app":"jr2-fence-probe"`) > at(`"kind":"DaemonSet","metadata":{"name":"jr2-custodian"`));
  // No pod of the probe has the node's network.
  const probes = (JSON.parse(w.kube.applied[at(`"app":"jr2-fence-probe"`)]!) as { items: any[] }).items;
  assert.ok(probes.every((p) => p.spec.hostNetwork === undefined && p.spec.nodeName === "kind-test-control-plane"));
});

test("a Sandbox node that fails the check of the Fence refuses the converge, and names the node, the part and the likely causes (ADR-0084)", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  w.kube.fenceProbeResults["kind-test-control-plane"] = {
    ok: false,
    part: "bridge",
    why: "no answer from the uplink at 198.19.0.1 on VLAN 2",
  };
  await assert.rejects(
    () => up(["--yes"], w.io),
    (e: Error) => {
      assert.match(e.message, /^fence: a Sandbox node fails the check of the Fence \(ADR-0084\)/);
      assert.match(
        e.message,
        /\n {2}kind-test-control-plane: the bridge, its VLAN filtering, or the Custodian pod of this node — no answer/,
      );
      assert.match(e.message, /\nThe likely causes: the node's container runtime reads its CNI plugins/);
      return true;
    },
  );
  // The node's Custodian pod, whose trunk did not answer, is replaced; the Instance Harness and the
  // rest of the converge do not run.
  assert.ok(w.kube.deleted.includes("myinst/pod/pod-1"));
  assert.ok(!w.kube.rollouts.includes("myinst/statefulset/jr2-instance-harness"));
});

test("a Sandbox node whose CNI folders are not the default ones refuses the converge before Multus and the Custodian (ADR-0084)", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  w.kube.objects.delete("kube-system/daemonset/kube-multus-ds");
  w.kube.attachmentCrd = false;
  w.kube.pluginsResults["kind-test-control-plane"] =
    "jr2.fence-node fail folder no CNI configuration in /etc/cni/net.d on the node: the container runtime reads it from another folder";
  await assert.rejects(
    () => up(["--yes"], w.io),
    /fence: the DaemonSet jr2-system\/jr2-fence-node failed on a Sandbox node \(ADR-0084\):\n {2}kind-test-control-plane: no CNI configuration in \/etc\/cni\/net\.d on the node/,
  );
  assert.ok(!w.kube.applied.some((m) => m.includes("kube-multus-ds")), "Multus is not applied");
  assert.equal(custodianList(w), undefined);
});

test("without Multus's attachment definition, or with a Sandbox node that has no Ready Multus pod, jr2 up refuses before the Custodian (ADR-0084)", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const none = mkWorld(root);
  none.kube.attachmentCrd = false;
  await assert.rejects(() => up(["--yes"], none.io), /no CustomResourceDefinition network-attachment-definitions/);
  assert.equal(custodianList(none), undefined);
  assert.deepEqual(
    none.kube.created.filter((k) => k.includes("/lease/")),
    [],
    "no range is claimed",
  );

  const gap = mkWorld(root);
  gap.kube.nodes = [
    { metadata: { name: "n1" }, status: { nodeInfo: { architecture: "amd64" } } },
    { metadata: { name: "n2" }, status: { nodeInfo: { architecture: "amd64" } } },
  ];
  gap.kube.nodesWithoutMultus.add("n2");
  await assert.rejects(
    () => up(["--yes"], gap.io),
    /\n {2}n2: Multus — no Ready pod of jr2's Multus \(kube-system: app=multus\) on the node/,
  );
  assert.equal(custodianList(gap), undefined);
});

function rangeClaim(range: number, holder: string): Partial<KubeObject> {
  return {
    metadata: {
      name: `jr2-fence-range-${range}`,
      uid: `uid-${range}`,
      resourceVersion: "3",
      labels: { "jr2.dev/fence-range": String(range), "jr2.dev/fence-holder": holder },
    },
    spec: { holderIdentity: holder },
  } as Partial<KubeObject>;
}

test("the Custodian may read each slot Secret, the dial token, each pod's literals and each Secret a held secret names, and no other", () => {
  const binding = (name: string, source: any) =>
    ({ name, hosts: [], header: "authorization", scheme: "Bearer", source }) as any;
  const held: HeldObjects = {
    pods: [
      {
        pod: "instance",
        manifest: { version: 1, secrets: [binding("K", { kind: "literal" })], egress: [] },
        values: { K: "v" },
      },
      {
        pod: "ws-1",
        manifest: {
          version: 1,
          secrets: [
            binding("A", { kind: "secret", secret: "user-a", key: "k" }),
            binding("B", { kind: "secret", secret: "user-a", key: "j" }),
          ],
          egress: [],
        },
        values: {},
      },
    ],
    leaves: {},
  };
  assert.deepEqual(custodianValueSecrets(held), ["jr2-held-secrets-instance", "user-a"]);
});

test("the kernel boundary at jr2 up: it asks nothing of Kata and installs nothing on a node; a node with KVM and no Kata is the node's-kernel case with a line that names jr2 cluster init, and a node of jr2's Kata is the Kata case (ADR-0085)", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const stock = () => {
    const w = mkWorld(root, { confirm: false });
    w.kube.runtimeClasses = [];
    w.kube.nodes[0]!.metadata.labels = {};
    return w;
  };
  // Declined: the question lists no Kata install, and nothing is applied.
  const declined = stock();
  assert.equal(await up([], declined.io), 1);
  assert.doesNotMatch(declined.confirms[0]!, /Kata/);
  assert.doesNotMatch(declined.err.join(""), /installs Kata Containers/);
  assert.deepEqual(declined.kube.applied, []);

  // With KVM and no Kata: the node read, no install, no check, and the node's-kernel case with the fix.
  const bare = stock();
  assert.equal(await up(["--yes"], bare.io), 0);
  assert.deepEqual(bare.kube.kataReads, ["kind-test-control-plane"]);
  assert.deepEqual(bare.kube.kataInstalls, []);
  assert.deepEqual(bare.kube.kataTrials, []);
  assert.match(
    bare.err.join(""),
    /\n {2}kind-test-control-plane: KVM and no Kata with jr2's handler: `jr2 cluster init` installs it\n/,
  );

  // A node of jr2's Kata (jr2 cluster init ran): the node read, no install, the check on jr2's RuntimeClass, and the
  // case.
  const kvm = mkWorld(root);
  kvm.kube.nodes[0]!.metadata.labels = {
    ...kvm.kube.nodes[0]!.metadata.labels,
    "katacontainers.io/kata-runtime": "true",
  };
  assert.equal(await up(["--yes"], kvm.io), 0);
  assert.deepEqual(kvm.kube.kataReads, ["kind-test-control-plane"]);
  assert.deepEqual(kvm.kube.kataInstalls, []);
  assert.deepEqual(kvm.kube.kataTrials, ["kind-test-control-plane"]);
  assert.match(
    kvm.err.join(""),
    /\nisolation: a kernel of its own — each Sandbox runs on jr2's RuntimeClass kata-jr2, on the Sandbox node kind-test-control-plane\n/,
  );
  // The pods behind the Fence that are regular containers, and the Custodian, select the nodes of jr2's Kata.
  const kataLabel = '"katacontainers.io/kata-runtime":"true"';
  const custodianOf = (w: ReturnType<typeof stock>) =>
    w.kube.applied.find((m) => m.includes('"kind":"DaemonSet"') && m.includes('"name":"jr2-custodian"'))!;
  assert.ok(custodianOf(kvm).includes(kataLabel), "the Custodian selects the nodes of jr2's Kata");
  const cacheAgentOf = (w: ReturnType<typeof stock>) =>
    w.kube.applied.find((m) => m.includes('"kind":"DaemonSet"') && m.includes('"name":"jr2-repo-cache"'))!;
  assert.ok(cacheAgentOf(kvm).includes(kataLabel), "the cache agent selects the nodes of jr2's Kata");
  assert.ok(cacheAgentOf(kvm).includes('"--landlock=false"'), "in the Kata case the agent does not probe the node");
  // The Fence's probe pod runs on jr2's RuntimeClass in the Kata case, as a Sandbox does (ADR-0085).
  const probeOf = (w: ReturnType<typeof stock>) => w.kube.applied.find((m) => m.includes('"app":"jr2-fence-probe"'));
  assert.ok(probeOf(kvm)?.includes('"runtimeClassName":"kata-jr2"'), "the probe pod is a pod in a VM");

  // With no KVM: no install, no check, the warning, and the Orchestrator learns the case.
  const none = stock();
  none.kube.kvm["kind-test-control-plane"] = "no";
  assert.equal(await up(["--yes"], none.io), 0);
  assert.deepEqual(none.kube.kataInstalls, []);
  assert.deepEqual(none.kube.kataTrials, []);
  assert.match(
    none.err.join(""),
    /\nwarning: isolation: the node's kernel — no Sandbox node has Kata with jr2's handler, so each Sandbox is a pod of regular containers that shares the kernel of its node, with no kernel boundary; the Fence still holds\. `jr2 cluster init` gives each Sandbox a kernel of its own on a node with KVM \(ADR-0085\):\n {2}kind-test-control-plane: the node has no \/dev\/kvm\n/,
  );
  const items = (JSON.parse(none.kube.applied.find(isInstanceList)!) as { items: Array<Record<string, any>> }).items;
  const env = items.find((i) => i.kind === "Deployment")!.spec.template.spec.containers[0].env as Array<{
    name: string;
    value?: string;
  }>;
  assert.equal(env.find((e) => e.name === "JR2_ISOLATION_CASE")?.value, "node");
  assert.equal(
    env.find((e) => e.name === "JR2_RUNTIME_CLASS"),
    undefined,
  );
  assert.ok(!custodianOf(none).includes(kataLabel), "with no Kata, no pod selects its label");
  assert.ok(!cacheAgentOf(none).includes(kataLabel), "with no Kata, the cache agent selects no label of it");
  assert.ok(!probeOf(none)?.includes("runtimeClassName"), "with no Kata, the probe pod names no RuntimeClass");
  assert.ok(
    cacheAgentOf(none).includes('"command":["/manager","repo-cache"]'),
    "in the node's-kernel case the agent probes the node's Landlock (ADR-0077)",
  );
  // jr2 recorded the node with no KVM, so a later converge does not ask again for it.
  const record = none.kube.applied.find((m) => m.includes('"name":"jr2-kata-nodes"'))!;
  assert.match(record, /the node has no \/dev\/kvm/);
});

/** The Orchestrator of an earlier converge, with the Isolation case that it found. */
function orchestratorOfKata(w: World): void {
  w.kube.set("myinst", "deployment", "jr2-orchestrator", {
    spec: {
      template: {
        spec: {
          containers: [
            {
              name: "orchestrator",
              env: [
                { name: "JR2_ISOLATION_CASE", value: "kata" },
                { name: "JR2_RUNTIME_CLASS", value: "kata-jr2" },
              ],
            },
          ],
        },
      },
    },
  } as Partial<KubeObject>);
}

test("a converge that does not find the Isolation case keeps the Orchestrator's case, so a held run's Sandbox keeps its kernel boundary (ADR-0085, ADR-0069)", async () => {
  const caseOf = (w: World) =>
    ["JR2_ISOLATION_CASE", "JR2_RUNTIME_CLASS"].flatMap((n) => {
      const e = orchestratorEnv(w)[n];
      return e ? [`${n}=${e.value}`] : [];
    });
  // No Machine has a Workspace now, and a held run of an earlier Assembly can still provision a Sandbox.
  const noWorkspace = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  orchestratorOfKata(noWorkspace);
  assert.equal(await up(["--yes"], noWorkspace.io), 0);
  assert.deepEqual(caseOf(noWorkspace), ["JR2_ISOLATION_CASE=kata", "JR2_RUNTIME_CLASS=kata-jr2"]);
  // No Sandbox node right now: the case is not found, and the Kata case of the earlier converge stays, with a line.
  const selective = await withWorkspace(
    await mkInstance(`export default { name: "myinst", sandbox: { nodeSelector: { pool: "agents" } } };\n`),
  );
  const noNode = mkWorld(selective);
  orchestratorOfKata(noNode);
  assert.equal(await up(["--yes"], noNode.io), 0);
  assert.deepEqual(caseOf(noNode), ["JR2_ISOLATION_CASE=kata", "JR2_RUNTIME_CLASS=kata-jr2"]);
  assert.match(
    noNode.err.join("\n"),
    /isolation: no Sandbox node right now, so this converge does not find the Isolation case; the Orchestrator keeps the case of an earlier converge: a kernel of its own, on jr2's RuntimeClass kata-jr2 \(ADR-0085\)/,
  );
  // A case that the converge finds replaces the kept one: here, the node's kernel.
  const found = mkWorld(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)));
  orchestratorOfKata(found);
  found.kube.runtimeClasses = [];
  found.kube.nodes[0]!.metadata.labels = {};
  found.kube.kvm["kind-test-control-plane"] = "no";
  assert.equal(await up(["--yes"], found.io), 0);
  assert.deepEqual(caseOf(found), ["JR2_ISOLATION_CASE=node"]);
  assert.doesNotMatch(found.err.join("\n"), /the Orchestrator keeps the case/);
});

test("a read of the Orchestrator Deployment that fails does not lose the kept Isolation case: jr2 reads it again as a list (ADR-0085)", async () => {
  const w = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  orchestratorOfKata(w);
  // `getJson` gives undefined for a read that failed: the first read of the Deployment fails here.
  const get = w.kube.getJson.bind(w.kube);
  let failed = false;
  w.kube.getJson = (async (opts: { kind: string; name: string; namespace?: string }) => {
    if (!failed && opts.kind === "deployment" && opts.name === "jr2-orchestrator") {
      failed = true;
      return undefined;
    }
    return get(opts);
  }) as typeof w.kube.getJson;
  assert.equal(await up(["--yes"], w.io), 0);
  assert.ok(failed, "the first read failed");
  assert.equal(orchestratorEnv(w)["JR2_ISOLATION_CASE"]?.value, "kata");
  assert.equal(orchestratorEnv(w)["JR2_RUNTIME_CLASS"]?.value, "kata-jr2");
});

test("with no Machine composing a Sandbox, the cache agent stays while a Sandbox of the namespace is left, as the Custodian does (ADR-0051, ADR-0069)", async () => {
  const w = mkWorld(await mkInstance(`export default { name: "myinst" };\n`));
  w.kube.sandboxes = [{ metadata: { name: "ticket-a1b2c", namespace: "myinst" } }];
  assert.equal(await up(["--yes"], w.io), 0);
  assert.ok(!w.kube.deleted.some((d) => d.includes("jr2-repo-cache")), `deleted: ${w.kube.deleted.join(", ")}`);
  assert.ok(!w.kube.applied.some((m) => m.includes('"repo-view"')), "the view stays");
  assert.match(w.err.join("\n"), /repo cache: kept — 1 Sandbox still uses it; a later `jr2 up` deletes it/);
});

test("in the Kata case the line `sandbox nodes:` names only the Sandbox nodes with jr2's Kata, after the case (ADR-0085)", async () => {
  const root = await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  // jr2 cluster init put jr2's Kata on kvm-1 (ADR-0085).
  w.kube.nodes = [
    {
      metadata: { name: "kvm-1", labels: { "katacontainers.io/kata-runtime": "true" } },
      status: { nodeInfo: { architecture: "amd64" } },
    },
    { metadata: { name: "plain-1", labels: {} }, status: { nodeInfo: { architecture: "amd64" } } },
  ];
  w.kube.kvm["plain-1"] = "no";
  assert.equal(await up(["--yes"], w.io), 0);
  const err = w.err.join("");
  assert.match(err, /^sandbox nodes: kvm-1$/m);
  assert.ok(err.indexOf("isolation: a kernel of its own") < err.indexOf("sandbox nodes: kvm-1"), "after the case");
  assert.match(err, /left out: plain-1 \(the node has no \/dev\/kvm\)/);
});

// --- Docker access (ADR-0085) --------------------------------------------------------------------

/** A workflow whose `workspace()` has Docker access, rootless unless `docker` says otherwise. */
async function withDocker(root: string, docker = '"rootless"', name = "dockered"): Promise<string> {
  await writeFile(
    join(root, "workflows", `${name}.ts`),
    `import { jr2Setup, workspace } from ${JSON.stringify(KIT_SRC)};\n` +
      `const body = jr2Setup({ events: [] })\n` +
      `  .createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
      `export const machine = workspace(body, { repos: { app: "https://e.test/a.git" }, docker: ${docker} });\n`,
  );
  return root;
}

test("Docker access at jr2 up: the admission policy is asked for and applied after the namespace, checked by two dry runs, and the daemon's image is in the map (ADR-0085)", async () => {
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
  assert.match(w.err.join(""), /docker: workflow "dockered": rootless Docker access \(ADR-0085\)/);
  // The proof says one line when it passes, as each layer does (ADR-0019).
  assert.match(
    w.err.join(""),
    /docker: jr2-sandbox-privileged is in force: a server-side dry run of a privileged container on kata-jr2 was admitted, and one of a Sandbox pod with no RuntimeClass was denied by it \(ADR-0085\)/,
  );
  // After the namespace and the Fence's policies, before any pod of the Instance.
  const namespace = w.kube.applied.findIndex((m) => m.includes('"kind":"Namespace"'));
  const policy = w.kube.applied.findIndex((m) => m.includes('"name":"jr2-sandbox-privileged"'));
  const fenceGuard = w.kube.applied.findIndex((m) => m.includes('"name":"jr2-fence-guard-pods"'));
  assert.ok(namespace >= 0 && policy > namespace && (fenceGuard < 0 || policy > fenceGuard), "the policy follows");
  const objects = JSON.parse(w.kube.applied[policy]!) as { items: Array<Record<string, any>> };
  assert.deepEqual(
    objects.items.map((o) => `${o.kind}/${o.metadata.name}`),
    ["ValidatingAdmissionPolicy/jr2-sandbox-privileged", "ValidatingAdmissionPolicyBinding/jr2-sandbox-privileged"],
  );
  // The two dry runs: a privileged pod on jr2's RuntimeClass, and a Sandbox pod with none.
  const runs = w.kube.dryRuns.map((m) => JSON.parse(m)).filter((p) => p.metadata?.name === "jr2-docker-check");
  assert.deepEqual(
    runs.map((p) => [p.spec.runtimeClassName ?? null, Object.keys(p.metadata.labels ?? {})]),
    [
      ["kata-jr2", []],
      [null, ["sandbox.jr2.dev/name"]],
    ],
  );
  assert.equal(typeof imagesOf(w).dockerd, "string", "the map names the daemon's Kit image");
  assert.match(imagesOf(w).dockerd, /jr2-dockerd:/);
  // Installed from npm, the images line names the daemon's image among what the converge pulls.
  assert.match(
    w.err.join(""),
    /images: installed kit — the published v\S+ Harness, operator, Orchestrator and Docker daemon, pulled from/,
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
  assert.ok(!w.kube.dryRuns.some((m) => m.includes("jr2-docker-check")));
  assert.equal(imagesOf(w).dockerd, undefined);
  assert.match(w.err.join(""), /the published v\S+ Harness, operator and Orchestrator, pulled from/);
});

test("in the node's-kernel case jr2 up refuses each Machine with Docker access, by name (ADR-0085)", async () => {
  const root = await withDocker(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  w.kube.runtimeClasses = [];
  w.kube.nodes[0]!.metadata.labels = {};
  w.kube.kvm["kind-test-control-plane"] = "no";
  assert.equal(await up(["--yes"], w.io), 1);
  assert.match(
    w.err.join(""),
    /refusing: workflow "dockered" has a workspace\(\) with Docker access \("rootless"\), and this Instance's Isolation case is the node's kernel: .*\(ADR-0085\)/,
  );
  assert.ok(!w.kube.applied.some((m) => m.includes('"name":"jr2-custodian"')), "no Custodian after the refusal");
});

test("a namespace that refuses a privileged container stops a converge with Docker access, with the label to set (ADR-0085)", async () => {
  const root = await withDocker(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  w.kube.privilegedRefused = true;
  await assert.rejects(
    up(["--yes"], w.io),
    /docker: the namespace myinst refuses a pod with a privileged container on the RuntimeClass kata-jr2 .*pod-security\.kubernetes\.io\/enforce=privileged/,
  );
});

test("a built Sandbox Image whose USER is a uid of the Docker daemon is refused for a Workspace with Docker access (ADR-0085)", async () => {
  const root = await withDocker(await withImage(await mkInstance(`export default { name: "myinst" };\n`), "default"));
  const w = mkWorld(root, { imageUser: "2375:2000" });
  assert.equal(await up(["--yes"], w.io), 1);
  assert.match(
    w.err.join(""),
    /refusing: workflow "dockered" has a workspace\(\) with rootless Docker access, and its Sandbox Image declares `USER 2375:2000`, a uid of the Docker daemon \(2375 and 100000 to 165535\): root in a container of the daemon could then read and change the files of the Harness on a volume that they share\. Give the image a USER that is not one of these uids \(ADR-0085\)\./,
  );
  // A uid of the daemon's subordinate range is the daemon's too: root in its container holds each
  // capability over a file of that uid.
  for (const user of ["100000", "165535:2000"]) {
    const ranged = mkWorld(root, { imageUser: user });
    assert.equal(await up(["--yes"], ranged.io), 1, `USER ${user}`);
    assert.match(
      ranged.err.join(""),
      new RegExp(`its Sandbox Image declares \`USER ${user}\`, a uid of the Docker daemon`),
    );
  }
  // Another uid converges, and so does a USER by name, whose uid the provision reads off the pod.
  for (const user of ["1000", "99999", "165536"]) {
    const ok = mkWorld(root, { imageUser: user });
    assert.equal(await up(["--yes"], ok.io), 0, ok.err.join(""));
  }
});

test("a built User Container image or Sandbox Effector image whose USER is a uid of the Docker daemon is refused for a Workspace with rootless Docker access (ADR-0085)", async () => {
  // The Sandbox Image is a registry ref, which the converge does not read: the refusal is the other image's.
  const instance = async (seat: string) => {
    const root = await mkInstance(`export default { name: "myinst" };\n`);
    await mkdir(join(root, "workflows", "seat"), { recursive: true });
    await writeFile(join(root, "workflows", "seat", "Dockerfile"), "FROM node:24-slim\n");
    return withDocker(
      root,
      `"rootless", image: "registry.example.test/sandbox:1", ${seat}: import.meta.resolve("./seat")`,
    );
  };
  const user = await instance("user");
  const refused = mkWorld(user, { imageUser: "120000" });
  assert.equal(await up(["--yes"], refused.io), 1);
  assert.match(
    refused.err.join(""),
    /refusing: workflow "dockered" has a workspace\(\) with rootless Docker access, and its User Container's image declares `USER 120000`, a uid of the Docker daemon \(2375 and 100000 to 165535\): root in a container of the daemon could then read and change the files of the User Container/,
  );
  const userOk = mkWorld(user, { imageUser: "1000" });
  assert.equal(await up(["--yes"], userOk.io), 0, userOk.err.join(""));
  const effector = await instance("effector");
  await writeFile(
    join(effector, "workflows", "dockered.ts"),
    (await readFile(join(effector, "workflows", "dockered.ts"), "utf8")).replace(
      'effector: import.meta.resolve("./seat")',
      'effector: { image: import.meta.resolve("./seat") }',
    ),
  );
  const effectorRefused = mkWorld(effector, { imageUser: "2375" });
  assert.equal(await up(["--yes"], effectorRefused.io), 1);
  assert.match(
    effectorRefused.err.join(""),
    /and its Sandbox Effector's image declares `USER 2375`, a uid of the Docker daemon .*the files of the Sandbox Effector/,
  );
});

test("rootful Docker access converges with a warning of what its Workspace code can do, and the daemon's uid is no refusal there (ADR-0085)", async () => {
  // A User Container beside it: the warning names it.
  const root = await withDocker(
    await withImage(await mkInstance(`export default { name: "myinst" };\n`), "default"),
    '"rootful", user: "registry.example.test/user:1"',
  );
  const w = mkWorld(root, { imageUser: "2375" });
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  const err = w.err.join("");
  assert.match(err, /docker: workflow "dockered": rootful Docker access \(ADR-0085\)/);
  assert.match(
    err,
    /warning: docker: workflow "dockered" has a workspace\(\) with rootful Docker access, so the token protection is off in its Sandbox/,
  );
  assert.match(
    err,
    /act as each Agent of the Sandbox with the Stand-in of the control token: read each Agent's Menu, deliver its picks, and mark its notices heard/,
  );
  assert.match(err, /send entries to the record of each Agent's conversation that the Orchestrator keeps/);
  // The converge's placements have a Held plan for each Workspace, also one that holds nothing.
  assert.match(err, /spend the Stand-in of no Held secret: the Sandbox holds none/);
  assert.match(err, /reach the files and processes of the User Container/);
  assert.ok(
    w.kube.applied.some((m) => m.includes('"name":"jr2-sandbox-privileged"')),
    "the policy is applied",
  );
  assert.equal(typeof imagesOf(w).dockerd, "string", "one Kit image for both values");
});

test("rootless Docker access gives no warning of the token protection (ADR-0085)", async () => {
  const root = await withDocker(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 0, w.err.join(""));
  assert.doesNotMatch(w.err.join(""), /token protection/);
});

test("a trial pod whose status reports no uid stops a converge with rootless Docker access, by name; rootful and no Docker converge (ADR-0085)", async () => {
  const root = await withDocker(await mkInstance(`export default { name: "myinst" };\n`));
  const w = mkWorld(root);
  w.kube.trialUid = undefined;
  assert.equal(await up(["--yes"], w.io), 1);
  assert.match(
    w.err.join(""),
    /refusing: workflow "dockered" has a workspace\(\) with rootless Docker access, and the trial pod on the RuntimeClass kata-jr2 on kind-test-control-plane reported no uid for its container .*\(ADR-0085\)/,
  );
  assert.ok(!w.kube.applied.some((m) => m.includes('"name":"jr2-custodian"')), "no Custodian after the refusal");
  // Rootful Docker access reads no uid at its provision, and an Instance with no Docker access reads none.
  const rootful = mkWorld(await withDocker(await mkInstance(`export default { name: "myinst" };\n`), '"rootful"'));
  rootful.kube.trialUid = undefined;
  assert.equal(await up(["--yes"], rootful.io), 0, rootful.err.join(""));
  const plain = mkWorld(await withWorkspace(await mkInstance(`export default { name: "myinst" };\n`)));
  plain.kube.trialUid = undefined;
  assert.equal(await up(["--yes"], plain.io), 0, plain.err.join(""));
});

test("in the node's-kernel case jr2 up refuses rootful Docker access with its value (ADR-0085)", async () => {
  const root = await withDocker(await mkInstance(`export default { name: "myinst" };\n`), '"rootful"');
  const w = mkWorld(root);
  w.kube.runtimeClasses = [];
  w.kube.nodes[0]!.metadata.labels = {};
  w.kube.kvm["kind-test-control-plane"] = "no";
  assert.equal(await up(["--yes"], w.io), 1);
  assert.match(
    w.err.join(""),
    /workflow "dockered" has a workspace\(\) with Docker access \("rootful"\), and this Instance's Isolation case is the node's kernel/,
  );
});

test("a Docker daemon's share that leaves the Harness below its floor is refused at jr2 up, by name (ADR-0085, ADR-0060)", async () => {
  const root = await withDocker(
    await mkInstance(`export default { name: "myinst" };\n`),
    '{ access: "rootless", resources: { limits: { memory: "1920Mi" } } }',
  );
  const w = mkWorld(root);
  assert.equal(await up(["--yes"], w.io), 1);
  assert.match(
    w.err.join(""),
    /refusing: workflow "dockered": the Size leaves the Harness container 128Mi memory, below its 256Mi floor: .*the Docker daemon's 1920Mi \(its docker\.resources\.limits\.memory\)/,
  );
});
