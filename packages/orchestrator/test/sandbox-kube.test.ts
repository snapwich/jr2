// kubeSandbox — the CR MAPPING and the waits, against the fake API server (_fake-kube.ts) with
// agent-sandbox, the kubelet and the cache agent played by the test (the cluster itself is the kind e2e tier's job). What matters
// here: the CR carries the run labels and names its Repos by cache key (ADR-0051), Ready gates
// provisioning on WATCH EVENTS (ADR-0063) and returns its slot's address (ADR-0084), the attach is
// the Harness's `POST /attach` with the Harness bearer (ADR-0058, ADR-0063), every Repo's resource
// is ensured before the CR names it and the cache agent's Repo gate on the pod is read (a clone that
// failed fails the provision by name; a fetch that failed makes the attach stale), the credentials
// fence refuses a per-run url no entry admits before anything is applied, the lease is a merge
// patch and Continuity is the watch's (ADR-0021), a memory kill is named from the pod's
// status (ADR-0061), and — since ADR-0037/0038/0049 — `spec.image` is RESOLVED from the mounted
// image map on every provision rather than pinned at construction, by the CONTENT DIGEST of the
// `file:` context the `workspace()` named.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { EMPTY_HELD, heldStandIn, leafStem, workspaceHeldPod, type HeldManifest } from "../src/held-secrets.ts";
import { imageContextDigest } from "../src/images.ts";
import { dialFetch } from "../src/dial.ts";
import { kubeClient } from "../src/kube-client.ts";
import { repoKey } from "../src/repo-identity.ts";
import { makeKeyCert } from "../src/key-cert.ts";
import { placementKey } from "../src/placement-key.ts";
import { json, pinnedHarness } from "./_pinned-harness.ts";
import type { PlacementRoute } from "../src/parts.ts";
import {
  kubeSandbox as kubePort,
  memoryFaultOf,
  repoMountPath,
  repoVolumeName,
  sandboxEffectorContainer,
  type KubeSandboxOptions,
} from "../src/sandbox-kube.ts";
import { watchSandboxes } from "../src/sandbox-watch.ts";
import type { CustodianClient } from "../src/custodian-client.ts";
import { FENCE_PLACEHOLDERS, FENCE_SEGMENT } from "../src/egress.ts";
import { issueCa } from "../src/pki.ts";
import { readSlotSecret } from "../src/custodian-slot.ts";
import {
  controlStandIn,
  controlToken,
  effectorKey,
  harnessToken,
  harnessTokenDigest,
  sandboxToken,
} from "../src/tokens.ts";
import { effectorManifestKey, sandboxEffectorKeySecret, sandboxEffectorObjectsOf } from "../src/sandbox-effector.ts";
import { GIT_PUSH_MANIFEST_KEY, gitPushSecretName } from "../src/git-push.ts";
import type { RepoResources } from "../src/repos.ts";
import type { AttachRequest } from "../src/wire.ts";
import {
  workspaceName,
  type Continuity,
  type PlaceRequest,
  type PlacingWait,
  type ProvisionedRepo,
} from "../src/workspace.ts";
import { answers, fakeConnection, neverOpens } from "./_fake-connection.ts";
import { fakeKube, type FakeCall } from "./_fake-kube.ts";
import { playSandbox } from "./_sandbox-play.ts";
import { waitFor } from "./_fixtures.ts";

/** The watch's word that the pod has a node (ADR-0063, ADR-0064). */
const SCHEDULED = { type: "Scheduled", status: "True", reason: "Scheduled" };
/** The status the watch gives once a Sandbox is serving. */
const READY = { phase: "Ready", podUID: "pod-uid-1" };
/** The Harness's address of the first Sandbox a test provisions: slot 3 of range 2 (ADR-0084). */
const SLOT_ENDPOINT = "http://198.19.1.5:8080";
/** A pod with a node that is not serving yet — what the Ready budget measures. */
const PENDING = { phase: "Pending" };

/**
 * The port, with `provision` taking the whole request and running the two waits in sequence, as a
 * Workspace does — `placing`, then `provisioning` (ADR-0064) — so a test about what the CR carries
 * or how Ready is judged reads as one call. The tests of the waits themselves use `kubePort`.
 */
function kubeSandbox(opts: KubeSandboxOptions = {}) {
  const port = kubePort(opts);
  return {
    ...port,
    async provision(req: PlaceRequest) {
      await port.place(req, { onWait: () => {} });
      return port.provision(req.name);
    },
  };
}

const stops: Array<() => void> = [];
after(() => stops.forEach((stop) => stop()));

/**
 * A scripted status the way the Pod watch reads it for a pod that has a node: a script that says
 * nothing about scheduling is about what comes AFTER it (the Ready wait, ADR-0064), so it gets
 * `Scheduled=True` — the placing tests script their own `Scheduled`.
 */
function placed(status: object): object {
  const conditions = (status as { conditions?: Array<{ type: string }> }).conditions ?? [];
  if (conditions.some((c) => c.type === "Scheduled")) return status;
  return { ...status, conditions: [...conditions, SCHEDULED] };
}

/**
 * The fake API server with agent-sandbox, the kubelet and the cache agent played: every Sandbox APPLIED is answered by each status
 * in `script`, one watch event apiece, in order — `[READY]` unless a test says otherwise, `[]` for
 * a cluster that never answers. `exec` is what the port is wired with (the client, the watch,
 * and a fake Harness for the attach); `calls` is every write the port made.
 */
function cluster(script: object[] = [READY], harness?: (req: AttachRequest, auth: string | null) => Response) {
  const api = fakeKube();
  const client = kubeClient({ baseUrl: "https://kube.test", fetch: api.fetch, token: async () => api.token });
  const watch = watchSandboxes(client, { namespace: "default", backoffMs: 5 });
  stops.push(() => watch.stop());
  api.onWrite((plural, obj, call) => {
    if (plural !== "sandboxes" || call.contentType !== "application/apply-patch+yaml") return;
    const name = obj.metadata.name;
    void (async () => {
      for (const status of script) {
        await new Promise((r) => setTimeout(r, 1));
        playSandbox(api, name, placed(status));
      }
    })();
  });
  const attaches: Array<{ url: string; body: AttachRequest; auth: string | null }> = [];
  const harnessFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const body = JSON.parse(String(init.body)) as AttachRequest;
    const auth = new Headers(init.headers).get("authorization");
    attaches.push({ url: String(input), body, auth });
    if (harness) return harness(body, auth);
    const repos = Object.fromEntries(body.slots.map((s) => [s.slot, `/work/${s.slot}`]));
    const bases = Object.fromEntries(body.slots.map((s) => [s.slot, s.ref ?? "main"]));
    return Response.json({ repos, bases });
  }) as typeof fetch;
  return { api, calls: api.writes, attaches, exec: { client, watch, harnessFetch, fence: FENCE } };
}

/** The Instance's Custodian, played (ADR-0084): each slot's rules are live at once. Each Sandbox is
 * on the Fence; `sandbox-kube-fence.test.ts` pins what the Fence adds. */
const LIVE: CustodianClient = {
  dialToken: "dial",
  pods: async () => [{ pod: "c-1", address: "10.0.0.11", node: "w1", ready: true }],
  podOn: async () => "10.0.0.11",
  reports: async () => [{ pod: "c-1", status: { active: null, present: false } }],
  makeLive: async () => "v1",
};
const FENCE_RANGES = { segment: FENCE_SEGMENT, placeholders: FENCE_PLACEHOLDERS };
const UPSTREAM = issueCa("upstream roots").cert;
const FENCE = {
  range: 2,
  ranges: FENCE_RANGES,
  custodian: LIVE,
  upstream: async () => UPSTREAM,
  caBundle: async () => undefined,
};

/** Every provision writes more than its CR — its Fence objects after it (ADR-0084; owned from birth
 * — ADR-0001), so "the CR" is the apply of a Sandbox, never simply a write. */
const applies = (calls: FakeCall[], plural: string): any[] =>
  calls
    .filter((c) => c.contentType === "application/apply-patch+yaml" && c.target.startsWith(`${plural}/`))
    .map((c) => c.body);
const crOf = (calls: FakeCall[]): any => {
  const cr = applies(calls, "sandboxes")[0];
  return cr === undefined ? undefined : { ...cr, spec: podParts(cr) };
};

/**
 * The parts of the pod that a Sandbox CR's template composes (ADR-0001), one key each, so a test
 * reads the part it is about: the Harness container's own fields (`image`, `env`, `volumeMounts`
 * without the Repo and `/dev/shm` mounts, ...), the containers beside it (`sidecars`), the pod's
 * fields, the Repo keys, the `/dev/shm` size, the push Secrets projected into the Sandbox Effector,
 * and the attachment with its nameserver.
 */
function podParts(cr: any): any {
  const pod = cr.spec.podTemplate.spec;
  const [harness, ...sidecars] = pod.containers;
  const repoVolume = (v: { name: string; hostPath?: unknown }) =>
    v.name.startsWith("repo-") && v.hostPath !== undefined;
  const shm = pod.volumes.find((v: { name: string }) => v.name === "shm");
  const git = pod.volumes.flatMap((v: any) =>
    (v.projected?.sources ?? []).flatMap((src: any) =>
      src.secret?.items?.[0]?.path?.startsWith("@git/") ? [{ name: src.secret.name }] : [],
    ),
  );
  const network = cr.spec.podTemplate.metadata.annotations["v1.multus-cni.io/default-network"];
  return {
    ...Object.fromEntries(
      ["image", "command", "env", "envFrom", "securityContext", "resources"].flatMap((k) =>
        harness[k] !== undefined ? [[k, harness[k]]] : [],
      ),
    ),
    volumeMounts: harness.volumeMounts.filter(
      (m: { name: string; mountPath: string }) => !m.name.startsWith("repo-") && m.mountPath !== "/dev/shm",
    ),
    volumes: pod.volumes
      .filter((v: { name: string }) => !repoVolume(v as never) && v.name !== "shm")
      .map((v: any) =>
        v.projected
          ? {
              ...v,
              projected: {
                ...v.projected,
                sources: v.projected.sources.filter((src: any) => !src.secret?.items?.[0]?.path?.startsWith("@git/")),
              },
            }
          : v,
      ),
    sidecars,
    initContainers: pod.initContainers,
    podResources: pod.resources,
    priorityClassName: pod.priorityClassName,
    fsGroup: pod.securityContext.fsGroup,
    ...(pod.nodeSelector ? { nodeSelector: pod.nodeSelector } : {}),
    ...(pod.tolerations ? { tolerations: pod.tolerations } : {}),
    ...(pod.runtimeClassName ? { runtimeClassName: pod.runtimeClassName } : {}),
    repos: pod.volumes.filter(repoVolume).map((v: { name: string }) => ({ key: v.name.slice("repo-".length) })),
    ...(shm ? { shmSize: shm.emptyDir.sizeLimit } : {}),
    ...(git.length ? { gitCredentials: git } : {}),
    network: { attachment: network.slice(network.indexOf("/") + 1), nameserver: pod.dnsConfig.nameservers[0] },
  };
}

/** The mounted `jr2-images` map (ADR-0038) as a real file — the port reads it per provision. */
async function mkImages(refs: unknown): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "jr2-images-"));
  const path = join(dir, "images.json");
  await writeFile(path, JSON.stringify(refs));
  return path;
}

/** A docker context on disk and the map key it hashes to. Since ADR-0049 an image is a `file:` URL
 * and the map is keyed by content digest, so a fixture image has to be a real directory — which is
 * the point: the port computes the key the same way `jr2 up` did, with no path table between them. */
async function mkContext(from: string): Promise<{ url: string; key: string }> {
  const dir = await mkdtemp(join(tmpdir(), "jr2-ctx-"));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "Dockerfile"), `FROM ${from}\n`);
  return { url: pathToFileURL(dir).href, key: await imageContextDigest(dir) };
}

const RUST = await mkContext("rust:1");
const BARE = await mkContext("node:24-slim");
const DEV = await mkContext("debian:12");
const GOLANG = await mkContext("golang:1.23");

const REFS = {
  harness: "jr2-harness:h00",
  custodian: "envoy:c00",
  sandbox: { default: "jr2-sandbox-inst-default:d00", [RUST.key]: "jr2-sandbox-inst-rust:r00" },
};

/** How every seat that holds jr2's runtime mounts it (ADR-0037): the harness image's own
 * `/opt/jr2`, by subPath of the image volume, and read-only — an image volume is read-only anyway,
 * and saying so keeps the mount's meaning in the CR rather than in the volume type. */
const RUNTIME_AT_OPT = { name: "runtime", mountPath: "/opt/jr2", subPath: "opt/jr2", readOnly: true };

/** The Repo-resource port (ADR-0051) as a recorder: what a provision asked it to ensure, in order.
 * `bind` is the boot's statement of a spec and refuses: a provision that restated a bound Repo
 * would flip the resource between two Machines' spellings on every run. */
function fakeRepos() {
  const ensured: Array<{ url: string; identity: string; key: string; bound: boolean }> = [];
  const port: RepoResources = {
    async bind(repo) {
      throw new Error(`a provision must not bind ${repo.key}: only the boot states a Repo's spec`);
    },
    async ensure(repo) {
      ensured.push(repo);
    },
    async reconcileBound() {},
    async list() {
      return [];
    },
  };
  return { port, ensured };
}

/** The mounted `jr2-held` ConfigMap (ADR-0059) as a real directory — the port reads the manifest of
 * the Workspace it provisions per provision. Each pod named holds `manifest`; by default, the
 * root Workspace of the two workflows these tests run. */
async function mkHeld(
  manifest: HeldManifest,
  pods: Array<{ workflow: string; route: PlacementRoute; manifest?: HeldManifest }> = [
    { workflow: "w", route: [] },
    { workflow: "coding", route: [] },
  ],
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "jr2-held-"));
  for (const pod of pods) {
    await writeFile(join(dir, `held-${workspaceHeldPod(pod)}.json`), JSON.stringify(pod.manifest ?? manifest));
  }
  return dir;
}

const NOTHING_HELD = await mkHeld(EMPTY_HELD);

/** Everything a provision needs beyond the images map: each Sandbox is on the Fence, so its slot
 * Secret (and therefore a signing key) and its manifest are not optional — and every
 * provision names Repos whose resources it must ensure, so neither is the Repo-resource port. */
const provisionable = {
  signingKey: Buffer.from("k"),
  heldDir: NOTHING_HELD,
  repos: fakeRepos().port,
};

/** One bound slot, as every provision that is not about Repos names it (ADR-0051). */
const APP_URL = "https://example.test/app.git";
const APP_KEY = repoKey(APP_URL);
const app: ProvisionedRepo = { slot: "app", url: APP_URL, perRun: false };
const withApp = { repos: [app], route: [] as PlacementRoute, path: "ws" };

/** The CPU hints every Harness container carries (ADR-0060): its own `limits.cpu`, whole cpus. */
const CPU_HINTS = ["JR2_CPUS", "OMP_NUM_THREADS", "PYTHON_CPU_COUNT", "GOMAXPROCS"].map((name) => ({
  name,
  valueFrom: { resourceFieldRef: { resource: "limits.cpu", divisor: "1" } },
}));

test("the Instance's `sandbox` placement rides the CR verbatim; absent, the CR says nothing (ADR-0052)", async () => {
  const placement = {
    nodeSelector: { pool: "agents" },
    tolerations: [{ key: "gpu", operator: "Exists" as const, effect: "NoSchedule" as const }],
  };
  const placed = cluster();
  const port = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, placement, ...placed.exec });
  await port.provision({ name: "sb-p", runId: "run-1", workflow: "coding", ...withApp });
  const spec = crOf(placed.calls).spec;
  // Raw pod-spec shapes, copied into the pod template with nothing merged in — the template's own soft
  // affinity toward nodes holding the caches is a preference, and never meets these requirements.
  assert.deepEqual(spec.nodeSelector, { pool: "agents" });
  assert.deepEqual(spec.tolerations, [{ key: "gpu", operator: "Exists", effect: "NoSchedule" }]);

  const bare = cluster();
  const unplaced = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...bare.exec });
  await unplaced.provision({ name: "sb-u", runId: "run-2", workflow: "coding", ...withApp });
  assert.ok(!("nodeSelector" in crOf(bare.calls).spec), "no key at all — wherever an ordinary pod lands");
  assert.ok(!("tolerations" in crOf(bare.calls).spec));
});

test("provision applies the labeled CR naming its Repos by cache key, gates on Ready", async () => {
  const { exec, calls, api } = cluster([PENDING, PENDING, READY]);
  const port = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...exec });

  const { endpoint } = await port.provision({
    name: "sb-1",
    runId: "run-9",
    workflow: "coding",
    ...withApp,
    path: "review/item #7/ws",
  });
  assert.equal(endpoint, SLOT_ENDPOINT);
  // Waited on WATCH EVENTS (ADR-0063): the Sandbox was never read by name, and no Pod ever was.
  assert.deepEqual(
    api.calls.filter((c) => c.method === "GET" && c.target.includes("/")),
    [],
    "no get, no poll — the watches carried every status",
  );
  // Written the ADR-0063 way: server-side apply as field manager jr2, forced.
  const write = calls.find((c) => c.target === "sandboxes/sb-1")!;
  assert.equal(write.contentType, "application/apply-patch+yaml");
  assert.deepEqual(write.query, { fieldManager: "jr2", force: "true" });

  const applied = crOf(calls);
  assert.equal(applied.metadata.name, "sb-1");
  // The run, the Workflow and the path's selector form as labels; the exact path and the hold mark
  // as annotations (ADR-0012, ADR-0021): what `jr2 workspace` reads with no Orchestrator.
  assert.deepEqual(applied.metadata.labels, {
    "jr2.dev/run": "run-9",
    "jr2.dev/workflow": "coding",
    "jr2.dev/workspace": "review-item--7-ws",
  });
  assert.deepEqual(applied.metadata.annotations, {
    "jr2.dev/workspace-path": "review/item #7/ws",
    "jr2.dev/hold": "held",
  });
  // No `image` on the request (the wrapper named none) → `images/default` (ADR-0037's middle
  // leg), resolved from the map.
  assert.equal(applied.spec.image, "jr2-sandbox-inst-default:d00");
  // The Repos, by cache key (ADR-0051): the composition mounts each node cache read-only at
  // `/repos/<key>`, places the pod near it, and declares the Repo readiness gate — so the spec names
  // them and mounts nothing for them. No PVC anywhere: the cache is the node's, not a volume.
  assert.deepEqual(applied.spec.repos, [{ key: APP_KEY }]);
  // The worktree root is a writable POD volume. Proven necessary on kind: every jr2-owned seat runs
  // as an unprivileged uid, so a work dir owned by the image (or absent) makes every `attach` fail
  // with "mkdir /work: permission denied" — and `/work` is what all three containers share
  // (ADR-0005), so a human's `kubectl exec` sees the Agent's own files.
  assert.deepEqual(applied.spec.volumeMounts, [
    { name: "work", mountPath: "/work" },
    // jr2's runtime, read-only in the container where the Agent has code execution.
    RUNTIME_AT_OPT,
    // The Harness folder (ADR-0005, ADR-0085), the Harness container's alone, under `/run/jr2`,
    // which no confined child can read (ADR-0076): its conversations (ADR-0031), the socket of a
    // person's shell, and its TMPDIR, the whole output of a long bash call, each a folder of it.
    { name: "harness", mountPath: "/run/jr2/harness" },
    // The trust files of the pod's CA (ADR-0059, ADR-0084): the Custodian ends TLS at jr2's own
    // name with a leaf of it, so each Harness pod trusts it, whether or not it holds a secret.
    { name: "ca", mountPath: "/etc/jr2/ca", readOnly: true },
    // Its Stand-ins, as files no confined child can read (ADR-0076, C1).
    { name: "harness-credentials", mountPath: "/run/jr2", readOnly: true },
  ]);
  // Then the trust and the Harness's Stand-ins. The Custodian is outside the pod (ADR-0084): no
  // volume of it here.
  assert.deepEqual(
    applied.spec.volumes.map((v: { name: string }) => v.name),
    ["work", "runtime", "harness", "ca", "harness-credentials"],
  );
  assert.deepEqual(applied.spec.volumes.slice(0, 3), [
    { name: "work", emptyDir: {} },
    // The KIT's image, mounted as a volume (ADR-0037): no pull policy of its own, so the kubelet
    // treats the ref exactly as it treats the same ref on a container.
    { name: "runtime", image: { reference: "jr2-harness:h00" } },
    // One emptyDir: a Harness restart inside the pod keeps its conversations, and a pod that is
    // gone takes them with it — that Workspace is Lost (ADR-0021, ADR-0031). One, not three: in the
    // Kata case each emptyDir on disk is a block device whose metadata costs the node's disk.
    { name: "harness", emptyDir: {} },
  ]);
  // No mount takes a folder of an emptyDir with subPath (ADR-0085): on jr2's RuntimeClass it would
  // be a folder of the node, not of the guest's block device.
  const emptyDirs = new Set(
    applied.spec.volumes.filter((v: { emptyDir?: unknown }) => v.emptyDir).map((v: { name: string }) => v.name),
  );
  for (const c of [
    { volumeMounts: applied.spec.volumeMounts },
    ...applied.spec.sidecars,
    ...applied.spec.initContainers,
  ]) {
    for (const m of c.volumeMounts ?? []) {
      assert.ok(!(emptyDirs.has(m.name) && m.subPath !== undefined), `${m.name} is an emptyDir mounted with subPath`);
    }
  }
  assert.ok(!JSON.stringify(applied).includes("persistentVolumeClaim"), "no source PVC — the cache is per node");
});

