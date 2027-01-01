// The Instance's Repo cache (ADR-0051, ADR-0053, ADR-0084): one pod with a volume, the StatefulSet
// `jr2-repo-cache`, its Service on port 8080, and its NetworkPolicy, which admits the Custodians of the
// Instance alone and has no egress rule. Each request carries its Custodian's capability, which the
// operator signs with the key of the Secret `jr2-capability-key`; the cache's config holds the public
// half. The cache's egress is open, as a Custodian's is, and its dial guard decides each address
// (packages/operator/internal/instancecache/guard.go).
// `jr2 up` applies these objects when a registered Machine composes a Sandbox with a Repo Slot.
//
// The objects are the operator's `instancecache.Objects` for the same Shape: the golden file
// `packages/operator/testdata/repo-cache.objects.json` is that function's output for one fixed Shape, and a test
// here compares what this module writes for the same Shape to the file. So the two writers cannot
// drift apart unseen.
//
// The cache has no Role, and the Orchestrator has no way to it (ADR-0051). `jr2 up` states each bound
// Repo to it with `probe`, by `kubectl exec`, with the rights of the person who runs `jr2 up`.

import { createPrivateKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { GIT_TOKEN_FILE, type GitClone, type GitCredential } from "@jr2/orchestrator/internal";
import { readConfigMap, type KubeAdmin } from "../kube.ts";

/** The name of the cache's StatefulSet, Service, NetworkPolicy and ConfigMap. */
export const REPO_CACHE = "jr2-repo-cache";
/** The port of the cache's container and of its Service: one number (ADR-0084). */
export const REPO_CACHE_PORT = 8080;
/** The cache runs as this user and group, which are not root. */
const RUN_AS = 65532;
/** Where the clone credentials are in the cache's container: one folder for each. */
const SECRETS_DIR = "/var/run/jr2/git";

/** What the cache's objects need from `jr2 up` (the `Shape` of packages/operator/internal/instancecache). */
export type RepoCacheShape = {
  namespace: string;
  /** The Kit image `jr2-repo-cache`. */
  image: string;
  /** Labels of each object and of the pod, beside the cache's own. */
  labels: Record<string, string>;
  /** The size of the cache's volume. Default `20Gi`. */
  storage?: string;
  /** The StorageClass of the volume; absent: the cluster's default. */
  storageClass?: string;
  /** The clone credentials of `git.credentials`, each mounted at `/var/run/jr2/git/<folder>`. */
  credentials: readonly RepoCacheFolder[];
  /** The Instance's control class (`priorityClasses.control`, ADR-0060). Default `jr2-control`. */
  priorityClass?: string;
};

/** One folder of the cache's credentials: the keys of one Secret, each at the path of its file, and no other key. */
export type RepoCacheFolder = { folder: string; secret: string; files: ReadonlyArray<{ key: string; path: string }> };

/** One entry of the cache's config (`config.json`): a match and the folders of its clone credentials. */
export type RepoCacheCredential = { match: string; tokenFolder?: string; sshFolder?: string };

/**
 * The clone credentials of `git.credentials`, as the cache reads them (ADR-0051): its config, and the folders of its
 * pod. A token's folder is the entry's own and holds the one file `password`. An ssh key's folder has the name of the
 * user's Secret, so two entries with one key have one folder, and it holds `identity` and `known_hosts`. Each folder
 * mounts the Secret that holds the value, by reference: the kubelet writes a new value into the running pod.
 */
export function repoCacheCredentialsOf(
  list: readonly GitCredential[],
  clones: readonly GitClone[],
): { credentials: RepoCacheCredential[]; folders: RepoCacheFolder[] } {
  const folders = new Map<string, RepoCacheFolder>();
  const credentials = list.map((e): RepoCacheCredential => {
    const token = clones.find((c) => c.match === e.match);
    if (token !== undefined) {
      const files = [{ key: token.key, path: GIT_TOKEN_FILE }];
      folders.set(token.folder, { folder: token.folder, secret: token.secret, files });
    }
    const ssh = e.sshKey?.secretRef.name;
    if (ssh !== undefined) {
      const files = ["identity", "known_hosts"].map((key) => ({ key, path: key }));
      folders.set(ssh, { folder: ssh, secret: ssh, files });
    }
    return {
      match: e.match,
      ...(token !== undefined ? { tokenFolder: token.folder } : {}),
      ...(ssh !== undefined ? { sshFolder: ssh } : {}),
    };
  });
  return { credentials, folders: [...folders.values()] };
}

const OWN = { "app.kubernetes.io/name": REPO_CACHE, "app.kubernetes.io/component": "repo-cache" };

/** The cache's StatefulSet, Service and NetworkPolicy, in that order, as the operator writes them. */
export function repoCacheObjects(sh: RepoCacheShape): Array<Record<string, unknown>> {
  const labels = { ...sh.labels, ...OWN };
  const meta = { labels, name: REPO_CACHE, namespace: sh.namespace };
  const volumes: Array<Record<string, unknown>> = [
    { emptyDir: { sizeLimit: "10Gi" }, name: "scratch" },
    { configMap: { name: REPO_CACHE }, name: "config" },
  ];
  const mounts: Array<Record<string, unknown>> = [
    { mountPath: "/cache", name: "cache" },
    { mountPath: "/tmp", name: "scratch" },
    { mountPath: "/etc/jr2/cache", name: "config", readOnly: true },
  ];
  sh.credentials.forEach(({ folder, secret, files }, i) => {
    // Optional: the pod starts when a Secret or a key is absent, and the clone that needs it says so (ADR-0051).
    const items = files.map(({ key, path }) => ({ key, path }));
    volumes.push({ name: `git-${i}`, secret: { defaultMode: 0o440, items, optional: true, secretName: secret } });
    mounts.push({ mountPath: `${SECRETS_DIR}/${folder}`, name: `git-${i}`, readOnly: true });
  });
  const statefulSet = {
    apiVersion: "apps/v1",
    kind: "StatefulSet",
    metadata: meta,
    spec: {
      persistentVolumeClaimRetentionPolicy: { whenDeleted: "Delete", whenScaled: "Retain" },
      replicas: 1,
      selector: { matchLabels: OWN },
      serviceName: REPO_CACHE,
      template: {
        metadata: { labels },
        spec: {
          automountServiceAccountToken: false,
          containers: [
            {
              args: [
                "instance-cache",
                "serve",
                "--cache-dir=/cache",
                "--scratch-dir=/tmp/jr2",
                `--secrets-dir=${SECRETS_DIR}`,
                "--config=/etc/jr2/cache/config.json",
                `--listen=:${REPO_CACHE_PORT}`,
              ],
              env: [
                { name: "HOME", value: "/tmp/jr2" },
                { name: "TMPDIR", value: "/tmp/jr2" },
              ],
              image: sh.image,
              name: "cache",
              ports: [{ containerPort: REPO_CACHE_PORT, name: "http", protocol: "TCP" }],
              readinessProbe: { periodSeconds: 5, tcpSocket: { port: REPO_CACHE_PORT } },
              // ADR-0060: the limit is above the request, since `git index-pack` spikes and an OOM of
              // the cache costs only a fetch again.
              resources: { limits: { memory: "1Gi" }, requests: { cpu: "50m", memory: "128Mi" } },
              securityContext: {
                allowPrivilegeEscalation: false,
                capabilities: { drop: ["ALL"] },
                privileged: false,
                readOnlyRootFilesystem: true,
                runAsGroup: RUN_AS,
                runAsNonRoot: true,
                runAsUser: RUN_AS,
                seccompProfile: { type: "RuntimeDefault" },
              },
              volumeMounts: mounts,
            },
          ],
          enableServiceLinks: false,
          priorityClassName: sh.priorityClass ?? "jr2-control",
          securityContext: {
            fsGroup: RUN_AS,
            fsGroupChangePolicy: "OnRootMismatch",
            runAsGroup: RUN_AS,
            runAsNonRoot: true,
            runAsUser: RUN_AS,
            seccompProfile: { type: "RuntimeDefault" },
          },
          terminationGracePeriodSeconds: 30,
          volumes,
        },
      },
      volumeClaimTemplates: [
        {
          metadata: { labels, name: "cache" },
          spec: {
            accessModes: ["ReadWriteOnce"],
            resources: { requests: { storage: sh.storage ?? "20Gi" } },
            ...(sh.storageClass ? { storageClassName: sh.storageClass } : {}),
          },
        },
      ],
    },
  };
  const service = {
    apiVersion: "v1",
    kind: "Service",
    metadata: meta,
    spec: {
      ports: [{ name: "http", port: REPO_CACHE_PORT, protocol: "TCP", targetPort: REPO_CACHE_PORT }],
      selector: OWN,
    },
  };
  // No egress rule: a policy cannot decide by name, and a rule for an address range does not mean the same on each
  // CNI (on Cilium an ipBlock matches no node and no pod of the cluster), so the cache's dial guard decides (ADR-0051,
  // ADR-0084).
  const policy = {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: meta,
    spec: {
      // The Custodians of the Instance alone: the operator gives each Custodian pod this label (ADR-0084).
      ingress: [
        {
          from: [{ podSelector: { matchLabels: { "jr2.dev/role": "custodian" } } }],
          ports: [{ port: REPO_CACHE_PORT, protocol: "TCP" }],
        },
      ],
      podSelector: { matchLabels: OWN },
      policyTypes: ["Ingress"],
    },
  };
  return [statefulSet, service, policy];
}

/** The cache's ConfigMap (instancecache.Config): `git.credentials`, names only; the cluster's pod and Service
 * CIDRs, which the cache's dial guard refuses as a private range unless the config names the host exactly (the cache's
 * NetworkPolicy admits ingress alone, so its guard is its only egress control, ADR-0059); and the public half of the
 * operator's capability key with the Instance's namespace: the cache serves a request only with a capability that
 * the key signed for this namespace (ADR-0051). */
export function repoCacheConfigMap(opts: {
  namespace: string;
  labels: Record<string, string>;
  credentials: readonly RepoCacheCredential[];
  clusterCidrs: readonly string[];
  /** The base64 of the 32 bytes of the operator's Ed25519 public key (`capabilityKeyPublic`). */
  capabilityKey: string;
}): Record<string, unknown> {
  return {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: { name: REPO_CACHE, namespace: opts.namespace, labels: { ...opts.labels, ...OWN } },
    data: {
      "config.json": JSON.stringify({
        credentials: opts.credentials,
        clusterCidrs: [...opts.clusterCidrs],
        capabilityKey: opts.capabilityKey,
        namespace: opts.namespace,
      }),
    },
  };
}

/** The Secret of the operator's namespace that holds the operator's Ed25519 key, which signs each pair's capability at
 * the cache (ADR-0051; packages/operator/internal/workspace `CapabilityKeySecret`). The operator's Deployment mounts
 * its `private.pem` read-only; the operator has no right on Secrets. */
export const CAPABILITY_KEY_SECRET = "jr2-capability-key";
/** The key of the PKCS #8 PEM of the private key, which the operator reads. */
const CAPABILITY_KEY_PRIVATE = "private.pem";
/** The key of the public half: the base64 of its 32 bytes, which `jr2 up` writes into the cache's config. */
const CAPABILITY_KEY_PUBLIC = "public";

/** The ConfigMap of the operator's namespace that holds the public half of the capability key alone, as `public`: the
 * same text as the Secret's `public`. With `operator.manage: false`, `jr2 up` reads only it, so its user needs no
 * right on the Secrets of the operator's namespace (ADR-0051). It has the Secret's name and the Secret's life. */
export const CAPABILITY_KEY_CONFIGMAP = "jr2-capability-key";

/** The ConfigMap of the public half of the capability key. */
export function capabilityKeyConfigMap(namespace: string, publicKey: string): Record<string, unknown> {
  return {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: { name: CAPABILITY_KEY_CONFIGMAP, namespace, labels: { "app.kubernetes.io/part-of": "jr2" } },
    data: { [CAPABILITY_KEY_PUBLIC]: publicKey },
  };
}

/** A new capability key: the Secret's manifest, and the public half as the cache's config holds it. */
export function newCapabilityKey(namespace: string): { manifest: Record<string, unknown>; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pub = rawPublic(publicKey);
  return {
    publicKey: pub,
    manifest: {
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: CAPABILITY_KEY_SECRET, namespace, labels: { "app.kubernetes.io/part-of": "jr2" } },
      type: "Opaque",
      stringData: {
        [CAPABILITY_KEY_PRIVATE]: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
        [CAPABILITY_KEY_PUBLIC]: pub,
      },
    },
  };
}

