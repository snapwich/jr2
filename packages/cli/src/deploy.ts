// What `jr2 up` deploys (ADR-0019): pure manifest builders + the small decision helpers, kept free
// of subprocesses so the converge logic is unit-testable. Object names inside the instance's
// namespace are constants (namespace is the identity); every object carries the instance label so
// ownership is derivable from the cluster — there is no local target state.

import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  CALLER_DIGESTS_KEY,
  CALLER_DIGESTS_MOUNT,
  CALLER_DIGESTS_SECRET,
  callerTokenDigest,
  callerTokenSecret,
  CA_CONFIGMAP,
  CA_MOUNT,
  EFFECTOR_PORT,
  INSTANCE_EFFECTOR,
  CONVERSATIONS_VOLUME,
  HOOK_DIGESTS_KEY,
  HOOK_DIGESTS_MOUNT,
  HOOK_DIGESTS_SECRET,
  GIT_SSH_SECRET,
  HELD_CA_SECRET,
  HELD_CONFIGMAP,
  HELD_MOUNT,
  HELD_TLS_SECRET,
  heldManifestKey,
  heldSecretsSecret,
  HARNESS_ENV_SECRET,
  IMAGES_CONFIGMAP,
  IMAGES_KEY,
  IMAGES_MOUNT,
  HARNESS_CONFIGMAP,
  HARNESS_CONFIG_KEY,
  INSTANCE_HARNESS_PODS_SERVICE,
  INSTANCE_HARNESS_SERVICE,
  HARNESS_LISTENER_PORT,
  INSTANCE_SECRET,
  KIT_VERSION,
  ORCHESTRATOR_PORT,
  ORCHESTRATOR_SERVICE,
  REPO_CACHE,
  PRIORITY_CLASS_CONTROL,
  PRIORITY_CLASS_SANDBOX,
  SERVICE_ACCOUNT_CA,
  STATE_PVC,
  STATE_VOLUME_DEFAULT,
  memoryBytes,
  type EffectorPlan,
  type SandboxEffectorPlan,
  effectorManifestKey,
  LABEL_EFFECTOR_POD,
  sandboxEffectorObjectsOf,
  GIT_PUSH_MANIFEST_KEY,
  LABEL_GIT_PUSH,
  GIT_CLONE_MANIFEST_KEY,
  LABEL_GIT_CLONE,
  type GitCloneSecret,
  type GitPushManifest,
  type HarnessConfig,
  type JR2Config,
  isStdioServer,
  mcpTimeoutMs,
  type HeldManifest,
  type PriorityClasses,
} from "@jr2/orchestrator/internal";
import type { Pem } from "@jr2/orchestrator/internal";

export {
  INSTANCE_EFFECTOR,
  INSTANCE_HARNESS_PODS_SERVICE,
  GIT_SSH_SECRET,
  HARNESS_CONFIGMAP,
  HARNESS_ENV_SECRET,
  INSTANCE_HARNESS_SERVICE,
  KIT_VERSION,
  REPO_CACHE,
  STATE_PVC,
};

export const LABEL_INSTANCE = "jr2.dev/instance";
export const LABEL_VERSION = "jr2.dev/version";

/** The converged name→ref image map, stamped on the Orchestrator Deployment's OWN metadata so the
 * next `jr2 up` can diff it and spend no docker on what has not moved (ADR-0038). An ANNOTATION, not
 * a label: a serialized map blows past the 63-character label-value limit immediately. */
export const ANNOTATION_IMAGES = "jr2.dev/images";

export const ORCHESTRATOR_SA = "jr2-orchestrator";

/**
 * The rules of the Orchestrator's Role in its namespace, whole (ADR-0001): the Orchestrator only asks. It creates a
 * Workspace object for each Sandbox and a Command object for each credentialed command, reads them and their status
 * through a list and a watch, patches a Workspace object's hold and shutdown time, and deletes each one. It has no
 * right on a `/status` subresource, on pods, Secrets, ConfigMaps, Services, NetworkPolicies or the Sandbox CR: the
 * operator composes all of those, and a Role with them would let a defect of the Orchestrator compose a pod.
 */
export const ORCHESTRATOR_ROLE_RULES = [
  {
    apiGroups: ["jr2.dev"],
    resources: ["workspaces", "commands"],
    verbs: ["create", "get", "list", "watch", "patch", "delete"],
  },
] as const;

/** The label whose value says what a pod of an Instance is (ADR-0001, ADR-0084): `custodian`, `sandbox`, `command` or
 * `repo-cache`. The operator writes it on each pod that it composes. */
export const LABEL_ROLE = "jr2.dev/role";

/** The NetworkPolicy that denies all traffic of each pod that runs Workspace code: a Sandbox or a Command pod
 * (ADR-0084). */
export const POLICY_DENY_WORKSPACE_CODE = "jr2-deny-workspace-code";
/** The NetworkPolicy that denies each connection to a Custodian that no policy of its pair admits (ADR-0084). */
export const POLICY_DENY_CUSTODIAN = "jr2-deny-custodian-ingress";
/** The NetworkPolicy of the Orchestrator's listener for Harnesses and of the Orchestrator's dials to each Custodian
 * (ADR-0058, ADR-0084). */
export const POLICY_ORCHESTRATOR = "jr2-orchestrator";
/** The NetworkPolicy that admits the Orchestrator to the Harness and the Effector of each Custodian (ADR-0058). */
export const POLICY_CUSTODIAN_FROM_ORCHESTRATOR = "jr2-custodian-from-orchestrator";

/** The ports where the Orchestrator dials a Custodian, with mutual TLS (ADR-0058): its Harness and its Effector. */
export const CUSTODIAN_ORCHESTRATOR_PORTS = [8443, 8444] as const;

/**
 * The NetworkPolicies that `jr2 up` writes in the Instance's namespace (ADR-0084, ADR-0019), as one List. The operator
 * writes the policies of each pair; these are there before the first pod of any pair, so a pod with no pair policy
 * reaches nothing:
 *
 * - each pod with the role `sandbox` or `command` gets no ingress and no egress. Its pair's policy then admits its one
 *   peer, its own Custodian;
 * - each pod with the role `custodian` gets no ingress. Its egress stays open: a policy cannot decide by name, and the
 *   Custodian's dial guard and the Egress list decide it (ADR-0084). Its pair's policy admits its Sandbox, its Command
 *   pods and the operator;
 * - each Custodian admits this Instance's Orchestrator to the ports of its Harness and its Effector;
 * - the Orchestrator admits the Custodians of its namespace to its listener for Harnesses, and no other pod. Its API
 *   port stays open, as it is with no policy: the CLI's port-forward, an ingress (`--url`) and a foreign dispatch
 *   (ADR-0071) reach it there. Its egress stays open: it dials the API server and each Custodian.
 *
 * Every selector is a label of the Instance's own pods in this namespace, never an address.
 */