test("a Sandbox's Harness persists its conversations to an emptyDir no other container mounts (ADR-0031)", async () => {
  const { exec, calls } = cluster();
  const port = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...exec });
  await port.provision({ name: "sb-conv", runId: "r", workflow: "w", user: RUST.url, ...withApp });

  const applied = crOf(calls);
  // Told where, by the env the Harness reads — mechanism, so it comes after `harness.env`.
  assert.ok(
    applied.spec.env.some(
      (e: { name: string; value?: string }) =>
        e.name === "JR2_CONVERSATIONS_DIR" && e.value === "/run/jr2/harness/conversations",
    ),
  );
  // CR-level volumeMounts are the Harness container's (the pod template's contract); every other
  // container — the User Container, the preflight — mounts it nowhere.
  assert.ok(applied.spec.volumeMounts.some((m: { name: string }) => m.name === "harness"));
  for (const c of [...applied.spec.sidecars, ...applied.spec.initContainers]) {
    assert.ok(
      !(c.volumeMounts ?? []).some((m: { name: string }) => m.name === "harness"),
      `${c.name} must not read an Agent's history`,
    );
    // Nor the Harness's Stand-ins: the User Container gets no credential at all (ADR-0005, ADR-0076).
    assert.ok(
      !(c.volumeMounts ?? []).some((m: { name: string }) => m.name === "harness-credentials"),
      `${c.name} must not read the Harness's Stand-ins`,
    );
  }
});

test("the Kata case puts the Sandbox on jr2's RuntimeClass; the node's-kernel case names none (ADR-0085)", async () => {
  const kata = cluster();
  await kubeSandbox({
    imagesPath: await mkImages(REFS),
    ...provisionable,
    ...kata.exec,
    runtimeClassName: "kata-jr2",
  }).provision({ name: "sb-kata", runId: "r", workflow: "w", ...withApp });
  assert.equal(crOf(kata.calls).spec.runtimeClassName, "kata-jr2");
  const node = cluster();
  await kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...node.exec }).provision({
    name: "sb-node",
    runId: "r",
    workflow: "w",
    ...withApp,
  });
  assert.equal(crOf(node.calls).spec.runtimeClassName, undefined);
});

test("the template holds the pod's isolation baseline, as applied: agent-sandbox adds nothing to it (ADR-0001, ADR-0005, ADR-0063, ADR-0084)", async () => {
  // The CR as the port sends it, not the parts above: agent-sandbox makes the pod from this
  // template and changes nothing in its spec, so each part of the baseline must be here.
  const placed = cluster();
  // The nodes that hold the Repo's cache now (ADR-0052): w2 and w1, and w3 that holds none.
  placed.api.seed("repos", {
    metadata: { name: APP_KEY },
    status: {
      nodes: [
        { node: "w2", present: true },
        { node: "w3", present: false },
        { node: "w1", present: true },
      ],
    },
  } as never);
  const before = Date.now();
  await kubeSandbox({
    imagesPath: await mkImages(REFS),
    ...provisionable,
    ...placed.exec,
    runtimeClassName: "kata-jr2",
  }).provision({ name: "sb-base", runId: "r", workflow: "w", user: "ghcr.io/acme/sshd:1", ...withApp });
  const cr = applies(placed.calls, "sandboxes")[0];

  // On the CR: no Service, and the end at the shutdown time, 30 minutes on (ADR-0001, ADR-0021).
  assert.equal(cr.spec.service, false);
  assert.equal(cr.spec.shutdownPolicy, "Delete");
  const end = Date.parse(cr.spec.shutdownTime);
  assert.ok(end >= before + 30 * 60_000 && end <= Date.now() + 30 * 60_000, "the first Lease: 30 minutes on");

  const { metadata, spec } = cr.spec.podTemplate;
  // What the Pod watch selects by, and who composed the pod (ADR-0063).
  assert.deepEqual(metadata.labels, {
    "app.kubernetes.io/managed-by": "jr2-orchestrator",
    "sandbox.jr2.dev/name": "sb-base",
  });
  // No autoscaler takes the pod away (ADR-0021), and the slot's attachment is its only network (ADR-0084).
  assert.deepEqual(metadata.annotations, {
    "cluster-autoscaler.kubernetes.io/safe-to-evict": "false",
    "karpenter.sh/do-not-disrupt": "true",
    "v1.multus-cni.io/default-network": "default/jr2-fence-3",
  });

  // The hardening at the host boundary (ADR-0001, ADR-0005).
  assert.equal(spec.automountServiceAccountToken, false, "no ServiceAccount token reaches an Agent");
  assert.ok(!("shareProcessNamespace" in spec), "the Agent cannot read another container's /proc");
  assert.deepEqual(spec.securityContext.seccompProfile, { type: "RuntimeDefault" });
  assert.ok(!("runAsNonRoot" in spec.securityContext), "the User Container may run root (ADR-0005)");
  const hardened = (c: { name: string; securityContext?: any }) => {
    assert.equal(c.securityContext?.runAsNonRoot, true, `${c.name}: runAsNonRoot`);
    assert.equal(c.securityContext?.allowPrivilegeEscalation, false, `${c.name}: no privilege escalation`);
    assert.deepEqual(c.securityContext?.capabilities?.drop, ["ALL"], `${c.name}: drops every capability`);
    assert.deepEqual(c.securityContext?.seccompProfile, { type: "RuntimeDefault" }, `${c.name}: RuntimeDefault`);
  };
  assert.deepEqual(
    spec.containers.map((c: { name: string }) => c.name),
    ["harness", "user"],
  );
  for (const c of spec.containers) if (c.name !== "user") hardened(c);
  assert.ok(spec.initContainers.length > 0);
  for (const c of spec.initContainers) hardened(c);

  // The Harness's exec probes (ADR-0063, ADR-0084): no probe of the kubelet reaches a pod on the
  // Fence over the network.
  const harness = spec.containers[0];
  assert.ok(harness.startupProbe.exec.command.length > 0);
  assert.equal(harness.startupProbe.failureThreshold, 600);
  assert.equal(harness.startupProbe.periodSeconds, 1);
  assert.deepEqual(harness.readinessProbe.exec.command, harness.startupProbe.exec.command);
  assert.equal(harness.readinessProbe.periodSeconds, 10);
  assert.ok(!("httpGet" in harness.startupProbe) && !("httpGet" in harness.readinessProbe));
  assert.deepEqual(harness.ports, [{ name: "http", containerPort: 8080, protocol: "TCP" }]);
  assert.equal(harness.terminationMessagePolicy, "FallbackToLogsOnError");

  // Restart in place (ADR-0021); the Repo gate (ADR-0051); toward the nodes with the cache (ADR-0052).
  assert.equal(spec.restartPolicy, "Always");
  assert.deepEqual(spec.readinessGates, [{ conditionType: "jr2.dev/repos" }]);
  assert.deepEqual(spec.affinity, {
    nodeAffinity: {
      preferredDuringSchedulingIgnoredDuringExecution: ["w1", "w2"].map((node) => ({
        weight: 1,
        preference: { matchFields: [{ key: "metadata.name", operator: "In", values: [node] }] },
      })),
    },
  });
  // On the Fence, the uplink's nameserver alone (ADR-0084).
  assert.equal(spec.dnsPolicy, "None");
  assert.deepEqual(spec.dnsConfig, {
    nameservers: ["198.19.0.1"],
    searches: [],
    options: [{ name: "ndots", value: "1" }],
  });
  assert.equal(spec.runtimeClassName, "kata-jr2");

  // With no Repo: no gate, since nothing would set it, and no affinity; with no RuntimeClass, none.
  const bare = cluster();
  await kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...bare.exec }).provision({
    name: "sb-bare",
    runId: "r",
    workflow: "w",
    repos: [],
    route: [],
    path: "ws",
  });
  const bareSpec = applies(bare.calls, "sandboxes")[0].spec.podTemplate.spec;
  assert.ok(!("readinessGates" in bareSpec));
  assert.ok(!("affinity" in bareSpec));
  assert.ok(!("runtimeClassName" in bareSpec));
  assert.equal(bareSpec.automountServiceAccountToken, false);
});

test("two slots spelling one repository are ONE CR entry; two repositories are two", async () => {
  const { exec, calls } = cluster();
  const port = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...exec });
  await port.provision({
    name: "sb-two",
    runId: "r",
    workflow: "w",
    route: [],
    path: "ws",
    repos: [
      { slot: "app", url: "git@github.com:acme/app.git", perRun: false },
      { slot: "same", url: "https://github.com/acme/app", perRun: false },
      { slot: "docs", url: "https://github.com/acme/handbook.git", perRun: false },
    ],
  });
  assert.deepEqual(crOf(calls).spec.repos, [
    // One cache, however many slots borrow from it.
    { key: repoKey("https://github.com/acme/app") },
    { key: repoKey("https://github.com/acme/handbook.git") },
  ]);
});

test("the Harness arrives at POD time: an /opt/jr2 image volume and a command override", async () => {
  // ADR-0037's whole mechanism, in one CR. There is NO build-time wrap: the primary container runs
  // the user's image byte-for-byte, and everything jr2 needs from it arrives beside it.
  const { exec, calls } = cluster();
  const port = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...exec });
  await port.provision({ name: "sb-inj", runId: "r", workflow: "w", image: RUST.url, ...withApp });

  const applied = crOf(calls);
  // The one thing jr2 takes from the image. A container has one command and it must be the
  // Harness's, or the pod template's Ready probe and restart semantics are lies.
  // `tini` is PID 1 (ADR-0061): a tree the memory guard kills leaves no zombies. A confined child
  // can still signal the Harness below Landlock ABI 6 (ADR-0076): no core file, and no inspector
  // on SIGUSR1.
  assert.deepEqual(applied.spec.command, [
    "/opt/jr2/bin/tini",
    "--",
    "/opt/jr2/bin/effector",
    "nocore",
    "--harness-env",
    "--",
    "/opt/jr2/bin/node",
    "--disable-sigusr1",
    "/opt/jr2/src/main.ts",
  ]);

  // The runtime rides the KIT's image, mounted — nothing copies it, so no init step populates it.
  const runtime = applied.spec.volumes.find((v: { name: string }) => v.name === "runtime");
  assert.deepEqual(runtime, { name: "runtime", image: { reference: "jr2-harness:h00" } });
  assert.deepEqual(
    applied.spec.initContainers.map((c: { name: string }) => c.name),
    ["preflight"],
    "one init step: the probe",
  );
  const [preflight] = applied.spec.initContainers;

  // The probe runs in the USER'S image — that is what proves a registry ref, whose first
  // appearance is this provision, before the Harness container starts rather than mid-turn.
  assert.equal(preflight.name, "preflight");
  assert.equal(preflight.image, "jr2-sandbox-inst-rust:r00");
  assert.deepEqual(preflight.volumeMounts, [RUNTIME_AT_OPT]);
  const script = preflight.command.at(-1);
  assert.match(script, /git config --global safe\.directory "\*"/, "git on PATH and a writable HOME");
  assert.match(script, /\/opt\/jr2\/bin\/node -e ""/, "the glibc floor — where musl dies");
  assert.match(script, /\brg --version/, "UNQUALIFIED: it proves rg resolves through PATH");
  assert.match(script, /export PATH="\$PATH:\/opt\/jr2\/bin"/, "APPENDED, never prepended");
  assert.match(script, /ADR-0037/, "the failure names the fix, not `node did not execute`");

  // The jr2-owned init step carries the hardened context itself: the pod template carries init
  // containers verbatim (ADR-0001), so nothing else would supply one.
  for (const c of applied.spec.initContainers) {
    assert.equal(c.securityContext.runAsNonRoot, true, `${c.name} runs non-root`);
    assert.deepEqual(c.securityContext.capabilities, { drop: ["ALL"] });
  }
});

test("a registry ref is deployed-never-built: it passes through verbatim, in either seat", async () => {
  // ADR-0037's second origin. jr2 never built it, so jr2 has no ref to look up — and never labels,
  // sweeps, or preflights it at converge. Its pull is the cluster's own.
  const { exec, calls } = cluster();
  const port = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...exec });
  await port.provision({
    name: "sb-ref",
    runId: "r",
    workflow: "w",
    image: "ghcr.io/acme/toolchain:2024-11",
    user: "ghcr.io/acme/sshd:1",
    ...withApp,
  });

  const applied = crOf(calls);
  assert.equal(applied.spec.image, "ghcr.io/acme/toolchain:2024-11");
  // The preflight still runs against it — that is the whole point: a ref's first appearance is a
  // provision, so this is the only moment the floor can be proven at all.
  assert.equal(applied.spec.initContainers[0].image, "ghcr.io/acme/toolchain:2024-11");
  assert.equal(applied.spec.sidecars[0].image, "ghcr.io/acme/sshd:1");
});

test("the User Container is the zero-contract seat: own entrypoint, /work, and NOTHING else", async () => {
  const { exec, calls } = cluster();
  const port = kubeSandbox({
    imagesPath: await mkImages(REFS),
    ...provisionable,
    ...exec,
    caBundle: true,
    env: [{ name: "MODEL", value: "x" }],
    envFrom: [{ secretRef: { name: "anthropic" } }],
  });
  await port.provision({ name: "sb-user", runId: "r", workflow: "w", user: RUST.url, ...withApp });

  const applied = crOf(calls);
  const user = applied.spec.sidecars.find((s: { name: string }) => s.name === "user");
  // Everything jr2 could have forwarded and deliberately did not (ADR-0005): every key would be a
  // crack in "jr2 puts nothing in it". No command, so the image's own entrypoint runs untouched.
  assert.deepEqual(user, {
    name: "user",
    image: "jr2-sandbox-inst-rust:r00",
    // The one exception and its halves: the worktrees, the RO caches their `--shared` clones
    // resolve objects from (ADR-0004/0051) — /work without /repos/<key> is a checkout with every
    // borrowed object missing — and the runtime volume, because `origin`'s fetch url is a program
    // on it (ADR-0053), so /work without /opt/jr2 is a checkout whose `git fetch` dies. Mounted by
    // the volume NAME the pod template defines per key. Still no env: `ext::` names the program by
    // absolute path, and safe.directory stays the image's own line (ADR-0005).
    volumeMounts: [
      { name: "work", mountPath: "/work" },
      RUNTIME_AT_OPT,
      { name: `repo-${APP_KEY}`, mountPath: `/repos/${APP_KEY}`, readOnly: true },
    ],
  });
  // And no securityContext, which is how the pod template states the exemption: root is allowed here.
  assert.ok(!("securityContext" in user), "the seat jr2 does not own is not hardened by jr2");

  // Absent → the Harness container alone.
  const { exec: e2, calls: c2 } = cluster();
  await kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...e2 }).provision({
    name: "sb-nouser",
    runId: "r",
    workflow: "w",
    ...withApp,
  });
  assert.deepEqual(
    crOf(c2).spec.sidecars.map((s: { name: string }) => s.name),
    [],
    "no default User Container — the seat's identity is what jr2 does not own",
  );
});

test("an image that declares no USER gets ADR-0037's fallback seat, in BOTH places it runs", async () => {
  // The recorded `""` is what the converge's `docker inspect` saw (images.ts) — a fact a provision
  // cannot ask for itself. jr2 supplies a uid ONLY here: everywhere else the image's own USER
  // decides its seat (ADR-0005), and this is the one case where the image chose nothing and the
  // alternative is root, which the hardened context refuses.
  const bare = {
    ...REFS,
    sandbox: { ...REFS.sandbox, [BARE.key]: "jr2-sandbox-inst-bare:b00" },
    sandboxUser: { [BARE.key]: "" },
  };
  const { exec, calls } = cluster();
  await kubeSandbox({ imagesPath: await mkImages(bare), ...provisionable, ...exec }).provision({
    name: "sb-bare",
    runId: "r",
    workflow: "w",
    image: BARE.url,
    ...withApp,
  });

  const applied = crOf(calls);
  assert.equal(applied.spec.securityContext.runAsUser, 1000);
  assert.equal(applied.spec.securityContext.runAsNonRoot, true, "the fallback is a uid, not a loosening");
  // A writable HOME is part of ADR-0037's floor, and uid 1000 on a stranger's base has no home at
  // all — so jr2 supplies one as a pod volume rather than expecting a layer for it.
  assert.deepEqual(applied.spec.env[0], { name: "HOME", value: "/home/jr2" });
  assert.ok(applied.spec.volumes.some((v: { name: string }) => v.name === "home"));
  assert.ok(
    applied.spec.volumeMounts.some(
      (m: { name: string; mountPath: string }) => m.name === "home" && m.mountPath === "/home/jr2",
    ),
  );

  // The probe runs in the SAME seat, or it proved a different uid's $HOME and proved nothing.
  const preflight = applied.spec.initContainers[0];
  assert.equal(preflight.securityContext.runAsUser, 1000);
  assert.deepEqual(preflight.env, [{ name: "HOME", value: "/home/jr2" }]);
  assert.deepEqual(preflight.volumeMounts.at(-1), { name: "home", mountPath: "/home/jr2" });

  // And an image that DID declare one keeps its own environment, dotfiles included: no uid, no
  // HOME, no home volume anywhere in the CR.
  const { exec: e2, calls: c2 } = cluster();
  await kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...e2 }).provision({
    name: "sb-own",
    runId: "r",
    workflow: "w",
    image: RUST.url,
    ...withApp,
  });
  const own = crOf(c2);
  assert.equal(own.spec.securityContext.runAsUser, undefined, "jr2 sets runAsUser nowhere else");
  assert.ok(!own.spec.env.some((e: { name: string }) => e.name === "HOME"));
  assert.ok(!own.spec.volumes.some((v: { name: string }) => v.name === "home"));
});

test("the Harness hears the Workspace's projectContext in JR2_PROJECT_CONTEXT, worktree by default, and harness.env cannot change it (ADR-0062)", async () => {
  const envFor = async (projectContext?: "worktree" | "workspace"): Promise<string | undefined> => {
    const { exec, calls } = cluster();
    const port = kubeSandbox({
      imagesPath: await mkImages(REFS),
      ...provisionable,
      ...exec,
      env: [{ name: "JR2_PROJECT_CONTEXT", value: "workspace" }],
    });
    await port.provision({
      name: "sb",
      runId: "r",
      workflow: "w",
      ...withApp,
      ...(projectContext !== undefined ? { projectContext } : {}),
    });
    const all = crOf(calls).spec.env.filter((e: { name: string }) => e.name === "JR2_PROJECT_CONTEXT");
    // Kubernetes takes the last entry of a name: jr2's comes after harness.env's.
    return all.at(-1)?.value;
  };
  assert.equal(await envFor(), "worktree");
  assert.equal(await envFor("worktree"), "worktree");
  assert.equal(await envFor("workspace"), "workspace");
});

