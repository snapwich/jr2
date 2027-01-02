// What `jr2 up` deploys (ADR-0019): pure manifest builders + the small decision helpers, kept free
// of subprocesses so the converge logic is unit-testable. Object names inside the instance's
// namespace are constants (namespace is the identity); every object carries the instance label so
// ownership is derivable from the cluster — there is no local target state.

import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import {
  CALLER_DIGESTS_KEY,
  CALLER_DIGESTS_MOUNT,
  CALLER_DIGESTS_SECRET,
  callerTokenDigest,
  callerTokenSecret,
  CA_CONFIGMAP,
  HOOK_DIGESTS_KEY,
  HOOK_DIGESTS_MOUNT,
  HOOK_DIGESTS_SECRET,
  FUNCTION_PORT,
  GIT_SSH_SECRET,
  heldSecretsSecret,
  containerEnvLiterals,
  HARNESS_ENV_SECRET,
  SANDBOX_ENV_SECRET,
  IMAGES_CONFIGMAP,
  IMAGES_KEY,
  IMAGES_MOUNT,
  HARNESS_LISTENER_PORT,
  INSTANCE_SECRET,
  KIT_VERSION,
  METRICS_PORT,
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
  LABEL_GIT_PUSH,
  LABEL_GIT_CLONE,
  type GitClone,
  type GitPush,
  type HarnessConfig,
  type JR2Config,
  isStdioServer,
  mcpTimeoutMs,
  type HeldBinding,
  type PriorityClasses,
  type SandboxConfig,
} from "@jr2/orchestrator/internal";

export { GIT_SSH_SECRET, HARNESS_ENV_SECRET, KIT_VERSION, SANDBOX_ENV_SECRET, REPO_CACHE, STATE_PVC };

export const LABEL_INSTANCE = "jr2.dev/instance";
export const LABEL_VERSION = "jr2.dev/version";

/** The converged name→ref image map, stamped on the Orchestrator Deployment's OWN metadata so the
 * next `jr2 up` can diff it and spend no docker on what has not moved (ADR-0038). An ANNOTATION, not
 * a label: a serialized map blows past the 63-character label-value limit immediately. */
export const ANNOTATION_IMAGES = "jr2.dev/images";

export const ORCHESTRATOR_SA = "jr2-orchestrator";
/** The Orchestrator's uid and group: 65532, as each Kit container of jr2's (ADR-0005). The image's `USER` is the same. */
export const ORCHESTRATOR_UID = 65532;

/**
 * The rules of the Orchestrator's Role in its namespace, whole (ADR-0001): the Orchestrator only asks. It creates a
 * Workspace object for each Sandbox, a Command object for each command in a Command pod and a Function object for each
 * script pod and query pod, reads them and their status through a list and a watch, patches a Workspace object's hold and
 * shutdown time and a Function object's take, and deletes each one. The CRD of a Function object accepts its take one
 * time and no other change. The Role has no right on a `/status` subresource, on pods, Secrets, ConfigMaps, Services,
 * NetworkPolicies or the Sandbox CR: the operator composes all of those, and a Role with them would let a defect of the
 * Orchestrator compose a pod.
 */
export const ORCHESTRATOR_ROLE_RULES = [
  {
    apiGroups: ["jr2.dev"],
    resources: ["workspaces", "commands", "functions"],
    verbs: ["create", "get", "list", "watch", "patch", "delete"],
  },
] as const;

/** The label whose value says what a pod of an Instance is (ADR-0001, ADR-0084): `custodian`, `sandbox`, `command`,
 * `script`, `query` or `repo-cache`. The operator writes it on each pod that it composes. */
export const LABEL_ROLE = "jr2.dev/role";
/** The label whose value is the random id of a pair (ADR-0001): the operator writes it on each object of a
 * Workspace's pair, its Sandbox CR and its Custodian pod among them. */