/** The base64 of the 32 bytes of an Ed25519 public key: the last 32 bytes of its SPKI DER. */
function rawPublic(key: KeyObject): string {
  const der = key.export({ format: "der", type: "spki" });
  return der.subarray(der.length - 32).toString("base64");
}

/** The public half as the cache reads it: 43 characters of the standard base64 alphabet and one `=`, which decode to
 * exactly 32 bytes, with the outer whitespace trimmed; else undefined. The bits of the last character that decode to
 * no byte are not checked, as the cache's Go decoder does not check them. */
function strictPublic(text: string | undefined): string | undefined {
  const pub = text?.trim();
  return pub !== undefined && /^[A-Za-z0-9+/]{43}=$/.test(pub) && Buffer.from(pub, "base64").length === 32
    ? pub
    : undefined;
}

/** The public half of the capability key from the Secret's data (base64 values, as the API gives them): the half of
 * its `private.pem`, the PKCS #8 PEM of the Ed25519 key that the operator signs with; undefined when `private.pem` is
 * absent or its first PEM block is not an Ed25519 private key. The Secret's `public` is never read: a key that the operator cannot sign
 * with, a `public` alone or the PEM of a public key, would make the ConfigMap and the cache's config hold a key that
 * verifies no signature of the operator. */
export function capabilityKeyPublic(data: Record<string, string> | undefined): string | undefined {
  const raw = data?.[CAPABILITY_KEY_PRIVATE];
  if (raw === undefined) return undefined;
  const pem = Buffer.from(raw, "base64").toString("utf8");
  // The operator reads the first PEM block alone (Go's pem.Decode), and it must be a PKCS #8 private key.
  if (/-----BEGIN [^-]*-----/.exec(pem)?.[0] !== "-----BEGIN PRIVATE KEY-----") return undefined;
  try {
    // createPrivateKey refuses the PEM of a public key. The public half comes from the private key object (the `x` of
    // its JWK), not from the text: a reader of a public key takes a `PUBLIC KEY` block of the text first, which can be
    // another key's.
    const key = createPrivateKey({ key: pem, format: "pem" });
    if (key.asymmetricKeyType !== "ed25519") return undefined;
    const x = key.export({ format: "jwk" }).x;
    return x === undefined ? undefined : Buffer.from(x, "base64url").toString("base64");
  } catch {
    return undefined;
  }
}