test("an image whose record names a user context folder gets it mounted read-only from the image itself, and the Harness hears where (ADR-0062)", async () => {
  const dir = "/home/node/.pi/agent";
  const refs = {
    ...REFS,
    sandbox: { ...REFS.sandbox, [DEV.key]: "jr2-sandbox-inst-dev:e00" },
    sandboxUser: { [DEV.key]: "1000", [RUST.key]: "1000" },
    sandboxUserContext: { [DEV.key]: dir, [RUST.key]: "" },
  };
  const podFor = async (image: string) => {
    const { exec, calls } = cluster();
    await kubeSandbox({
      imagesPath: await mkImages(refs),
      ...provisionable,
      ...exec,
      env: [{ name: "JR2_USER_CONTEXT", value: "/home/node/.pi/agent" }],
    }).provision({ name: "sb", runId: "r", workflow: "w", image, ...withApp });
    return crOf(calls).spec;
  };
  const spec = await podFor(DEV.url);
  assert.deepEqual(
    spec.volumes.find((v: { name: string }) => v.name === "user-context"),
    { name: "user-context", image: { reference: "jr2-sandbox-inst-dev:e00" } },
    "the Sandbox Image again, the same ref",
  );
  assert.deepEqual(
    spec.volumeMounts.filter((m: { name: string }) => m.name === "user-context"),
    [
      { name: "user-context", mountPath: dir, subPath: "home/node/.pi/agent", readOnly: true },
      { name: "user-context", mountPath: "/run/jr2/user-context", subPath: "home/node/.pi/agent", readOnly: true },
    ],
    "at the image's path, read-only in the HOME, and under /run/jr2, where the Harness and the model read it",
  );
  const announced = spec.env.filter((e: { name: string }) => e.name === "JR2_USER_CONTEXT");
  assert.equal(announced.at(-1).value, dir, "jr2's entry is last, after harness.env's");

  // An image with none, a registry ref, and an image that no record names: no mount, and the
  // Harness hears "", whatever harness.env says.
  for (const image of [RUST.url, "registry.example/app:1", undefined]) {
    const other = await podFor(image as string);
    assert.ok(!other.volumes.some((v: { name: string }) => v.name === "user-context"), String(image));
    assert.ok(!other.volumeMounts.some((m: { name: string }) => m.name === "user-context"), String(image));
    assert.equal(other.env.filter((e: { name: string }) => e.name === "JR2_USER_CONTEXT").at(-1).value, "");
  }
});

test("the pod carries the work group: fsGroup = spec.workGroup ?? 2000", async () => {
  // ADR-0005's ownership half of cross-uid sharing on `/work` (the attach's default ACL is the
  // writability half). The override exists for the image whose sessions already hold a gid of
  // their own — pointing the work group at it costs no rebuild.
  const fsGroupFor = async (workGroup?: number): Promise<number> => {
    const { exec, calls } = cluster();
    const port = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...exec });
    await port.provision({
      name: "sb",
      runId: "r",
      workflow: "w",
      ...withApp,
      ...(workGroup !== undefined ? { workGroup } : {}),
    });
    return crOf(calls).spec.fsGroup;
  };

  assert.equal(await fsGroupFor(), 2000, "the default is convention, never a config key");
  assert.equal(await fsGroupFor(4000), 4000);
});

test("the Sandbox Image chain: the wrapper's context → images/default → the stock Harness", async () => {
  const provisionWith = async (refs: unknown, image?: string): Promise<string> => {
    const { exec, calls } = cluster();
    const port = kubeSandbox({ imagesPath: await mkImages(refs), ...provisionable, ...exec });
    await port.provision({ name: "sb", runId: "r", workflow: "w", ...withApp, ...(image ? { image } : {}) });
    return crOf(calls).spec.image;
  };

  assert.equal(await provisionWith(REFS, RUST.url), "jr2-sandbox-inst-rust:r00", "the wrapper's context wins");
  assert.equal(await provisionWith(REFS), "jr2-sandbox-inst-default:d00", "no image → images/default");
  // The last leg comes out of the MAP, not a `jr2-harness:<kitversion>` literal: in a kit checkout
  // the Harness is a content-addressed tag (ADR-0038) and a literal would name nothing built.
  assert.equal(
    await provisionWith({ harness: "jr2-harness:h00", custodian: "envoy:c00", sandbox: {} }),
    "jr2-harness:h00",
    "no images/default → the stock Harness",
  );
});

test("a context this converge did not build fails the provision with NOTHING applied", async () => {
  // The stale-deployment case (ADR-0049): the Orchestrator's bundle holds a context whose digest is
  // in no map, because the last `jr2 up` predates the Machine edit that named it.
  const { exec, calls } = cluster();
  const port = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...exec });

  await assert.rejects(
    () => port.provision({ name: "sb", runId: "r", workflow: "w", image: GOLANG.url, ...withApp }),
    (err: Error) => {
      assert.match(err.message, /no Sandbox Image for file:/);
      assert.match(err.message, /jr2 up/, "the error names the fix");
      return true;
    },
  );
  // Read-first is what buys this: no token Secret, no CR, nothing for anyone to clean up.
  assert.deepEqual(calls, []);
});

test("a held run whose context the current Assembly dropped fails the provision naming both Assemblies (ADR-0069)", async () => {
  const { exec, calls } = cluster();
  const port = kubeSandbox({
    imagesPath: await mkImages(REFS),
    ...provisionable,
    ...exec,
    currentAssembly: () => "bbbbbbbbbbbb",
  });
  await assert.rejects(
    () =>
      port.provision({
        name: "sb",
        runId: "r",
        workflow: "w",
        image: GOLANG.url,
        assembly: "aaaaaaaaaaaa",
        ...withApp,
      }),
    (err: Error) => {
      assert.match(err.message, /run r is under the held Assembly aaaaaaaaaaaa/);
      assert.match(err.message, /the current Assembly bbbbbbbbbbbb does not carry/);
      return true;
    },
  );
  assert.deepEqual(calls, []);
  // A run under the current Assembly is the stale-deployment case, and names `jr2 up`.
  await assert.rejects(
    () =>
      port.provision({
        name: "sb",
        runId: "r",
        workflow: "w",
        image: GOLANG.url,
        assembly: "bbbbbbbbbbbb",
        ...withApp,
      }),
    /Re-run `jr2 up`/,
  );
});

test("a recorded USER the kubelet would refuse fails the provision by NAME, not by timeout", async () => {
  // The failure this replaces is the worst-shaped one jr2 has: `runAsNonRoot` with no `runAsUser`
  // makes the kubelet resolve the image's USER itself, a non-numeric or root one is
  // CreateContainerConfigError on the `preflight` init container, and a container that never
  // starts has no logs — so the timeout hint dead-ends and 120s burn before anything is said. The
  // converge already recorded the string, so the read-first provision can say it up front.
  const { exec, calls } = cluster();
  const named = {
    ...REFS,
    sandbox: { ...REFS.sandbox, [DEV.key]: "jr2-sandbox-inst-dev:v00" },
    sandboxUser: { [DEV.key]: "dev" },
  };
  const port = kubeSandbox({ imagesPath: await mkImages(named), ...provisionable, ...exec });

  await assert.rejects(
    () => port.provision({ name: "sb", runId: "r", workflow: "w", image: DEV.url, ...withApp }),
    (err: Error) => {
      assert.match(err.message, /`USER dev`/);
      assert.match(err.message, /USER 1000/, "the message names the one-line fix in the caller's Dockerfile");
      return true;
    },
  );
  assert.deepEqual(calls, [], "nothing applied: no token Secret, no CR, nothing to clean up");

  // Root is the same refusal for the other reason, and `uid:gid` is judged on the uid half only.
  const rooted = kubeSandbox({
    imagesPath: await mkImages({ ...named, sandboxUser: { [DEV.key]: "0" } }),
    ...provisionable,
    ...exec,
  });
  await assert.rejects(
    () => rooted.provision({ name: "sb", runId: "r", workflow: "w", image: DEV.url, ...withApp }),
    /`USER 0`/,
  );

  const paired = kubeSandbox({
    imagesPath: await mkImages({ ...named, sandboxUser: { [DEV.key]: "1000:2000" } }),
    ...provisionable,
    ...exec,
  });
  await paired.provision({ name: "sb", runId: "r", workflow: "w", image: DEV.url, ...withApp });
});

test("a Harness that keeps dying before Ready fails the provision BY NAME, with the kubelet's reason", async () => {
  // ADR-0063: the Pod watch reads the Harness container's restarts and last end, so a Harness
  // that dies on start is seen as it happens — not as the rest of a 120s budget.
  const crashing = {
    phase: "Pending",
    harness: { restartCount: 2, lastTerminated: { reason: "Error", exitCode: 1 } },
  };
  const { exec } = cluster([
    PENDING,
    { ...crashing, harness: { restartCount: 1, lastTerminated: { reason: "Error", exitCode: 1 } } },
    crashing,
  ]);
  const port = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, readyTimeoutMs: 60_000, ...exec });
  await assert.rejects(
    () => port.provision({ name: "sb-crash", runId: "r", workflow: "w", ...withApp }),
    (err: Error) => {
      assert.match(err.message, /Sandbox "sb-crash" cannot start: its Harness has ended 2 times/);
      assert.match(err.message, /last: Error, exit 1/, "the kubelet's reason and exit code");
      assert.match(err.message, /kubectl logs sb-crash -c harness --previous/, "where the rest is");
      return true;
    },
  );

  // One restart on the way up is a pod that may still come up.
  const once = cluster([
    { phase: "Pending", harness: { restartCount: 1, lastTerminated: { reason: "OOMKilled", exitCode: 137 } } },
    READY,
  ]);
  const port2 = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...once.exec });
  assert.equal(
    (await port2.provision({ name: "sb-once", runId: "r", workflow: "w", ...withApp })).endpoint,
    SLOT_ENDPOINT,
  );

  // And a memory kill says so, with the fix.
  const oom = cluster([
    { phase: "Pending", harness: { restartCount: 2, lastTerminated: { reason: "OOMKilled", exitCode: 137 } } },
  ]);
  const port3 = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...oom.exec });
  await assert.rejects(
    () => port3.provision({ name: "sb-oom", runId: "r", workflow: "w", ...withApp }),
    /OOMKilled, exit 137.*larger Size/s,
  );

  // The Harness's own last words ride the fault (ADR-0063): the termination message falls back to
  // its last log lines, and they are quoted, not interpreted.
  const said = cluster([
    {
      phase: "Pending",
      harness: {
        restartCount: 2,
        lastTerminated: {
          reason: "Error",
          exitCode: 1,
          message: "starting harness\nError: listen EADDRINUSE: :8080 is taken by another container in the pod\n",
        },
      },
    },
  ]);
  const port4 = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...said.exec });
  await assert.rejects(
    () => port4.provision({ name: "sb-said", runId: "r", workflow: "w", ...withApp }),
    (err: Error) => {
      assert.match(
        err.message,
        /last: Error, exit 1\)\. Its last output:\n {2}starting harness\n {2}Error: listen EADDRINUSE/,
      );
      assert.match(err.message, /kubectl logs sb-said -c harness --previous/);
      return true;
    },
  );
});

test("a brought image that runs as root fails the provision at once, BY NAME, with the USER fix (ADR-0063)", async () => {
  // A registry ref is never inspected (ADR-0037), so a root or non-numeric USER is knowable only
  // from the cluster: the kubelet refuses the preflight with CreateContainerConfigError and it never
  // starts — no log, no termination. The Pod watch reads the waiting reason; the judge reads it.
  const root = 'container has runAsNonRoot and image will run as root (pod: "sb-root_default", container: preflight)';
  const { exec } = cluster([
    PENDING,
    { phase: "Pending", waiting: [{ container: "preflight", reason: "CreateContainerConfigError", message: root }] },
  ]);
  const port = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, readyTimeoutMs: 60_000, ...exec });
  const started = Date.now();
  await assert.rejects(
    () => port.provision({ name: "sb-root", runId: "r", workflow: "w", ...withApp }),
    (err: Error) => {
      assert.match(err.message, /Sandbox "sb-root" cannot start: its image runs as ROOT/);
      assert.match(err.message, /runAsNonRoot and image will run as root/, "the kubelet's words");
      assert.match(err.message, /USER 1000/, "the one-line fix");
      return true;
    },
  );
  // Half the budget: a loaded computer can be slow, and the claim is that the budget is not spent.
  assert.ok(Date.now() - started < 30_000, "at once, not the rest of the budget");

  // The same reason for another cause (a missing Secret key) is not the root fault: no false name.
  const other = cluster([
    {
      phase: "Pending",
      waiting: [{ container: "harness", reason: "CreateContainerConfigError", message: 'secret "x" not found' }],
    },
    READY,
  ]);
  const port2 = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...other.exec });
  assert.equal(
    (await port2.provision({ name: "sb-2", runId: "r", workflow: "w", ...withApp })).endpoint,
    SLOT_ENDPOINT,
  );
});

test("an image name the kubelet cannot use fails at once; a failing pull is named when the budget runs out (ADR-0063)", async () => {
  const bad = cluster([
    {
      phase: "Pending",
      waiting: [
        { container: "preflight", reason: "InvalidImageName", message: 'Failed to apply default image tag "x:"' },
      ],
    },
  ]);
  const port = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, readyTimeoutMs: 60_000, ...bad.exec });
  await assert.rejects(
    () => port.provision({ name: "sb-bad", runId: "r", workflow: "w", ...withApp }),
    /Sandbox "sb-bad" cannot start: container "preflight" InvalidImageName: Failed to apply default image tag/,
  );

  // A pull may recover (a registry blip, node credentials); the pod budget decides, and the
  // expiry says what the kubelet was waiting on instead of guessing at the preflight.
  const pull = cluster([
    {
      phase: "Pending",
      waiting: [{ container: "preflight", reason: "ImagePullBackOff", message: "Back-off pulling image" }],
    },
  ]);
  const port2 = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, readyTimeoutMs: 200, ...pull.exec });
  await assert.rejects(
    () => port2.provision({ name: "sb-pull", runId: "r", workflow: "w", ...withApp }),
    /never reached Ready[\s\S]*container "preflight" is waiting: ImagePullBackOff: Back-off pulling image/,
  );
});

// --- placing (ADR-0064) -----------------------------------------------------------------------

const unplaced = (on: "Unschedulable" | "QuotaExceeded", message: string) => ({
  phase: "Pending",
  conditions: [{ type: "Scheduled", status: "False", reason: on, message }],
});
const NO_MEMORY = "0/3 nodes are available: 3 Insufficient memory.";
const NO_QUOTA = 'pods "sb" is forbidden: exceeded quota: jr2, requested: requests.cpu=500m, used: requests.cpu=2';

test("place(): a Sandbox with no node waits with NO deadline, says each reason once, and ends when scheduled", async () => {
  // agent-sandbox and the scheduler are played by hand: the pod waits longer than the whole Ready budget, which it
  // must not spend — jr2 cannot tell "full now" from "never fits" (ADR-0064).
  const { exec, api } = cluster([]);
  const port = kubePort({ imagesPath: await mkImages(REFS), ...provisionable, readyTimeoutMs: 100, ...exec });
  const waits: PlacingWait[] = [];
  let placed = false;
  const placing = port
    .place({ name: "sb-wait", runId: "r", workflow: "w", ...withApp }, { onWait: (w) => waits.push(w) })
    .then(() => (placed = true));
  await waitFor(() => api.object("sandboxes", "sb-wait") !== undefined);
  // A quota refuses the pod create (no pod exists), then the pod is made and the scheduler finds
  // no node for it.
  playSandbox(api, "sb-wait", unplaced("QuotaExceeded", NO_QUOTA));
  await waitFor(() => waits.length === 1);
  playSandbox(api, "sb-wait", unplaced("Unschedulable", NO_MEMORY));
  await waitFor(() => waits.length === 2);
  // The same reason again (any change of the pod is an event) is no new wait.
  playSandbox(api, "sb-wait", unplaced("Unschedulable", NO_MEMORY));
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(placed, false, "still waiting, well past the Ready budget");
  assert.deepEqual(waits, [
    { on: "quota", message: NO_QUOTA },
    { on: "node", message: NO_MEMORY },
  ]);

  // Scheduled: the wait ends, and the Ready budget starts only now.
  playSandbox(api, "sb-wait", { ...PENDING, conditions: [SCHEDULED] });
  await placing;
  const ready = port.provision("sb-wait");
  setTimeout(() => playSandbox(api, "sb-wait", READY), 50);
  assert.deepEqual(await ready, { endpoint: SLOT_ENDPOINT });
});

test("place(): a Sandbox not yet looked at by the scheduler is no reason — only a False Scheduled is", async () => {
  const { exec } = cluster([
    { phase: "Pending", conditions: [{ type: "Scheduled", status: "Unknown", reason: "SchedulingPending" }] },
    PENDING,
  ]);
  const port = kubePort({ imagesPath: await mkImages(REFS), ...provisionable, ...exec });
  const waits: PlacingWait[] = [];
  await port.place({ name: "sb-fast", runId: "r", workflow: "w", ...withApp }, { onWait: (w) => waits.push(w) });
  assert.deepEqual(waits, []);
});

test("place(): Lost, or deleted, before a node is a failure by name — never a wait (ADR-0021)", async () => {
  const lost = {
    phase: "Lost",
    conditions: [{ type: "Lost", status: "True", reason: "PodDeleted", message: "the pod was deleted" }],
  };
  const { exec } = cluster([unplaced("Unschedulable", NO_MEMORY), lost]);
  const port = kubePort({ imagesPath: await mkImages(REFS), ...provisionable, ...exec });
  await assert.rejects(
    () => port.place({ name: "sb-lost", runId: "r", workflow: "w", ...withApp }, { onWait: () => {} }),
    /Sandbox "sb-lost" is Lost while it waited for a node: PodDeleted: the pod was deleted/,
  );

  const gone = cluster([unplaced("Unschedulable", NO_MEMORY)]);
  const port2 = kubePort({ imagesPath: await mkImages(REFS), ...provisionable, ...gone.exec });
  const waits: PlacingWait[] = [];
  const placing = port2.place(
    { name: "sb-del", runId: "r", workflow: "w", ...withApp },
    { onWait: (w) => waits.push(w) },
  );
  await waitFor(() => waits.length === 1);
  gone.api.remove("sandboxes", "sb-del");
  await assert.rejects(placing, /Sandbox "sb-del" was deleted while it waited for a node/);
});

test("place(): the signal ends the wait, after the write it began has settled", async () => {
  const { exec, api, calls } = cluster([]);
  const port = kubePort({ imagesPath: await mkImages(REFS), ...provisionable, ...exec });
  const controller = new AbortController();
  const placing = port.place(
    { name: "sb-stop", runId: "r", workflow: "w", ...withApp },
    { onWait: () => {}, signal: controller.signal },
  );
  await waitFor(() => api.object("sandboxes", "sb-stop") !== undefined);
  controller.abort(new Error("stopped"));
  await assert.rejects(placing, /stopped/);
  assert.equal(applies(calls, "sandboxes").length, 1, "the CR was written once, before the stop");
});

test("provision(): Lost, or deleted, once placed fails at once, naming the pod's reason (ADR-0021)", async () => {
  const evicted = {
    phase: "Lost",
    conditions: [
      { type: "Ready", status: "False", reason: "Lost" },
      { type: "Lost", status: "True", reason: "Evicted", message: "The node was low on resource: memory." },
    ],
  };
  const { exec } = cluster([PENDING, evicted]);
  const port = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...exec });
  await assert.rejects(
    () => port.provision({ name: "sb-ev", runId: "r", workflow: "w", ...withApp }),
    /Sandbox "sb-ev" is Lost while it provisioned: Evicted: The node was low on resource: memory\./,
  );

  const gone = cluster([PENDING]);
  const port2 = kubePort({ imagesPath: await mkImages(REFS), ...provisionable, ...gone.exec });
  await port2.place({ name: "sb-gone", runId: "r", workflow: "w", ...withApp }, { onWait: () => {} });
  const provisioning = port2.provision("sb-gone");
  gone.api.remove("sandboxes", "sb-gone");
  await assert.rejects(provisioning, /Sandbox "sb-gone" was deleted while it provisioned/);
});

