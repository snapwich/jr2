// The Instance Custodian (ADR-0031, ADR-0058, ADR-0059): the Custodian with no Sandbox. A StatefulSet
// of one pod, `jr2-instance-custodian`, with the containers `harness`, `proxy` and `effector`, as a
// Workspace's Custodian has them. The Harness of a Menu-only Agent's Turn runs here.
//
// The differences from a Workspace's Custodian, which the operator composes (packages/operator/internal/workspace):
//
//   - `jr2 up` makes it, and gives the Harness and the Effector their keys (ADR-0058): each key is in a
//     Secret of its own container, kept across converges, and mounted as one file (`subPath`) in the
//     key folder. A Secret volume holds each key as a link, which the Harness refuses to open
//     (`O_NOFOLLOW`); a file of a `subPath` is no link.
//   - Its placement is `instance`, and the Orchestrator's key for it is `placementKey(signingKey,
//     "instance")`, which the Orchestrator derives again (ADR-0058).
//   - `proxy` has the role `instance`: no resolver, no port of a Sandbox, no CA and no Egress list. It
//     holds the Held secrets of the `"none"` Agents' model providers and MCP servers, and serves the
//     Harness's targets on its loopback (ADR-0059).
//   - The conversations are on a volume of the pod, so a restart of the pod keeps them.
//
// Its pod has the label `jr2.dev/role: custodian`, so the namespace's policies (deploy.ts
// `namespacePolicies`) admit this Instance's Orchestrator alone, on 8443 and 8444, and nothing else.

import { createPublicKey, generateKeyPairSync } from "node:crypto";
import type { EffectorPlan, ContainerEnvEntry } from "@jr2/orchestrator/internal";
import { INSTANCE_CUSTODIAN_HARNESS_SECRET } from "@jr2/orchestrator/internal";
import type { HeldFact, ProxyTarget } from "./converged.ts";
import type { KubeAdmin } from "../kube.ts";

export const INSTANCE_CUSTODIAN = "jr2-instance-custodian";
/** The Secret of the Harness's key (the Orchestrator's name, which its rules know as the kit's), and the
 * Secret of the Effector's key and its literal Effect secrets. */
export { INSTANCE_CUSTODIAN_HARNESS_SECRET };
export const INSTANCE_CUSTODIAN_EFFECTOR_SECRET = "jr2-effector-instance";
/** The file names of the keys in the key folder (packages/harness custodian-wire.ts, effector custodian). */
export const HARNESS_KEY_FILE = "harness.key";
export const EFFECTOR_KEY_FILE = "effector.key";

const UID = 65532;
/** The annotations of a pod whose move loses work (ADR-0060), as the operator puts them on a pair's pods
 * (packages/operator/internal/workspace names.go `NoDisrupt`). */
const NO_DISRUPT = {
  "cluster-autoscaler.kubernetes.io/safe-to-evict": "false",
  "karpenter.sh/do-not-disrupt": "true",
} as const;
/** The sizeLimit of each emptyDir on disk of the Instance Custodian (ADR-0060): temporary files of
 * its programs. The Instance Effector pushes nothing, so its scratch holds no repository. */
const TMP_LIMIT = "1Gi";
/** The folders of `proxy`, as `instanceProxyFile` names them: the check pod of the provider preflight mounts the same
 * (ADR-0019). */
export const KEY_DIR = "/var/run/jr2/keys";
export const TRUST_DIR = "/etc/jr2/ca";
export const PROXY_CONFIG_DIR = "/etc/jr2/proxy";
export const SECRETS_DIR = "/var/run/jr2/secrets";
const CONVERSATIONS_DIR = "/var/lib/jr2/conversations";
const EFFECTOR_CONFIG_DIR = "/run/jr2/effector";
const EFFECT_SECRETS_DIR = "/run/jr2/secrets";
const EFFECTOR_SCRATCH = "/var/lib/jr2/scratch";
export const PROXY_LOOPBACK = "127.0.0.1:9080";

/** One Ed25519 key, as the Harness and the Effector keep it: PKCS#8 PEM. */
export const newCustodianKey = (): string =>
  generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();