export function namespacePolicies(opts: { name: string; namespace: string }): string {
  const meta = (name: string) => ({
    name,
    namespace: opts.namespace,
    labels: { [LABEL_INSTANCE]: opts.name, "app.kubernetes.io/managed-by": "jr2" },
  });
  const tcp = (port: number) => ({ protocol: "TCP", port });
  const custodians = { matchLabels: { [LABEL_ROLE]: "custodian" } };
  const orchestrator = { matchLabels: { app: ORCHESTRATOR_SERVICE } };
  const items: KubeManifest[] = [
    {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: meta(POLICY_DENY_WORKSPACE_CODE),
      spec: {
        podSelector: { matchExpressions: [{ key: LABEL_ROLE, operator: "In", values: ["sandbox", "command"] }] },
        policyTypes: ["Ingress", "Egress"],
        ingress: [],
        egress: [],
      },
    },
    {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: meta(POLICY_DENY_CUSTODIAN),
      spec: { podSelector: custodians, policyTypes: ["Ingress"], ingress: [] },
    },
    {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: meta(POLICY_CUSTODIAN_FROM_ORCHESTRATOR),
      spec: {
        podSelector: custodians,
        policyTypes: ["Ingress"],
        ingress: [{ from: [{ podSelector: orchestrator }], ports: CUSTODIAN_ORCHESTRATOR_PORTS.map(tcp) }],
      },
    },
    {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: meta(POLICY_ORCHESTRATOR),
      spec: {
        podSelector: orchestrator,
        policyTypes: ["Ingress"],
        ingress: [
          { from: [{ podSelector: custodians }], ports: [tcp(HARNESS_LISTENER_PORT)] },
          { ports: [tcp(ORCHESTRATOR_PORT)] },
        ],
      },
    },
  ];
  return JSON.stringify({ apiVersion: "v1", kind: "List", items });
}

/** The label on each named Caller token's Secret (ADR-0078), with the token's name as its value.
 * `jr2 up` finds the Secrets of the names that the config no longer declares by it, and
 * `jr2 caller rotate` finds every value whose digest the Orchestrator reads. */
export const LABEL_CALLER_TOKEN = "jr2.dev/caller-token";

/** The key of a named Caller token's value in its Secret (`callerTokenSecret`). */
export const CALLER_TOKEN_KEY = "token";

/**
 * The `jr2-caller-digests` file (ADR-0078): one JSON object from each named Caller token's name to
 * the sha-256 of its value, in hex, names in order. The Orchestrator reads it through a mount, and
 * never a value.
 */
export function callerDigestsJson(values: Readonly<Record<string, string>>): string {
  const names = Object.keys(values).sort();
  return JSON.stringify(Object.fromEntries(names.map((n) => [n, callerTokenDigest(values[n]!)])));
}

/**
 * The Secrets of the named Caller tokens (ADR-0078): one per name, which holds its value and which
 * no pod mounts (`jr2 caller token` reads it over the kube API), and `jr2-caller-digests`, which
 * the Orchestrator mounts. The digests Secret is applied always, empty with no token, so the
 * mount always has its Secret.
 */
export function callerTokenObjects(
  values: Readonly<Record<string, string>>,
  meta: (name: string, extra?: Record<string, string>) => KubeManifest,
): KubeManifest[] {
  return [
    ...Object.keys(values)
      .sort()
      .map(
        (name): KubeManifest => ({
          apiVersion: "v1",
          kind: "Secret",
          metadata: meta(callerTokenSecret(name), { [LABEL_CALLER_TOKEN]: name }),
          type: "Opaque",
          stringData: { [CALLER_TOKEN_KEY]: values[name]! },
        }),
      ),
    {
      apiVersion: "v1",
      kind: "Secret",
      metadata: meta(CALLER_DIGESTS_SECRET),
      type: "Opaque",
      stringData: { [CALLER_DIGESTS_KEY]: callerDigestsJson(values) },
    },
  ];
}

/**
 * `jr2-hook-digests` (ADR-0078): one JSON object from the secret name of each Hook whose verifier is
 * `token` to the sha-256 of its value, in hex, names in order. The Orchestrator mounts it, reads it
 * again when it changes, and never holds a value. Applied always, empty with no `token` Hook, so the
 * mount always has its Secret.
 */
export function hookDigestsObject(
  digests: Readonly<Record<string, string>>,
  meta: (name: string) => KubeManifest,
): KubeManifest {
  const names = Object.keys(digests).sort();
  return {
    apiVersion: "v1",
    kind: "Secret",
    metadata: meta(HOOK_DIGESTS_SECRET),
    type: "Opaque",
    stringData: { [HOOK_DIGESTS_KEY]: JSON.stringify(Object.fromEntries(names.map((n) => [n, digests[n]!]))) },
  };
}

/** The digest of the Instance Harness's trust files, on its pod template (ADR-0020, ADR-0084). */
export const ANNOTATION_HELD_DIGEST = "jr2.dev/held-digest";

/** The digest of the `jr2-harness` ConfigMap's text (`harnessConfigJson`), on the Instance
 * Harness's pod template: the Harness reads the text once, at start, so an edit to the custom
 * provider, a gateway or an MCP server (ADR-0079) rolls the pod. The text holds no value, so the
 * digest is not keyed. */
export const ANNOTATION_HARNESS_CONFIG_DIGEST = "jr2.dev/harness-config-digest";

/** How long the Instance Harness pod is given to stop (ADR-0031's drain): on SIGTERM it stops
 * admitting and finishes the Turns it holds, so the grace is a Turn's worst case. `jr2 up` waits
 * out a rollout that long, and no longer. */
export const INSTANCE_HARNESS_DRAIN_SECONDS = 600;

/** The Instance Harness's conversations volume (ADR-0031): the StatefulSet's one claim, and the
 * PVC ordinal 0 gets from it — `<claim>-<statefulset>-<ordinal>`. */
export const INSTANCE_HARNESS_PVC = `${CONVERSATIONS_VOLUME}-${INSTANCE_HARNESS_SERVICE}-0`;

/** The operator's install location — per-cluster, shared by every instance (ADR-0019). */
export const OPERATOR_NAMESPACE = "jr2-system";
export const OPERATOR_DEPLOYMENT = "jr2-controller-manager";
/** The operator Deployment's pod selector, as rendered into `manifests/operator.yaml`. */
export const OPERATOR_SELECTOR = "control-plane=controller-manager";

/** The rendered operator install manifest shipped inside this package (`just operator-manifest`
 * regenerates it from operator/config). The manager image ref is substituted at apply time, and so
 * is its PriorityClass (ADR-0060): the manifest names `jr2-control`, and an Instance that names its
 * own control class gets no pod that names one `jr2 up` did not create. */
export async function operatorManifest(image: string, controlClass = PRIORITY_CLASS_CONTROL): Promise<string> {
  const raw = await readFile(fileURLToPath(new URL("../manifests/operator.yaml", import.meta.url)), "utf8");
  if (!raw.includes("image: controller:latest")) {
    throw new Error("packaged operator.yaml has no `image: controller:latest` placeholder — regenerate it");
  }
  const classLine = `priorityClassName: ${PRIORITY_CLASS_CONTROL}`;
  if (!raw.includes(classLine)) {
    throw new Error(`packaged operator.yaml has no \`${classLine}\` — regenerate it`);
  }
  return raw
    .replace("image: controller:latest", `image: ${image}`)
    .replace(classLine, `priorityClassName: ${controlClass}`);
}

/** Compare dotted versions: negative when a < b, 0 when equal, positive when a > b. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((s) => Number(s) || 0);
  const pb = b.split(/[.-]/).map((s) => Number(s) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

type Labeled = { metadata: { name: string; labels?: Record<string, string> } };

/** The Isolation case as the Orchestrator gets it (ADR-0085): in the Kata case, with jr2's RuntimeClass. */
export type InstanceIsolation = { case: "kata"; runtimeClass: string } | { case: "node" };

/** The annotation on the Orchestrator Deployment's own metadata that holds the Isolation case (ADR-0085), as JSON
 * of {@link InstanceIsolation}. */
export const ANNOTATION_ISOLATION = "jr2.dev/isolation";

/**
 * The Isolation case that the Orchestrator Deployment `orch` holds from an earlier converge (`jr2.dev/isolation`), or
 * `undefined` when it holds none or a value that is not a case. A converge that does not find the case keeps this
 * one, so that a Sandbox of a held run (ADR-0069), or one that waits for a Sandbox node, never gets a lower case in
 * silence (ADR-0085).
 */