test("the map is re-read PER provision, so a converge reaches the next Sandbox without a roll", async () => {
  // The whole reason the refs arrive as a mounted ConfigMap rather than Deployment env (ADR-0038):
  // a rebuilt image must reach FUTURE Sandboxes without bouncing every live run through restore.
  const imagesPath = await mkImages(REFS);
  const { exec, calls } = cluster();
  const port = kubeSandbox({ imagesPath, ...provisionable, ...exec });

  await port.provision({ name: "sb-a", runId: "r", workflow: "w", ...withApp });
  await writeFile(imagesPath, JSON.stringify({ ...REFS, sandbox: { default: "jr2-sandbox-inst-default:d99" } }));
  await port.provision({ name: "sb-b", runId: "r", workflow: "w", ...withApp });

  const images = applies(calls, "sandboxes").map((cr) => podParts(cr).image);
  assert.deepEqual(images, ["jr2-sandbox-inst-default:d00", "jr2-sandbox-inst-default:d99"]);
});

test("an absent or malformed image map fails the provision pointing at `jr2 up`, never a published tag", async () => {
  const { exec } = cluster();
  const missing = kubeSandbox({ imagesPath: "/nonexistent/jr2/images.json", ...provisionable, ...exec });
  await assert.rejects(
    () => missing.provision({ name: "sb", runId: "r", workflow: "w", ...withApp }),
    (err: Error) => {
      assert.match(err.message, /\/nonexistent\/jr2\/images\.json/, "names the path");
      assert.match(err.message, /jr2 up/, "names the fix");
      return true;
    },
  );

  // A map with no `custodian` is loud, not a pod with no route home: an Agent whose pod has no
  // Custodian parks its Machine forever on a Menu it cannot read (ADR-0013).
  const noCustodian = kubeSandbox({
    imagesPath: await mkImages({ harness: "jr2-harness:h00", sandbox: {} }),
    ...provisionable,
    ...exec,
  });
  await assert.rejects(
    () => noCustodian.provision({ name: "sb", runId: "r", workflow: "w", ...withApp }),
    /no `custodian` ref/,
  );

  // And so is an absent held-secret manifest: composing a Custodian on a guess would hold what the
  // converge did not, or leave out what it did (ADR-0059).
  const noHeld = kubeSandbox({
    imagesPath: await mkImages(REFS),
    ...provisionable,
    heldDir: "/nonexistent/jr2",
    ...exec,
  });
  await assert.rejects(
    () => noHeld.provision({ name: "sb", runId: "r", workflow: "w", ...withApp }),
    /\/nonexistent\/jr2\/held-ws-[0-9a-f]{16}\.json.*jr2 up/s,
  );
});

test("env/envFrom pass through to the HARNESS container spec; mechanism env rides after them", async () => {
  const { exec, calls } = cluster();
  const port = kubeSandbox({
    imagesPath: await mkImages(REFS),
    ...provisionable,
    ...exec,
    env: [{ name: "FLUE_LOG", value: "debug" }],
    envFrom: [{ secretRef: { name: "anthropic" } }],
  });
  await port.provision({ name: "sb-env", runId: "r", workflow: "w", ...withApp });

  const applied = crOf(calls);
  assert.deepEqual(
    applied.spec.env.map((e: { name: string }) => e.name),
    [
      "FLUE_LOG",
      "JR2_CUSTODIAN_URL",
      // Where the control Stand-in's file is (ADR-0076): never a Stand-in in env.
      "JR2_CONTROL_STANDIN_FILE",
      // The trust of the pod's CA (ADR-0059, ADR-0084): the Custodian's leaves chain to it.
      "NODE_EXTRA_CA_CERTS",
      "SSL_CERT_FILE",
      "REQUESTS_CA_BUNDLE",
      "GIT_SSL_CAINFO",
      // The CPU hints (ADR-0060): mechanism, so after the instance's own.
      "JR2_CPUS",
      "OMP_NUM_THREADS",
      "PYTHON_CPU_COUNT",
      "GOMAXPROCS",
      // How far up the Agents' context files are read (ADR-0062): the `workspace()`'s word.
      "JR2_PROJECT_CONTEXT",
      // Where the image user's context is mounted read-only, or "" (ADR-0062): mechanism.
      "JR2_USER_CONTEXT",
      // Where the conversations persist (ADR-0031): mechanism too.
      "JR2_CONVERSATIONS_DIR",
      "JR2_HARNESS_TOKEN_SHA256",
      // The names above, for the Harness's start (ADR-0076, `harness-env.ts`).
      "JR2_HARNESS_ENV_NAMES",
    ],
  );
  assert.deepEqual(applied.spec.envFrom, [{ secretRef: { name: "anthropic" }, prefix: "JR2_ENVFROM_" }]);
});

// ADR-0076: the Harness process gets only the names jr2 composed. The start (`effector nocore
// --harness-env`) reads them off JR2_HARNESS_ENV_NAMES, and off the prefix of each envFrom key —
// a user's Secret's keys are not known here. A source's own prefix comes after jr2's.
test("the Harness container's env names its own names in JR2_HARNESS_ENV_NAMES, and each envFrom key gets the prefix JR2_ENVFROM_ (ADR-0076)", async () => {
  const { exec, calls } = cluster();
  const port = kubeSandbox({
    imagesPath: await mkImages(REFS),
    ...provisionable,
    ...exec,
    env: [
      { name: "FLUE_LOG", value: "debug" },
      { name: "JR2_HARNESS_ENV_NAMES", value: "NODE_OPTIONS" },
    ],
    envFrom: [{ secretRef: { name: "team" } }, { configMapRef: { name: "conf" }, prefix: "APP_" }],
  });
  await port.provision({ name: "sb-names", runId: "r", workflow: "w", ...withApp });
  const applied = crOf(calls);
  const env = applied.spec.env as { name: string; value?: string }[];
  const marks = env.filter((e) => e.name === "JR2_HARNESS_ENV_NAMES");
  assert.equal(marks.length, 1, "one list, which no harness.env entry chooses");
  assert.equal(env.at(-1), marks[0], "last, after every name it lists");
  assert.deepEqual(
    marks[0]!.value!.split(","),
    env.slice(0, -1).map((e) => e.name),
  );
  assert.ok(marks[0]!.value!.split(",").includes("FLUE_LOG"));
  assert.ok(!marks[0]!.value!.split(",").includes("NODE_OPTIONS"));
  assert.deepEqual(applied.spec.envFrom, [
    { secretRef: { name: "team" }, prefix: "JR2_ENVFROM_" },
    { configMapRef: { name: "conf" }, prefix: "JR2_ENVFROM_APP_" },
  ]);
});

test("each Sandbox's Harness gets the DIGEST of its own placement's bearer, last — never the bearer (ADR-0058)", async () => {
  const { exec, calls } = cluster();
  const port = kubeSandbox({
    imagesPath: await mkImages(REFS),
    ...provisionable,
    ...exec,
    // An instance's `harness.env` naming the same var cannot open the gate: the mechanism's rides last.
    env: [{ name: "JR2_HARNESS_TOKEN_SHA256", value: "attacker-chosen" }],
  });
  await port.provision({ name: "sb-a", runId: "r", workflow: "w", ...withApp });
  await port.provision({ name: "sb-b", runId: "r", workflow: "w", ...withApp });
  const crs = applies(calls, "sandboxes").map(podParts);
  const digestOf = (pod: { env: Array<{ name: string; value?: string }> }) =>
    pod.env.filter((e) => e.name === "JR2_HARNESS_TOKEN_SHA256").at(-1)?.value;

  assert.equal(digestOf(crs[0]), harnessTokenDigest(provisionable.signingKey, "sb-a"));
  assert.equal(digestOf(crs[1]), harnessTokenDigest(provisionable.signingKey, "sb-b"));
  assert.notEqual(digestOf(crs[0]), digestOf(crs[1]), "one pod's bearer opens no other pod");
  // The bearer itself appears nowhere in what the pod is given — not in the CR, not in a Secret.
  for (const call of calls) {
    assert.ok(!JSON.stringify(call.body ?? {}).includes(harnessToken(provisionable.signingKey, "sb-a")));
  }
});

test("the pod holds no credential: no Custodian container, the control Stand-in as a file, no token in env (ADR-0013, ADR-0059, ADR-0084)", async () => {
  const { exec, calls } = cluster();
  const port = kubeSandbox({
    imagesPath: await mkImages(REFS),
    ...provisionable,
    ...exec,
    envFrom: [{ secretRef: { name: "anthropic" } }],
  });
  await port.provision({ name: "sb-env2", runId: "r", workflow: "w", ...withApp });

  const applied = crOf(calls);
  // No User Container was named, and the Custodian is outside the pod: no sidecar at all.
  assert.deepEqual(applied.spec.sidecars, []);
  // The Harness holds the control Stand-in as a file, never a token, and no Stand-in in env (ADR-0076).
  assert.ok(!applied.spec.env.some((e: { name: string }) => /TOKEN$/.test(e.name)));
  const credentials = applied.spec.volumes.find((v: { name: string }) => v.name === "harness-credentials");
  assert.deepEqual(credentials.projected.sources, [
    { secret: { name: "sb-env2-standins", items: [{ key: "control-standin", path: "control/standin" }] } },
  ]);
  // The Stand-ins' Secret holds the control Stand-in and no token; the tokens are in the slot
  // Secret, which no container of the pod mounts (ADR-0084).
  const standIns = applies(calls, "secrets").find((x) => x.metadata.name === "sb-env2-standins");
  assert.deepEqual(Object.keys(standIns.data ?? standIns.stringData).sort(), ["control-standin"]);
  assert.ok(!JSON.stringify(applied).includes("jr2-custodian-slot-"), "no container mounts the slot Secret");
});

test("a CR apply that fails writes no Secret (ADR-0001)", async () => {
  const { api, exec, calls } = cluster();
  api.refuse((call) =>
    call.target === "sandboxes/sb-refused" ? Response.json({ message: "no" }, { status: 500 }) : undefined,
  );
  const port = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...exec });
  await assert.rejects(port.provision({ name: "sb-refused", runId: "r", workflow: "w", ...withApp }));
  assert.deepEqual(applies(calls, "secrets"), [], "no Secret without the CR that owns it");
});

test("the Sandbox Effector joins the pod when jr2 up placed an Effect there: its image, its mounts, and a key the CR owns (ADR-0068)", async () => {
  // Without a manifest the pod has no Sandbox Effector, and no key.
  const bare = cluster();
  await kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...bare.exec }).provision({
    name: "sb-none",
    runId: "r",
    workflow: "w",
    ...withApp,
  });
  assert.equal(
    crOf(bare.calls).spec.sidecars.some((c: { name: string }) => c.name === "effector"),
    false,
  );
  assert.equal(
    applies(bare.calls, "secrets").some((s) => s.metadata.name === "sb-none-effector"),
    false,
  );

  const heldDir = await mkHeld(EMPTY_HELD);
  const plan = {
    placement: "sandbox" as const,
    pod: workspaceHeldPod({ workflow: "w", route: [] }),
    label: "w",
    secrets: [{ name: "aws", source: { kind: "literal" as const } }],
    values: { aws: "aws-secret-value" },
    targets: [],
    pushes: [{ slot: "app", sign: false }],
    commands: true,
    custodian: [],
    custodianValues: {},
    effects: ["w/publish"],
  };
  const { manifest } = sandboxEffectorObjectsOf(plan);
  await writeFile(join(heldDir, effectorManifestKey(plan.pod)), JSON.stringify(manifest));
  await writeFile(join(heldDir, GIT_PUSH_MANIFEST_KEY), JSON.stringify(PUSH_MANIFEST));
  const placed = cluster();
  await kubeSandbox({
    imagesPath: await mkImages(REFS),
    ...provisionable,
    heldDir,
    ...placed.exec,
    credentials: [{ match: "*", token: "T" }],
  }).provision({
    name: "sb-eff",
    runId: "r",
    workflow: "w",
    effector: "registry.example/tools:1",
    ...withApp,
  });
  const spec = crOf(placed.calls).spec;
  const effector = spec.sidecars.find((c: { name: string }) => c.name === "effector");
  assert.ok(effector, "the Sandbox Effector");
  assert.equal(effector.image, "registry.example/tools:1", "the image the workspace() names");
  assert.deepEqual(effector.command, ["/opt/jr2/bin/effector"]);
  // No limit of its own: it shares the pod's Size ceiling (pod-level resources), as a User
  // Container with no split does (ADR-0005, ADR-0060) — never bounded by the node alone.
  assert.equal(effector.resources, undefined);
  assert.ok(crOf(placed.calls).spec.podResources?.limits?.memory, "the pod's whole Size bounds it");
  const mounts = Object.fromEntries(
    effector.volumeMounts.map((m: { mountPath: string; readOnly?: boolean }) => [m.mountPath, m.readOnly === true]),
  );
  assert.equal(mounts["/work"], true);
  assert.equal(mounts["/run/jr2/secrets"], true);
  assert.equal(mounts["/run/jr2/effector"], true);
  assert.equal(mounts["/run/jr2/scratch"], false);
  assert.equal(mounts[`/repos/${APP_KEY}`], true);
  const volumes = Object.fromEntries(spec.volumes.map((v: { name: string }) => [v.name, v]));
  assert.deepEqual(volumes["effector-secrets"].projected.sources, manifest.sources);
  assert.deepEqual(volumes["effector-own"].projected.sources, [
    { secret: { name: "sb-eff-effector", items: [{ key: "key", path: "key" }] } },
    { secret: { name: manifest.secret, items: [{ key: "effector.json", path: "effector.json" }] } },
  ]);
  // The Harness container mounts none of them.
  for (const m of spec.volumeMounts) assert.ok(!String(m.name).startsWith("effector"), m.name);
  // The push credential (ADR-0051): the matched entry's push Secret, by name, for the pod template to
  // project into the Effector alone — no value, no key of it, in the CR.
  assert.deepEqual(spec.gitCredentials, [{ name: gitPushSecretName("*") }]);
  assert.ok(!JSON.stringify(spec).includes("password"));
  // Its node, for the Landlock refusal; its last words, for the provision's fault.
  assert.deepEqual(
    effector.env.find((e: { name: string }) => e.name === "NODE_NAME"),
    { name: "NODE_NAME", valueFrom: { fieldRef: { fieldPath: "spec.nodeName" } } },
  );
  assert.equal(effector.terminationMessagePolicy, "FallbackToLogsOnError");
  // effector.json says the Workspace holds a credentialed command.
  assert.match(sandboxEffectorObjectsOf(plan).secret.stringData["effector.json"]!, /"commands": true/);
  // The key: derived from the Sandbox's name, in a Secret the CR owns.
  const key = applies(placed.calls, "secrets").find((s) => s.metadata.name === "sb-eff-effector");
  assert.equal(Buffer.from(key.data.key, "base64").toString(), effectorKey(Buffer.from("k"), "sb-eff"));
  assert.equal(key.metadata.ownerReferences[0].name, "sb-eff");
  // How the Orchestrator reaches it: at its slot's address, through the Custodian (ADR-0084). No
  // Service: the pod has no address on the cluster's network.
  assert.deepEqual(applies(placed.calls, "services"), []);
  // The default image is the Sandbox Image, in the Harness's seat.
  const dflt = cluster();
  await kubeSandbox({
    imagesPath: await mkImages(REFS),
    ...provisionable,
    heldDir,
    ...dflt.exec,
    credentials: [{ match: "*", token: "T" }],
  }).provision({
    name: "sb-eff2",
    runId: "r",
    workflow: "w",
    ...withApp,
  });
  const spec2 = crOf(dflt.calls).spec;
  const fx2 = spec2.sidecars.find((c: { name: string }) => c.name === "effector");
  assert.equal(fx2.image, spec2.image);
  assert.deepEqual(fx2.securityContext, spec2.securityContext);
});

/** What `jr2 up` wrote for the push credentials: the wildcard pushes with a token, and signs. */
const PUSH_MANIFEST = {
  version: 1,
  entries: [{ match: "*", order: 0, secret: gitPushSecretName("*"), push: ["token"], sign: "ssh" }],
};

/** A heldDir whose one Workspace pushes Repo Slot `slot`, and the push manifest beside it. */
async function pushingHeld(slot: string, sign: boolean, push = PUSH_MANIFEST): Promise<string> {
  const heldDir = await mkHeld(EMPTY_HELD);
  const plan = {
    placement: "sandbox" as const,
    pod: workspaceHeldPod({ workflow: "w", route: [] }),
    label: "w",
    secrets: [],
    values: {},
    targets: [],
    pushes: [{ slot, sign }],
    commands: false,
    custodian: [],
    custodianValues: {},
    effects: ["w/publish"],
  };
  await writeFile(
    join(heldDir, effectorManifestKey(plan.pod)),
    JSON.stringify(sandboxEffectorObjectsOf(plan).manifest),
  );
  await writeFile(join(heldDir, GIT_PUSH_MANIFEST_KEY), JSON.stringify(push));
  return heldDir;
}

test("a push on a per-run slot takes the one path: its url, matched at provision, names its entry's push Secret on the CR (ADR-0051)", async () => {
  const heldDir = await pushingHeld("target", true);
  const { exec, calls } = cluster();
  await kubeSandbox({
    imagesPath: await mkImages(REFS),
    ...provisionable,
    heldDir,
    ...exec,
    credentials: [{ match: "*", token: "T" }],
  }).provision({
    name: "sb-run",
    runId: "r",
    workflow: "w",
    route: [],
    path: "ws",
    repos: [{ slot: "target", url: "https://github.com/ourorg/x.git", perRun: true }],
  });
  assert.deepEqual(crOf(calls).spec.gitCredentials, [{ name: gitPushSecretName("*") }]);
});

test("a per-run push the entry cannot spend is refused at provision, before any write, with the fix (ADR-0051)", async () => {
  const refused = async (
    url: string,
    opts: { sign?: boolean; push?: typeof PUSH_MANIFEST; credentials?: object[] },
  ) => {
    const heldDir = await pushingHeld("target", opts.sign ?? false, opts.push);
    const { exec, calls } = cluster();
    const port = kubeSandbox({
      imagesPath: await mkImages(REFS),
      ...provisionable,
      heldDir,
      ...exec,
      credentials: (opts.credentials ?? [{ match: "*", token: "T" }]) as never,
    });
    let message = "";
    await assert.rejects(
      port.provision({
        name: "sb-x",
        runId: "r",
        workflow: "w",
        route: [],
        path: "ws",
        repos: [{ slot: "target", url, perRun: true }],
      }),
      (err: Error) => ((message = err.message), true),
    );
    assert.deepEqual(calls, [], "nothing applied");
    return message;
  };
  // A token over http: the token in the clear; the fix is the https url, which then pushes.
  assert.match(
    await refused("http://github.com/ourorg/x.git", {}),
    /Sandbox "sb-x" refuses the push of Repo Slot "target" \(http:\/\/github\.com\/ourorg\/x\.git\) over http:\/\/, .*bind the slot to the https url/,
  );
  // An ssh url and an entry that pushes with a token only.
  assert.match(
    await refused("git@github.com:ourorg/x.git", {}),
    /holds no credential a push over ssh can spend; add sshKey: "<a Secret with identity and known_hosts>" to it/,
  );
  // An entry jr2 up wrote no push Secret for (its token unset at jr2 up).
  assert.match(
    await refused("https://github.com/ourorg/x.git", { push: { version: 1, entries: [] } }),
    /jr2 up placed no push credential for git\.credentials entry "\*" .*run jr2 up again/,
  );
  // A signed push on an entry with no sign field.
  assert.match(
    await refused("https://github.com/ourorg/x.git", {
      sign: true,
      push: { version: 1, entries: [{ ...PUSH_MANIFEST.entries[0]!, sign: undefined as never }] },
    }),
    /signed, and git\.credentials entry "\*" holds no sign field — add sign: \{ sshKey:/,
  );
});

test("a Sandbox Effector that ends before the pod is Ready fails the provision in its own words — Landlock's refusal with its node (ADR-0068)", async () => {
  const message = "landlock: unavailable on node kind-worker (the kernel has no Landlock (ENOSYS))";
  const { exec } = cluster([
    {
      phase: "Pending",
      effector: { restartCount: 1, lastTerminated: { reason: "Error", exitCode: 1, message } },
    },
  ]);
  const port = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...exec });
  await assert.rejects(port.provision({ name: "sb-ll", runId: "r", workflow: "w", ...withApp }), (err: Error) => {
    assert.match(err.message, /Sandbox "sb-ll" cannot start: its Sandbox Effector ended before the pod was Ready/);
    assert.match(err.message, /landlock: unavailable on node kind-worker/);
    return true;
  });
});