/** The base64 of the raw 32 bytes of a PKCS#8 PEM key's public key: what the Orchestrator pins. */
export function rawPublicKeyOf(pem: string): string {
  const der = createPublicKey(pem).export({ format: "der", type: "spki" });
  return Buffer.from(der.subarray(der.length - 32)).toString("base64");
}

/** The address of the pod of the StatefulSet, by its headless Service. */
export const instanceCustodianHost = (namespace: string): string =>
  `${INSTANCE_CUSTODIAN}-0.${INSTANCE_CUSTODIAN}.${namespace}.svc`;

export type InstanceCustodianInput = {
  name: string;
  namespace: string;
  images: { harness: string; proxy: string; effector: string };
  probes: { harness: readonly string[]; proxy: readonly string[]; effector: readonly string[] };
  /** The Orchestrator's public key for the placement `instance`, raw 32 bytes in base64. */
  orchestratorKey: string;
  /** The Orchestrator's listener for Harnesses, `host:9443`. */
  orchestratorAddress: string;
  /** The keys, PKCS#8 PEM: kept across converges. */
  keys: { harness: string; effector: string };
  /** The `"none"` Agents' part of `proxy` (converged.ts `heldPartOf`). */
  proxy: { held: HeldFact[]; targets: ProxyTarget[]; harnessHeld: string[] };
  /** The Instance's harness config (`harnessConfigJson`), names only. */
  harnessJson: string;
  /** `harness.env` and each key of `harness.envFrom` as an entry of its own (`containerEnvOf`), for the `harness`
   * container alone (ADR-0059, ADR-0076). */
  harnessEnv: ContainerEnvEntry[];
  /** The Effects placed in the Instance Effector, when there are any (`placements.instance`). */
  effector?: EffectorPlan;
  /** With `effector`: the pod's grace, the longest Effect timeout plus the read margin (ADR-0068). */
  graceSeconds?: number;
  /** With `effector`: an HMAC over every secret input of the Effector (`effectorDigest`), so an edit rolls the pod. */
  effectorDigest?: string;
  clusterCidrs: readonly string[];
  /** The trust ConfigMap `jr2-ca` is there (ADR-0020). */
  trust: boolean;
  priorityClass: string;
  /** The nodes that the pod must stay off, by name ({@link offNodesOf}): no Trial of this converge, or of an earlier one,
   * showed that the Fence holds there (ADR-0084). */
  offNodes: readonly string[];
  /** A digest of each input that the pod reads once at its start: a change rolls the pod. */
  digest: string;
};

const restricted = {
  allowPrivilegeEscalation: false,
  capabilities: { drop: ["ALL"] },
  privileged: false,
  readOnlyRootFilesystem: true,
  runAsNonRoot: true,
  seccompProfile: { type: "RuntimeDefault" },
};
const kitResources = (cpu: string, memory: string) => ({ requests: { cpu, memory }, limits: { memory } });
const probes = (argv: readonly string[]) => ({
  startupProbe: { exec: { command: [...argv] }, periodSeconds: 2, failureThreshold: 60 },
  readinessProbe: { exec: { command: [...argv] }, periodSeconds: 10 },
  livenessProbe: { exec: { command: [...argv] }, periodSeconds: 30, failureThreshold: 4 },
});
const tcp = (name: string, containerPort: number) => ({ name, containerPort, protocol: "TCP" });
const memoryDir = (name: string, sizeLimit: string) => ({ name, emptyDir: { medium: "Memory", sizeLimit } });

/** The node affinity that keeps the pod off some nodes, or none. The API takes one name in each expression of
 * `matchFields`, and a node must meet each one. */
const offNodesAffinity = (nodes: readonly string[]) =>
  nodes.length === 0
    ? {}
    : {
        affinity: {
          nodeAffinity: {
            requiredDuringSchedulingIgnoredDuringExecution: {
              nodeSelectorTerms: [
                { matchFields: nodes.map((n) => ({ key: "metadata.name", operator: "NotIn", values: [n] })) },
              ],
            },
          },
        },
      };