export const LABEL_PAIR = "jr2.dev/pair";
/** The label of each object of a Trial that has the labels of a live one: a pod or a policy in the form of a pair, and a
 * namespace that a command made for a Trial. Neither the operator nor a command of the CLI takes one for a live object. */
export const LABEL_TRIAL = "jr2.dev/trial";
/** The selector of each namespace of an Instance, whichever it is. A Trial's namespace can have the Instance's label too, so
 * that jr2's admission policies judge its pods, and it is no Instance (ADR-0089). */
export const INSTANCE_NAMESPACE_SELECTOR = `${LABEL_INSTANCE},!${LABEL_TRIAL}`;
/** The selector of each Custodian pod of a pair: the Instance Custodian has the role and no pair. */
export const CUSTODIAN_POD_SELECTOR = `${LABEL_ROLE}=custodian,${LABEL_PAIR},!${LABEL_TRIAL}`;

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
/** The NetworkPolicy that closes the pods of a function, each script pod and each query pod (ADR-0084, ADR-0090). */
export const POLICY_CLOSE_FUNCTION_PODS = "jr2-close-function-pods";

/** The spec of {@link POLICY_DENY_WORKSPACE_CODE}. The Fence's Trial in `jr2-system` has a policy of the same form
 * (fence-trial.ts). */
export const DENY_WORKSPACE_CODE = {
  podSelector: { matchExpressions: [{ key: LABEL_ROLE, operator: "In", values: ["sandbox", "command"] }] },
  policyTypes: ["Ingress", "Egress"],
  ingress: [],
  egress: [],
};

/** The spec of {@link POLICY_DENY_CUSTODIAN}, which the Fence's Trial has too. */
export const DENY_CUSTODIAN = {
  podSelector: { matchLabels: { [LABEL_ROLE]: "custodian" } },
  policyTypes: ["Ingress"],
  ingress: [],
};

/** The roles of the pods that run a function (ADR-0090): a script pod and a query pod. */
export const FUNCTION_ROLES = ["script", "query"] as const;
export type FunctionRole = (typeof FUNCTION_ROLES)[number];

/** The spec of {@link POLICY_CLOSE_FUNCTION_PODS}: no egress, and ingress from this Instance's Orchestrator alone, on the
 * one port of the wire. The operator writes no policy for these pods, so this one is whole. The labels and this form are
 * in `packages/operator/testdata/function-pods.json`. The Trial of a query pod in `jr2-system` has a policy of the same
 * form (query-trial.ts). */