export function deployedIsolation(orch?: Record<string, unknown>): InstanceIsolation | undefined {
  const raw = (orch as { metadata?: { annotations?: Record<string, string> } } | undefined)?.metadata?.annotations?.[
    ANNOTATION_ISOLATION
  ];
  if (raw === undefined) return undefined;
  let found: unknown;
  try {
    found = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const c = found as { case?: unknown; runtimeClass?: unknown } | null;
  if (c?.case === "kata" && typeof c.runtimeClass === "string" && c.runtimeClass !== "") {
    return { case: "kata", runtimeClass: c.runtimeClass };
  }
  if (c?.case === "node") return { case: "node" };
  return undefined;
}

/**
 * The items of a List of jr2's cluster-wide ValidatingAdmissionPolicies and their bindings that this Kit applies:
 * each item but one that the cluster has with a newer `jr2.dev/version`. An older Kit does not write over a newer
 * Kit's object, and it applies each object that is absent or not newer, so that a policy or a binding that someone
 * deleted comes back also when a sibling is newer. `have` is what the cluster has of those names, by kind.
 */
export function policyItemsToApply(
  items: readonly KubeManifest[],
  have: { policies: readonly Labeled[]; bindings: readonly Labeled[] },
): KubeManifest[] {
  const newer = (list: readonly Labeled[], name: string): boolean =>
    list.some((o) => {
      const v = o.metadata.name === name ? o.metadata.labels?.[LABEL_VERSION] : undefined;
      return v !== undefined && compareVersions(v, KIT_VERSION) > 0;
    });
  return items.filter((item) => {
    const name = (item as Labeled).metadata.name;
    return !newer(item.kind === "ValidatingAdmissionPolicyBinding" ? have.bindings : have.policies, name);
  });
}

type KubeManifest = Record<string, unknown>;

/**
 * jr2's own pods are kit-sized, with no config key (ADR-0060): memory request = limit, a CPU request
 * and NO CPU limit — a provisioning burst needs CPU, and no Agent Substrate move applies to them.
 * The operator's own size rides its manifest (operator/config).
 */
export const KIT_POD_SIZES = {
  orchestrator: { requests: { cpu: "500m", memory: "1Gi" }, limits: { memory: "1Gi" } },
  /** The Instance Effector (ADR-0068): one http call at a time per Effect, its text body bounded. */
  instanceEffector: { requests: { cpu: "50m", memory: "128Mi" }, limits: { memory: "128Mi" } },
  /** The provider preflight's check container (ADR-0019): one Node.js process, pi-ai, one call at a time. */
  checkContainer: { requests: { cpu: "100m", memory: "512Mi" }, limits: { memory: "512Mi" } },
  /** The one-shot trial pod on jr2's RuntimeClass that tries Kata on a node (`kata-install.ts`): `uname` and a
   * `sed`. Its VM adds the RuntimeClass's overhead. */
  kataTrial: { requests: { cpu: "10m", memory: "64Mi" }, limits: { memory: "64Mi" } },
} as const;

/** A fresh copy, so no manifest shares an object with another (or with the constant). */
const sized = (r: { requests: Record<string, string>; limits: Record<string, string> }) => ({
  requests: { ...r.requests },
  limits: { ...r.limits },
});

/** The PriorityClass each of jr2's two tiers runs under (ADR-0060): the Instance's own when
 * `priorityClasses` names one, else the one `jr2 up` creates. */
export function priorityClassNames(classes: PriorityClasses | undefined): { control: string; sandbox: string } {
  return {
    control: classes?.control ?? PRIORITY_CLASS_CONTROL,
    sandbox: classes?.sandbox ?? PRIORITY_CLASS_SANDBOX,
  };
}

/**
 * The PriorityClasses `jr2 up` creates, cluster-scoped, beside the CRDs (ADR-0060) — one manifest
 * each, and none for a key `priorityClasses` names, since the cluster then has its own scheme.
 * `jr2-control` preempts lower priorities: the Orchestrator, the operator, the Repo cache agent and the
 * Instance Effector are small and fixed, and the first three are needed by every Sandbox.
 * `jr2-sandbox` never preempts: a waiting Sandbox evicts nobody, and an ordinary pod (priority 0)
 * cannot preempt a live one. Both stay far below the
 * system classes (2000000000+). Shared by every Instance on the cluster, like the operator, so they
 * carry no instance label; a class's value and policy are immutable, and these never change.
 */
export function priorityClassObjects(classes: PriorityClasses | undefined): string[] {
  const managed = { "app.kubernetes.io/managed-by": "jr2" };
  const pc = (name: string, value: number, preemptionPolicy: string, description: string): string =>
    JSON.stringify({
      apiVersion: "scheduling.k8s.io/v1",
      kind: "PriorityClass",
      metadata: { name, labels: managed },
      value,
      preemptionPolicy,
      globalDefault: false,
      description,
    });
  return [
    ...(classes?.control === undefined
      ? [
          pc(
            PRIORITY_CLASS_CONTROL,
            100000,
            "PreemptLowerPriority",
            "jr2 control: the Orchestrator, the operator and the Repo cache agent (ADR-0060)",
          ),
        ]
      : []),
    ...(classes?.sandbox === undefined
      ? [
          pc(
            PRIORITY_CLASS_SANDBOX,
            1000,
            "Never",
            "jr2 Sandboxes and the Instance Harness: never preempted by ordinary pods, never preempting (ADR-0060)",
          ),
        ]
      : []),
  ];
}

/**
 * One Harness pod's held objects (ADR-0059): what `jr2 up` placed in it, ready to become objects.
 * A Workspace's, or the Instance Harness's.
 */
export type HeldPodObjects = {
  /** The pod key (`INSTANCE_HARNESS_HELD_POD`, `workspaceHeldPod`). */
  pod: string;
  manifest: HeldManifest;
  /** Its literal values, by name — for its `jr2-held-secrets-<pod>` Secret; never in the manifest,
   * never in a ConfigMap. */
  values: Record<string, string>;
};

/**
 * What `jr2 up` resolved about held secrets (ADR-0059), ready to become objects. Values appear in
 * two places only: each pod's `values` (the literals, for its own `jr2-held-secrets-<pod>` Secret)
 * and the CA's and the leaves' keys — each lands in a Secret no Harness container mounts.
 */
export type HeldObjects = {
  /** Every Harness pod the walk found, each with what its Custodian holds. */
  pods: HeldPodObjects[];
  /** The per-Instance CA — kept across converges; present whenever a secret is held or the Instance
   * is on the Fence (ADR-0084). */
  ca?: Pem;
  /** One leaf per bound target of any pod, by file stem (`leafStem`). */
  leaves: Record<string, Pem>;
};

/** Does any pod hold a secret? */
export const holdsAny = (held: HeldObjects): boolean => held.pods.some((p) => p.manifest.secrets.length > 0);

/** What `jr2 up` does with the state volume claim (ADR-0065): the size to apply and the one line
 * that says what changed, or the refusal's text. */
export type StateVolumePlan = { size: string; line?: string } | { refused: string };

/**
 * The size of the Orchestrator's state volume claim (ADR-0065). `configured` is `runs.volume`;
 * `claim` the claim that exists, with its StorageClass and whether the class allows expansion
 * (`undefined` when `jr2 up` did not read it). A new claim takes `runs.volume` or the default. A
 * claim that exists keeps its size when the config sets none, grows when the config sets a larger
 * size on a class that expands, and refuses a smaller size, or a larger one on a class that does
 * not expand: Kubernetes never makes a claim smaller, and grows it only where the class allows.
 */
export function stateVolumePlan(
  configured: string | undefined,
  claim?: { size: string; storageClass?: string; expandable?: boolean },
): StateVolumePlan {
  if (!claim) return { size: configured ?? STATE_VOLUME_DEFAULT };
  if (configured === undefined) {
    if (memoryBytes(claim.size) === memoryBytes(STATE_VOLUME_DEFAULT)) return { size: claim.size };
    return {
      size: claim.size,
      line: `state volume: keeping the claim ${STATE_PVC} at ${claim.size} — runs.volume is not set, and the default ${STATE_VOLUME_DEFAULT} is for a new claim`,
    };
  }
  const want = memoryBytes(configured);
  const have = memoryBytes(claim.size);
  if (want === have) return { size: claim.size };
  if (want < have) {
    return {
      refused:
        `runs.volume is ${configured}, smaller than the state volume claim ${STATE_PVC} (${claim.size}) — Kubernetes never ` +
        `makes a claim smaller. Set runs.volume to ${claim.size} or more (ADR-0065)`,
    };
  }
  const named = claim.storageClass ? `StorageClass "${claim.storageClass}"` : "claim's StorageClass";
  if (claim.expandable !== true) {
    return {
      refused:
        `runs.volume is ${configured}, larger than the state volume claim ${STATE_PVC} (${claim.size}), and its ${named} ` +
        `does not allow expansion (allowVolumeExpansion is not true). Keep runs.volume at ${claim.size}, or use a ` +
        `StorageClass that allows expansion (ADR-0065)`,
    };
  }
  return { size: configured, line: `state volume: growing the claim ${STATE_PVC} from ${claim.size} to ${configured}` };
}

/** Everything `jr2 up` converges inside the instance's namespace, as one apply-able List. */
export function instanceObjects(opts: {
  name: string;
  namespace: string;
  /** The size of the state volume claim (`stateVolumePlan`, ADR-0065). Default: `5Gi`. */
  stateVolume?: string;
  /** The Orchestrator Kit image's ref (ADR-0069). The Deployment carries no content hash: the
   * Assembly's hash is an Orchestrator fact, read from `GET /assembly`. */
  image: string;
  /** Secret data (the Instance token, the publish token, the signing key) — written stringData,
   * kube encodes. The Orchestrator reads it through `envFrom`. */
  secretData: Record<string, string>;
  /** The values of the named Caller tokens, by name (ADR-0078): each goes into a Secret of its own,
   * and the Orchestrator mounts only their digests (`callerTokenObjects`). Absent: none. */
  callerTokens?: Readonly<Record<string, string>>;
  /** The sha-256 digests of the `token` Hooks' secrets, by secret name (ADR-0078): the Orchestrator
   * mounts them in `jr2-hook-digests` (`hookDigestsObject`). Absent: none. */
  hookDigests?: Readonly<Record<string, string>>;
  /** The HARNESS containers' literal `harness.env` values — a SEPARATE Secret from `secretData` by
   * doctrine (ADR-0013): Agent code executes where this lands, so the Instance token and signing
   * key must never share a Secret with it, and no model key rides it either (ADR-0059). */
  harnessEnvData: Record<string, string>;
  harness?: HarnessConfig;
  /** The config's `mcp` block (ADR-0079), for the `jr2-harness` ConfigMap. */
  mcp?: JR2Config["mcp"];
  /** Held secrets (ADR-0059): the Custodian's objects. The `jr2-held` ConfigMap is applied always —
   * every Harness pod runs a Custodian — and the rest only while a secret is held. */
  held: HeldObjects;
  /** The Instance Custodian's Harness (instance-custodian.ts, ADR-0031, ADR-0058): its address, `host:8443`, and its
   * public key, raw 32 bytes in base64, which the Orchestrator pins. Absent: no Menu-only Agent, no Harness. */
  instanceHarness?: { address: string; key: string };
  /** The pods whose `jr2-held-secrets-<pod>` Secret the converged facts write (converged.ts): it has one writer. */
  convergedPods?: ReadonlySet<string>;
  /** Every image ref THIS converge resolved (ADR-0037/0038/0049): `{ harness, custodian, operator?,
   * sandbox: { <key>: ref }, sandboxUser: { <key>: user } }`, where a key is a build context's
   * content digest or the reserved `default`. It lands twice, deliberately as one JSON so the
   * record `up` diffs and the map pods read can never disagree: as the `jr2-images` ConfigMap the
   * Orchestrator reads per provision, and as an annotation on the Deployment's own metadata.
   * `sandboxUser` rides along because a provision cannot inspect an image and the pod's uid-1000
   * fallback turns on whether the image declares a `USER` (up.ts, ADR-0037). */
  imageRefs: Record<string, unknown>;
  /** `priorityClasses` from jr2.config.ts (ADR-0060): the classes to name instead of jr2's own. */
  priorityClasses?: PriorityClasses;
  /** Each Workspace's Sandbox Effector (ADR-0068): its manifest rides `jr2-held`, its
   * `jr2-effector-<pod>` Secret holds its literals and `effector.json`. */
  sandboxEffectors?: readonly SandboxEffectorPlan[];
  /** Each `git.credentials` entry's push Secret and the manifest the provision reads (ADR-0051). */
  gitPush?: { secrets: ReadonlyArray<{ name: string; data: Record<string, string> }>; manifest: GitPushManifest };
  /** Each `git.credentials` entry's clone Secret (ADR-0068): the token the cache agent spends. The
   * Orchestrator names it from `git-clone.json` and never holds it. */
  gitClone?: readonly GitCloneSecret[];
  /** The Isolation case of the Instance (ADR-0085): the case that this converge found, or else the case that the
   * Orchestrator has from an earlier converge (`deployedIsolation`). In the Kata case, the name of jr2's RuntimeClass,
   * on which each Sandbox runs. */
  isolation?: InstanceIsolation;
}): string {
  const labels = { [LABEL_INSTANCE]: opts.name, "app.kubernetes.io/managed-by": "jr2" };
  const priority = priorityClassNames(opts.priorityClasses);
  const effectors = (opts.sandboxEffectors ?? []).map((plan) => ({ plan, ...sandboxEffectorObjectsOf(plan) }));
  const meta = (name: string, extra: Record<string, string> = {}): KubeManifest => ({
    name,
    namespace: opts.namespace,
    labels: { ...labels, ...extra },
  });
  const imagesJson = JSON.stringify(opts.imageRefs, null, 2);

  const items: KubeManifest[] = [
    {
      apiVersion: "v1",
      kind: "PersistentVolumeClaim",
      metadata: meta(STATE_PVC),
      spec: {
        accessModes: ["ReadWriteOnce"],
        resources: { requests: { storage: opts.stateVolume ?? STATE_VOLUME_DEFAULT } },
      },
    },
    { apiVersion: "v1", kind: "ServiceAccount", metadata: meta(ORCHESTRATOR_SA) },
    {
      // The Orchestrator only asks (ADR-0001): it writes a Workspace object for each Sandbox and a
      // Command object for each credentialed command, reads their status, and deletes them. The
      // operator composes every pod, Secret, ConfigMap, Service and NetworkPolicy of a pair from
      // them, so this Role has no rule on any of those kinds, none on a `/status` subresource (the
      // operator alone writes the status that the Orchestrator trusts), and none on the Sandbox CR.
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "Role",
      metadata: meta(ORCHESTRATOR_SA),
      rules: ORCHESTRATOR_ROLE_RULES.map((r) => ({
        ...r,
        apiGroups: [...r.apiGroups],
        resources: [...r.resources],
        verbs: [...r.verbs],
      })),
    },
    {
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "RoleBinding",
      metadata: meta(ORCHESTRATOR_SA),
      roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "Role", name: ORCHESTRATOR_SA },
      subjects: [{ kind: "ServiceAccount", name: ORCHESTRATOR_SA, namespace: opts.namespace }],
    },
    {
      // What this instance can REACH (ADR-0018), consumed by every Harness container at pod boot.
      // Deployment fact, so it is config (ADR-0050) — and it carries NO Agents: a Machine carries
      // its own and the definition rides each admission (ADR-0049), so a provider edit is the only
      // thing this ConfigMap + a pod restart still delivers.
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: meta(HARNESS_CONFIGMAP),
      data: {
        [HARNESS_CONFIG_KEY]: harnessConfigJson(opts.harness, opts.mcp),
      },
    },
    {
      // The resolved image map (ADR-0037/0038): what a Sandbox is made of, read PER PROVISION
      // from the mount below. A ConfigMap and not Deployment env, because env is a pod-template
      // change: adding a CLI to a Sandbox Dockerfile would roll the Orchestrator and put every
      // live run through snapshot restore (ADR-0007) for a change affecting only FUTURE Sandboxes.
      // Mounted by name, so a content update propagates in place and nothing rolls.
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: meta(IMAGES_CONFIGMAP),
      data: { [IMAGES_KEY]: imagesJson },
    },
    // Held secrets (ADR-0059): what `jr2 up` DECLARES. A pod's `held-<pod>.json` is what its
    // composition reads — the Orchestrator per provision from the mount below, `jr2 up` for the
    // Instance Harness — and the Custodian's program is here once. Envoy's per-pod files are
    // rendered by whoever makes the pod, never collected here: a shared object stops at 1 MiB.
    // Names, hosts, headers: never a value.
    {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: meta(HELD_CONFIGMAP),
      data: {
        ...Object.fromEntries(opts.held.pods.map((p) => [heldManifestKey(p.pod), JSON.stringify(p.manifest, null, 2)])),
        // Each Sandbox Effector's manifest (ADR-0068): the sources of its secrets mount, by name.
        // The provision adds the container only for a pod whose manifest is here.
        ...Object.fromEntries(
          effectors.map((e) => [effectorManifestKey(e.plan.pod), JSON.stringify(e.manifest, null, 2)]),
        ),
        // The push manifest (ADR-0051): which entries have a push Secret, and what each can spend.
        // Names only; the provision names the matched entry's Secret on the Sandbox CR.
        ...(opts.gitPush?.manifest.entries.length
          ? { [GIT_PUSH_MANIFEST_KEY]: JSON.stringify(opts.gitPush.manifest, null, 2) }
          : {}),
        // The clone manifest (ADR-0068): which entries' clone Secrets exist, by name. The Orchestrator
        // names one as a Repo's `secretRef` only when it is listed here.
        ...(opts.gitClone?.length
          ? {
              [GIT_CLONE_MANIFEST_KEY]: JSON.stringify(
                { version: 1, secrets: opts.gitClone.map((s) => s.name) },
                null,
                2,
              ),
            }
          : {}),
      },
    },
    // Each entry's clone Secret (ADR-0068), in Flux's key names: the operator's cache agent reads the
    // one a Repo's `secretRef` names. The Orchestrator neither writes nor reads it.
    ...(opts.gitClone ?? []).map(
      (s): KubeManifest => ({
        apiVersion: "v1",
        kind: "Secret",
        metadata: meta(s.name, { [LABEL_GIT_CLONE]: "true" }),
        type: "Opaque",
        stringData: s.data,
      }),
    ),
    // Each entry's push Secret (ADR-0051): what it pushes and signs with, in Flux's key names where
    // Flux has them. The Orchestrator's pod template projects one into the Sandbox Effector of a Sandbox whose push
    // the entry's match covers; nothing else mounts it. And each entry's token Secret, which holds
    // the push token alone: only the Custodian reads it (ADR-0068).
    ...(opts.gitPush?.secrets ?? []).map(
      (s): KubeManifest => ({
        apiVersion: "v1",
        kind: "Secret",
        metadata: meta(s.name, { [LABEL_GIT_PUSH]: "true" }),
        type: "Opaque",
        data: s.data,
      }),
    ),
    ...heldSecretObjects(opts.held, meta, opts.convergedPods),
    // Each Sandbox Effector's own Secret (ADR-0068): the literals its Effects name and
    // `effector.json`. A `valueFrom` stays in the user's Secret, projected by reference at
    // provision.
    ...effectors.map(
      (e): KubeManifest => ({
        apiVersion: "v1",
        kind: "Secret",
        metadata: meta(e.secret.name, { [LABEL_EFFECTOR_POD]: e.plan.pod }),
        type: "Opaque",
        stringData: e.secret.stringData,
      }),
    ),
    {
      apiVersion: "v1",
      kind: "Secret",
      metadata: meta(INSTANCE_SECRET),
      type: "Opaque",
      stringData: opts.secretData,
    },
    // The named Caller tokens (ADR-0078): a value in a Secret of its own, and the digests in the
    // one Secret the Orchestrator mounts below. Not in `jr2-instance`: that one is `envFrom`, which
    // a running pod reads once, and a new token or a rotation must roll no pod.
    ...callerTokenObjects(opts.callerTokens ?? {}, meta),
    // The `token` Hooks' digests (ADR-0078): a Secret of their own, as the door reads them, and
    // never `jr2-caller-digests`, which `jr2 caller rotate` writes whole. Never a value.
    hookDigestsObject(opts.hookDigests ?? {}, meta),
    {
      // What the HARNESS containers envFrom (see `harnessEnvData` above): Agent creds, never the
      // Instance token. Always applied (possibly empty) so the Sandbox spec can reference it
      // unconditionally.
      apiVersion: "v1",
      kind: "Secret",
      metadata: meta(HARNESS_ENV_SECRET),
      type: "Opaque",
      stringData: opts.harnessEnvData,
    },
    {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: {
        ...meta(ORCHESTRATOR_SERVICE, { [LABEL_VERSION]: KIT_VERSION }),
        // The converged image map, on the DEPLOYMENT'S OWN metadata and never on
        // `spec.template.metadata` (ADR-0038). On the pod template it would be part of the pod
        // spec, so every re-resolved ref would roll the Orchestrator — the exact cost the
        // ConfigMap exists to avoid. Here it is a record `jr2 up` reads back and diffs, which is
        // what makes a steady-state converge spend a directory walk and no docker at all.
        annotations: {
          [ANNOTATION_IMAGES]: imagesJson,
          // The Isolation case that this converge found or kept (ADR-0085), on the Deployment's own
          // metadata, so a change rolls no pod: the Orchestrator does not read it (the operator
          // composes each Sandbox), and the next converge that finds no case keeps this one.
          ...(opts.isolation ? { [ANNOTATION_ISOLATION]: JSON.stringify(opts.isolation) } : {}),
        },
      },
      spec: {
        replicas: 1, // single WRITER (GLOSSARY.md): the snapshot store brooks no split-brain
        strategy: { type: "Recreate" }, // two writers may never overlap on the PVC
        selector: { matchLabels: { app: ORCHESTRATOR_SERVICE } },
        template: {
          metadata: {
            labels: { ...labels, app: ORCHESTRATOR_SERVICE },
            // The Instance Secret reaches the process through `envFrom`, which a running pod reads
            // once. A minted replacement for a lost Secret (a new publish token above all,
            // ADR-0069) must roll the pod, or every publish after it is refused with 401.
            annotations: { [ANNOTATION_SECRET_DIGEST]: instanceSecretDigest(opts.secretData) },
          },
          spec: {
            serviceAccountName: ORCHESTRATOR_SA,
            // Control tier (ADR-0060): small, fixed, needed by every Sandbox. No disruption opt-out:
            // a restarted Orchestrator re-attaches (ADR-0007).
            priorityClassName: priority.control,
            containers: [
              {
                name: "orchestrator",
                image: opts.image,
                imagePullPolicy: "IfNotPresent",
                ports: [
                  { name: "api", containerPort: ORCHESTRATOR_PORT },
                  { name: "harnesses", containerPort: HARNESS_LISTENER_PORT },
                ],
                envFrom: [{ secretRef: { name: INSTANCE_SECRET } }],
                env: [
                  // The entrypoint derives its own Service DNS + Sandbox namespace from these.
                  { name: "JR2_NAMESPACE", valueFrom: { fieldRef: { fieldPath: "metadata.namespace" } } },
                  // The Instance Custodian's Harness: where it is, and the key that it proves (ADR-0058).
                  ...(opts.instanceHarness
                    ? [
                        { name: "JR2_INSTANCE_HARNESS", value: opts.instanceHarness.address },
                        { name: "JR2_INSTANCE_HARNESS_KEY", value: opts.instanceHarness.key },
                      ]
                    : []),
                  // The API server's trust (ADR-0063): the Orchestrator's own Kubernetes client is
                  // built-in `fetch`, which trusts the ServiceAccount's CA through this and nothing
                  // else — no TLS code, no dependency.
                  { name: "NODE_EXTRA_CA_CERTS", value: SERVICE_ACCOUNT_CA },
                  // The claim's size as this converge applied it (ADR-0065): the space guard
                  // measures against it, because a hostPath class's `statfs` gives the node's disk.
                  { name: "JR2_STATE_VOLUME", value: opts.stateVolume ?? STATE_VOLUME_DEFAULT },
                  // The listener for Harnesses (ADR-0058): each Custodian's Harness dials it here,
                  // with mutual TLS. 9443 is also the process's own default in a pod; it is set so
                  // that the port of the container, of the Service and of the NetworkPolicy that
                  // admits the Custodians is visibly one number.
                  { name: "JR2_HARNESS_LISTENER_PORT", value: String(HARNESS_LISTENER_PORT) },
                ],
                // The Orchestrator creates Repo resources and never clones (ADR-0051) — the cache
                // agent on each node does, reading the credential Secret a Repo's `secretRef`
                // names, which `jr2 up` wrote (ADR-0068) — so nothing of git's is mounted here and no
                // git token is in this container's env: state, the image map and the manifests.
                volumeMounts: [
                  { name: "state", mountPath: "/instance/.jr2" },
                  // The image map, read per provision (ADR-0038). A mount, so `jr2 up` rewriting
                  // it costs one kubelet propagation window instead of a rollout.
                  { name: "images", mountPath: IMAGES_MOUNT, readOnly: true },
                  // What each Workspace's Custodian holds, read per provision the same way
                  // (ADR-0059): names and hosts, which this process could not derive — its `.env`
                  // values are absent.
                  { name: "held", mountPath: HELD_MOUNT, readOnly: true },
                  // The digests of the named Caller tokens (ADR-0078), read again when they
                  // change: a new token or a rotation costs one kubelet propagation window, about
                  // a minute, and no rollout. Never a value.
                  { name: "callers", mountPath: CALLER_DIGESTS_MOUNT, readOnly: true },
                  // The digests of the `token` Hooks' secrets (ADR-0078), read again in the same
                  // way: a new or changed secret costs one kubelet propagation window. Never a value.
                  { name: "hooks", mountPath: HOOK_DIGESTS_MOUNT, readOnly: true },
                ],
                resources: sized(KIT_POD_SIZES.orchestrator),
                // The period, not the boot, is what `up`'s rollout wait measures. Measured: the
                // container answers `/healthz` 1.1s after it starts, and the default 10s period
                // billed that as 11.0s — one probe fired before the server was up, then a whole
                // missed period. 2s quantizes a ~1s boot at ~1s.
                //
                // `failureThreshold` is then raised to hold the tolerance the default period gave,
                // because ONE knob sets two unrelated things: how fast a boot is noticed, and how
                // long a running pod may stall before the kubelet takes it out of service. The
                // Orchestrator is `replicas: 1` (GLOSSARY.md: single writer), so its Service has
                // exactly one endpoint and losing it is an outage, not a failover — and its store
                // writes are synchronous, so a GC pause or a node busy with a docker build can
                // silence `/healthz` for seconds. 15 × 2s keeps the 30s the default 3 × 10s gave.
                readinessProbe: {
                  httpGet: { path: "/healthz", port: ORCHESTRATOR_PORT },
                  initialDelaySeconds: 1,
                  periodSeconds: 2,
                  failureThreshold: 15,
                },
                // Liveness restarts, which readiness never does (ADR-0008). A restart of this
                // `replicas: 1` writer is an outage plus a restore, so it fires only on a process
                // that has answered nothing for five minutes (30 × 10s): silent that long is dead,
                // not stalled, and without it the pod sits NotReady until a human deletes it. A
                // process that EXITS needs no probe — the restart policy already has it. The same
                // five minutes cover a boot's restore, so there is no initial delay.
                livenessProbe: {
                  httpGet: { path: "/healthz", port: ORCHESTRATOR_PORT },
                  periodSeconds: 10,
                  failureThreshold: 30,
                },
              },
            ],
            volumes: [
              { name: "state", persistentVolumeClaim: { claimName: STATE_PVC } },
              { name: "images", configMap: { name: IMAGES_CONFIGMAP } },
              { name: "held", configMap: { name: HELD_CONFIGMAP } },
              { name: "callers", secret: { secretName: CALLER_DIGESTS_SECRET } },
              { name: "hooks", secret: { secretName: HOOK_DIGESTS_SECRET } },
            ],
          },
        },
      },
    },
    {
      apiVersion: "v1",
      kind: "Service",
      metadata: meta(ORCHESTRATOR_SERVICE),
      spec: {
        selector: { app: ORCHESTRATOR_SERVICE },
        // The API port, and the listener for Harnesses (ADR-0058): a port of the Service, its target
        // port and the container's port are one number (ADR-0084).
        ports: [
          { name: "api", port: ORCHESTRATOR_PORT, targetPort: ORCHESTRATOR_PORT },
          { name: "harnesses", port: HARNESS_LISTENER_PORT, targetPort: HARNESS_LISTENER_PORT },
        ],
      },
    },
  ];

  return JSON.stringify({ apiVersion: "v1", kind: "List", items });
}

