// The check pod of the provider preflight (ADR-0019, ADR-0059, ADR-0079): a pod made as a Custodian is made, with no
// Harness in it. It has a `proxy` container, with the rules that `heldPartOf` and `instanceProxyFile` give each
// Custodian's `proxy`, and a check container that runs the stock Harness image's `provider-preflight.ts` with the env
// of a Harness container: `harness.env` and `harness.envFrom` (ADR-0076), the harness config, the names of the Held
// secrets whose Stand-ins it holds, their Stand-ins, and `proxy`'s loopback. The check calls each model, and lists each remote MCP server's tools, on that loopback, as a
// Harness in a Custodian does; `proxy` swaps each Stand-in for its value and dials through its guard. So the key never
// enters the check container, its argv or its log.
//
// `proxy` has the role `instance`, as the Instance Custodian's has: the check pod has no Sandbox, so `proxy` has no
// resolver, no port of a Sandbox, no CA and no Egress list (ADR-0084). It is a native sidecar (an init container that
// restarts always), with `jr2-proxy healthcheck` as its startup probe, so the check container starts when `proxy`
// serves, and the pod ends when the check ends.
//
// The check pod reads no object of jr2's that a pod of the Instance reads: `jr2 up` writes its own copies, named for
// this run (`<object>`, `<object>-trust`, `<object>-held`, `<object>-harness-env`), and deletes them after the check.
// The Secrets and ConfigMaps that `harness.env` and `harness.envFrom` name are the user's, as for the Harness
// containers. Its labels are its own: no pair policy admits a Sandbox to it, and neither the operator nor the
// Orchestrator reads it as a Custodian. Its own NetworkPolicy admits nothing in; it gives the calls out what a
// Custodian's policies give them. It lands where an ordinary pod lands (ADR-0052), with the priority class of the
// control tier (ADR-0060), and it meets the Pod Security level `restricted`.

import { HARNESS_CONFIG_KEY, type ContainerEnvEntry } from "@jr2/orchestrator/internal";
import type { HeldFact, ProxyTarget } from "./converged.ts";
import {
  KIT_POD_SIZES,
  LABEL_INSTANCE,
  PREFLIGHT_GUEST_ARG,
  PREFLIGHT_LEVEL_ARG,
  PREFLIGHT_MCP_ARG,
} from "./deploy.ts";
import {
  instanceProxyFile,
  KEY_DIR,
  PROXY_CONFIG_DIR,
  PROXY_LOOPBACK,
  SECRETS_DIR,
  TRUST_DIR,
} from "./instance-custodian.ts";

/** The provider preflight's objects (ADR-0019): a check pod and its own copies of what it reads, each named
 * `jr2-provider-preflight-<run>-<n>` or that name and a suffix, unique to one `jr2 up`. */
export const PROVIDER_PREFLIGHT = "jr2-provider-preflight";
/** The label that each of them carries, its value the `jr2 up` run: how a later run finds the leftovers of a run that
 * did not end, and leaves another run's objects alone. */
export const LABEL_PROVIDER_PREFLIGHT = "jr2.dev/provider-preflight";
/** The check container in that pod, whose output `jr2 up` reads. */
export const CHECK_CONTAINER = "check";
/** The `proxy` container in that pod. */
export const CHECK_PROXY_CONTAINER = "proxy";

/** Where the stock Harness image keeps its programs (images/harness/Dockerfile). */
const TINI = "/usr/local/bin/tini";
const NODE = "/usr/local/bin/node";
const PREFLIGHT_SCRIPT = "/opt/jr2-harness/src/server/provider-preflight.ts";
const UID = 65532;

/** The Stand-in of a Held secret (ADR-0059): `jr2-held-<NAME>` (`standInOf` in `@jr2/harness`). It is no secret: it
 * means something only to `proxy`, on the listener of its callers. */
export const standInOf = (name: string): string => `jr2-held-${name}`;

/** Every object of one check pod, for its deletion. */
export function checkPodObjectNames(object: string): Array<{ kind: string; name: string }> {
  return [
    { kind: "pod", name: object },
    { kind: "networkpolicy", name: object },
    { kind: "configmap", name: object },
    { kind: "configmap", name: `${object}-trust` },
    { kind: "secret", name: `${object}-held` },
    { kind: "secret", name: checkHarnessEnvSecret(object) },
  ];
}

/** The check pod that one of {@link checkPodObjectNames} belongs to: the object's name less its suffix. The leftover
 * sweep of `jr2 up` keeps the objects of a check pod that still lives. */
export const checkObjectOwner = (name: string): string => name.replace(/-(trust|held|harness-env)$/, "");

/** The name of the check pod's own Secret of the literal values of `harness.env` (ADR-0076). */
export const checkHarnessEnvSecret = (object: string): string => `${object}-harness-env`;