/** What {@link liveOffNodes} reads. Another writer can have changed the template, so each part can be absent. */
type StatefulSetObject = {
  spec?: { template?: { spec?: { affinity?: { nodeAffinity?: NodeAffinity } } } };
};
type NodeAffinity = {
  requiredDuringSchedulingIgnoredDuringExecution?: {
    nodeSelectorTerms?: ReadonlyArray<{
      matchFields?: ReadonlyArray<{ key?: string; operator?: string; values?: readonly string[] }>;
    }>;
  };
};

/** The nodes that the live StatefulSet's template keeps the pod off, in its order, or none where there is no StatefulSet.
 * They are the names of `NotIn` in the required terms; each other form of an affinity names none. A read that fails
 * throws: taken for an absent list, it would restart the pod. */
export async function liveOffNodes(
  kube: Pick<KubeAdmin, "listJson">,
  opts: { namespace: string; context?: string },
): Promise<string[]> {
  const [live] = await kube.listJson<StatefulSetObject>({
    kind: "statefulset",
    fieldSelector: `metadata.name=${INSTANCE_CUSTODIAN}`,
    ...opts,
  });
  const required = live?.spec?.template?.spec?.affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution;
  const names = (required?.nodeSelectorTerms ?? [])
    .flatMap((t) => t.matchFields ?? [])
    .flatMap((f) => (f.key === "metadata.name" && f.operator === "NotIn" ? (f.values ?? []) : []));
  return [...new Set(names)];
}

/**
 * The list of nodes for the pod template (ADR-0084). A change of the list restarts the pod, and that loses the live
 * conversations and the Effects in flight (ADR-0060), so a list never gets shorter for that reason alone. The live list
 * stays while it has each node of `off`, where this converge did not see the Fence hold. The list changes in two cases: a
 * node of `off` is not in it, so a later start of the pod could land there; or it has each node of `holds`, where the
 * Fence holds now, so a later start would find no node.
 *
 * The new list has the nodes of `off`, and each live name but two: a node of `holds`, and one that the cluster (`nodes`)
 * does not have. A node that had no Trial now, such as a cordoned one, stays: nothing showed that the Fence holds there.
 */
export function offNodesOf(opts: {
  live: readonly string[];
  off: readonly string[];
  holds: readonly string[];
  nodes: readonly string[];
}): readonly string[] {
  const { live, off, holds, nodes } = opts;
  const noNode = holds.length > 0 && holds.every((n) => live.includes(n));
  if (off.every((n) => live.includes(n)) && !noNode) return live;
  const kept = live.filter((n) => nodes.includes(n) && !holds.includes(n));
  return [...kept, ...off.filter((n) => !kept.includes(n))];
}

/** `proxy`'s config file, role `instance` (packages/custodian/internal/proxy config.go). */
export function instanceProxyFile(input: Pick<InstanceCustodianInput, "proxy" | "clusterCidrs" | "trust">) {
  return {
    role: "instance",
    address: "",
    listen: { dns: "", http: "", tls: "", keys: ":8081", health: "127.0.0.1:9081", harness: PROXY_LOOPBACK },
    egress: [],
    secrets: input.proxy.held.map((h) => ({
      name: h.name,
      file: `${SECRETS_DIR}/${h.name}`,
      ...(h.hosts ? { hosts: h.hosts } : {}),
      ...(h.headers ? { headers: h.headers } : {}),
      ...(h.paths ? { paths: h.paths } : {}),
      ...(h.basic ? { basic: true } : {}),
      ...(h.scheme !== undefined ? { scheme: h.scheme } : {}),
    })),
    targets: input.proxy.targets,
    ...(input.trust ? { roots: `${TRUST_DIR}/roots.crt` } : {}),
    clusterCidrs: [...input.clusterCidrs],
    repos: [],
  };
}

/** The Effector's config file (packages/custodian/internal/secrets): the Instance Effector's targets and MCP servers,
 * and the cluster's ranges, which its dial guard refuses as `proxy`'s does (ADR-0059, ADR-0068). */
export function instanceEffectorFile(plan: EffectorPlan | undefined, clusterCidrs: readonly string[]) {
  return {
    version: 1,
    placement: "instance",
    targets: plan?.targets ?? [],
    ...(plan && Object.keys(plan.mcp).length ? { mcp: plan.mcp } : {}),
    clusterCidrs: [...clusterCidrs],
  };
}