/** The argv of `probe` in the cache's container (ADR-0051): it states each url as a binding of a
 * registered Machine and checks with `git ls-remote` that it reaches; one JSON line for each url. The `--` ends the
 * flags, so a url is never read as one. */
export const repoCacheProbeArgv = (urls: readonly string[]): string[] => [
  "/manager",
  "instance-cache",
  "probe",
  "--",
  ...urls,
];

/** One line of `probe`. */
export type ProbeLine = { url: string; identity?: string; key?: string; ok: boolean; error?: string };

/** The lines of `probe`, read by their shape: the output is the cache's, and a line that is not one is
 * left out. Each text is cut and has no control character, because it is printed. */
export function probeLines(output: string): ProbeLine[] {
  const out: ProbeLine[] = [];
  for (const line of output.split("\n").slice(0, 1024)) {
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof v !== "object" || v === null) continue;
    const r = v as Record<string, unknown>;
    if (typeof r.url !== "string" || typeof r.ok !== "boolean") continue;
    const text = (s: unknown) =>
      typeof s === "string" ? s.slice(0, 512).replace(/[\u0000-\u001f\u007f-\u009f]/g, "�") : undefined;
    out.push({
      url: text(r.url)!,
      ok: r.ok,
      ...(text(r.identity) !== undefined ? { identity: text(r.identity)! } : {}),
      ...(text(r.error) !== undefined ? { error: text(r.error)! } : {}),
    });
  }
  return out;
}

