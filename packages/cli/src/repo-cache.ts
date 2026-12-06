// The Instance's Repo cache (ADR-0051, ADR-0053, ADR-0084): one pod with a volume, the StatefulSet
// `jr2-repo-cache`, its Service on port 8080 with no token, and its NetworkPolicy, which admits the
// Custodians of the Instance alone and lets the cache reach the remotes and nothing of the cluster.
// `jr2 up` applies these objects when a registered Machine composes a Sandbox with a Repo Slot.
//
// The objects are the operator's `instancecache.Objects` for the same Shape: the golden file
// `operator/testdata/repo-cache.objects.json` is that function's output for one fixed Shape, and a test
// here compares what this module writes for the same Shape to the file. So the two writers cannot
// drift apart unseen.
//
// The cache has no Role, and the Orchestrator has no way to it (ADR-0051). `jr2 up` states each bound
// Repo to it with `probe`, by `kubectl exec`, with the rights of the person who runs `jr2 up`.

import { isIP } from "node:net";

/** The name of the cache's StatefulSet, Service, NetworkPolicy and ConfigMap. */
export const REPO_CACHE = "jr2-repo-cache";
/** The port of the cache's container and of its Service: one number (ADR-0084). */
export const REPO_CACHE_PORT = 8080;
/** The cache runs as this user and group, which are not root. */
const RUN_AS = 65532;
/** The folder of the clone Secrets in the cache's container: one folder for each Secret. */
const SECRETS_DIR = "/var/run/jr2/git";

/** What the cache's objects need from `jr2 up` (the `Shape` of operator/internal/instancecache). */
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
  /** The clone Secrets of `git.credentials`, each mounted at `/var/run/jr2/git/<name>`. */
  credentialSecrets: readonly string[];
  /** The pod and Service ranges of the cluster: the cache's egress excludes them. */
  clusterCidrs: readonly string[];
  /** The ports of the remotes; default 22, 80 and 443. */
  remotePorts?: readonly number[];
};

/** One entry of the cache's config (`config.json`): a match and the names of its clone Secrets. */
export type RepoCacheCredential = { match: string; tokenSecret?: string; sshSecret?: string };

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
  sh.credentialSecrets.forEach((name, i) => {
    // Optional: an entry whose Secret is absent clones with no credential (ADR-0051), and the pod starts.
    volumes.push({ name: `git-${i}`, secret: { defaultMode: 0o440, optional: true, secretName: name } });
    mounts.push({ mountPath: `${SECRETS_DIR}/${name}`, name: `git-${i}`, readOnly: true });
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
              resources: { limits: { memory: "2Gi" }, requests: { cpu: "250m", memory: "512Mi" } },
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
  const v4 = sh.clusterCidrs.filter((c) => isIP(c.split("/")[0]!) === 4);
  const v6 = sh.clusterCidrs.filter((c) => isIP(c.split("/")[0]!) === 6);
  const policy = {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: meta,
    spec: {
      egress: [
        {
          ports: [
            { port: 53, protocol: "UDP" },
            { port: 53, protocol: "TCP" },
          ],
          to: [
            {
              namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } },
              podSelector: { matchLabels: { "k8s-app": "kube-dns" } },
            },
          ],
        },
        {
          ports: (sh.remotePorts ?? [22, 80, 443]).map((port) => ({ port, protocol: "TCP" })),
          to: [
            { ipBlock: { cidr: "0.0.0.0/0", except: ["169.254.0.0/16", "127.0.0.0/8", "0.0.0.0/8", ...v4] } },
            { ipBlock: { cidr: "::/0", except: ["fe80::/10", "::1/128", ...v6] } },
          ],
        },
      ],
      // The Custodians of the Instance alone: the operator gives each Custodian pod this label (ADR-0084).
      ingress: [
        {
          from: [{ podSelector: { matchLabels: { "jr2.dev/role": "custodian" } } }],
          ports: [{ port: REPO_CACHE_PORT, protocol: "TCP" }],
        },
      ],
      podSelector: { matchLabels: OWN },
      policyTypes: ["Ingress", "Egress"],
    },
  };
  return [statefulSet, service, policy];
}

/** The cache's ConfigMap: `git.credentials`, names only (instancecache.Config). */
export function repoCacheConfigMap(opts: {
  namespace: string;
  labels: Record<string, string>;
  credentials: readonly RepoCacheCredential[];
}): Record<string, unknown> {
  return {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: { name: REPO_CACHE, namespace: opts.namespace, labels: { ...opts.labels, ...OWN } },
    data: { "config.json": JSON.stringify({ credentials: opts.credentials }) },
  };
}

/** The argv of `probe` in the cache's container (ADR-0051): it states each url as a binding of a
 * registered Machine and checks with `git ls-remote` that it reaches; one JSON line for each url. */
export const repoCacheProbeArgv = (urls: readonly string[]): string[] => [
  "/manager",
  "instance-cache",
  "probe",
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