/** The label on each pod's `jr2-held-secrets-<pod>` Secret: its pod, so `jr2 up` finds and deletes
 * the one a pod no longer needs. */
export const LABEL_HELD_POD = "jr2.dev/held-pod";

/**
 * The held-secret Secrets (ADR-0059, ADR-0084), present while the Instance has a CA: while a secret
 * is held, or a Harness pod that `jr2 up` makes is on the Fence. The CA (which NO pod mounts —
 * `jr2 up` alone reads it back), each pod's literal values (the Custodian's alone) and the leaves
 * (`jr2 up` reads them back, and copies each into the slot Secret of a pod it makes).
 * `stringData` as written: no trailing newline is added to a value.
 */
function heldSecretObjects(
  held: HeldObjects,
  meta: (name: string) => KubeManifest,
  convergedPods: ReadonlySet<string> = new Set(),
): KubeManifest[] {
  if (!held.ca) return [];
  const secret = (name: string, stringData: Record<string, string>, pod?: string): KubeManifest => {
    const m = meta(name);
    return {
      apiVersion: "v1",
      kind: "Secret",
      metadata: pod === undefined ? m : { ...m, labels: { ...(m.labels as object), [LABEL_HELD_POD]: pod } },
      type: "Opaque",
      stringData,
    };
  };
  const leaves: Record<string, string> = {};
  for (const [stem, pem] of Object.entries(held.leaves)) {
    leaves[`${stem}.crt`] = pem.cert;
    leaves[`${stem}.key`] = pem.key;
  }
  return [
    secret(HELD_CA_SECRET, { "ca.crt": held.ca.cert, "ca.key": held.ca.key }),
    ...held.pods.flatMap((p) =>
      Object.keys(p.values).length && !convergedPods.has(p.pod)
        ? [secret(heldSecretsSecret(p.pod), p.values, p.pod)]
        : [],
    ),
    secret(HELD_TLS_SECRET, leaves),
  ];
}