/** The public half of the capability key from the ConfigMap of the operator's namespace, or undefined when the
 * ConfigMap is absent or its `public` is not the base64 of 32 bytes. With `operator.manage: false`, `jr2 up` reads only
 * this, and no Secret of the operator's namespace (ADR-0051). A read that the cluster refuses throws, with the right
 * that the cluster's admin grants: it is not an absent ConfigMap. */
export async function readCapabilityKey(
  kube: Pick<KubeAdmin, "listJson">,
  opts: { namespace: string; context?: string },
): Promise<string | undefined> {
  const read = await readConfigMap(kube, {
    namespace: opts.namespace,
    name: CAPABILITY_KEY_CONFIGMAP,
    ...(opts.context !== undefined ? { context: opts.context } : {}),
  });
  if (read === "missing") return undefined;
  if ("forbidden" in read) {
    throw new Error(
      `jr2 cannot read the ConfigMap ${CAPABILITY_KEY_CONFIGMAP} of ${opts.namespace} (${read.forbidden}). The ` +
        `cluster's admin gives the user of this context \`list\` on ConfigMaps in ${opts.namespace}; jr2 up needs ` +
        "no right on its Secrets (ADR-0051).",
    );
  }
  return strictPublic(read.data?.[CAPABILITY_KEY_PUBLIC]);
}