export const CLOSE_FUNCTION_PODS = {
  podSelector: { matchExpressions: [{ key: LABEL_ROLE, operator: "In", values: [...FUNCTION_ROLES] }] },
  policyTypes: ["Ingress", "Egress"],
  ingress: [
    {
      from: [{ podSelector: { matchLabels: { app: ORCHESTRATOR_SERVICE } } }],
      ports: [{ protocol: "TCP", port: FUNCTION_PORT }],
    },
  ],
  egress: [],
};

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
 * - each pod with the role `script` or `query`, the pod of a function, gets no egress, and admits this Instance's
 *   Orchestrator alone, on the port of its wire (ADR-0058). The operator writes no policy for them;
 * - the Orchestrator admits the Custodians of its namespace to its listener for Harnesses, and no other pod. Its API
 *   port stays open, as it is with no policy: the CLI's port-forward, an ingress (`--url`) and a foreign dispatch
 *   (ADR-0071) reach it there. Its metrics port is open too, because the scraper is in another namespace (ADR-0087).
 *   Its egress stays open: it dials the API server, each Custodian, each pod of a function and the trace
 *   endpoint of the config.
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
      spec: DENY_WORKSPACE_CODE,
    },
    {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: meta(POLICY_DENY_CUSTODIAN),
      spec: DENY_CUSTODIAN,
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
      metadata: meta(POLICY_CLOSE_FUNCTION_PODS),
      spec: CLOSE_FUNCTION_PODS,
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
          { ports: [tcp(ORCHESTRATOR_PORT), tcp(METRICS_PORT)] },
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

/** The operator's install location — per-cluster, shared by every instance (ADR-0019). */
export const OPERATOR_NAMESPACE = "jr2-system";
export const OPERATOR_DEPLOYMENT = "jr2-controller-manager";
/** The operator Deployment's pod selector, as rendered into `manifests/operator.yaml`. */
export const OPERATOR_SELECTOR = "control-plane=controller-manager";

/** The rendered operator install manifest shipped inside this package (`just operator-manifest`
 * regenerates it from packages/operator/config). The manager image ref is substituted at apply time, and so
 * is its PriorityClass (ADR-0060): the manifest names `jr2-control`, and an Instance that names its
 * own control class gets no pod that names one `jr2 up` did not create. */
export async function operatorManifest(image: string, controlClass = PRIORITY_CLASS_CONTROL): Promise<string> {
  const raw = await readFile(fileURLToPath(new URL("../../manifests/operator.yaml", import.meta.url)), "utf8");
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

/** What the refusals of `jr2 up` with `operator.manage: false` say of the PriorityClass that the packaged operator
 * manifest names: its Deployment makes no pod while the class does not exist (ADR-0060). jr2 up makes the class unless
 * the Instance's `priorityClasses.control` names its own. */
export function operatorPriorityLine(classes: PriorityClasses | undefined): string {
  const own = classes?.control;
  return (
    `The Deployment of the packaged operator manifest (manifests/operator.yaml of @jr2/cli) runs under the ` +
    `PriorityClass ${PRIORITY_CLASS_CONTROL}, and makes no pod while it does not exist (ADR-0060): ` +
    (own === undefined
      ? "jr2 up makes it."
      : `jr2 up does not make it while priorityClasses.control names "${own}", so make it, or set the ` +
        `Deployment's priorityClassName to "${own}".`)
  );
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

/** The report of the Requirements (ADR-0089) as a converge printed it, with its time (RFC 3339). */
export type RequirementsReport = { at: string; lines: string[] };

/** The annotation on the Orchestrator Deployment's own metadata that holds the {@link RequirementsReport} of the last
 * converge that applied it, as JSON. `jr2 status` shows it. */
export const ANNOTATION_REQUIREMENTS = "jr2.dev/requirements";
/** The most characters of lines in the annotation: an object's annotations have 256 KiB in all, and the images are in
 * another one. A cluster of many nodes that fail can have more, and the last line then says how many are missing. */
const REQUIREMENTS_MAX = 64 * 1024;

function requirementsJson(report: RequirementsReport): string {
  const lines: string[] = [];
  let size = 0;
  for (const line of report.lines) {
    size += JSON.stringify(line).length + 1;
    if (size > REQUIREMENTS_MAX) {
      lines.push(`  and ${report.lines.length - lines.length} more lines, which \`jr2 up\` printed`);
      break;
    }
    lines.push(line);
  }
  return JSON.stringify({ at: report.at, lines });
}

/** The report that the Orchestrator Deployment `orch` holds, or `undefined` when it holds none or a value of another
 * form. */
export function deployedRequirements(orch?: Record<string, unknown>): RequirementsReport | undefined {
  const raw = (orch as { metadata?: { annotations?: Record<string, string> } } | undefined)?.metadata?.annotations?.[
    ANNOTATION_REQUIREMENTS
  ];
  if (raw === undefined) return undefined;
  let found: unknown;
  try {
    found = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const r = found as { at?: unknown; lines?: unknown } | null;
  if (typeof r?.at !== "string" || !Number.isFinite(Date.parse(r.at)) || !Array.isArray(r.lines)) return undefined;
  if (!r.lines.every((l) => typeof l === "string")) return undefined;
  return { at: r.at, lines: r.lines as string[] };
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
 * The operator's own size rides its manifest (packages/operator/config).
 */
export const KIT_POD_SIZES = {
  orchestrator: { requests: { cpu: "500m", memory: "1Gi" }, limits: { memory: "1Gi" } },
  /** The Instance Effector (ADR-0068): one http call at a time per Effect, its text body bounded. */
  /** The provider preflight's check container (ADR-0019): one Node.js process, pi-ai, one call at a time. */
  checkContainer: { requests: { cpu: "100m", memory: "512Mi" }, limits: { memory: "512Mi" } },
  /** The short pod of a Trial that stands for a Sandbox: one small program. A RuntimeClass adds its own overhead. */
  guestTrial: { requests: { cpu: "10m", memory: "64Mi" }, limits: { memory: "64Mi" } },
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
 * `jr2-control` preempts lower priorities: the Orchestrator, the operator, the Repo cache and the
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
            "jr2 control: the Orchestrator, the operator and the Repo cache (ADR-0060)",
          ),
        ]
      : []),
    ...(classes?.sandbox === undefined
      ? [
          pc(
            PRIORITY_CLASS_SANDBOX,
            1000,
            "Never",
            "jr2 Sandboxes, their Custodians, Command pods, script pods and query pods: never preempted by ordinary pods, never preempting (ADR-0060)",
          ),
        ]
      : []),
  ];
}

/**
 * One Custodian's held objects (ADR-0059): what `jr2 up` placed in it, ready to become objects.
 * A Workspace's, or the Instance Custodian's.
 */
export type HeldPodObjects = {
  /** The pod key (`INSTANCE_HARNESS_HELD_POD`, `workspaceHeldPod`). */
  pod: string;
  /** The bindings of the names it holds: names, hosts and headers, never a value. */
  secrets: HeldBinding[];
  /** Its literal values, by name — for its `jr2-held-secrets-<pod>` Secret; never in a ConfigMap. */
  values: Record<string, string>;
};

/**
 * What `jr2 up` resolved about held secrets (ADR-0059), ready to become objects. A value is in one
 * place only: a pod's `values` (the literals, for its own `jr2-held-secrets-<pod>` Secret), which
 * the `proxy` container of its Custodian mounts and no `harness` container mounts.
 */
export type HeldObjects = {
  /** Every Custodian the walk found, each with what it holds. */
  pods: HeldPodObjects[];
};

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
  harness?: HarnessConfig;
  /** The config's `sandbox` block: the literals of `sandbox.env` go into `jr2-sandbox-env`. */
  sandbox?: SandboxConfig;
  /** Held secrets (ADR-0059): the Custodians' objects, applied while a secret is held. */
  held: HeldObjects;
  /** The Instance Custodian's Harness (instance-custodian.ts, ADR-0031, ADR-0058): its address, `host:8443`, and its
   * public key, raw 32 bytes in base64, which the Orchestrator pins. Absent: no Menu-only Agent, no Harness. */
  instanceHarness?: { address: string; key: string };
  /** The Instance Custodian's Effector (ADR-0031, ADR-0068): its address, `host:8444`, and its public key, which the
   * Orchestrator pins. Absent: no Instance Custodian. */
  instanceEffector?: { address: string; key: string };
  /** The pods whose `jr2-held-secrets-<pod>` Secret the converged facts write (converged.ts): it has one writer. */
  convergedPods?: ReadonlySet<string>;
  /** Every image ref THIS converge resolved (ADR-0037/0038/0049): `{ harness, proxy, operator?,
   * sandbox: { <key>: ref }, sandboxUser: { <key>: user } }`, where a key is a build context's
   * content digest or the reserved `default`. It lands twice, deliberately as one JSON so the
   * record `up` diffs and the map pods read can never disagree: as the `jr2-images` ConfigMap the
   * Orchestrator reads per provision, and as an annotation on the Deployment's own metadata.
   * `sandboxUser` rides along in the record: a later converge reads the `USER` of an image whose
   * build it skips from it, and the converged facts of the pod's uid-1000 fallback turn on it (up.ts,
   * ADR-0037). */
  imageRefs: Record<string, unknown>;
  /** `priorityClasses` from jr2.config.ts (ADR-0060): the classes to name instead of jr2's own. */
  priorityClasses?: PriorityClasses;
  /** The push folder of each `git.credentials` entry (ADR-0051): jr2's own Secret holds what each one is, and a
   * token that is a literal. */
  gitPushes?: readonly GitPush[];
  /** The clone token of each `git.credentials` entry (ADR-0068): a literal is in jr2's own Secret. The Orchestrator
   * never holds it. */
  gitClones?: readonly GitClone[];
  /** The report of the Requirements of this converge (ADR-0089). */
  requirements?: RequirementsReport;
}): string {
  const labels = { [LABEL_INSTANCE]: opts.name, "app.kubernetes.io/managed-by": "jr2" };
  const priority = priorityClassNames(opts.priorityClasses);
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
      // Command object for each command in a Command pod, reads their status, and deletes them. The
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
    // The clone token of an entry that is a literal (ADR-0068): only the Repo cache mounts it. A token of the user's
    // Secret has no copy here.
    ...(opts.gitClones ?? []).flatMap((c): KubeManifest[] =>
      c.value === undefined
        ? []
        : [
            {
              apiVersion: "v1",
              kind: "Secret",
              metadata: meta(c.secret, { [LABEL_GIT_CLONE]: "true" }),
              type: "Opaque",
              stringData: { [c.key]: c.value },
            },
          ],
    ),
    // What each entry pushes and signs with (ADR-0051): names, and a token that is a literal. The operator mounts it,
    // beside the keys of the user's Secrets that the entry names, in the Effector of each Workspace's Custodian whose
    // Repo's url the entry's match covers; nothing else mounts it (ADR-0068).
    ...(opts.gitPushes ?? []).map(
      (p): KubeManifest => ({
        apiVersion: "v1",
        kind: "Secret",
        metadata: meta(p.folder, { [LABEL_GIT_PUSH]: "true" }),
        type: "Opaque",
        stringData: p.data,
      }),
    ),
    ...heldSecretObjects(opts.held, meta, opts.convergedPods),
    // The Effector of each Workspace's Custodian has one Secret, `jr2-effector-<Workspace id>`, and the converged
    // facts write it (converged.ts): one writer, so no apply takes away a key that the operator mounts (ADR-0068).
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
    // The literal values of `harness.env` (ADR-0013, ADR-0059): a Secret of their own, never beside
    // the Instance token. The `harness` container of each Custodian reads each one by its name
    // (`containerEnvOf`). `jr2 up` deletes it when no literal is left.
    ...(Object.keys(containerEnvLiterals(opts.harness)).length
      ? [
          {
            apiVersion: "v1",
            kind: "Secret",
            metadata: meta(HARNESS_ENV_SECRET),
            type: "Opaque",
            stringData: containerEnvLiterals(opts.harness),
          },
        ]
      : []),
    // The literal values of `sandbox.env` (ADR-0013, ADR-0059): a Secret of their own, apart from the
    // Harness's tier. The `sandbox` container of each Sandbox reads each one by its name
    // (`containerEnvOf`). `jr2 up` deletes it when no literal is left.
    ...(Object.keys(containerEnvLiterals(opts.sandbox)).length
      ? [
          {
            apiVersion: "v1",
            kind: "Secret",
            metadata: meta(SANDBOX_ENV_SECRET),
            type: "Opaque",
            stringData: containerEnvLiterals(opts.sandbox),
          },
        ]
      : []),
    // The `token` Hooks' digests (ADR-0078): a Secret of their own, as the door reads them, and
    // never `jr2-caller-digests`, which `jr2 caller rotate` writes whole. Never a value.
    hookDigestsObject(opts.hookDigests ?? {}, meta),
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
          // The report of the Requirements (ADR-0089), on the Deployment's own metadata, so a change rolls no pod: the
          // Orchestrator does not read it, and `jr2 status` shows it.
          ...(opts.requirements ? { [ANNOTATION_REQUIREMENTS]: requirementsJson(opts.requirements) } : {}),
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
            // Pod Security `restricted` (ADR-0085, ADR-0005): the uid of jr2's other Kit containers, which is not root.
            // The process writes its state volume, which `fsGroup` gives to its group, and `/tmp` (tsx's cache).
            securityContext: {
              runAsNonRoot: true,
              runAsUser: ORCHESTRATOR_UID,
              runAsGroup: ORCHESTRATOR_UID,
              fsGroup: ORCHESTRATOR_UID,
              fsGroupChangePolicy: "OnRootMismatch",
              seccompProfile: { type: "RuntimeDefault" },
            },
            containers: [
              {
                name: "orchestrator",
                image: opts.image,
                imagePullPolicy: "IfNotPresent",
                securityContext: {
                  allowPrivilegeEscalation: false,
                  capabilities: { drop: ["ALL"] },
                  readOnlyRootFilesystem: true,
                },
                ports: [
                  { name: "api", containerPort: ORCHESTRATOR_PORT },
                  { name: "harnesses", containerPort: HARNESS_LISTENER_PORT },
                  { name: "metrics", containerPort: METRICS_PORT },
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
                  // The Instance Custodian's Effector: where it is, and the key that it proves (ADR-0058, ADR-0068).
                  ...(opts.instanceEffector
                    ? [
                        { name: "JR2_INSTANCE_EFFECTOR", value: opts.instanceEffector.address },
                        { name: "JR2_INSTANCE_EFFECTOR_KEY", value: opts.instanceEffector.key },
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
                  // The metrics listener (ADR-0087): with no env the process takes a free port, so a pod
                  // sets the port of the container, of the Service and of the NetworkPolicy here.
                  { name: "JR2_METRICS_PORT", value: String(METRICS_PORT) },
                ],
                // The Orchestrator writes no Repo resource and never clones (ADR-0051) — the Repo cache
                // does, reading the credential Secret that its config names, which `jr2 up` wrote
                // (ADR-0068) — so nothing of git's is mounted here and no
                // git token is in this container's env: state, the image map and the manifests.
                volumeMounts: [
                  { name: "state", mountPath: "/instance/.jr2" },
                  { name: "tmp", mountPath: "/tmp" },
                  // The image map, read per provision (ADR-0038). A mount, so `jr2 up` rewriting
                  // it costs one kubelet propagation window instead of a rollout.
                  { name: "images", mountPath: IMAGES_MOUNT, readOnly: true },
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
              { name: "tmp", emptyDir: { sizeLimit: "256Mi" } },
              { name: "images", configMap: { name: IMAGES_CONFIGMAP } },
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
      // The label `app` is the Service's own among the Services of the namespace: the Orchestrator's
      // ServiceMonitor selects it (ADR-0087).
      metadata: meta(ORCHESTRATOR_SERVICE, { app: ORCHESTRATOR_SERVICE }),
      spec: {
        selector: { app: ORCHESTRATOR_SERVICE },
        // The API port, the listener for Harnesses (ADR-0058) and the metrics (ADR-0087): a port of the
        // Service, its target port and the container's port are one number (ADR-0084).
        ports: [
          { name: "api", port: ORCHESTRATOR_PORT, targetPort: ORCHESTRATOR_PORT },
          { name: "harnesses", port: HARNESS_LISTENER_PORT, targetPort: HARNESS_LISTENER_PORT },
          { name: "metrics", port: METRICS_PORT, targetPort: METRICS_PORT },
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
 * The Secret of each pod's literal held values (ADR-0059), the Custodian's alone, for each pod whose Secret the
 * converged facts do not write. `stringData` as written: no trailing newline is added to a value.
 */
function heldSecretObjects(
  held: HeldObjects,
  meta: (name: string) => KubeManifest,
  convergedPods: ReadonlySet<string> = new Set(),
): KubeManifest[] {
  return held.pods.flatMap((p) => {
    if (!Object.keys(p.values).length || convergedPods.has(p.pod)) return [];
    const m = meta(heldSecretsSecret(p.pod));
    return [
      {
        apiVersion: "v1",
        kind: "Secret",
        metadata: { ...m, labels: { ...(m.labels as object), [LABEL_HELD_POD]: p.pod } },
        type: "Opaque",
        stringData: p.values,
      },
    ];
  });
}

/**
 * The trust ConfigMap (ADR-0020): the user's `caBundle` as `ca.crt`, and `roots.crt`, the roots (the Mozilla roots of
 * the Node that runs `jr2 up`) and the `caBundle`, which `proxy` and the Effector verify their upstreams against and a
 * Sandbox's init container writes into its `bundle.crt`. Its own manifest, apart from the List, and `jr2 up` applies it
 * server-side, so its size has no limit of an annotation. Undefined when there is no `caBundle`: then `jr2 up` deletes
 * it.
 */
export function trustObject(opts: {
  name: string;
  namespace: string;
  caBundle?: string;
  roots?: readonly string[];
}): string | undefined {
  if (opts.caBundle === undefined) return undefined;
  const pem = (s: string): string => (s.endsWith("\n") ? s : `${s}\n`);
  const roots = [...(opts.roots ?? tls.rootCertificates), opts.caBundle].map(pem).join("");
  return JSON.stringify({
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: {
      name: CA_CONFIGMAP,
      namespace: opts.namespace,
      labels: { [LABEL_INSTANCE]: opts.name, "app.kubernetes.io/managed-by": "jr2" },
    },
    data: { "ca.crt": opts.caBundle, "roots.crt": roots },
  });
}

/** What the Instance can REACH (ADR-0018), as the `harness` container of each Custodian reads it: the custom provider,
 * the catalog gateways, and the MCP servers (ADR-0079). The provider and a remote server each have a url and the NAME
 * of their secret, never a value. The converged facts carry it to a Workspace's Custodian, the Instance Custodian's `harness`
 * container gets it as the value of `JR2_HARNESS_JSON`, and the check pod reads it from its own ConfigMap (ADR-0019). */
export function harnessConfigJson(harness: HarnessConfig | undefined, mcp?: JR2Config["mcp"]): string {
  return JSON.stringify(
    {
      provider: harness?.provider
        ? {
            id: harness.provider.id,
            api: harness.provider.api,
            baseUrl: harness.provider.baseUrl,
            // The name of a Held secret (ADR-0059): the Harness sends its Stand-in.
            secret: harness.provider.secret,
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

/** The argv word of `provider-preflight.ts` before the thinking levels to check (`PREFLIGHT_LEVEL_ARG` in
 * `@jr2/harness`'s `preflight-line.ts`, which a test holds this to). */
export const PREFLIGHT_LEVEL_ARG = "--level";

/** The argv word of `provider-preflight.ts` before the guest harnesses to resolve (`PREFLIGHT_GUEST_ARG` in
 * `@jr2/harness`'s `preflight-line.ts`, which a test holds this to; ADR-0086). */
export const PREFLIGHT_GUEST_ARG = "--guest";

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

/** How much more than the longest Effect timeout a stopping replica is given: room for the
 * Orchestrator's next poll to read the outcome it finished. */
export const EFFECTOR_READ_MARGIN_SECONDS = 30;

/** The Instance Custodian's grace period when Effects are placed in its Effector: the longest timeout among them,
 * plus the read margin (ADR-0068). */
export const effectorGraceSeconds = (plan: EffectorPlan): number =>
  Math.ceil(plan.longestTimeoutMs / 1000) + EFFECTOR_READ_MARGIN_SECONDS;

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

/** The Instance Custodian's template digest of its Effector: an HMAC over every secret input — a literal's value, a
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