/**
 * The trust ConfigMap (ADR-0020): the user's `caBundle` as `ca.crt`, which the Instance Effector and
 * each Harness pod read. Its own manifest, apart from the List, and `jr2 up` applies it server-side.
 * Undefined when there is no `caBundle`: then `jr2 up` deletes it.
 */
export function trustObject(opts: { name: string; namespace: string; caBundle?: string }): string | undefined {
  if (opts.caBundle === undefined) return undefined;
  return JSON.stringify({
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: {
      name: CA_CONFIGMAP,
      namespace: opts.namespace,
      labels: { [LABEL_INSTANCE]: opts.name, "app.kubernetes.io/managed-by": "jr2" },
    },
    data: { "ca.crt": opts.caBundle },
  });
}

/** What the Instance can REACH (ADR-0018), as the `jr2-harness` ConfigMap carries it to every
 * Harness container: the custom provider without its key, the catalog gateways, and the MCP servers
 * (ADR-0079) — a remote one's url and the NAME of its secret, never a value. The check pod carries
 * the same text in its own ConfigMap (ADR-0019). */
export function harnessConfigJson(harness: HarnessConfig | undefined, mcp?: JR2Config["mcp"]): string {
  return JSON.stringify(
    {
      // apiKey is deliberately dropped: it is a held secret (ADR-0059) — the Custodian holds
      // it, the Harness's env holds its Stand-in, and a ConfigMap is no place for either.
      provider: harness?.provider
        ? {
            id: harness.provider.id,
            api: harness.provider.api,
            baseUrl: harness.provider.baseUrl,
            // Token limits are model properties, not credentials — they ride the ConfigMap
            // so the Harness can register the provider with them.
            contextWindow: harness.provider.contextWindow,
            maxTokens: harness.provider.maxTokens,
            models: harness.provider.models,
          }
        : undefined,
      // Where pi's catalog providers send their calls (ADR-0059): endpoints, not keys.
      catalog: harness?.catalog,
      // The MCP servers (ADR-0079), by the config's name: the Harness joins each Agent's `mcp` list
      // to them. In-cluster the config has no `.env`, so the url rides from here, as baseUrl does.
      mcp: mcp === undefined ? undefined : mcpSpecOf(mcp),
    },
    null,
    2,
  );
}