/** The capability key of the operator's namespace: made when it is absent, and never replaced (a new key would refuse
 * each capability of the live pairs). It is created, not applied, so no annotation holds its value. Then its public
 * half is applied as the ConfigMap, at each converge, so the ConfigMap agrees with the Secret. Gives the public half;
 * throws, with the Secret's name, when the Secret that exists holds no valid `private.pem` (ADR-0051). */
export async function ensureCapabilityKey(
  kube: Pick<KubeAdmin, "getJson" | "create" | "apply">,
  opts: { namespace: string; context?: string },
): Promise<string> {
  const ctx = opts.context !== undefined ? { context: opts.context } : {};
  const { manifest, publicKey } = newCapabilityKey(opts.namespace);
  let have: string | undefined = publicKey;
  if ((await kube.create({ manifest: JSON.stringify(manifest), ...ctx })) !== "created") {
    const secret = await kube.getJson<{ data?: Record<string, string> }>({
      kind: "secret",
      name: CAPABILITY_KEY_SECRET,
      namespace: opts.namespace,
      ...ctx,
    });
    have = capabilityKeyPublic(secret?.data);
  }
  if (have === undefined) {
    throw new Error(
      `the Secret ${CAPABILITY_KEY_SECRET} of ${opts.namespace} holds no valid \`${CAPABILITY_KEY_PRIVATE}\` (the ` +
        "PKCS #8 PEM of an Ed25519 key, which the operator signs with); delete it, and `jr2 up` makes a new one " +
        "(ADR-0051)",
    );
  }
  await kube.apply({ manifest: JSON.stringify(capabilityKeyConfigMap(opts.namespace, have)), ...ctx });
  return have;
}