/** The Instance Custodian's objects, as one List: its two Secrets, its ConfigMap, its headless Service and its
 * StatefulSet. The Secret of `proxy`'s literal values is the converged facts' (`heldPartOf`), named in `proxy.held`. */
export function instanceCustodianObjects(input: InstanceCustodianInput): string {
  const labels = { "jr2.dev/instance": input.name, "app.kubernetes.io/managed-by": "jr2" };
  const meta = (name: string) => ({ name, namespace: input.namespace, labels });
  const podLabels = { ...labels, app: INSTANCE_CUSTODIAN, "jr2.dev/role": "custodian" };
  const plan = input.effector;
  const literal = (plan?.secrets ?? []).filter((s) => s.source.kind === "literal");
  // One file for each Held secret, by its name: only the key that is bound, never the rest of the user's Secret
  // (ADR-0059), as the operator's Custodian mounts them (compose.go).
  const heldSources = [...new Set(input.proxy.held.map((h) => h.secret))].map((secret) => ({
    secret: {
      name: secret,
      items: input.proxy.held.filter((h) => h.secret === secret).map((h) => ({ key: h.key, path: h.name })),
    },
  }));

  const harness = {
    name: "harness",
    image: input.images.harness,
    // `harness.env` and the keys of `harness.envFrom` first, then jr2's own env, so a name of both is jr2's (ADR-0076).
    // No `envFrom`: a key added to a source after `jr2 up` reaches no container. Neither `proxy` nor `effector` gets them.
    env: [
      ...input.harnessEnv,
      { name: "JR2_PLACEMENT", value: "instance" },
      { name: "JR2_ORCHESTRATOR_KEY", value: input.orchestratorKey },
      { name: "JR2_ORCHESTRATOR_ADDR", value: input.orchestratorAddress },
      { name: "JR2_KEY_DIR", value: KEY_DIR },
      { name: "JR2_HELD_SECRETS", value: input.proxy.harnessHeld.join(",") },
      { name: "JR2_PROXY_LOOPBACK", value: `http://${PROXY_LOOPBACK}` },
      { name: "JR2_HARNESS_JSON", value: input.harnessJson },
      // The Harness's default folder is under /run, which this container cannot write (readOnlyRootFilesystem):
      // the conversations are on the pod's volume, so a restart keeps them (ADR-0031).
      { name: "JR2_CONVERSATIONS_DIR", value: CONVERSATIONS_DIR },
    ],
    ports: [tcp("orch-harness", 8443), tcp("harness-keys", 8080)],
    volumeMounts: [
      { name: "harness-key", mountPath: `${KEY_DIR}/${HARNESS_KEY_FILE}`, subPath: HARNESS_KEY_FILE, readOnly: true },
      { name: "conversations", mountPath: CONVERSATIONS_DIR },
      { name: "harness-tmp", mountPath: "/tmp" },
    ],
    resources: kitResources("250m", "1Gi"),
    securityContext: restricted,
    terminationMessagePolicy: "FallbackToLogsOnError",
    ...probes(input.probes.harness),
  };
  const proxy = {
    name: "proxy",
    image: input.images.proxy,
    env: [
      { name: "JR2_PROXY_CONFIG", value: `${PROXY_CONFIG_DIR}/proxy.json` },
      { name: "JR2_KEY_DIR", value: KEY_DIR },
    ],
    ports: [tcp("proxy-keys", 8081)],
    volumeMounts: [
      { name: "proxy-keys", mountPath: KEY_DIR },
      { name: "proxy-config", mountPath: PROXY_CONFIG_DIR, readOnly: true },
      ...(input.trust ? [{ name: "trust", mountPath: TRUST_DIR, readOnly: true }] : []),
      ...(heldSources.length ? [{ name: "held-secrets", mountPath: SECRETS_DIR, readOnly: true }] : []),
    ],
    // ADR-0060: the limit is above the request, since the kernel counts the socket buffers of each
    // stream to this container, and a kill of `proxy` cuts the model's answer of each Turn here.
    resources: { requests: { cpu: "50m", memory: "128Mi" }, limits: { memory: "1Gi" } },
    securityContext: restricted,
    terminationMessagePolicy: "FallbackToLogsOnError",
    ...probes(input.probes.proxy),
  };
  const effector = {
    name: "effector",
    image: input.images.effector,
    env: [
      { name: "JR2_PLACEMENT", value: "instance" },
      { name: "JR2_ORCHESTRATOR_KEY", value: input.orchestratorKey },
      { name: "JR2_KEY_DIR", value: KEY_DIR },
      { name: "JR2_EFFECTOR_CONFIG", value: `${EFFECTOR_CONFIG_DIR}/effector.json` },
      { name: "JR2_EFFECTOR_SECRETS", value: EFFECT_SECRETS_DIR },
      { name: "JR2_EFFECTOR_SCRATCH", value: EFFECTOR_SCRATCH },
      { name: "HOME", value: EFFECTOR_SCRATCH },
      { name: "POD_IP", valueFrom: { fieldRef: { fieldPath: "status.podIP" } } },
      // The drain ends 5 seconds before the kubelet's kill, so an Effect in flight ends on its own (ADR-0068).
      ...(input.graceSeconds !== undefined
        ? [{ name: "JR2_EFFECTOR_DRAIN_SECONDS", value: String(Math.max(input.graceSeconds - 5, 1)) }]
        : []),
      ...(input.trust ? [{ name: "JR2_CA_FILE", value: `${TRUST_DIR}/ca.crt` }] : []),
    ],
    ports: [tcp("orch-effector", 8444), tcp("effector-keys", 8082)],
    volumeMounts: [
      {
        name: "effector-key",
        mountPath: `${KEY_DIR}/${EFFECTOR_KEY_FILE}`,
        subPath: EFFECTOR_KEY_FILE,
        readOnly: true,
      },
      { name: "effector-config", mountPath: EFFECTOR_CONFIG_DIR, readOnly: true },
      { name: "effect-secrets", mountPath: EFFECT_SECRETS_DIR, readOnly: true },
      { name: "effector-scratch", mountPath: EFFECTOR_SCRATCH },
      { name: "effector-tmp", mountPath: "/tmp" },
      ...(input.trust ? [{ name: "trust", mountPath: TRUST_DIR, readOnly: true }] : []),
    ],
    // ADR-0060: the limit is above the request, since the Effector imports a push's bundle with
    // `git index-pack`, and its OOM costs the Effects in flight there, which the ledger settles.
    resources: { requests: { cpu: "50m", memory: "128Mi" }, limits: { memory: "1Gi" } },
    securityContext: restricted,
    terminationMessagePolicy: "FallbackToLogsOnError",
    ...probes(input.probes.effector),
  };
  const effectSources = [
    ...(literal.length
      ? [
          {
            secret: {
              name: INSTANCE_CUSTODIAN_EFFECTOR_SECRET,
              items: literal.map((s) => ({ key: `effect.${s.name}`, path: s.name })),
            },
          },
        ]
      : []),
    ...(plan?.secrets ?? []).flatMap((s) =>
      s.source.kind === "secret"
        ? [{ secret: { name: s.source.secret, items: [{ key: s.source.key, path: s.name }] } }]
        : [],
    ),
  ];
  const volumes = [
    {
      name: "harness-key",
      secret: {
        secretName: INSTANCE_CUSTODIAN_HARNESS_SECRET,
        defaultMode: 0o400,
        items: [{ key: HARNESS_KEY_FILE, path: HARNESS_KEY_FILE }],
      },
    },
    {
      name: "effector-key",
      secret: {
        secretName: INSTANCE_CUSTODIAN_EFFECTOR_SECRET,
        defaultMode: 0o400,
        items: [{ key: EFFECTOR_KEY_FILE, path: EFFECTOR_KEY_FILE }],
      },
    },
    memoryDir("proxy-keys", "16Mi"),
    { name: "harness-tmp", emptyDir: { sizeLimit: TMP_LIMIT } },
    {
      name: "proxy-config",
      configMap: { name: INSTANCE_CUSTODIAN, items: [{ key: "proxy.json", path: "proxy.json" }] },
    },
    {
      name: "effector-config",
      configMap: { name: INSTANCE_CUSTODIAN, items: [{ key: "effector.json", path: "effector.json" }] },
    },
    effectSources.length
      ? { name: "effect-secrets", projected: { defaultMode: 0o400, sources: effectSources } }
      : { name: "effect-secrets", emptyDir: { medium: "Memory", sizeLimit: "1Mi" } },
    { name: "effector-scratch", emptyDir: { sizeLimit: TMP_LIMIT } },
    { name: "effector-tmp", emptyDir: { sizeLimit: TMP_LIMIT } },
    ...(input.trust ? [{ name: "trust", configMap: { name: "jr2-ca" } }] : []),
    ...(heldSources.length ? [{ name: "held-secrets", projected: { defaultMode: 0o400, sources: heldSources } }] : []),
  ];
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const items = [
    {
      apiVersion: "v1",
      kind: "Secret",
      metadata: meta(INSTANCE_CUSTODIAN_HARNESS_SECRET),
      type: "Opaque",
      data: { [HARNESS_KEY_FILE]: b64(input.keys.harness) },
    },
    {
      apiVersion: "v1",
      kind: "Secret",
      metadata: meta(INSTANCE_CUSTODIAN_EFFECTOR_SECRET),
      type: "Opaque",
      data: {
        [EFFECTOR_KEY_FILE]: b64(input.keys.effector),
        ...Object.fromEntries(literal.map((s) => [`effect.${s.name}`, b64(plan!.values[s.name] ?? "")])),
      },
    },
    {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: meta(INSTANCE_CUSTODIAN),
      data: {
        "proxy.json": JSON.stringify(instanceProxyFile(input), null, 2),
        "effector.json": JSON.stringify(instanceEffectorFile(plan, input.clusterCidrs), null, 2),
      },
    },
    {
      apiVersion: "v1",
      kind: "Service",
      metadata: meta(INSTANCE_CUSTODIAN),
      spec: {
        clusterIP: "None",
        // The Orchestrator dials the pod by name before it is Ready: the Harness's readiness is its own.
        publishNotReadyAddresses: true,
        selector: { app: INSTANCE_CUSTODIAN },
        ports: [
          { name: "orch-harness", port: 8443, targetPort: 8443, protocol: "TCP" },
          { name: "orch-effector", port: 8444, targetPort: 8444, protocol: "TCP" },
        ],
      },
    },
    {
      apiVersion: "apps/v1",
      kind: "StatefulSet",
      metadata: meta(INSTANCE_CUSTODIAN),
      spec: {
        replicas: 1,
        serviceName: INSTANCE_CUSTODIAN,
        selector: { matchLabels: { app: INSTANCE_CUSTODIAN } },
        persistentVolumeClaimRetentionPolicy: { whenDeleted: "Delete", whenScaled: "Retain" },
        template: {
          metadata: {
            labels: podLabels,
            annotations: {
              // Moving the pod loses live conversations and the Effects in flight (ADR-0060): no voluntary disruption.
              ...NO_DISRUPT,
              "jr2.dev/inputs": input.digest,
              ...(input.effectorDigest !== undefined ? { "jr2.dev/effector-digest": input.effectorDigest } : {}),
            },
          },
          spec: {
            ...(input.graceSeconds !== undefined ? { terminationGracePeriodSeconds: input.graceSeconds } : {}),
            ...offNodesAffinity(input.offNodes),
            containers: [harness, proxy, effector],
            volumes,
            automountServiceAccountToken: false,
            enableServiceLinks: false,
            priorityClassName: input.priorityClass,
            securityContext: {
              runAsNonRoot: true,
              runAsUser: UID,
              runAsGroup: UID,
              fsGroup: UID,
              fsGroupChangePolicy: "OnRootMismatch",
              seccompProfile: { type: "RuntimeDefault" },
            },
          },
        },
        volumeClaimTemplates: [
          {
            metadata: { name: "conversations", labels },
            spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage: "1Gi" } } },
          },
        ],
      },
    },
  ];
  return JSON.stringify({ apiVersion: "v1", kind: "List", items });
}