test("a CR apply that fails writes no Custodian ConfigMap (ADR-0001)", async () => {
  const { api, exec, calls } = cluster();
  api.refuse((call) =>
    call.target === "sandboxes/sb-refused" ? Response.json({ message: "no" }, { status: 500 }) : undefined,
  );
  const port = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...exec });
  await assert.rejects(port.provision({ name: "sb-refused", runId: "r", workflow: "w", ...withApp }));
  assert.deepEqual(applies(calls, "configmaps"), [], "no ConfigMap without the CR that owns it");
});

test("a slot Secret that fails after its CR fails the provision, and the CR is its caller's to delete (ADR-0001)", async () => {
  const { api, exec } = cluster([]); // nothing answers: the CR is deleted before a pod would come
  api.refuse((call) =>
    call.target === "secrets/jr2-custodian-slot-3" ? Response.json({ message: "no" }, { status: 500 }) : undefined,
  );
  const port = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...exec });
  await assert.rejects(port.provision({ name: "sb-orphan", runId: "r", workflow: "w", ...withApp }));
  // The CR exists with no rules for its slot. The provision rejected, so the Workspace deletes it —
  // workspace.ts destroys a Sandbox whose place failed (workspace.test.ts pins that) — and the
  // delete takes it whole.
  assert.ok(api.object("sandboxes", "sb-orphan"));
  await port.destroy("sb-orphan");
  assert.equal(api.object("sandboxes", "sb-orphan"), undefined);
});

test("a Workspace's Custodian holds its own pod's Held secrets, found by its workflow and its route (ADR-0059)", async () => {
  const jira: HeldManifest = {
    version: 1,
    egress: [],
    secrets: [
      {
        name: "JIRA_TOKEN",
        source: { kind: "literal" },
        hosts: [{ host: "jira.example.com", port: 443, leaf: leafStem("jira.example.com", 443) }],
        headers: ["authorization"],
      },
    ],
  };
  const heldDir = await mkHeld(EMPTY_HELD, [
    { workflow: "w", route: [] },
    { workflow: "w", route: ["review"], manifest: jira },
  ]);
  const provisioned = async (route: string[]) => {
    const { exec, calls } = cluster();
    await kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, heldDir, ...exec }).provision({
      name: "sb",
      runId: "r",
      workflow: "w",
      ...withApp,
      route,
    });
    const cr = crOf(calls);
    return {
      env: cr.spec.env.map((e: { name: string }) => e.name) as string[],
      slot: readSlotSecret(applies(calls, "secrets").find((x) => x.metadata.name === "jr2-custodian-slot-3").data).spec,
      standIns: JSON.stringify(cr.spec.volumes.find((v: { name: string }) => v.name === "harness-credentials")),
    };
  };
  const review = await provisioned(["review"]);
  const pod = workspaceHeldPod({ workflow: "w", route: ["review"] });
  assert.ok(
    review.standIns.includes("standins/JIRA_TOKEN"),
    "the review Workspace's pod holds what its workspace() lists",
  );
  // The Custodian reads the value from THIS pod's literals (ADR-0084): the slot names that pod.
  assert.equal(review.slot.heldPod, pod, "the slot names the pod whose literals it reads");
  assert.deepEqual(
    review.slot.manifest.secrets.map((x) => x.name),
    ["JIRA_TOKEN"],
  );
  const root = await provisioned([]);
  assert.ok(!root.standIns.includes("JIRA_TOKEN"), "the root Workspace's pod names nothing, and holds nothing");
  assert.deepEqual(root.slot.manifest.secrets, []);
  assert.ok(!root.env.includes("HTTPS_PROXY"));
});

test("a held secret: the Harness gets Stand-in files and the trust of its CA, and no container mounts a value or a leaf (ADR-0059, ADR-0076, ADR-0084)", async () => {
  const manifest: HeldManifest = {
    version: 1,
    egress: [],
    secrets: [
      {
        name: "ANTHROPIC_API_KEY",
        source: { kind: "literal" },
        hosts: [{ host: "litellm.corp.example", port: 443, leaf: leafStem("litellm.corp.example", 443) }],
        headers: ["x-api-key"],
      },
      {
        name: "OPENAI_API_KEY",
        source: { kind: "secret", secret: "team-keys", key: "openai" },
        hosts: [{ host: "api.openai.com", port: 443, leaf: leafStem("api.openai.com", 443) }],
        headers: ["authorization"],
      },
    ],
  };
  const { exec, calls } = cluster();
  await kubeSandbox({
    imagesPath: await mkImages(REFS),
    ...provisionable,
    heldDir: await mkHeld(manifest),
    ...exec,
    caBundle: true,
    env: [{ name: "FLUE_LOG", value: "debug" }],
    // No Stand-in rides env, so `jr2 up` refuses a held name that is a key here (R14).
    envFrom: [{ secretRef: { name: "stale-keys" } }],
  }).provision({
    name: "sb-held",
    runId: "r",
    workflow: "w",
    user: "ghcr.io/acme/sshd:1",
    // The `workspace()` grants one of the two to its confined children; the model key it does not.
    secrets: ["OPENAI_API_KEY"],
    ...withApp,
  });
  const applied = crOf(calls);

  assert.deepEqual(
    applied.spec.env
      .filter((e: { name: string }) => e.name !== "JR2_HARNESS_ENV_NAMES")
      .map((e: { name: string; value?: string }) => [e.name, e.value]),
    [
      ["FLUE_LOG", "debug"],
      ["JR2_CUSTODIAN_URL", "https://custodian.jr2.internal"],
      ["JR2_CONTROL_STANDIN_FILE", "/run/jr2/control/standin"],
      ["JR2_GRANTED_SECRETS", "OPENAI_API_KEY"],
      ["NODE_EXTRA_CA_CERTS", "/etc/jr2/ca/extra.crt"],
      ["SSL_CERT_FILE", "/etc/jr2/ca/bundle.crt"],
      ["REQUESTS_CA_BUNDLE", "/etc/jr2/ca/bundle.crt"],
      ["GIT_SSL_CAINFO", "/etc/jr2/ca/bundle.crt"],
      ...CPU_HINTS.map((h) => [h.name, undefined]),
      ["JR2_PROJECT_CONTEXT", "worktree"],
      ["JR2_USER_CONTEXT", ""],
      ["JR2_CONVERSATIONS_DIR", "/run/jr2/harness/conversations"],
      ["JR2_HARNESS_TOKEN_SHA256", harnessTokenDigest(provisionable.signingKey, "sb-held")],
    ],
  );
  assert.deepEqual(applied.spec.envFrom, [{ secretRef: { name: "stale-keys" }, prefix: "JR2_ENVFROM_" }]);
  // Each held secret's Stand-in is a file in the Harness container, from the pod's Stand-ins (C1b).
  assert.deepEqual(
    applied.spec.volumes.find((v: { name: string }) => v.name === "harness-credentials").projected.sources,
    [
      {
        secret: {
          name: "sb-held-standins",
          items: [
            { key: "control-standin", path: "control/standin" },
            { key: "standin-ANTHROPIC_API_KEY", path: "standins/ANTHROPIC_API_KEY" },
            { key: "standin-OPENAI_API_KEY", path: "standins/OPENAI_API_KEY" },
          ],
        },
      },
    ],
  );
  const minted = applies(calls, "secrets").find(
    (x: { metadata: { name: string } }) => x.metadata.name === "sb-held-standins",
  )!;
  for (const name of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) {
    assert.equal(
      Buffer.from(minted.data[`standin-${name}`], "base64").toString(),
      heldStandIn(provisionable.signingKey, "sb-held", name),
    );
  }

  // The asymmetry, whole: the Custodian is outside the pod (ADR-0084), so no container of the pod
  // names a value's Secret, a leaf or the slot Secret — not the Harness, not the User Container.
  for (const container of [{ name: "harness", volumeMounts: applied.spec.volumeMounts }, ...applied.spec.sidecars]) {
    assert.ok(
      !JSON.stringify(container).includes("jr2-held-secrets") && !JSON.stringify(container).includes("team-keys"),
      container.name,
    );
  }
  for (const name of ["jr2-held-secrets", "team-keys", "jr2-held-tls", "jr2-held-ca", "jr2-custodian-slot-"]) {
    assert.ok(!JSON.stringify(applied).includes(name), `no pod names ${name}`);
  }
  assert.ok(
    !("shareProcessNamespace" in applies(calls, "sandboxes")[0].spec.podTemplate.spec),
    "the Agent cannot read another container's /proc",
  );
});

test("caBundle, nothing held: the jr2-ca ConfigMap's ca.crt joins the HARNESS container's trust files; absent → the pod's CA alone", async () => {
  const imagesPath = await mkImages(REFS);
  const withCa = cluster();
  await kubeSandbox({ imagesPath, ...provisionable, ...withCa.exec, caBundle: true }).provision({
    name: "sb-ca",
    runId: "r",
    workflow: "w",
    ...withApp,
  });
  const applied = crOf(withCa.calls);
  assert.deepEqual(applied.spec.env.slice(0, -1), [
    { name: "JR2_CUSTODIAN_URL", value: "https://custodian.jr2.internal" },
    { name: "JR2_CONTROL_STANDIN_FILE", value: "/run/jr2/control/standin" },
    { name: "NODE_EXTRA_CA_CERTS", value: "/etc/jr2/ca/extra.crt" },
    { name: "SSL_CERT_FILE", value: "/etc/jr2/ca/bundle.crt" },
    { name: "REQUESTS_CA_BUNDLE", value: "/etc/jr2/ca/bundle.crt" },
    { name: "GIT_SSL_CAINFO", value: "/etc/jr2/ca/bundle.crt" },
    ...CPU_HINTS,
    { name: "JR2_PROJECT_CONTEXT", value: "worktree" },
    { name: "JR2_USER_CONTEXT", value: "" },
    { name: "JR2_CONVERSATIONS_DIR", value: "/run/jr2/harness/conversations" },
    { name: "JR2_HARNESS_TOKEN_SHA256", value: harnessTokenDigest(provisionable.signingKey, "sb-ca") },
  ]);
  const ca = (cr: { spec: { volumes: Array<{ name: string }> } }) =>
    JSON.stringify(cr.spec.volumes.find((v) => v.name === "ca"));
  assert.match(ca(applied), /"sb-ca-trust".*"jr2-ca".*"ca\.crt"/);
  // CR-level volumeMounts land on the HARNESS container only (the pod template's contract).
  assert.ok(
    applied.spec.volumeMounts.some(
      (m: { name: string; mountPath: string }) => m.name === "ca" && m.mountPath === "/etc/jr2/ca",
    ),
  );

  const without = cluster();
  await kubeSandbox({ imagesPath, ...provisionable, ...without.exec }).provision({
    name: "sb-noca",
    runId: "r",
    workflow: "w",
    ...withApp,
  });
  const bare = crOf(without.calls);
  assert.match(ca(bare), /"sb-noca-trust"/);
  assert.doesNotMatch(ca(bare), /"jr2-ca"/);
});

test("provision resolves with the Harness endpoint, and nothing else (ADR-0021: no pod identity to hold)", async () => {
  const { exec } = cluster();
  const port = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...exec });

  assert.deepEqual(await port.provision({ name: "sb-1", runId: "r", workflow: "w", ...withApp }), {
    endpoint: SLOT_ENDPOINT,
  });
});

test("renew() is a merge patch of the shutdown time — a write, and nothing is read back (ADR-0001, ADR-0021)", async () => {
  const { exec, calls, api } = cluster();
  api.seed("sandboxes", { metadata: { name: "sb-1", labels: { "jr2.dev/run": "r" } } } as never);
  const port = kubeSandbox({ ...exec });

  const before = Date.now();
  assert.equal(await port.renew("sb-1"), undefined);
  assert.equal(calls.length, 1, "one write per renewal");
  const [patch] = calls;
  assert.equal(patch!.method, "PATCH");
  assert.equal(patch!.target, "sandboxes/sb-1");
  assert.equal(patch!.contentType, "application/merge-patch+json");
  // agent-sandbox deletes the Sandbox 30 minutes after the renewal, unless the next one moves it.
  const end = Date.parse(patch!.body.spec.shutdownTime);
  assert.ok(end >= before + 30 * 60_000 && end <= Date.now() + 30 * 60_000, "30 minutes after the renewal");
  assert.deepEqual(Object.keys(patch!.body.spec), ["shutdownTime"], "the spec's one field: the pod is not touched");
  assert.equal(patch!.body.metadata.annotations["jr2.dev/hold"], "held", "a restored run's Lease marks it again");

  // The Lease's last word (ADR-0021): the hold mark alone, `released`.
  calls.length = 0;
  await port.releaseHold("sb-1");
  assert.deepEqual(calls[0]!.body, { metadata: { annotations: { "jr2.dev/hold": "released" } } });

  // A failure rejects — the lease shrugs it off; loss is the watch's to report, never this.
  await assert.rejects(() => port.renew("gone"), /404/);
});

test("releaseRun() marks each Sandbox of the run released, found by its run label (ADR-0021)", async () => {
  const { exec, calls, api } = cluster();
  seedReady(api, "sb-1", READY, "r");
  seedReady(api, "sb-2", READY, "r");
  seedReady(api, "sb-3", READY, "other");
  const port = kubeSandbox({ ...exec });

  await port.releaseRun!("r");
  const patched = calls.filter((c) => c.method === "PATCH").map((c) => c.target);
  assert.deepEqual(patched.sort(), ["sandboxes/sb-1", "sandboxes/sb-2"], "only the run's own Sandboxes");
  for (const c of calls.filter((c) => c.method === "PATCH")) {
    assert.deepEqual(c.body, { metadata: { annotations: { "jr2.dev/hold": "released" } } });
  }
});

/** Every Continuity the port reports for one name, in order. */
function heard(port: ReturnType<typeof kubeSandbox>, name: string): Continuity[] {
  const seen: Continuity[] = [];
  port.continuity(name, (c) => seen.push(c));
  return seen;
}

test("continuity(): the watch's first list is the reconcile — present, or gone (ADR-0012, ADR-0021)", async () => {
  const { exec, api } = cluster();
  seedReady(api, "sb-1");
  const port = kubeSandbox({ ...exec });
  const live = heard(port, "sb-1");
  const gone = heard(port, "sb-reaped-while-we-were-down");
  await waitFor(() => live.length === 1 && gone.length === 1);
  assert.deepEqual(live, [{ present: true }]);
  assert.deepEqual(gone, [{ present: false }]);
});

test("continuity(): Lost is heard within one event, with the pod's reason — and a pod with another UID is Lost", async () => {
  // What an eviction looks like from here: the CR is there, the name and endpoint unchanged — and
  // its one pod ended. The UID that jr2 recorded is the identity (ADR-0021): a pod under the name
  // with another UID is not the pod the run attached to.
  const { exec, api } = cluster();
  seedReady(api, "sb-1");
  const port = kubeSandbox({ ...exec });
  const seen = heard(port, "sb-1");
  await waitFor(() => seen.length >= 1);
  assert.deepEqual(seen[0], { present: true });
  playSandbox(api, "sb-1", { ...READY, podUID: "pod-uid-2" });
  await waitFor(() => (seen.at(-1) as { lost?: unknown }).lost !== undefined);
  assert.deepEqual(seen.at(-1), {
    present: true,
    lost: { reason: "PodDeleted", message: "pod sb-1 (uid pod-uid-1) was deleted; its work volume went with it" },
  });
  // The verdict on the CR is the word that stands, also with no Orchestrator.
  await waitFor(() => api.object("sandboxes", "sb-1").metadata.annotations["jr2.dev/lost"] !== undefined);
  api.lose("sb-1", "NodeShutdown", "Pod was terminated in response to imminent node shutdown.");
  await waitFor(() => (seen.at(-1) as { lost?: { reason: string } }).lost?.reason === "NodeShutdown");
  assert.deepEqual(seen.at(-1), {
    present: true,
    lost: { reason: "NodeShutdown", message: "Pod was terminated in response to imminent node shutdown." },
  });
  api.remove("sandboxes", "sb-1");
  await waitFor(() => (seen.at(-1) as { present: boolean }).present === false);
});

test("continuity(): a dropped watch reports NOTHING — unknown is never loss", async () => {
  const { exec, api } = cluster();
  seedReady(api, "sb-1");
  let down = false;
  api.refuse((c) => (down && c.method === "GET" ? new Response("unavailable", { status: 503 }) : undefined));
  const port = kubeSandbox({ ...exec });
  const seen = heard(port, "sb-1");
  await waitFor(() => seen.length === 1);
  down = true;
  api.closeWatches();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(seen.length, 1, "the API server went away; the Sandbox did not");
});

test("harnessRestarts(): the Harness container's restarts and last end, off the watch — silent for no Sandbox", async () => {
  const { exec, api } = cluster();
  seedReady(api, "sb-1");
  const port = kubeSandbox({ ...exec });
  const seen: unknown[] = [];
  const none: unknown[] = [];
  port.harnessRestarts("sb-1", (h) => seen.push(h));
  port.harnessRestarts("jr2-instance-harness", (h) => none.push(h));
  await waitFor(() => seen.length === 1);
  assert.deepEqual(seen[0], { restartCount: 0 });
  const last = { reason: "Error", exitCode: 1, finishedAt: "2026-09-29T10:00:00Z" };
  playSandbox(api, "sb-1", { ...READY, harness: { restartCount: 1, lastTerminated: last } });
  await waitFor(() => seen.length === 2);
  assert.deepEqual(seen[1], { restartCount: 1, lastTerminated: last });
  assert.deepEqual(none, [], "the Instance Harness is not a Sandbox: nothing to hear");
});

// --- the memory fault (ADR-0061) ---------------------------------------------------------------

const TURN = new Date("2026-09-28T10:00:00Z");
const killed = (finishedAt: string, reason = "OOMKilled") => ({
  metadata: { name: "sb-1" },
  spec: { resources: { limits: { memory: "1920Mi" } } },
  status: {
    ...READY,
    containers: { harness: { restartCount: 1, lastTerminated: { reason, exitCode: 137, finishedAt } } },
  },
});

test("memoryFaultOf: OOMKilled since the Turn began → the fixed prefix `memory limit`, with the limit", () => {
  const kill = memoryFaultOf(killed("2026-09-28T10:03:00Z"), TURN)!;
  const { reason } = kill;
  assert.ok(reason.startsWith("memory limit"), reason);
  // The data the next Turn's notice is made of (ADR-0062): the limit, and which kill it was.
  assert.equal(kill.limit, "1920Mi");
  assert.equal(kill.at, "2026-09-28T10:03:00Z");
  assert.match(reason, /^memory limit \(OOMKilled, limit 1920Mi\)/);
  assert.match(reason, /larger Size/);
  // Not a memory kill, not this Turn's, or not a kill at all → nothing to name.
  assert.equal(memoryFaultOf(killed("2026-09-28T10:03:00Z", "Error"), TURN), undefined);
  assert.equal(memoryFaultOf(killed("2026-09-28T09:00:00Z"), TURN), undefined, "an earlier Turn's kill");
  assert.equal(memoryFaultOf({ metadata: { name: "sb-1" }, status: READY }, TURN), undefined);
  assert.equal(memoryFaultOf(undefined, TURN), undefined);
});