/** The `mcp` block as the Harness reads it (`McpServerSpec` in `@jr2/harness`): the timeout in
 * milliseconds, and a stdio server's `args` always a list. */
function mcpSpecOf(mcp: NonNullable<JR2Config["mcp"]>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(mcp).map(([name, server]) => {
      const timeoutMs = mcpTimeoutMs(server.timeout);
      return [
        name,
        isStdioServer(server)
          ? { command: server.command, args: [...(server.args ?? [])], timeoutMs }
          : { url: server.url, ...(server.secret !== undefined ? { secret: server.secret } : {}), timeoutMs },
      ];
    }),
  );
}

/** The argv word of `provider-preflight.ts` before the MCP servers to list (`PREFLIGHT_MCP_ARG` in
 * `@jr2/harness`'s `preflight-line.ts`, which a test holds this to). */
export const PREFLIGHT_MCP_ARG = "--mcp";

/** The Orchestrator's pod template digest of the Instance Secret: it rolls the pod when a value
 * the process reads through `envFrom` changes (ADR-0069). */
export const ANNOTATION_SECRET_DIGEST = "jr2.dev/secret-digest";

/** A keyed digest of the Instance Secret's data, in key order. Keyed with the signing key it
 * holds, so the annotation reveals nothing about a token. */