/** The name of the check pod's own Secret of the literal values that its `proxy` holds. */
export const checkHeldSecret = (object: string): string => `${object}-held`;

const restricted = {
  allowPrivilegeEscalation: false,
  capabilities: { drop: ["ALL"] },
  privileged: false,
  readOnlyRootFilesystem: true,
  runAsNonRoot: true,
  seccompProfile: { type: "RuntimeDefault" },
};

/**
 * One check pod and its own objects, as one List: the ConfigMap `<object>` (the harness config and `proxy`'s config),
 * the ConfigMap `<object>-trust` (the roots and the user's `caBundle`, when there is one), the Secret `<object>-held`
 * (the literal values of the Held secrets that `proxy` holds, when there are any), its NetworkPolicy, and the pod. A
 * Held secret from `valueFrom` stays a reference to the user's Secret. Pure, for its test.
 */
export function checkPodObjects(opts: {
  name: string;
  namespace: string;
  /** This check pod's object name (`jr2-provider-preflight-<run>-<n>`) and its run, for the label. */
  object: string;
  run: string;
  /** The stock Harness image, and the `proxy` image of the Kit with its probe. */
  images: { harness: string; proxy: string };
  proxyProbe: readonly string[];
  /** The part of `proxy` (converged.ts `heldPartOf`): the Held secrets, their targets and the Stand-in names. A literal's
   * `secret` is {@link checkHeldSecret}. */
  proxy: { held: HeldFact[]; targets: ProxyTarget[]; harnessHeld: string[] };
  /** The literal values of the Held secrets that `proxy` holds, by name. */
  literals: Record<string, string>;
  /** The Instance's harness config (`harnessConfigJson`): names, never a value. */
  harnessJson: string;
  /** `harness.env` and each key of `harness.envFrom` as an entry of its own (`containerEnvOf`), a literal as a key of
   * {@link checkHarnessEnvSecret}. */
  harnessEnv: ContainerEnvEntry[];
  /** The literal values of `harness.env`, by name (`containerEnvLiterals`). */
  containerEnvLiterals: Record<string, string>;
  /** The roots and the user's `caBundle` (`trustObject`'s data), when there is a `caBundle`. */
  trust?: { "ca.crt": string; "roots.crt": string };
  clusterCidrs: readonly string[];
  /** The `<provider>/<model>` specifiers to check, in order. */
  models: readonly string[];
  /** The thinking levels to check, after the models: each one `<level>:<specifier>`. */
  levels?: readonly string[];
  /** The guest harnesses whose models to resolve and check (ADR-0086): each one `{"model":…,"extraModels":…}`. */
  guests?: readonly string[];
  /** The remote MCP servers whose tools to list, by the config's name, in order (ADR-0079). */
  servers: readonly string[];
  priorityClassName: string;
  /** The pod's whole budget: the kubelet ends it at this deadline, also when `jr2 up` is gone. */
  deadlineSeconds: number;
}): string {
  const o = opts.object;
  const labels = {
    [LABEL_INSTANCE]: opts.name,
    "app.kubernetes.io/managed-by": "jr2",
    [LABEL_PROVIDER_PREFLIGHT]: opts.run,
  };
  const meta = (name: string) => ({ name, namespace: opts.namespace, labels });
  const trust = opts.trust !== undefined;
  const proxyFile = instanceProxyFile({ proxy: opts.proxy, clusterCidrs: opts.clusterCidrs, trust });
  // One file for each Held secret, by its name: only the key that is bound, never the rest of the user's Secret
  // (ADR-0059), as each Custodian mounts them.
  const heldSources = [...new Set(opts.proxy.held.map((h) => h.secret))].map((secret) => ({
    secret: {
      name: secret,
      items: opts.proxy.held.filter((h) => h.secret === secret).map((h) => ({ key: h.key, path: h.name })),
    },
  }));
  const proxy = {
    name: CHECK_PROXY_CONTAINER,
    image: opts.images.proxy,
    imagePullPolicy: "IfNotPresent",
    // A native sidecar: the check container starts after its startup probe passes, and the pod ends with the check.
    restartPolicy: "Always",
    env: [
      { name: "JR2_PROXY_CONFIG", value: `${PROXY_CONFIG_DIR}/proxy.json` },
      { name: "JR2_KEY_DIR", value: KEY_DIR },
    ],
    volumeMounts: [
      { name: "proxy-keys", mountPath: KEY_DIR },
      { name: "proxy-config", mountPath: PROXY_CONFIG_DIR, readOnly: true },
      ...(trust ? [{ name: "trust", mountPath: TRUST_DIR, readOnly: true }] : []),
      ...(heldSources.length ? [{ name: "held-secrets", mountPath: SECRETS_DIR, readOnly: true }] : []),
    ],
    // The size of a Custodian's `proxy` (ADR-0060).
    resources: { requests: { cpu: "50m", memory: "128Mi" }, limits: { memory: "128Mi" } },
    securityContext: restricted,
    terminationMessagePolicy: "FallbackToLogsOnError",
    startupProbe: { exec: { command: [...opts.proxyProbe] }, periodSeconds: 1, failureThreshold: 120 },
  };
  const check = {
    name: CHECK_CONTAINER,
    image: opts.images.harness,
    imagePullPolicy: "IfNotPresent",
    // Under tini, as the Harness runs (ADR-0061): PID 1 reaps, and forwards a stop.
    command: [
      TINI,
      "--",
      NODE,
      PREFLIGHT_SCRIPT,
      ...opts.models,
      ...(opts.levels?.length ? [PREFLIGHT_LEVEL_ARG, ...opts.levels] : []),
      ...(opts.guests?.length ? [PREFLIGHT_GUEST_ARG, ...opts.guests] : []),
      ...(opts.servers.length ? [PREFLIGHT_MCP_ARG, ...opts.servers] : []),
    ],
    // The env of a Harness container in a Custodian (the operator's `harnessEnv`, `instanceCustodianObjects`):
    // `harness.env` first, then the harness config, the names of the Held secrets whose Stand-ins it holds, and
    // `proxy`'s loopback. Then each Stand-in by its name, where pi reads a provider's key: the Harness in a Custodian
    // puts it there in its own process, and the check has no step of its own to do so. A Stand-in is no secret
    // (ADR-0059). A name of jr2's comes after the user's (ADR-0076), and the container has no `envFrom`.
    env: [
      ...opts.harnessEnv,
      { name: "JR2_HARNESS_JSON", valueFrom: { configMapKeyRef: { name: o, key: HARNESS_CONFIG_KEY } } },
      { name: "JR2_HELD_SECRETS", value: opts.proxy.harnessHeld.join(",") },
      { name: "JR2_PROXY_LOOPBACK", value: `http://${PROXY_LOOPBACK}` },
      ...opts.proxy.harnessHeld.map((name) => ({ name, value: standInOf(name) })),
    ],
    volumeMounts: [{ name: "check-tmp", mountPath: "/tmp" }],
    resources: {
      requests: { ...KIT_POD_SIZES.checkContainer.requests },
      limits: { ...KIT_POD_SIZES.checkContainer.limits },
    },
    securityContext: restricted,
  };
  const pod = {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { ...meta(o), labels: { ...labels, app: PROVIDER_PREFLIGHT } },
    spec: {
      restartPolicy: "Never",
      activeDeadlineSeconds: opts.deadlineSeconds,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      priorityClassName: opts.priorityClassName,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: UID,
        runAsGroup: UID,
        fsGroup: UID,
        seccompProfile: { type: "RuntimeDefault" },
      },
      initContainers: [proxy],
      containers: [check],
      volumes: [
        { name: "proxy-keys", emptyDir: { medium: "Memory", sizeLimit: "16Mi" } },
        { name: "proxy-config", configMap: { name: o, items: [{ key: "proxy.json", path: "proxy.json" }] } },
        { name: "check-tmp", emptyDir: { sizeLimit: "256Mi" } },
        ...(trust ? [{ name: "trust", configMap: { name: `${o}-trust` } }] : []),
        ...(heldSources.length
          ? [{ name: "held-secrets", projected: { defaultMode: 0o400, sources: heldSources } }]
          : []),
      ],
    },
  };
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const items: Record<string, unknown>[] = [
    {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: meta(o),
      data: { [HARNESS_CONFIG_KEY]: opts.harnessJson, "proxy.json": JSON.stringify(proxyFile, null, 2) },
    },
    ...(opts.trust !== undefined
      ? [{ apiVersion: "v1", kind: "ConfigMap", metadata: meta(`${o}-trust`), data: { ...opts.trust } }]
      : []),
    ...(Object.keys(opts.literals).length
      ? [
          {
            apiVersion: "v1",
            kind: "Secret",
            metadata: meta(checkHeldSecret(o)),
            type: "Opaque",
            data: Object.fromEntries(Object.entries(opts.literals).map(([k, v]) => [k, b64(v)])),
          },
        ]
      : []),
    ...(Object.keys(opts.containerEnvLiterals).length
      ? [
          {
            apiVersion: "v1",
            kind: "Secret",
            metadata: meta(checkHarnessEnvSecret(o)),
            type: "Opaque",
            data: Object.fromEntries(Object.entries(opts.containerEnvLiterals).map(([k, v]) => [k, b64(v)])),
          },
        ]
      : []),
    {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: meta(o),
      spec: {
        podSelector: { matchLabels: { [LABEL_PROVIDER_PREFLIGHT]: opts.run, app: PROVIDER_PREFLIGHT } },
        policyTypes: ["Ingress"],
        ingress: [],
      },
    },
    pod,
  ];
  return JSON.stringify({ apiVersion: "v1", kind: "List", items });
}