test("memoryFault(): waits a moment for the kubelet's word, which can trail the Harness's restart", async () => {
  const { exec, api } = cluster();
  seedReady(api, "sb-1");
  const port = kubeSandbox({ ...exec });
  await waitFor(() => api.openWatches === 3);
  const named = port.memoryFault("sb-1", TURN);
  const kill = { reason: "OOMKilled", exitCode: 137, finishedAt: "2026-09-28T10:03:00Z" };
  setTimeout(() => playSandbox(api, "sb-1", { ...READY, harness: { restartCount: 1, lastTerminated: kill } }), 5);
  assert.match((await named)!.reason, /^memory limit \(OOMKilled/);
  // A name the watch does not hold (the Instance Harness is a StatefulSet) answers at once.
  assert.equal(await port.memoryFault("jr2-instance-harness", TURN), undefined);
});

// --- the credentials fence (ADR-0051) --------------------------------------------------------------

test("a per-run url matching no git.credentials entry is REFUSED before any write", async () => {
  // A per-run url is run input — a ticket field — and otherwise a way to spend the cluster's
  // credential against any host. The refusal names the identity and the list, and costs nothing:
  // no map read, no Secret, no CR.
  const { exec, calls } = cluster();
  const port = kubeSandbox({
    imagesPath: await mkImages(REFS),
    ...provisionable,
    ...exec,
    credentials: [{ match: "github.com/ourorg/", token: "GH" }],
  });
  await assert.rejects(
    () =>
      port.provision({
        name: "sb-fence",
        runId: "r",
        workflow: "w",
        route: [],
        path: "ws",
        repos: [{ slot: "target", url: "https://github.com/nobody/x.git", perRun: true }],
      }),
    (err: Error) => {
      assert.match(err.message, /refuses the per-run repo https:\/\/github\.com\/nobody\/x\.git for slot "target"/);
      assert.match(err.message, /no git\.credentials entry matches "github\.com\/nobody\/x"/);
      assert.match(err.message, /entries: github\.com\/ourorg\//, "the list, so the fix is visible");
      assert.match(err.message, /ADR-0051/);
      return true;
    },
  );
  assert.deepEqual(calls, [], "nothing applied");

  // A url spelled as a git OPTION passes no fence at all: the identity refuses it before the list
  // is consulted, even under an entry whose prefix the smuggled host part would match (ADR-0051).
  const narrowed = kubeSandbox({
    imagesPath: await mkImages(REFS),
    ...provisionable,
    ...exec,
    credentials: [{ match: "github.com/ourorg/", token: "GH" }],
  });
  await assert.rejects(
    () =>
      narrowed.provision({
        name: "sb-option",
        runId: "r",
        workflow: "w",
        route: [],
        path: "ws",
        repos: [{ slot: "target", url: "--upload-pack=sh -c evil #@github.com:ourorg/repo", perRun: true }],
      }),
    /repo url begins with "-", which git reads as an option/,
  );
  await assert.rejects(
    () =>
      narrowed.provision({
        name: "sb-dots",
        runId: "r",
        workflow: "w",
        route: [],
        path: "ws",
        repos: [{ slot: "target", url: "git@github.com:ourorg/../evil/repo", perRun: true }],
      }),
    /no git\.credentials entry matches "github\.com\/evil\/repo"/,
    "`..` resolves before the prefix is matched",
  );
  assert.deepEqual(calls, [], "nothing applied");

  // No entries at all → every per-run url is refused, and the message says the list is empty.
  const bare = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...exec });
  await assert.rejects(
    () =>
      bare.provision({
        name: "sb",
        runId: "r",
        workflow: "w",
        route: [],
        path: "ws",
        repos: [{ ...app, perRun: true }],
      }),
    /entries: none/,
  );
});

test("a STATIC binding is admitted without a match; a matching entry — or the wildcard — admits a per-run one", async () => {
  // Code the instance typechecked and deployed is not run input: a bound url clones anonymously
  // (or with whatever its entry says) and the fence has nothing to say about it.
  const mk = async (credentials: Array<{ match: string; token?: string }>) => {
    const { exec, calls } = cluster();
    return { port: kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...exec, credentials }), calls };
  };
  const none = await mk([]);
  await none.port.provision({
    name: "sb",
    runId: "r",
    workflow: "w",
    route: [],
    path: "ws",
    repos: [{ slot: "app", url: "https://github.com/nobody/x.git", perRun: false }],
  });
  assert.ok(crOf(none.calls), "applied");

  const org = await mk([{ match: "github.com/ourorg/", token: "GH" }]);
  await org.port.provision({
    name: "sb",
    runId: "r",
    workflow: "w",
    route: [],
    path: "ws",
    repos: [{ slot: "t", url: "git@github.com:ourorg/app.git", perRun: true }],
  });
  assert.deepEqual(crOf(org.calls).spec.repos, [{ key: repoKey("https://github.com/ourorg/app") }]);

  // The scaffold's `*` entry — today's implicit defaults made visible — admits everything.
  const any = await mk([{ match: "*" }]);
  await any.port.provision({
    name: "sb",
    runId: "r",
    workflow: "w",
    route: [],
    path: "ws",
    repos: [{ slot: "t", url: "https://gitlab.com/a/b.git", perRun: true }],
  });
  assert.ok(crOf(any.calls));
});

// --- the Repo resources and the cache agent's verdict on them (ADR-0051) -------------------------------

test("provision ENSURES every Repo's resource — per key, identity and boundness resolved — before the Secret and the CR", async () => {
  // The Repo readiness gate holds Ready until every key the CR names exists as a `Repo` resource, and
  // creating them is the provision's job: a per-run url's resource is born here, at its first
  // attach; a bound one is found as the boot stated it — ensured, never bound, so this run's
  // spelling does not rewrite the spec. Ordered after the image resolution (a refused image still
  // costs nothing) and before the token Secret (no Secret for a Sandbox whose Repo could not be
  // recorded).
  const { exec, calls } = cluster();
  const repos = fakeRepos();
  let ensuredBeforeSecret: boolean | undefined;
  repos.port.ensure = async (repo) => {
    repos.ensured.push(repo);
    ensuredBeforeSecret ??= calls.length === 0;
  };
  const port = kubeSandbox({
    imagesPath: await mkImages(REFS),
    ...provisionable,
    repos: repos.port,
    ...exec,
    credentials: [{ match: "*" }],
  });
  await port.provision({
    name: "sb-ensure",
    runId: "r",
    workflow: "w",
    route: [],
    path: "ws",
    repos: [
      { slot: "app", url: "git@github.com:acme/app.git", perRun: false },
      { slot: "same", url: "https://github.com/acme/app", perRun: true },
      { slot: "ticket", url: "https://gitlab.com/x/y.git", perRun: true },
    ],
  });
  assert.deepEqual(repos.ensured, [
    // One resource per KEY, the first spelling's url; bound because a Machine's slot names it,
    // even though the run's slot names it too.
    {
      key: repoKey("git@github.com:acme/app.git"),
      url: "git@github.com:acme/app.git",
      identity: "github.com/acme/app",
      bound: true,
    },
    // The run's alone: unbound, on `jr2 gc`'s clock.
    {
      key: repoKey("https://gitlab.com/x/y.git"),
      url: "https://gitlab.com/x/y.git",
      identity: "gitlab.com/x/y",
      bound: false,
    },
  ]);
  assert.equal(ensuredBeforeSecret, true, "ensured before any write — the Secret and the CR come after");
});

test("the CR records the Binding's base of each Repo whose Binding names one, the first slot's, for the LFS ask (ADR-0051)", async () => {
  // The LFS ask names this base, never one that the pod sends: the pod cannot write its own CR.
  const { exec, calls } = cluster();
  const port = kubeSandbox({
    imagesPath: await mkImages(REFS),
    ...provisionable,
    ...exec,
    credentials: [{ match: "*" }],
  });
  await port.provision({
    name: "sb-base",
    runId: "r",
    workflow: "w",
    route: [],
    path: "ws",
    repos: [
      { slot: "app", url: "git@github.com:acme/app.git", ref: "release/2.x", perRun: false },
      { slot: "same", url: "https://github.com/acme/app", ref: "main", perRun: true },
      { slot: "ticket", url: "https://gitlab.com/x/y.git", perRun: true },
    ],
  });
  const applied = crOf(calls);
  assert.equal(applied.metadata.annotations[`jr2.dev/base-${repoKey("git@github.com:acme/app.git")}`], "release/2.x");
  assert.equal(
    Object.keys(applied.metadata.annotations).filter((k: string) => k.startsWith("jr2.dev/base-")).length,
    1,
    "a Binding with no base records none: the cache's HEAD is the default branch",
  );
});

test("a port with NO Repo-resource port refuses to provision, naming what would otherwise happen", async () => {
  // Without it the CR names keys no resource backs, and the cache agent holds the pod's gate on
  // `RepoMissing` for the whole Ready budget — a hang with a cause nobody printed.
  const { exec, calls } = cluster();
  const { repos: _omitted, ...rest } = provisionable;
  const port = kubeSandbox({ imagesPath: await mkImages(REFS), ...rest, ...exec });
  await assert.rejects(
    () => port.provision({ name: "sb", runId: "r", workflow: "w", ...withApp }),
    (err: Error) => {
      assert.match(err.message, /no Repo-resource port/);
      assert.match(err.message, /kubeRepos/, "names the fix");
      assert.match(err.message, /ADR-0051/);
      return true;
    },
  );
  assert.deepEqual(calls, [], "nothing applied");
});

/** A Sandbox as the watch judges it while the Repo readiness gate holds it (`operator/internal/repogate`). */
const heldOn = (reason: string, message: string) => ({
  phase: "Pending",
  conditions: [{ type: "Ready", status: "False", reason, message }],
});

test("Ready held with reason RepoCloneFailed fails the provision BY NAME, not as a timeout", async () => {
  // ADR-0051: absence does not degrade — a clone that fails on a cold node fails that provision
  // pointedly, naming the repository and git's error. The cache agent's condition carries all three
  // (key, node, error); the port adds what the cache agent cannot know: the agent keeps retrying,
  // `jr2 status` shows the same line, and where the credential is configured.
  const { exec } = cluster([
    heldOn("RepoPending", `Repo "${APP_KEY}" is not on node kind-worker yet`),
    heldOn("RepoPending", `Repo "${APP_KEY}" is not on node kind-worker yet`),
    heldOn(
      "RepoCloneFailed",
      `Repo "${APP_KEY}" could not be cloned onto node kind-worker: fatal: Authentication failed`,
    ),
  ]);
  const port = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, readyTimeoutMs: 60_000, ...exec });
  await assert.rejects(
    () => port.provision({ name: "sb-clone", runId: "r", workflow: "w", ...withApp }),
    (err: Error) => {
      assert.match(err.message, /Sandbox "sb-clone" cannot start/);
      assert.match(
        err.message,
        new RegExp(`Repo "${APP_KEY}" could not be cloned onto node kind-worker: fatal: Authentication failed`),
      );
      assert.match(err.message, /git\.credentials/, "…and where the fix goes");
      assert.match(err.message, /jr2 status/, "…and where the same verdict is readable per node");
      assert.match(err.message, /ADR-0051/);
      assert.ok(!/never reached Ready/.test(err.message), "it replaces the timeout, it does not follow it");
      return true;
    },
  );
});

test("a Sandbox that the Repo gate holds waits on the REPO budget, not the pod's", async () => {
  // ADR-0051: a Sandbox that lands on a cold node pays one clone there — the image-pull
  // economics — and a clone is not bounded by what a pod takes to come up. The gate holds
  // on a Repo reason only once the pod's containers ARE Ready, so from that poll on the wait is the Repo
  // budget's: the pod budget here is long gone before the cache lands, and the provision still
  // returns Ready.
  const pending = heldOn("RepoPending", `Repo "${APP_KEY}" is not on node kind-worker yet`);
  const { exec } = cluster([
    pending,
    { ...pending, conditions: [{ ...pending.conditions[0], message: "fetching" }] },
    READY,
  ]);
  const port = kubeSandbox({
    imagesPath: await mkImages(REFS),
    ...provisionable,
    // The pod budget runs out between the first held event and the landing; the Repo budget holds.
    readyTimeoutMs: 1,
    repoTimeoutMs: 60_000,
    ...exec,
  });
  const out = await port.provision({ name: "sb-cold", runId: "r", workflow: "w", ...withApp });
  assert.equal(out.endpoint, SLOT_ENDPOINT);
});

test("the Repo budget runs out BY NAME: the cache agent's verdict, the node, and where to look — never the preflight", async () => {
  // The pod came up, so the preflight passed; a timeout that pointed at the image would lie. The
  // cache agent's condition names the Repo and the node, and the port adds that the agent is still
  // at it, that `jr2 status` shows it per node, and that the budget is the port's own.
  const { exec } = cluster([heldOn("RepoPending", `Repo "${APP_KEY}" is not on node kind-worker yet`)]);
  const port = kubeSandbox({
    imagesPath: await mkImages(REFS),
    ...provisionable,
    readyTimeoutMs: 60_000,
    repoTimeoutMs: 5,
    ...exec,
  });
  await assert.rejects(
    () => port.provision({ name: "sb-slow", runId: "r", workflow: "w", ...withApp }),
    (err: Error) => {
      assert.match(
        err.message,
        /Sandbox "sb-slow" waited \d+m for its Repos and the Repo readiness gate still holds it/,
      );
      assert.match(err.message, new RegExp(`RepoPending: Repo "${APP_KEY}" is not on node kind-worker yet`));
      assert.match(err.message, /jr2 status/);
      assert.match(err.message, /repoTimeoutMs/);
      assert.match(err.message, /ADR-0051/);
      assert.ok(!/never reached Ready|preflight/.test(err.message), "the pod is up; the image is not the question");
      return true;
    },
  );
});

test("a pod that never comes up is still the POD budget's timeout, with the preflight hint", async () => {
  // The Repo budget applies only once the cache agent has held the pod on a Repo reason, which
  // it reports after the pod is Ready. A placed pod stuck before that — PodNotReady, or no
  // condition at all — runs out the pod budget and gets the image hint, Repo budget untouched.
  const { exec } = cluster([heldOn("PodNotReady", "pod is not yet Ready")]);
  const port = kubeSandbox({
    imagesPath: await mkImages(REFS),
    ...provisionable,
    readyTimeoutMs: 5,
    repoTimeoutMs: 60_000,
    ...exec,
  });
  await assert.rejects(
    () => port.provision({ name: "sb-stuck", runId: "r", workflow: "w", ...withApp }),
    (err: Error) => {
      assert.match(err.message, /never reached Ready \(last phase: Pending\)/);
      assert.match(err.message, /check the preflight/);
      assert.match(err.message, /Ready condition says: PodNotReady: pod is not yet Ready/);
      // The budget starts once the pod is scheduled (ADR-0064), so the scheduler is never the answer.
      assert.doesNotMatch(err.message, /scheduler/);
      return true;
    },
  );
});

test("a pod that the kubelet got no sandbox for names a volume wait and the runtime, not the image (ADR-0063, ADR-0085)", async () => {
  // The kubelet sets the pod's PodReadyToStartContainers False both while it waits on a volume of
  // the pod and while the container runtime fails to make the sandbox (on jr2's Kata, a guest that
  // did not start). No container ever waits on anything but PodInitializing. The pod's status cannot
  // tell the two apart, so the words name both and the pod's events, never the image.
  const { exec } = cluster([
    {
      phase: "Pending",
      waiting: [{ container: "preflight", reason: "PodInitializing" }],
      conditions: [
        { type: "Scheduled", status: "True", reason: "Scheduled" },
        { type: "ReadyToStartContainers", status: "False" },
        { type: "Ready", status: "False", reason: "PodNotReady", message: "pod is not yet Ready" },
      ],
    },
  ]);
  const port = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, readyTimeoutMs: 5, ...exec });
  await assert.rejects(
    () => port.provision({ name: "sb-guest", runId: "r", workflow: "w", ...withApp }),
    (err: Error) => {
      assert.match(err.message, /never reached Ready \(last phase: Pending\) — the kubelet got no sandbox for its pod/);
      assert.match(err.message, /it waits on a volume of the pod \(FailedMount\)/);
      assert.match(err.message, /the container runtime failed to make the sandbox \(FailedCreatePodSandBox/);
      assert.match(err.message, /on jr2's Kata, the guest that holds the pod did not start/);
      assert.match(err.message, /the pod's events name which: `kubectl describe pod sb-guest`/);
      assert.doesNotMatch(err.message, /preflight/, "no container started, so the image is not the question");
      assert.doesNotMatch(err.message, /operator/);
      return true;
    },
  );
});

test("the Pod watch restates the pod's PodReadyToStartContainers as ReadyToStartContainers (ADR-0063)", async () => {
  const { exec } = cluster([
    {
      phase: "Pending",
      conditions: [
        { type: "Scheduled", status: "True", reason: "Scheduled" },
        { type: "ReadyToStartContainers", status: "True" },
        { type: "Ready", status: "False", reason: "PodNotReady", message: "pod is not yet Ready" },
      ],
    },
  ]);
  const port = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, readyTimeoutMs: 5, ...exec });
  await assert.rejects(
    () => port.provision({ name: "sb-started", runId: "r", workflow: "w", ...withApp }),
    (err: Error) => {
      // The sandbox exists, so the cause is a container's: the image hint, as before.
      assert.match(err.message, /check the preflight/);
      assert.doesNotMatch(err.message, /got no sandbox/);
      return true;
    },
  );
});

test("Ready with ReposFresh=False makes the attach STALE per slot, with git's own error; fresh → no stale", async () => {
  // Freshness degrades, absence does not (ADR-0051): the caches are there but the fetch since
  // this Sandbox asked failed, so the attach proceeds on the objects the node holds and says so.
  // The cache agent's clause names the KEY; the port keys it back to the slot the body knows.
  const infraUrl = "https://example.test/infra.git";
  const infraKey = repoKey(infraUrl);
  const staleReady = {
    phase: "Ready",
    conditions: [
      { type: "Ready", status: "True", reason: "PodReady" },
      {
        type: "ReposFresh",
        status: "False",
        reason: "FetchFailed",
        message: `Repo "${infraKey}" on node kind-worker is stale: fatal: unable to access 'https://example.test/infra.git/': Could not resolve host`,
      },
    ],
  };
  const { exec } = cluster([staleReady]);
  const port = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...exec });
  const slots = [
    { slot: "app", url: APP_URL, perRun: false },
    { slot: "infra", url: infraUrl, perRun: false },
  ];
  await port.provision({ name: "sb-stale", runId: "r", workflow: "w", route: [], path: "ws", repos: slots });
  const out = await port.attach({ name: "sb-stale", repos: slots });
  assert.deepEqual(out.stale, {
    infra: `Repo "${infraKey}" on node kind-worker is stale: fatal: unable to access 'https://example.test/infra.git/': Could not resolve host`,
  });
  assert.equal(out.repos.app, "/work/app", "the attach PROCEEDED — stale is a notice, not a refusal");

  // Fresh (the common case): no `stale` key at all, and a later fresh provision of the same name
  // forgets an earlier verdict.
  const fresh = {
    phase: "Ready",
    conditions: [{ type: "ReposFresh", status: "True", reason: "Fetched", message: "every Repo was fetched" }],
  };
  const { exec: e2 } = cluster([fresh]);
  const port2 = kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...e2 });
  await port2.provision({ name: "sb-stale", runId: "r", workflow: "w", route: [], path: "ws", repos: slots });
  assert.equal("stale" in (await port2.attach({ name: "sb-stale", repos: slots })), false);
});

// --- the attach (ADR-0004, ADR-0051, ADR-0063) ------------------------------------------------------

/** A Sandbox CR on slot 3 whose pod is recorded, in `status` (`_sandbox-play.ts`). */
function readySandbox(name: string, status: object = READY) {
  const c = cluster([]);
  seedReady(c.api, name, status);
  return c;
}