export function instanceSecretDigest(secretData: Record<string, string>): string {
  const mac = createHmac("sha256", Buffer.from(secretData.JR2_SIGNING_KEY ?? "", "base64"));
  mac.update("jr2-instance-secret\n");
  for (const key of Object.keys(secretData).sort()) {
    const value = Buffer.from(secretData[key]!, "utf8");
    mac.update(`${key}\n${value.length}:`).update(value);
  }
  return mac.digest("base64url");
}

/** The Instance Effector's pod template digest (ADR-0068): an HMAC over every secret input, so an
 * edit to one rolls it, as `jr2.dev/held-digest` rolls the Instance Harness (ADR-0059). */
export const ANNOTATION_EFFECTOR_DIGEST = "jr2.dev/effector-digest";

/** The Instance Effector pod's `fsGroup`: its Secret files are readable by that group, and the pod
 * has one container. The group a Sandbox's and the Instance Harness's pods use (ADR-0005). */
const INSTANCE_EFFECTOR_FS_GROUP = 2000;

/** Where the Effector reads what it holds (ADR-0068): its secrets, one file each; its key and
 * its config. Its scratch is `$HOME`. */
const EFFECTOR_SECRETS_DIR = "/run/jr2/secrets";
const EFFECTOR_OWN_DIR = "/run/jr2/effector";
const EFFECTOR_SCRATCH = "/run/jr2/scratch";

/** How much more than the longest Effect timeout a stopping replica is given: room for the
 * Orchestrator's next poll to read the outcome it finished. */
export const EFFECTOR_READ_MARGIN_SECONDS = 30;

/** The Secret's key of one literal Effect secret: prefixed, so no secret's name is `key` or
 * `effector.json`. */
const effectorSecretKey = (name: string): string => `secret.${name}`;

/** The Instance Effector's grace period: the longest timeout among the Effects placed there, plus
 * the read margin. */
export const effectorGraceSeconds = (plan: EffectorPlan): number =>
  Math.ceil(plan.longestTimeoutMs / 1000) + EFFECTOR_READ_MARGIN_SECONDS;

/**
 * The Instance Effector (ADR-0068): the objects `jr2 up` converges when a registered Machine
 * places an Effect there — an `http` Effect — or a Hook needs it (a `mac` verifier, or a kind that
 * declares `posts`), and deletes otherwise.
 *
 * - A Deployment, not a StatefulSet: a rollout must run the new pod beside the old one (surge), so
 *   the old one finishes an Effect in flight while the new one takes new Effects. The Kit's
 *   `jr2-harness` image with `/opt/jr2/bin/effector` as its command; hardened, non-root, a read-only
 *   root filesystem, an emptyDir scratch as `$HOME`. Its grace period is the longest timeout among
 *   the Effects placed there, plus a margin for the outcome to be read.
 * - A headless Service that publishes addresses that are not ready: "ask every replica" is its
 *   name's addresses, a stopping replica included.
 * - A NetworkPolicy: ingress from this Instance's Orchestrator only.
 *   No egress rule: the pod holds real values and calls the hosts its Effects name.
 * - The Secret `jr2-instance-effector`: the literal Effect secrets placed here, the placement's key,
 *   and `effector.json` (the targets). A secret from the user's own Secret is projected from there
 *   by reference, never copied.
 */