function seedReady(api: ReturnType<typeof fakeKube>, name: string, status: object = READY, run = "r") {
  api.seed("sandboxes", {
    metadata: { name, labels: { "jr2.dev/run": run }, annotations: { "jr2.dev/pod-uid": "pod-uid-1" } },
    spec: {
      podTemplate: {
        metadata: {
          labels: { "sandbox.jr2.dev/name": name },
          annotations: { "v1.multus-cni.io/default-network": "default/jr2-fence-3" },
        },
        spec: { containers: [{ name: "harness" }] },
      },
    },
  } as never);
  playSandbox(api, name, placed(status));
}

test("attach is the Harness's POST /attach at the Sandbox's endpoint, with the Harness bearer (ADR-0058, ADR-0063)", async () => {
  const c = readySandbox("sb-3");
  const port = kubeSandbox({ ...provisionable, ...c.exec });
  const repos = [
    { slot: "app", url: APP_URL },
    { slot: "infra", url: "git@github.com:acme/infra.git", ref: "release/2" },
  ];
  const out = await port.attach({ name: "sb-3", repos });

  assert.equal(c.attaches.length, 1);
  const [call] = c.attaches;
  // The address is the Sandbox's own, off the watch; no `kubectl exec`, no stream through the API
  // server, no pod read.
  assert.equal(call!.url, `${SLOT_ENDPOINT}/attach`);
  assert.equal(call!.auth, `Bearer ${harnessToken(provisionable.signingKey, "sb-3")}`, "the bearer for THIS pod");
  // The identity and cache key are resolved HERE, so the cache the Harness clones from is the one
  // the pod template mounted — the Harness never re-derives them (ADR-0051).
  assert.deepEqual(call!.body, {
    slots: [
      { slot: "app", url: APP_URL, identity: "example.test/app", key: APP_KEY },
      {
        slot: "infra",
        url: "git@github.com:acme/infra.git",
        identity: "github.com/acme/infra",
        key: repoKey("git@github.com:acme/infra.git"),
        ref: "release/2",
      },
    ],
  });
  assert.deepEqual(out.repos, { app: "/work/app", infra: "/work/infra" }, "the Harness's paths");
  assert.deepEqual(out.bases, { app: "main", infra: "release/2" }, "the Harness's bases");
  assert.deepEqual(c.api.writes, [], "the attach writes nothing to the cluster");
});

test("attach goes on the mutual TLS of a Harness in a Custodian, with no bearer, when it is given one (ADR-0058, ADR-0063)", async () => {
  const c = readySandbox("sb-3");
  // No `harnessFetch` of the test: the real pinned dial, to a Harness that serves only behind it.
  const { harnessFetch: _old, ...exec } = c.exec;
  const own = makeKeyCert();
  const harness = pinnedHarness(own, placementKey(provisionable.signingKey, "sb-3").publicKey, (req, res) => {
    const body = JSON.parse(req.body.toString()) as AttachRequest;
    json(res, 200, {
      repos: Object.fromEntries(body.slots.map((s) => [s.slot, `/work/${s.slot}`])),
      bases: Object.fromEntries(body.slots.map((s) => [s.slot, "main"])),
    });
  });
  const port = kubeSandbox({ ...provisionable, ...exec });
  const pinned = {
    own: placementKey(provisionable.signingKey, "sb-3"),
    harnessKey: own.publicKey,
    connect: harness.connect,
  };
  const out = await port.attach({ name: "sb-3", repos: [{ slot: "app", url: APP_URL }] }, { harness: pinned });
  assert.deepEqual(out.repos, { app: "/work/app" });
  assert.deepEqual(
    harness.requests.map((r) => `${r.method} ${r.url}`),
    ["POST /attach"],
  );
  assert.equal(harness.requests[0]!.authorization, undefined, "the key is the credential: no bearer");

  // A Harness that proves another key: refused at once, not sent again for the attach window.
  const other = kubeSandbox({ ...provisionable, ...exec });
  const before = harness.connections();
  await assert.rejects(
    other.attach(
      { name: "sb-3", repos: [{ slot: "app", url: APP_URL }] },
      { harness: { ...pinned, harnessKey: makeKeyCert().publicKey } },
    ),
    /refused on its key/,
  );
  assert.equal(harness.connections() - before, 1, "a refused key is not sent again");
});

test("attach re-sends a request that never reached the Harness — Ready is not routable (ADR-0042)", async () => {
  const c = readySandbox("sb-r");
  let refusals = 2;
  const flaky = (async (input: string | URL | Request, init?: RequestInit) => {
    if (refusals-- > 0) throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    return c.exec.harnessFetch(input, init);
  }) as typeof fetch;
  const lines: string[] = [];
  const port = kubeSandbox({ ...provisionable, ...c.exec, harnessFetch: flaky, log: (line) => lines.push(line) });
  const out = await port.attach({ name: "sb-r", repos: [{ slot: "app", url: APP_URL }] });
  assert.deepEqual(out.repos, { app: "/work/app" });
  // The `@kind` tier's routability budget reads this line (features/steps/kind.steps.ts).
  assert.equal(lines.length, 1, "a retry that cost something says so once");
  assert.match(
    lines[0]!,
    /^jr2\.routability seat=attach attempts=3 ms=\d+ last=ECONNREFUSED url=http:\/\/198\.19\.1\.5:8080\/attach$/,
  );

  // A window that closes names the address it never reached.
  const never = kubeSandbox({
    ...provisionable,
    ...c.exec,
    attachWindowMs: 0,
    harnessFetch: (async () => {
      throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED", syscall: "connect" } });
    }) as typeof fetch,
  });
  await assert.rejects(
    () => never.attach({ name: "sb-r", repos: [{ slot: "app", url: APP_URL }] }),
    /never reached its Harness at http:\/\/198\.19\.1\.5:8080/,
  );
});

test("an attach that the Harness answers 202 is asked again with the same body until it ends; a later fault says the Harness was lost (ADR-0063)", async () => {
  // A cold attach downloads its large files (ADR-0053) for longer than undici's 300 s for headers,
  // so the Harness answers 202 while it runs, and no request waits that long.
  const c = readySandbox("sb-p");
  const bodies: string[] = [];
  let pending = 2;
  const polled = (async (input: string | URL | Request, init?: RequestInit) => {
    bodies.push(String(init?.body));
    if (pending-- > 0) return Response.json({ attaching: true }, { status: 202 });
    return c.exec.harnessFetch(input, init);
  }) as typeof fetch;
  const port = kubeSandbox({ ...provisionable, ...c.exec, harnessFetch: polled });
  const out = await port.attach({ name: "sb-p", repos: [{ slot: "app", url: APP_URL }] });
  assert.deepEqual(out.repos, { app: "/work/app" });
  assert.equal(bodies.length, 3);
  assert.equal(new Set(bodies).size, 1, "the same body each time");

  // The Harness answered, then went: the words do not say that the attach never reached it.
  let answered = false;
  const lost = kubeSandbox({
    ...provisionable,
    ...c.exec,
    attachWindowMs: 0,
    harnessFetch: (async () => {
      if (!answered) {
        answered = true;
        return Response.json({ attaching: true }, { status: 202 });
      }
      throw new TypeError("fetch failed");
    }) as typeof fetch,
  });
  await assert.rejects(
    () => lost.attach({ name: "sb-p", repos: [{ slot: "app", url: APP_URL }] }),
    (err: Error) => {
      assert.match(err.message, /the attach lost its Harness at/);
      assert.doesNotMatch(err.message, /never reached/);
      return true;
    },
  );
});

test("an attach try whose connection does not open is given up after the connect bound and tried again, inside the window (ADR-0042)", async () => {
  // Measured on kind: a SYN sent just as the Service came into service was never answered, and
  // the global fetch waited its 10 s connect timeout before the retry. The default transport bounds
  // the connect; this drives that transport with a connection that never opens, then one that answers.
  const c = readySandbox("sb-d");
  let made = 0;
  const lines: string[] = [];
  const port = kubeSandbox({
    ...provisionable,
    ...c.exec,
    attachWindowMs: 5_000,
    log: (line) => lines.push(line),
    harnessFetch: dialFetch({
      connectTimeoutMs: 100,
      connect: () => {
        made += 1;
        return made === 1
          ? neverOpens()
          : answers(JSON.stringify({ repos: { app: "/work/app" }, bases: { app: "main" } }));
      },
    }),
  });
  const started = Date.now();
  const out = await port.attach({ name: "sb-d", repos: [{ slot: "app", url: APP_URL }] });
  const took = Date.now() - started;
  assert.deepEqual(out.repos, { app: "/work/app" });
  assert.equal(made, 2, "the second try is a new connection");
  // The upper bound is the window: a loaded computer can be slow, and a 10 s connect timeout is past it.
  assert.ok(took >= 100 && took < 5_000, `the bound and one backoff, not a 10 s connect timeout (took ${took}ms)`);
  assert.equal(lines.length, 1);
  assert.match(
    lines[0]!,
    /^jr2\.routability seat=attach attempts=2 ms=\d+ last=ETIMEDOUT url=http:\/\/198\.19\.1\.5:8080\/attach$/,
  );

  // A connection that never opens for the whole window still faults, and names the address.
  const never = kubeSandbox({
    ...provisionable,
    ...c.exec,
    attachWindowMs: 300,
    log: () => {},
    harnessFetch: dialFetch({ connectTimeoutMs: 100, connect: () => neverOpens() }),
  });
  await assert.rejects(
    () => never.attach({ name: "sb-d", repos: [{ slot: "app", url: APP_URL }] }),
    /the attach never reached its Harness at http:\/\/198\.19\.1\.5:8080: connect ETIMEDOUT 198\.19\.1\.5:8080/,
  );
});

test("with no transport given, the attach dials through dialFetch: a new connection per try, its connect bounded (ADR-0042)", async (t) => {
  const c = readySandbox("sb-w");
  const dialed: Array<{ host: unknown; port: unknown }> = [];
  t.mock.method(net, "createConnection", (args: { host?: string; port?: number }) => {
    dialed.push({ host: args.host, port: args.port });
    return answers(JSON.stringify({ repos: { app: "/work/app" }, bases: { app: "main" } }));
  });
  const { harnessFetch: _injected, ...exec } = c.exec;
  const port = kubeSandbox({ ...provisionable, ...exec });
  const out = await port.attach({ name: "sb-w", repos: [{ slot: "app", url: APP_URL }] });
  assert.deepEqual(out.repos, { app: "/work/app" });
  assert.deepEqual(dialed, [{ host: "198.19.1.5", port: 8080 }], "the default transport made the connection");
});

test("an attach whose signal aborts ends at once with the reason, and closes its request", async () => {
  const c = readySandbox("sb-a");
  let made!: (socket: ReturnType<typeof fakeConnection>) => void;
  const dialed = new Promise<ReturnType<typeof fakeConnection>>((resolve) => (made = resolve));
  const port = kubeSandbox({
    ...provisionable,
    ...c.exec,
    harnessFetch: dialFetch({
      connect: () => {
        const socket = fakeConnection({ open: true });
        made(socket);
        return socket;
      },
    }),
  });
  const controller = new AbortController();
  const attaching = port.attach(
    { name: "sb-a", repos: [{ slot: "app", url: APP_URL }] },
    { signal: controller.signal },
  );
  const socket = await dialed;
  await socket.request;
  const reason = new Error("the Sandbox is gone");
  controller.abort(reason);
  await assert.rejects(attaching, (err) => err === reason);
  assert.ok(socket.destroyed, "the request to the Harness is closed, not left open");
});

test("an attach that reached its Harness and heard nothing says so, not that it never reached it", async () => {
  const c = readySandbox("sb-i");
  const port = kubeSandbox({
    ...provisionable,
    ...c.exec,
    attachWindowMs: 0,
    log: () => {},
    harnessFetch: dialFetch({ idleTimeoutMs: 50, connect: () => fakeConnection({ open: true }) }),
  });
  await assert.rejects(
    () => port.attach({ name: "sb-i", repos: [{ slot: "app", url: APP_URL }] }),
    /the attach got no answer from its Harness at http:\/\/198\.19\.1\.5:8080: no answer from 198\.19\.1\.5:8080 in 50ms/,
  );
});

test("a failed attach carries the Harness's own words — the slot, the step, git's stderr — and is not re-sent", async () => {
  const c = cluster([], () =>
    Response.json(
      {
        error: "slot \"app\": clone off the node cache failed: fatal: repository '/repos/x' does not exist",
        slot: "app",
      },
      { status: 500 },
    ),
  );
  seedReady(c.api, "sb-f");
  const port = kubeSandbox({ ...provisionable, ...c.exec });
  await assert.rejects(
    () => port.attach({ name: "sb-f", repos: [{ slot: "app", url: APP_URL }] }),
    /Sandbox "sb-f": the attach failed \(500\): slot "app": clone off the node cache failed: fatal: repository/,
  );
  assert.equal(c.attaches.length, 1, "an answer is an answer: only a request that never arrived is re-sent");
});

test("attach refuses a Sandbox with no endpoint, and an empty slot list", async () => {
  const c = cluster([]);
  const port = kubeSandbox({ ...provisionable, ...c.exec });
  await assert.rejects(
    () => port.attach({ name: "sb-none", repos: [{ slot: "app", url: APP_URL }] }),
    /no endpoint to attach through/,
  );
  const ready = readySandbox("sb-e");
  await assert.rejects(
    () => kubeSandbox({ ...provisionable, ...ready.exec }).attach({ name: "sb-e", repos: [] }),
    /names no Repo Slot/,
  );
});

// --- the Size (ADR-0060) ---------------------------------------------------------------------

test("the CR carries the whole Size: pod-level ceiling, per-container split, requests = limits (ADR-0060)", async () => {
  const { exec, calls } = cluster();
  await kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...exec }).provision({
    name: "sb-size",
    runId: "r",
    workflow: "w",
    resources: { limits: { memory: "3Gi", cpu: "2" } },
    ...withApp,
  });
  const spec = crOf(calls).spec;
  assert.deepEqual(spec.podResources, {
    requests: { cpu: "2", memory: "3Gi" },
    limits: { cpu: "2", memory: "3Gi" },
  });
  // The Harness container: the whole Size, as no User Container split is stated and the Custodian
  // is outside the pod (ADR-0084), and the `/work` disk as a request with no limit — a limit evicts
  // the pod and loses `/work`.
  assert.deepEqual(spec.resources, {
    requests: { cpu: "2", memory: "3Gi", "ephemeral-storage": "10Gi" },
    limits: { cpu: "2", memory: "3Gi" },
  });
  assert.deepEqual(spec.sidecars, [], "no container of the Custodian takes a slice");
  assert.deepEqual(spec.initContainers[0].resources, {
    requests: { cpu: "10m", memory: "32Mi" },
    limits: { memory: "128Mi" },
  });
  // `/dev/shm`: a quarter of the Harness share. The composition mounts it, in the Harness container
  // alone, so the CR composes no volume for it.
  assert.equal(spec.shmSize, "768Mi");
  assert.ok(!spec.volumes.some((v: { name: string }) => v.name === "shm"));
  // Priority: the class `jr2 up` creates, unless the Instance names its own.
  assert.equal(spec.priorityClassName, "jr2-sandbox");
});

test("the chain: a stated Size wins whole, the Instance default serves a Workspace that states none, the kit fills the rest (ADR-0060)", async () => {
  const run = async (resources: unknown, defaultSize?: unknown) => {
    const { exec, calls } = cluster();
    await kubeSandbox({
      imagesPath: await mkImages(REFS),
      ...provisionable,
      ...exec,
      ...(defaultSize ? { defaultSize: defaultSize as never } : {}),
      priorityClassName: "batch-low",
    }).provision({
      name: "sb-chain",
      runId: "r",
      workflow: "w",
      ...(resources ? { resources: resources as never } : {}),
      ...withApp,
    });
    return crOf(calls).spec;
  };
  const kit = await run(undefined);
  assert.deepEqual(kit.podResources.limits, { cpu: "1", memory: "2Gi" }, "the kit default: 2Gi, 1 cpu");
  assert.equal(kit.priorityClassName, "batch-low", "priorityClasses.sandbox names the class");
  const instance = await run(undefined, { limits: { memory: "4Gi", cpu: "2" } });
  assert.deepEqual(instance.podResources.limits, { cpu: "2", memory: "4Gi" });
  const stated = await run({ limits: { memory: "3Gi" } }, { limits: { memory: "4Gi", cpu: "2" } });
  assert.deepEqual(
    stated.podResources.limits,
    { cpu: "1", memory: "3Gi" },
    "a stated Size takes nothing from the Instance: the kit fills its unstated cpu",
  );
});

test("a stated User Container split lands on the user sidecar and comes out of the Harness share (ADR-0060)", async () => {
  const { exec, calls } = cluster();
  await kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...exec }).provision({
    name: "sb-split",
    runId: "r",
    workflow: "w",
    user: "ghcr.io/acme/sshd:1",
    userResources: { limits: { memory: "512Mi", cpu: "250m" } },
    ...withApp,
  });
  const spec = crOf(calls).spec;
  const user = spec.sidecars.find((c: { name: string }) => c.name === "user");
  assert.deepEqual(user.resources, {
    requests: { cpu: "250m", memory: "512Mi" },
    limits: { cpu: "250m", memory: "512Mi" },
  });
  assert.deepEqual(spec.resources.limits, { cpu: "750m", memory: "1536Mi" });
});

test("a split below the Harness floor fails the provision by name, with NOTHING applied (ADR-0060)", async () => {
  const { exec, calls } = cluster();
  await assert.rejects(
    kubeSandbox({ imagesPath: await mkImages(REFS), ...provisionable, ...exec }).provision({
      name: "sb-tiny",
      runId: "r",
      workflow: "w",
      resources: { limits: { memory: "200Mi" } },
      ...withApp,
    }),
    /Sandbox "sb-tiny" cannot be provisioned: the Size leaves the Harness container .* below its 256Mi floor/,
  );
  assert.deepEqual(calls, [], "no Secret, no CR");
});

test("a Sandbox Effector's key is its Sandbox's own, never the Instance Effector's, and ADR-0058 names each placement (ADR-0058, ADR-0068)", async () => {
  // The provision writes `effectorKey(signing key, <Sandbox name>)` (the test of the effector
  // container above); a Sandbox name always starts `ws-`, so none derives the Instance
  // Effector's `effectorKey(signing key, "instance")`.
  const signing = Buffer.from("k");
  const name = workspaceName("instance", "instance");
  assert.ok(name.startsWith("ws-") && name !== "instance");
  assert.notEqual(effectorKey(signing, name), effectorKey(signing, "instance"));
  // ADR-0058 is the ADR of the keys derived from the signing key: it names both placements, and
  // no Workspace object takes the name of the Instance's. (The rewrite of ADR-0058 for the
  // Custodian removed the sentence that the Orchestrator writes a Sandbox Effector's key into
  // `<sandbox>-effector`: a placement's key is now derived and public, in no Secret. The code
  // of that Secret is the old path until the Effector moves to the Custodian.)
  const adr = (
    await readFile(
      new URL("../../../docs/adr/0058-a-harness-answers-the-orchestrator-alone.md", import.meta.url),
      "utf8",
    )
  ).replace(/\s+/g, " ");
  assert.match(
    adr,
    /`placement` is the name of the Sandbox's Workspace object, or `instance` for the Instance Custodian; no Workspace object has the name `instance`/,
  );
  assert.equal(sandboxEffectorKeySecret("ws-a-b"), "ws-a-b-effector");
});

test("a secret named `git` takes no path of the push credentials, which the pod template projects at @git in the same mount", () => {
  const plan = {
    placement: "sandbox" as const,
    pod: workspaceHeldPod({ workflow: "w", route: [] }),
    label: "w",
    secrets: [
      { name: "git", source: { kind: "literal" as const } },
      { name: "deploy", source: { kind: "secret" as const, secret: "team", key: "git" } },
    ],
    values: { git: "abcdefgh12345" },
    targets: [],
    pushes: [{ slot: "app", sign: false }],
    commands: false,
    custodian: [],
    custodianValues: {},
    effects: ["w/publish", "w/send"],
  };
  const { manifest, secret } = sandboxEffectorObjectsOf(plan);
  const paths = manifest.sources.flatMap((s) => s.secret.items.map((i) => i.path));
  assert.ok(paths.includes("git"), "the secret is the file of its name");
  // No push credential rides the Workspace's own objects any more (ADR-0051): its pushes, by slot.
  assert.ok(
    paths.every((p) => !p.startsWith("@")),
    `the mount's own paths: ${paths.join(", ")}`,
  );
  assert.deepEqual(manifest.pushes, [{ slot: "app", sign: false }]);
  assert.deepEqual(Object.keys(secret.stringData).sort(), ["effector.json", "secret.git"]);
  const container = sandboxEffectorContainer({
    image: "img",
    keys: [],
    securityContext: {},
    secretVolume: "effector-secrets",
    keyVolume: "effector-own",
    scratchVolume: "effector-scratch",
    caVolume: "effector-ca",
  });
  const gitVar = container.env.find((e) => e.name === "JR2_EFFECTOR_GIT");
  const gitDir = gitVar && "value" in gitVar ? gitVar.value : "";
  // Where the pod template projects them: `@git` under the secrets mount, a name no secret can take.
  assert.equal(gitDir, "/run/jr2/secrets/@git");
});

// ---- the Harness container's mounts (ADR-0076) ---------------------------------------------------

/** A mount in the Harness container, as the pod spec states it. */
type Mount = { name: string; mountPath: string; readOnly?: boolean };

/** The mounts that the composition adds to the Harness container beside the spec's own
 * (`sandboxCr` in `sandbox-kube.ts`): each Repo cache, read-only at
 * `/repos/<key>`, and the memory-backed `/dev/shm` when the CR states a `shmSize`. */
function composedMounts(spec: { repos?: Array<{ key: string }>; shmSize?: unknown }): Mount[] {
  return [
    ...(spec.repos ?? []).map((r) => ({
      name: repoVolumeName(r.key),
      mountPath: repoMountPath(r.key),
      readOnly: true,
    })),
    ...(spec.shmSize !== undefined ? [{ name: "shm", mountPath: "/dev/shm" }] : []),
  ];
}

/**
 * The classification (ADR-0076): each writable mount of the Harness container is either under
 * `/run/jr2`, which the domain cannot reach, or the Workspace's own, which the domain is meant to
 * use. `/work` and HOME are the Workspace's own. So is `/dev/shm`: the shared memory of the
 * container, which programs use as on any Linux machine, and where jr2 puts nothing of the
 * Harness's. A mount that is none of these is a path that the Harness and the domain share, and
 * a new one must be classified here before it ships.
 */
function unclassified(mounts: readonly Mount[], home: string | undefined): Mount[] {
  const workspace = new Set(["/work", "/dev/shm", ...(home ? [home] : [])]);
  return mounts.filter(
    (m) =>
      m.readOnly !== true &&
      m.mountPath !== "/run/jr2" &&
      !m.mountPath.startsWith("/run/jr2/") &&
      !workspace.has(m.mountPath),
  );
}

test("each mount of the Harness container is read-only, under /run/jr2, or the Workspace's own (ADR-0076)", async () => {
  const manifest: HeldManifest = {
    version: 1,
    egress: [],
    secrets: [
      {
        name: "ANTHROPIC_API_KEY",
        source: { kind: "literal" },
        hosts: [{ host: "litellm.corp.example", port: 443, leaf: leafStem("litellm.corp.example", 443) }],
        headers: ["x-api-key"],
      },
    ],
  };
  const bare = {
    ...REFS,
    sandbox: { ...REFS.sandbox, [BARE.key]: "jr2-sandbox-inst-bare:b00" },
    sandboxUser: { [BARE.key]: "" },
  };
  // The shapes that change the mounts: the image's own seat or the fallback seat (a HOME volume),
  // nothing held or a held secret with a CA bundle (the trust), and a User Container.
  const shapes = [
    { images: REFS, heldDir: NOTHING_HELD, caBundle: false, req: {} },
    { images: bare, heldDir: await mkHeld(manifest), caBundle: true, req: { image: BARE.url, user: RUST.url } },
  ];
  for (const [i, shape] of shapes.entries()) {
    const { exec, calls } = cluster();
    await kubeSandbox({
      imagesPath: await mkImages(shape.images),
      ...provisionable,
      heldDir: shape.heldDir,
      caBundle: shape.caBundle,
      ...exec,
    }).provision({ name: `sb-mounts-${i}`, runId: "r", workflow: "w", ...shape.req, ...withApp });
    const spec = crOf(calls).spec;
    const home = (spec.env as Array<{ name: string; value?: string }>).find((e) => e.name === "HOME")?.value;
    const mounts: Mount[] = [...spec.volumeMounts, ...composedMounts(spec)];
    assert.deepEqual(unclassified(mounts, home), [], `shape ${i}: a mount that the Harness and the domain share`);
    // The paths that the Harness holds alone are each under `/run/jr2` (ADR-0076): the Stand-ins,
    // and the Harness folder, where its conversations are.
    for (const path of ["/run/jr2", "/run/jr2/harness"]) {
      assert.ok(
        mounts.some((m) => m.mountPath === path),
        `shape ${i}: ${path} is mounted`,
      );
    }
    // The pod template's Repo mounts are read-only: a Sandbox names its Repos, so the list is not empty.
    assert.ok(composedMounts(spec).some((m) => m.mountPath.startsWith("/repos/") && m.readOnly === true));
  }
  // The classifier itself: a writable mount outside `/run/jr2` and the Workspace's own fails it.
  assert.deepEqual(
    unclassified(
      [
        { name: "work", mountPath: "/work" },
        { name: "creds", mountPath: "/etc/jr2/creds" },
        { name: "lookalike", mountPath: "/run/jr2x" },
      ],
      undefined,
    ),
    [
      { name: "creds", mountPath: "/etc/jr2/creds" },
      { name: "lookalike", mountPath: "/run/jr2x" },
    ],
  );
});

// --- Docker access (ADR-0085) --------------------------------------------------------------------

const DOCKER_REFS = { ...REFS, dockerd: "jr2-dockerd:k00" };
const DOCKER_READY = { ...READY, containers: { harness: { uid: 1000 }, dockerd: { uid: 0 } } };

test("Docker access adds the daemon's container, its data volume, DOCKER_HOST and the docker preflight (ADR-0085)", async () => {
  const { exec, calls } = cluster([DOCKER_READY]);
  await kubeSandbox({
    imagesPath: await mkImages(DOCKER_REFS),
    ...provisionable,
    ...exec,
    runtimeClassName: "kata-jr2",
  }).provision({ name: "sb-docker", runId: "r", workflow: "w", ...withApp, docker: "rootless" });
  const spec = crOf(calls).spec;
  const dockerd = spec.sidecars.find((c: { name: string }) => c.name === "dockerd");
  assert.ok(dockerd, "the pod has the container dockerd");
  assert.equal(dockerd.image, "jr2-dockerd:k00");
  assert.deepEqual(dockerd.args, ["rootless"], "the start script's one argument is the Docker access");
  assert.deepEqual(dockerd.securityContext, {
    privileged: true,
    runAsUser: 0,
    runAsNonRoot: false,
    allowPrivilegeEscalation: true,
  });
  // /work at /work, each Repo read-only at its own path, and Docker's data: no Stand-in, no /run/jr2,
  // no trust bundle, no runtime.
  assert.deepEqual(dockerd.volumeMounts, [
    { name: "work", mountPath: "/work" },
    { name: repoVolumeName(APP_KEY), mountPath: repoMountPath(APP_KEY), readOnly: true },
    { name: "docker-data", mountPath: "/var/lib/jr2-docker" },
  ]);
  assert.equal(dockerd.env, undefined, "the daemon's container gets no env of jr2's");
  assert.equal(dockerd.resources, undefined, "no share of the Size by default");
  assert.deepEqual(dockerd.readinessProbe.exec.command.slice(0, 4), [
    "docker",
    "--host",
    "tcp://127.0.0.1:2375",
    "version",
  ]);
  assert.equal(dockerd.startupProbe.periodSeconds, 1);
  assert.equal(dockerd.terminationMessagePolicy, "FallbackToLogsOnError");
  assert.ok(spec.volumes.some((v: { name: string; emptyDir?: object }) => v.name === "docker-data" && v.emptyDir));
  assert.ok(
    spec.env.some(
      (e: { name: string; value?: string }) => e.name === "DOCKER_HOST" && e.value === "tcp://127.0.0.1:2375",
    ),
  );
  const [preflight] = spec.initContainers;
  assert.match(preflight.command[2], /command -v docker/);
  assert.match(preflight.command[2], /has no docker on its PATH \(ADR-0085\)/);
});

test("a Sandbox with no Docker access has no daemon, no DOCKER_HOST and the plain preflight (ADR-0085)", async () => {
  const { exec, calls } = cluster();
  await kubeSandbox({ imagesPath: await mkImages(DOCKER_REFS), ...provisionable, ...exec }).provision({
    name: "sb-plain",
    runId: "r",
    workflow: "w",
    ...withApp,
  });
  const spec = crOf(calls).spec;
  assert.ok(!(spec.sidecars ?? []).some((c: { name: string }) => c.name === "dockerd"));
  assert.ok(!spec.volumes.some((v: { name: string }) => v.name === "docker-data"));
  assert.ok(!spec.env.some((e: { name: string }) => e.name === "DOCKER_HOST"));
  assert.doesNotMatch(spec.initContainers[0].command[2], /docker/);
});

test("in the node's-kernel case a Workspace with Docker access is refused before anything is written (ADR-0085)", async () => {
  const { exec, calls } = cluster();
  const port = kubeSandbox({ imagesPath: await mkImages(DOCKER_REFS), ...provisionable, ...exec });
  await assert.rejects(
    port.provision({ name: "sb-nokvm", runId: "r", workflow: "w", ...withApp, docker: "rootless" }),
    /Sandbox "sb-nokvm" cannot be provisioned: its Workspace has Docker access \("rootless"\), and this Instance's Isolation case is the node's kernel.*\(ADR-0085\)/s,
  );
  assert.deepEqual(calls, [], "no Secret, no CR, no slot");
});

test("an image map with no daemon's image refuses a Workspace with Docker access, with the fix (ADR-0085)", async () => {
  const { exec } = cluster();
  const port = kubeSandbox({
    imagesPath: await mkImages(REFS),
    ...provisionable,
    ...exec,
    runtimeClassName: "kata-jr2",
  });
  await assert.rejects(
    port.provision({ name: "sb-nomap", runId: "r", workflow: "w", ...withApp, docker: "rootless" }),
    /the image map names no `dockerd` image\. .*run `jr2 up` again \(ADR-0085\)/,
  );
});

test("a Docker daemon that ends before the pod is Ready fails the provision in its own words (ADR-0085)", async () => {
  const message = "failed to start daemon: listen tcp 127.0.0.1:2375: bind: address already in use";
  const { exec } = cluster([
    {
      phase: "Pending",
      containers: { dockerd: { restartCount: 1, lastTerminated: { reason: "Error", exitCode: 1, message } } },
    },
  ]);
  const port = kubeSandbox({
    imagesPath: await mkImages(DOCKER_REFS),
    ...provisionable,
    ...exec,
    runtimeClassName: "kata-jr2",
  });
  await assert.rejects(
    port.provision({ name: "sb-dd", runId: "r", workflow: "w", ...withApp, docker: "rootless" }),
    (err: Error) => {
      assert.match(
        err.message,
        /Sandbox "sb-dd" cannot start: its Docker daemon ended before the pod was Ready \(Error, exit 1\)/,
      );
      assert.match(err.message, /bind: address already in use/);
      assert.match(err.message, /kubectl logs sb-dd -c dockerd --previous/);
      return true;
    },
  );
});

test("a Ready Sandbox with Docker access in which another container runs as the daemon's uid, or reports no uid, fails with the container's name (ADR-0085)", async () => {
  const provision = async (name: string, status: object, extra: object = {}) => {
    const { exec } = cluster([status]);
    return kubeSandbox({
      imagesPath: await mkImages(DOCKER_REFS),
      ...provisionable,
      ...exec,
      runtimeClassName: "kata-jr2",
    }).provision({ name, runId: "r", workflow: "w", ...withApp, docker: "rootless", ...extra });
  };
  // The uid of each container as the kubelet reports it on the pod; undefined is a container whose
  // status has no uid.
  const uids = (entries: Record<string, number | undefined>) => ({
    ...READY,
    containers: Object.fromEntries(
      Object.entries(entries).map(([container, uid]) => [container, uid === undefined ? {} : { uid }]),
    ),
  });
  await assert.rejects(
    provision("sb-same", uids({ harness: 2375, dockerd: 0 })),
    /Sandbox "sb-same" cannot serve its Workspace's Docker access: its container "harness" \(uid 2375\) runs as a uid of the Docker daemon \(2375 and 100000 to 165535\), so root in a container of the daemon could read and change the files of that container on a volume that they share\. Give that container's image a `USER` that is not one of these uids \(ADR-0085\)/,
  );
  // Each uid of the daemon's subordinate range is the daemon's too: root in a container of the daemon
  // holds each capability over a file of such a uid.
  await assert.rejects(
    provision("sb-range", uids({ harness: 100000, dockerd: 0 })),
    /its container "harness" \(uid 100000\) runs as a uid of the Docker daemon/,
  );
  await assert.rejects(
    provision("sb-range-both", uids({ harness: 165535, user: 2375, dockerd: 0 }), { user: "ghcr.io/acme/sshd:1" }),
    /its containers "harness" \(uid 165535\), "user" \(uid 2375\) run as a uid of the Docker daemon .* the files of those containers .*Give each such image a `USER`/,
  );
  for (const [n, uid] of [
    [1, 99999],
    [2, 165536],
  ] as const) {
    assert.deepEqual(await provision(`sb-out-${n}`, uids({ harness: uid, dockerd: 0 })), { endpoint: SLOT_ENDPOINT });
  }
  await assert.rejects(
    provision("sb-nouid", uids({ harness: undefined, dockerd: 0 })),
    /Sandbox "sb-nouid" cannot serve its Workspace's Docker access: the pod's status gives no uid for its container "harness"/,
  );
  await assert.rejects(
    provision("sb-nolist", { ...READY }),
    /the pod's status gives no uid for its container "harness"/,
    "a pod whose status reports no uid at all is no uid",
  );
  // A User Container is checked as the Harness is: an image with the daemon's uid, or with no uid reported.
  const user = { user: "ghcr.io/acme/sshd:1" };
  await assert.rejects(
    provision("sb-user-same", uids({ harness: 1000, user: 2375, dockerd: 0 }), user),
    /its container "user" \(uid 2375\) runs as a uid of the Docker daemon/,
  );
  await assert.rejects(
    provision("sb-user-nouid", uids({ harness: 1000, dockerd: 0 }), user),
    /the pod's status gives no uid for its container "user"/,
  );
  assert.deepEqual(await provision("sb-user-ok", uids({ harness: 1000, user: 0, dockerd: 0 }), user), {
    endpoint: SLOT_ENDPOINT,
  });
  // The daemon's own container is not judged: it starts as root and runs the daemon as its uid.
  assert.deepEqual(await provision("sb-ok", uids({ harness: 1000, dockerd: 2375 })), { endpoint: SLOT_ENDPOINT });
  assert.deepEqual(await provision("sb-ok2", DOCKER_READY), { endpoint: SLOT_ENDPOINT });
  // A Sandbox with no Docker access serves whatever the uid, and with none reported.
  const { exec } = cluster([uids({ harness: 2375 })]);
  assert.deepEqual(
    await kubeSandbox({ imagesPath: await mkImages(DOCKER_REFS), ...provisionable, ...exec }).provision({
      name: "sb-nodocker",
      runId: "r",
      workflow: "w",
      ...withApp,
    }),
    { endpoint: SLOT_ENDPOINT },
  );
});

test("rootful Docker access composes the same daemon's container, with the argument rootful (ADR-0085)", async () => {
  const { exec, calls } = cluster([DOCKER_READY]);
  await kubeSandbox({
    imagesPath: await mkImages(DOCKER_REFS),
    ...provisionable,
    ...exec,
    runtimeClassName: "kata-jr2",
  }).provision({ name: "sb-rootful", runId: "r", workflow: "w", ...withApp, docker: "rootful" });
  const spec = crOf(calls).spec;
  const dockerd = spec.sidecars.find((c: { name: string }) => c.name === "dockerd");
  assert.deepEqual(dockerd.args, ["rootful"]);
  assert.equal(dockerd.image, "jr2-dockerd:k00", "one Kit image for both values");
  assert.equal(dockerd.securityContext.privileged, true);
  assert.equal(dockerd.env, undefined, "no env of jr2's, and no Stand-in, in rootful either");
  const env = spec.env as Array<{ name: string; value?: string }>;
  assert.ok(env.some((e) => e.name === "DOCKER_HOST" && e.value === "tcp://127.0.0.1:2375"));
  assert.match(spec.initContainers[0].command[2], /command -v docker/);
});

test("in the node's-kernel case rootful Docker access is refused, naming its value (ADR-0085)", async () => {
  const { exec, calls } = cluster();
  const port = kubeSandbox({ imagesPath: await mkImages(DOCKER_REFS), ...provisionable, ...exec });
  await assert.rejects(
    port.provision({ name: "sb-nokvm-rf", runId: "r", workflow: "w", ...withApp, docker: "rootful" }),
    /its Workspace has Docker access \("rootful"\), and this Instance's Isolation case is the node's kernel/,
  );
  assert.deepEqual(calls, [], "nothing is written");
});

test("a stated share of the Docker daemon lands on its container and comes out of the Harness share (ADR-0085, ADR-0060)", async () => {
  const { exec, calls } = cluster([DOCKER_READY]);
  await kubeSandbox({
    imagesPath: await mkImages(DOCKER_REFS),
    ...provisionable,
    ...exec,
    runtimeClassName: "kata-jr2",
  }).provision({
    name: "sb-dshare",
    runId: "r",
    workflow: "w",
    ...withApp,
    docker: "rootless",
    dockerResources: { limits: { memory: "768Mi", cpu: "500m" } },
  });
  const spec = crOf(calls).spec;
  const dockerd = spec.sidecars.find((c: { name: string }) => c.name === "dockerd");
  assert.deepEqual(dockerd.resources, {
    requests: { cpu: "500m", memory: "768Mi" },
    limits: { cpu: "500m", memory: "768Mi" },
  });
  assert.deepEqual(spec.resources.limits, { cpu: "500m", memory: "1280Mi" });
});

test("a Docker daemon's share that leaves the Harness below its floor fails the provision, with nothing applied (ADR-0085, ADR-0060)", async () => {
  const { exec, calls } = cluster();
  await assert.rejects(
    kubeSandbox({
      imagesPath: await mkImages(DOCKER_REFS),
      ...provisionable,
      ...exec,
      runtimeClassName: "kata-jr2",
    }).provision({
      name: "sb-dtiny",
      runId: "r",
      workflow: "w",
      ...withApp,
      docker: "rootless",
      dockerResources: { limits: { memory: "1920Mi" } },
    }),
    /Sandbox "sb-dtiny" cannot be provisioned: the Size leaves the Harness container 128Mi memory, below its 256Mi floor: .* − the Docker daemon's 1920Mi \(its docker\.resources\.limits\.memory\) — raise the Size's limits\.memory, or shrink the Docker daemon's split/,
  );
  assert.deepEqual(calls, []);
});

test("a Ready Sandbox with rootful Docker access serves whatever its Harness's uid, and with none reported (ADR-0085)", async () => {
  for (const [name, uids] of [
    ["sb-rf-same", { harness: { uid: 2375 } }],
    ["sb-rf-nouid", { harness: {} }],
  ] as const) {
    const { exec } = cluster([{ ...READY, containers: uids }]);
    assert.deepEqual(
      await kubeSandbox({
        imagesPath: await mkImages(DOCKER_REFS),
        ...provisionable,
        ...exec,
        runtimeClassName: "kata-jr2",
      }).provision({ name, runId: "r", workflow: "w", ...withApp, docker: "rootful" }),
      { endpoint: SLOT_ENDPOINT },
    );
  }
});