export function instanceEffectorObjects(opts: {
  name: string;
  namespace: string;
  /** The resolved `jr2-harness` ref — it carries the binary (ADR-0037). */
  harnessImage: string;
  plan: EffectorPlan;
  /** `effectorKey(signingKey, "instance")`. */
  key: string;
  /** The HMAC over every secret input (`effectorDigest`). */
  digest: string;
  /** The instance ships a private-CA bundle (ADR-0020): it is mounted and trusted. */
  caBundle?: boolean;
  priorityClasses?: PriorityClasses;
}): string {
  const labels = { [LABEL_INSTANCE]: opts.name, "app.kubernetes.io/managed-by": "jr2" };
  const meta = (): KubeManifest => ({ name: INSTANCE_EFFECTOR, namespace: opts.namespace, labels });
  const grace = effectorGraceSeconds(opts.plan);

  const literal = opts.plan.secrets.filter((s) => s.source.kind === "literal");
  const sources: KubeManifest[] = [
    ...(literal.length
      ? [
          {
            secret: {
              name: INSTANCE_EFFECTOR,
              items: literal.map((s) => ({ key: effectorSecretKey(s.name), path: s.name })),
            },
          },
        ]
      : []),
    ...opts.plan.secrets.flatMap((s) =>
      s.source.kind === "secret"
        ? [{ secret: { name: s.source.secret, items: [{ key: s.source.key, path: s.name }] } }]
        : [],
    ),
  ];
  // The servers its `mcp` Effects call (ADR-0079): each one's url, its secret's name, its timeout.
  const config = {
    version: 1,
    placement: opts.plan.placement,
    targets: opts.plan.targets,
    ...(Object.keys(opts.plan.mcp).length ? { mcp: opts.plan.mcp } : {}),
  };

  const container = {
    name: "effector",
    image: opts.harnessImage,
    imagePullPolicy: "IfNotPresent",
    command: ["/opt/jr2/bin/effector"],
    ports: [{ containerPort: EFFECTOR_PORT }],
    env: [
      { name: "POD_NAME", valueFrom: { fieldRef: { fieldPath: "metadata.name" } } },
      { name: "POD_IP", valueFrom: { fieldRef: { fieldPath: "status.podIP" } } },
      { name: "JR2_EFFECTOR_PORT", value: String(EFFECTOR_PORT) },
      { name: "JR2_EFFECTOR_KEY", value: `${EFFECTOR_OWN_DIR}/key` },
      { name: "JR2_EFFECTOR_CONFIG", value: `${EFFECTOR_OWN_DIR}/effector.json` },
      { name: "JR2_EFFECTOR_SECRETS", value: EFFECTOR_SECRETS_DIR },
      // The drain ends a few seconds before the kubelet's kill, so the replica exits on its own.
      { name: "JR2_EFFECTOR_DRAIN_SECONDS", value: String(Math.max(grace - 5, 1)) },
      { name: "HOME", value: EFFECTOR_SCRATCH },
      ...(opts.caBundle ? [{ name: "JR2_CA_FILE", value: `${CA_MOUNT}/ca.crt` }] : []),
    ],
    volumeMounts: [
      { name: "secrets", mountPath: EFFECTOR_SECRETS_DIR, readOnly: true },
      { name: "effector", mountPath: EFFECTOR_OWN_DIR, readOnly: true },
      { name: "scratch", mountPath: EFFECTOR_SCRATCH },
      ...(opts.caBundle ? [{ name: "ca", mountPath: CA_MOUNT, readOnly: true }] : []),
    ],
    readinessProbe: { httpGet: { path: "/healthz", port: EFFECTOR_PORT }, periodSeconds: 2, failureThreshold: 3 },
    resources: sized(KIT_POD_SIZES.instanceEffector),
    securityContext: {
      runAsNonRoot: true,
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"] },
      seccompProfile: { type: "RuntimeDefault" },
    },
  };

  const items: KubeManifest[] = [
    {
      apiVersion: "v1",
      kind: "Secret",
      metadata: meta(),
      type: "Opaque",
      stringData: {
        key: opts.key,
        "effector.json": JSON.stringify(config, null, 2),
        ...Object.fromEntries(literal.map((s) => [effectorSecretKey(s.name), opts.plan.values[s.name] ?? ""])),
      },
    },
    {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { ...meta(), labels: { ...labels, [LABEL_VERSION]: KIT_VERSION } },
      spec: {
        replicas: 1,
        selector: { matchLabels: { app: INSTANCE_EFFECTOR } },
        // Surge, never a gap: the new replica starts before the old one stops.
        strategy: { type: "RollingUpdate", rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } },
        template: {
          metadata: {
            labels: { ...labels, app: INSTANCE_EFFECTOR },
            annotations: { [ANNOTATION_EFFECTOR_DIGEST]: opts.digest },
          },
          spec: {
            terminationGracePeriodSeconds: grace,
            priorityClassName: priorityClassNames(opts.priorityClasses).control,
            automountServiceAccountToken: false,
            enableServiceLinks: false,
            securityContext: {
              runAsNonRoot: true,
              seccompProfile: { type: "RuntimeDefault" },
              fsGroup: INSTANCE_EFFECTOR_FS_GROUP,
            },
            containers: [container],
            volumes: [
              { name: "secrets", projected: { defaultMode: 0o400, sources } },
              {
                name: "effector",
                secret: {
                  secretName: INSTANCE_EFFECTOR,
                  defaultMode: 0o400,
                  items: [
                    { key: "key", path: "key" },
                    { key: "effector.json", path: "effector.json" },
                  ],
                },
              },
              { name: "scratch", emptyDir: {} },
              ...(opts.caBundle ? [{ name: "ca", configMap: { name: CA_CONFIGMAP } }] : []),
            ],
          },
        },
      },
    },
    {
      apiVersion: "v1",
      kind: "Service",
      metadata: meta(),
      spec: {
        clusterIP: "None",
        // A stopping replica still answers for the Effects it finishes: its address stays listed.
        publishNotReadyAddresses: true,
        selector: { app: INSTANCE_EFFECTOR },
        ports: [{ port: EFFECTOR_PORT, targetPort: EFFECTOR_PORT }],
      },
    },
    {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: meta(),
      spec: {
        podSelector: { matchLabels: { app: INSTANCE_EFFECTOR } },
        policyTypes: ["Ingress"],
        ingress: [
          { from: [{ podSelector: { matchLabels: { app: ORCHESTRATOR_SERVICE, [LABEL_INSTANCE]: opts.name } } }] },
        ],
      },
    },
  ];
  return JSON.stringify({ apiVersion: "v1", kind: "List", items });
}

/** A keyed digest of one key's value in the user's Secret, as the API returns it (base64): what a
 * template digest holds for a `valueFrom`, so an edit of the value rolls the pod and the annotation
 * reveals nothing about it. `jr2 up` keeps the digest, never the value. */
export function storedValueDigest(signingKey: Buffer, secret: string, key: string, base64: string): string {
  return createHmac("sha256", signingKey)
    .update(`jr2-secret-value\n${secret}\n${key}\n`)
    .update(Buffer.from(base64, "base64"))
    .digest("base64url");
}

/** The digest of each `valueFrom` value, by the user's Secret and key; undefined when not read. */
export type ValueDigest = (secret: string, key: string) => string | undefined;

/** The Instance Effector's template digest: an HMAC over every secret input — a literal's value, a
 * `valueFrom`'s reference and the digest of its value — keyed with the signing key so the
 * annotation reveals nothing about a value. */
export function effectorDigest(signingKey: Buffer, plan: EffectorPlan, key: string, valueDigest: ValueDigest): string {
  const mac = createHmac("sha256", signingKey);
  mac.update(
    JSON.stringify({
      secrets: plan.secrets,
      targets: plan.targets,
      longest: plan.longestTimeoutMs,
      ...(Object.keys(plan.mcp).length ? { mcp: plan.mcp } : {}),
    }),
  );
  for (const name of Object.keys(plan.values).sort()) mac.update(`${name}=${plan.values[name]}`);
  for (const s of plan.secrets) {
    if (s.source.kind === "secret") mac.update(`${s.name}<-${valueDigest(s.source.secret, s.source.key) ?? ""}`);
  }
  mac.update(key);
  return mac.digest("base64url").slice(0, 32);
}
