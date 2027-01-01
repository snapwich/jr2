// The Sandbox port on Kubernetes (ADR-0001, ADR-0021, ADR-0058, ADR-0063): one Workspace object for
// each Sandbox, and its status alone is read. Pinned: the object's exact fields; each shape of the
// status (Pending with the scheduler's words, a quota's refusal, Refused, Ready, Lost, a restart with
// a last end, a crash loop); a key, an address or a pod UID that changes after Ready is not trusted;
// a status of wrong types or huge strings is data that throws nothing; and the Harness's key that the
// status gives reaches the mutual TLS of each call. The cluster is the fake API server (ADR-0010).

import { test } from "node:test";
import assert from "node:assert/strict";
import { kubeClient } from "../../src/cluster/kube-client.ts";
import { makeKeyCert } from "@jr2/agent-protocol/key-cert";
import { placementKey } from "../../src/cluster/placement-key.ts";
import { workspaceHeldPod } from "../../src/config/held-secrets.ts";
import { neverDelivered } from "../../src/lib/dial.ts";
import { effectorTarget } from "../../src/server/instance.ts";
import { isKeyRefusal, pinnedFetch } from "@jr2/agent-protocol/pinned-tls";
import {
  attachDialRetries,
  harnessUrlOf,
  KeyUnknown,
  kubeWorkspaces,
  type KubeWorkspacesOptions,
} from "../../src/cluster/workspace-kube.ts";
import { PassThrough, type Duplex } from "node:stream";
import { MAX_STATUS_TEXT, statusText, workspaceObject, workspaceView } from "../../src/cluster/workspace-object.ts";
import type { Continuity, PlaceRequest } from "../../src/authoring/workspace.ts";
import type { HarnessRestarts } from "../../src/turns/actor.ts";
import type { PlacingWait } from "../../src/turns/registration.ts";
import { fakeKube, type FakeKube } from "../_fake-kube.ts";
import { json, pinnedHarness } from "../_pinned-harness.ts";

const KEY = Buffer.from("the-signing-key-of-the-instance");
const NAME = "ws-run1-coder-0123456789ab";
const ASSEMBLY = "0123456789ab";
const HARNESS = makeKeyCert();
const EFFECTOR = makeKeyCert();

function cluster(over: Partial<KubeWorkspacesOptions> = {}) {
  const api = fakeKube();
  const client = kubeClient({ baseUrl: "https://kube.test", fetch: api.fetch, token: async () => api.token });
  const port = kubeWorkspaces({
    namespace: "jr2-test",
    client,
    signingKey: KEY,
    credentials: () => [{ match: "github.com/acme/" }],
    readyTimeoutMs: 2_000,
    log: () => {},
    ...over,
  });
  return { api, port };
}

const req = (over: Partial<PlaceRequest> = {}): PlaceRequest => ({
  name: NAME,
  runId: "run-1",
  workflow: "ticket",
  path: "coder",
  route: ["coder"],
  repos: [
    { slot: "app", url: "https://github.com/acme/app.git", perRun: true },
    { slot: "docs", url: "https://github.com/acme/docs.git", perRun: false },
  ],
  assembly: ASSEMBLY,
  ...over,
});

/** A pod's status as the operator copies it. */
const pod = (name: string, uid: string, containers: unknown[], scheduled = true) => ({
  name,
  uid,
  node: "node-1",
  ready: true,
  scheduled: { status: scheduled ? "True" : "False" },
  containers,
});
const ready = (name: string, restarts = 0, lastEnd?: unknown) => ({
  name,
  ready: true,
  restarts,
  ...(lastEnd ? { lastEnd } : {}),
});

/** The status of a Ready pair. */
const readyStatus = (over: { harness?: string; effector?: string; address?: string; custodianUid?: string } = {}) => ({
  phase: "Ready",
  pair: "p-1",
  custodian: {
    pod: pod("jr2-p-1", over.custodianUid ?? "uid-c", [ready("harness"), ready("proxy"), ready("effector")]),
    service: "jr2-p-1",
    address: over.address ?? "10.96.0.12",
    keys: { harness: over.harness ?? HARNESS.publicKey, effector: over.effector ?? EFFECTOR.publicKey },
  },
  sandbox: { name: NAME, uid: "uid-cr", started: true, pod: pod(NAME, "uid-s", [ready("sandbox")]) },
});

/** Place, and answer the wait with a scheduled Sandbox pod. */
async function placed(api: FakeKube, port: ReturnType<typeof cluster>["port"], status: unknown = readyStatus()) {
  const waits: PlacingWait[] = [];
  const p = port.place(req(), { onWait: (w) => waits.push(w) });
  await until(() => api.object("workspaces", NAME) !== undefined);
  api.setStatus("workspaces", NAME, status);
  await p;
  return waits;
}

async function until(cond: () => boolean, what = "the condition"): Promise<void> {
  for (let i = 0; i < 1_000; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`${what} never held`);
}

test("place writes ONE Workspace object with the fields of ADR-0001 and nothing else of the Machine", async () => {
  const { api, port } = cluster();
  try {
    const before = Date.now();
    await placed(api, port);
    const creates = api.writes.filter((c) => c.method === "POST");
    assert.deepEqual(
      creates.map((c) => c.target),
      ["workspaces"],
      "one create, of a Workspace object: no pod, no Secret, no ConfigMap, no Sandbox CR",
    );
    assert.ok(
      api.calls.every((c) => c.target.split("/")[0] === "workspaces"),
      "the port reads and writes Workspace objects alone",
    );
    const body = creates[0]!.body;
    assert.equal(creates[0]!.namespace, "jr2-test");
    assert.equal(body.apiVersion, "jr2.dev/v1alpha1");
    assert.equal(body.kind, "Workspace");
    assert.deepEqual(body.metadata.labels, { "jr2.dev/run": "run-1", "jr2.dev/workspace": "coder" });
    assert.deepEqual(body.metadata.annotations, { "jr2.dev/hold": "held" });
    assert.deepEqual(Object.keys(body.metadata).sort(), ["annotations", "labels", "name", "namespace"]);
    assert.equal(body.metadata.name, NAME);
    const spec = body.spec;
    assert.deepEqual(Object.keys(spec).sort(), [
      "assembly",
      "path",
      "publicKey",
      "repos",
      "run",
      "shutdownTime",
      "value",
      "workspace",
    ]);
    assert.equal(spec.assembly, ASSEMBLY);
    assert.equal(spec.workspace, workspaceHeldPod({ workflow: "ticket", route: ["coder"] }));
    assert.equal(spec.run, "run-1");
    assert.equal(spec.path, "coder");
    // Only the url that the run's input binds: a static Binding is in the converged ConfigMap.
    assert.deepEqual(spec.repos, [{ slot: "app", url: "https://github.com/acme/app.git" }]);
    assert.equal(spec.publicKey, placementKey(KEY, NAME).publicKey);
    assert.match(spec.value, /^[A-Za-z0-9._~+/=-]{16,200}$/);
    const end = Date.parse(spec.shutdownTime);
    assert.ok(end >= before + 30 * 60_000 - 1_000 && end <= Date.now() + 30 * 60_000 + 1_000, "the first Lease");
  } finally {
    port.stop();
  }
});

test("each object has its own random value; a name of the prefix jr2- or `instance` is refused before a write", () => {
  const base = {
    name: NAME,
    namespace: "n",
    assembly: ASSEMBLY,
    workspace: "ws-1",
    run: "run-1",
    path: "a",
    repos: [],
    shutdownTime: new Date().toISOString(),
    publicKey: placementKey(KEY, NAME).publicKey,
    value: "v".repeat(43),
  };
  assert.equal(workspaceObject(base).metadata?.name, NAME);
  for (const name of ["jr2-x", "jr2", "instance", "Ws-1", "a".repeat(64), "ws.1"]) {
    assert.throws(() => workspaceObject({ ...base, name }), /cannot be written/, name);
  }
  assert.throws(() => workspaceObject({ ...base, assembly: "nothex" }), /12 hex digits/);
  assert.throws(() => workspaceObject({ ...base, run: "a,b=c" }), /not a label value/);
  assert.throws(() => workspaceObject({ ...base, path: "a\u001b[2J" }), /path is not valid/);
  assert.throws(
    () => workspaceObject({ ...base, repos: [{ slot: "app", url: "https://x/ y" }] }),
    /url of Repo Slot "app"/,
  );
  assert.throws(() => workspaceObject({ ...base, value: "short" }), /random value/);
});

test("a per-run url that no git.credentials entry matches is refused before any write (ADR-0051)", async () => {
  const { api, port } = cluster({ credentials: () => [{ match: "github.com/other/" }] });
  try {
    await assert.rejects(port.place(req(), { onWait: () => {} }), /refuses the per-run repo .*no git.credentials/);
    assert.deepEqual(api.writes, []);
  } finally {
    port.stop();
  }
});

test("placing hears the scheduler's words, a quota's refusal of the Custodian and of the Sandbox pod, and ends when the Sandbox pod has a node (ADR-0064)", async () => {
  const { api, port } = cluster();
  try {
    const waits: PlacingWait[] = [];
    let done = false;
    const p = port.place(req(), { onWait: (w) => waits.push(w) }).then(() => (done = true));
    await until(() => api.object("workspaces", NAME) !== undefined);
    api.setStatus("workspaces", NAME, {
      phase: "Pending",
      custodian: { refusal: 'pods "jr2-p-1" is forbidden: exceeded quota: q, requested: cpu=2' },
    });
    await until(() => waits.length === 1);
    api.setStatus("workspaces", NAME, {
      phase: "Pending",
      custodian: {
        pod: {
          name: "jr2-p-1",
          ready: false,
          scheduled: {
            status: "False",
            reason: "Unschedulable",
            message: "0/3 nodes are available: 3 Insufficient cpu.",
          },
        },
      },
    });
    await until(() => waits.length === 2);
    api.setStatus("workspaces", NAME, {
      phase: "Pending",
      custodian: { pod: pod("jr2-p-1", "uid-c", [ready("harness")]) },
      sandbox: {
        name: NAME,
        ready: { status: "False", reason: "ReconcilerError", message: "exceeded quota: q, requested: memory=3Gi" },
      },
    });
    await until(() => waits.length === 3);
    assert.equal(done, false, "a wait for capacity has no deadline");
    api.setStatus("workspaces", NAME, readyStatus());
    await p;
    assert.deepEqual(waits, [
      { on: "quota", message: 'pods "jr2-p-1" is forbidden: exceeded quota: q, requested: cpu=2' },
      { on: "node", message: "0/3 nodes are available: 3 Insufficient cpu." },
      { on: "quota", message: "exceeded quota: q, requested: memory=3Gi" },
    ]);
  } finally {
    port.stop();
  }
});

test("a Refused object fails the place with the operator's words (ADR-0001)", async () => {
  const { api, port } = cluster();
  try {
    const p = port.place(req(), { onWait: () => {} });
    await until(() => api.object("workspaces", NAME) !== undefined);
    api.setStatus("workspaces", NAME, { phase: "Refused", message: "no Workspace ws-x in jr2-converged-0123456789ab" });
    await assert.rejects(p, /the operator refused the Workspace object .*no Workspace ws-x in jr2-converged/);
  } finally {
    port.stop();
  }
});

test("a place again of the same run and path keeps the object and renews its Lease; another run's object is refused", async () => {
  const { api, port } = cluster();
  try {
    await placed(api, port);
    const value = api.object("workspaces", NAME).spec.value;
    await port.place(req(), { onWait: () => {} });
    assert.equal(api.writes.filter((c) => c.method === "POST").length, 2, "the second create met the first object");
    assert.equal(api.object("workspaces", NAME).spec.value, value, "the value stays the object's");
    assert.ok(api.writes.some((c) => c.method === "PATCH" && c.body?.spec?.shutdownTime !== undefined));
    await assert.rejects(port.place(req({ runId: "run-2" }), { onWait: () => {} }), /of another run or path/);
  } finally {
    port.stop();
  }
});

test("a place that meets an object of this name adopts it only when its whole spec is the one it would write: another Assembly, Workspace id or per-run url is refused (ADR-0001)", async () => {
  const want = workspaceObject({
    name: NAME,
    namespace: "jr2-test",
    assembly: ASSEMBLY,
    workspace: workspaceHeldPod({ workflow: "ticket", route: ["coder"] }),
    run: "run-1",
    path: "coder",
    repos: [{ slot: "app", url: "https://github.com/acme/app.git" }],
    shutdownTime: new Date().toISOString(),
    publicKey: placementKey(KEY, NAME).publicKey,
    value: "a-random-value-of-sixteen-or-more",
  });
  const cases: Array<[string, (spec: any) => void, RegExp]> = [
    ["another Assembly", (s) => (s.assembly = "ffffffffffff"), /names another Assembly/],
    ["another Workspace id", (s) => (s.workspace = "another-workspace-id"), /names another Workspace id/],
    ["another url", (s) => (s.repos = [{ slot: "app", url: "https://evil.example/x.git" }]), /per-run repos/],
    ["one more url", (s) => s.repos.push({ slot: "docs", url: "https://evil.example/y.git" }), /per-run repos/],
    ["no url", (s) => delete s.repos, /per-run repos/],
    ["repos of the wrong shape", (s) => (s.repos = "https://evil.example/x.git"), /per-run repos/],
  ];
  for (const [what, change, refusal] of cases) {
    const { api, port } = cluster();
    try {
      const obj = structuredClone(want) as any;
      change(obj.spec);
      api.seed("workspaces", obj);
      api.setStatus("workspaces", NAME, readyStatus());
      await assert.rejects(port.place(req(), { onWait: () => {} }), refusal, what);
      assert.equal(
        api.writes.filter((c) => c.method === "PATCH").length,
        0,
        `${what}: no renewal of an object that is not this Workspace's`,
      );
    } finally {
      port.stop();
    }
  }
  // The same spec is this Workspace's: it is adopted.
  const { api, port } = cluster();
  try {
    api.seed("workspaces", structuredClone(want) as any);
    api.setStatus("workspaces", NAME, readyStatus());
    await port.place(req(), { onWait: () => {} });
  } finally {
    port.stop();
  }
});

test("provision: Ready with both UIDs, the address and the Harness's key is the endpoint on 8443; an IPv6 address is in brackets", async () => {
  const { api, port } = cluster();
  try {
    await placed(api, port, { phase: "Pending", sandbox: { pod: pod(NAME, "uid-s", []) } });
    const p = port.provision(NAME);
    api.setStatus("workspaces", NAME, readyStatus());
    assert.deepEqual(await p, { endpoint: "https://10.96.0.12:8443" });
    assert.equal(await port.harnessKeys(NAME), HARNESS.publicKey);
    assert.equal(port.effectorKey(NAME), EFFECTOR.publicKey);
    assert.equal(port.custodianAddress(NAME), "10.96.0.12");
    assert.equal(harnessUrlOf("fd00::12"), "https://[fd00::12]:8443");
  } finally {
    port.stop();
  }
});

test("provision: a Ready status with no key, no address or one UID only is no serving pair, and the budget names that", async () => {
  const { api, port } = cluster({ readyTimeoutMs: 300 });
  try {
    await placed(api, port, { phase: "Pending", sandbox: { pod: pod(NAME, "uid-s", []) } });
    const status = readyStatus();
    delete (status.custodian.keys as { harness?: string }).harness;
    api.setStatus("workspaces", NAME, status);
    await assert.rejects(port.provision(NAME), /holds no whole identity: it lacks the Harness's key \(ADR-0063\)/);
    assert.equal(await port.harnessKeys(NAME), undefined);
    const noUid = readyStatus();
    delete (noUid.sandbox.pod as { uid?: string }).uid;
    api.setStatus("workspaces", NAME, noUid);
    await assert.rejects(port.provision(NAME), /holds no whole identity: it lacks the Sandbox pod's UID \(ADR-0063\)/);
    const oldOperator = readyStatus();
    delete (oldOperator.sandbox as { started?: boolean }).started;
    api.setStatus("workspaces", NAME, oldOperator);
    const lacks = new RegExp(
      `lacks the operator's record that the Sandbox pod ${NAME} started .*an operator older than the Orchestrator does not write`,
    );
    await assert.rejects(port.provision(NAME), lacks);
    await assert.rejects(
      port.attach({ name: NAME, repos: [] } as unknown as Parameters<typeof port.attach>[0]),
      lacks,
      "the attach says the same, and not that the Sandbox is gone",
    );
  } finally {
    port.stop();
  }
});

test("provision: a container that crash-loops, or one the kubelet will never start, fails it at once by name (ADR-0063)", async () => {
  const { api, port } = cluster({ readyTimeoutMs: 60_000 });
  try {
    await placed(api, port, { phase: "Pending", sandbox: { pod: pod(NAME, "uid-s", []) } });
    const p = port.provision(NAME);
    api.setStatus("workspaces", NAME, {
      phase: "Pending",
      custodian: {
        pod: pod("jr2-p-1", "uid-c", [
          {
            name: "harness",
            ready: false,
            restarts: 2,
            lastEnd: { reason: "Error", exitCode: 1, message: "jr2-harness: JR2_ORCHESTRATOR_KEY is not a key" },
          },
        ]),
      },
      sandbox: { pod: pod(NAME, "uid-s", []) },
    });
    await assert.rejects(
      p,
      /container "harness" restarted 2 times .*Error, exit 1: jr2-harness: JR2_ORCHESTRATOR_KEY is not a key/,
    );
    api.setStatus("workspaces", NAME, {
      phase: "Pending",
      sandbox: {
        pod: pod(NAME, "uid-s", [
          { name: "sandbox", ready: false, restarts: 0, waiting: { reason: "InvalidImageName", message: "bad ref" } },
        ]),
      },
    });
    // The watch's word on the new status first: the harness container is gone from it.
    const heard: HarnessRestarts[] = [];
    const off = port.harnessRestarts(NAME, (h) => heard.push(h));
    await until(() => heard.some((h) => h.lastTerminated === undefined));
    off();
    await assert.rejects(
      port.provision(NAME),
      /the Sandbox pod's container "sandbox" cannot start: InvalidImageName: bad ref/,
    );
  } finally {
    port.stop();
  }
});

test("provision: a User Container or Sandbox Image ref that runs as root fails it at once, naming the image's USER line (ADR-0005, ADR-0037)", async () => {
  const { api, port } = cluster({ readyTimeoutMs: 60_000 });
  try {
    await placed(api, port, { phase: "Pending", sandbox: { pod: pod(NAME, "uid-s", []) } });
    const p = port.provision(NAME);
    api.setStatus("workspaces", NAME, {
      phase: "Pending",
      sandbox: {
        pod: pod(NAME, "uid-s", [
          {
            name: "user",
            ready: false,
            restarts: 0,
            waiting: {
              reason: "CreateContainerConfigError",
              message: `container has runAsNonRoot and image will run as root (pod: "${NAME}_ns(uid-s)", container: user)`,
            },
          },
        ]),
      },
    });
    await assert.rejects(
      p,
      /the Sandbox pod's container "user" cannot start: its image runs as root.*USER.*\(ADR-0005, ADR-0037\)/,
    );
  } finally {
    port.stop();
  }
});

test("provision: an image whose USER is a name fails it at once: the kubelet cannot prove a name non-root (ADR-0037)", async () => {
  const { api, port } = cluster({ readyTimeoutMs: 60_000 });
  try {
    await placed(api, port, { phase: "Pending", sandbox: { pod: pod(NAME, "uid-s", []) } });
    const p = port.provision(NAME);
    api.setStatus("workspaces", NAME, {
      phase: "Pending",
      sandbox: {
        pod: pod(NAME, "uid-s", [
          {
            name: "sandbox",
            ready: false,
            restarts: 0,
            waiting: {
              reason: "CreateContainerConfigError",
              message:
                "container has runAsNonRoot and image has non-numeric user (dev), cannot verify user is non-root",
            },
          },
        ]),
      },
    });
    await assert.rejects(p, /container "sandbox" cannot start: its image's USER is a name/);
  } finally {
    port.stop();
  }
});

test("provision: a CreateContainerConfigError of a missing Secret waits, as the kubelet retries it", async () => {
  const { api, port } = cluster({ readyTimeoutMs: 1_500 });
  try {
    await placed(api, port, {
      phase: "Pending",
      sandbox: {
        pod: pod(NAME, "uid-s", [
          {
            name: "sandbox",
            ready: false,
            restarts: 0,
            waiting: { reason: "CreateContainerConfigError", message: 'secret "x" not found' },
          },
        ]),
      },
    });
    await assert.rejects(port.provision(NAME), /not Ready within/);
  } finally {
    port.stop();
  }
});

test("Lost: the provision fails, and Continuity says which pod, its reason and its words (ADR-0021)", async () => {
  const { api, port } = cluster();
  try {
    await placed(api, port);
    await port.provision(NAME);
    const seen: Continuity[] = [];
    const off = port.continuity(NAME, (c) => seen.push(c));
    await until(() => seen.length === 1);
    // The Sandbox pod's UID rides each word: a loss's Incident is keyed by it (ADR-0087).
    assert.deepEqual(seen[0], { present: true, uid: "uid-s" });
    api.setStatus("workspaces", NAME, {
      ...readyStatus(),
      phase: "Lost",
      lost: {
        pod: "sandbox",
        name: NAME,
        uid: "uid-s",
        reason: "Evicted",
        message: "The node was low on resource: memory.",
        at: "2026-12-05T10:00:00Z",
      },
    });
    await until(() => seen.length === 2);
    assert.deepEqual(seen[1], {
      present: true,
      lost: { reason: "Evicted", message: `the sandbox pod ${NAME}: The node was low on resource: memory.` },
      uid: "uid-s",
    });
    await assert.rejects(port.provision(NAME), /is Lost while it provisioned: Evicted/);
    assert.equal(await port.harnessKeys(NAME), undefined, "a Lost pair has no key");
    api.remove("workspaces", NAME);
    await until(() => seen.length === 3);
    assert.deepEqual(seen[2], { present: false, uid: "uid-s" }, "gone: the last UID that the status showed");
    off();
  } finally {
    port.stop();
  }
});

test("lossVerdict waits a bounded time for the operator's Lost verdict, and answers at once for a name that the watch does not hold (ADR-0021)", async () => {
  const { api, port } = cluster();
  try {
    await placed(api, port);
    await port.provision(NAME);
    assert.equal(await port.lossVerdict!(NAME, 30), undefined, "no verdict in the bound");
    const started = Date.now();
    assert.equal(await port.lossVerdict!("ws-unknown", 10_000), undefined);
    assert.ok(Date.now() - started < 1_000, "a name that the watch does not hold is not waited for");
    const verdict = port.lossVerdict!(NAME, 10_000);
    api.setStatus("workspaces", NAME, {
      ...readyStatus(),
      phase: "Lost",
      lost: {
        pod: "custodian",
        name: "jr2-custodian-x",
        uid: "uid-c",
        reason: "Evicted",
        message: 'Usage of EmptyDir volume "harness-tmp" exceeds the limit "1Gi". ',
        at: "2026-12-05T10:00:00Z",
      },
    });
    assert.deepEqual(await verdict, {
      reason: "Evicted",
      message: 'the custodian pod jr2-custodian-x: Usage of EmptyDir volume "harness-tmp" exceeds the limit "1Gi". ',
    });
    assert.equal((await port.lossVerdict!(NAME, 10_000))?.reason, "Evicted", "a verdict there now answers at once");
  } finally {
    port.stop();
  }
});

test("a restart of the harness container with its last end reaches harnessRestarts; a memory kill of the Sandbox's container is memoryFault's (ADR-0021, ADR-0061)", async () => {
  const { api, port } = cluster();
  try {
    await placed(api, port);
    await port.provision(NAME);
    const heard: HarnessRestarts[] = [];
    const off = port.harnessRestarts(NAME, (h) => heard.push(h));
    await until(() => heard.length === 1);
    // The two pods' UIDs key the Incidents of the restarts and of the kills (ADR-0087).
    assert.deepEqual(heard[0], { restartCount: 0, custodianUid: "uid-c", sandboxUid: "uid-s" });
    const status = readyStatus();
    status.custodian.pod.containers[0] = ready("harness", 1, {
      reason: "Error",
      exitCode: 137,
      finishedAt: "2026-12-05T10:00:00Z",
      message: "killed",
    });
    status.sandbox.pod.containers[0] = ready("sandbox", 1, {
      reason: "OOMKilled",
      exitCode: 137,
      finishedAt: "2026-12-05T10:01:00Z",
    });
    api.setStatus("workspaces", NAME, status);
    await until(() => heard.length === 2);
    assert.deepEqual(heard[1], {
      restartCount: 1,
      lastTerminated: { reason: "Error", exitCode: 137, finishedAt: "2026-12-05T10:00:00Z" },
      // The Sandbox's own end too: the actor's notice of a kernel kill reads it (ADR-0061, layer 5).
      sandboxLastTerminated: { reason: "OOMKilled", exitCode: 137, finishedAt: "2026-12-05T10:01:00Z" },
      custodianUid: "uid-c",
      sandboxUid: "uid-s",
    });
    const kill = await port.memoryFault(NAME, new Date("2026-12-05T09:59:00Z"));
    assert.match(kill?.reason ?? "", /^memory limit \(OOMKilled\)/);
    assert.equal(kill?.at, "2026-12-05T10:01:00Z");
    assert.equal(await port.memoryFault(NAME, new Date("2026-12-05T11:00:00Z")), undefined, "a kill before `since`");
    assert.equal(await port.memoryFault("ws-unknown", new Date(0)), undefined);
    off();
  } finally {
    port.stop();
  }
});

test("the memory kill of a Sandbox whose Machine states its Size names that limit (ADR-0060, ADR-0061)", async () => {
  const { api, port } = cluster();
  try {
    const p = port.place(req({ resources: { limits: { memory: "4Gi" } } }), { onWait: () => {} });
    await until(() => api.object("workspaces", NAME) !== undefined);
    const status = readyStatus();
    status.sandbox.pod.containers[0] = ready("sandbox", 1, {
      reason: "OOMKilled",
      exitCode: 137,
      finishedAt: "2026-12-05T10:01:00Z",
    });
    api.setStatus("workspaces", NAME, status);
    await p;
    const kill = await port.memoryFault(NAME, new Date("2026-12-05T09:59:00Z"));
    assert.equal(kill?.limit, "4Gi");
    assert.match(kill?.reason ?? "", /^memory limit \(OOMKilled, limit 4Gi\): /);
    // A harness container that ended OOMKilled is no memory kill of the Sandbox.
    const other = readyStatus();
    other.custodian.pod.containers[0] = ready("harness", 1, {
      reason: "OOMKilled",
      exitCode: 137,
      finishedAt: "2026-12-05T10:02:00Z",
    });
    api.setStatus("workspaces", NAME, other);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(await port.memoryFault(NAME, new Date("2026-12-05T10:01:30Z")), undefined);
  } finally {
    port.stop();
  }
});

test("a key, an address or a pod UID that changes after Ready is not trusted: no key for it, and the Workspace is Lost (ADR-0058, ADR-0021)", async () => {
  for (const [what, change] of [
    ["the Harness's key", { harness: makeKeyCert().publicKey }],
    ["the Effector's key", { effector: makeKeyCert().publicKey }],
    ["the Custodian's address", { address: "10.96.0.99" }],
    ["the Custodian pod's UID", { custodianUid: "uid-other" }],
  ] as const) {
    const { api, port } = cluster();
    try {
      await placed(api, port);
      await port.provision(NAME);
      const seen: Continuity[] = [];
      const off = port.continuity(NAME, (c) => seen.push(c));
      await until(() => seen.length === 1);
      api.setStatus("workspaces", NAME, readyStatus(change));
      await until(() => seen.length === 2);
      assert.equal(seen[1]!.present, true);
      const lost = (seen[1] as { lost?: { reason: string; message: string } }).lost;
      assert.equal(lost?.reason, "IdentityChanged", what);
      assert.match(lost!.message, new RegExp(`changed ${what.replace(/[()]/g, "\\$&")}`));
      assert.equal(await port.harnessKeys(NAME), undefined, what);
      assert.equal((await port.harnessPinned(NAME).harnessKey) instanceof Function, true);
      assert.equal(await (port.harnessPinned(NAME).harnessKey as () => Promise<string>)(), "", what);
      await assert.rejects(port.provision(NAME), /IdentityChanged/);
      // The first identity back is trusted again: the status said it before.
      api.setStatus("workspaces", NAME, readyStatus());
      await until(() => seen.length === 3);
      assert.equal(await port.harnessKeys(NAME), HARNESS.publicKey);
      off();
    } finally {
      port.stop();
    }
  }
});

/** The status while the operator makes the Sandbox again (ADR-0021): its first pod `uid` never started. */
const REPLACED = {
  sandboxUid: "uid-cr-0",
  uid: "uid-s-0",
  message: `the operator makes the Sandbox again one time, because its first pod ${NAME} did not start on the node node-1 in 60 s`,
  at: "2026-12-27T10:00:00Z",
};

test("provision: a Sandbox that the operator makes again is a wait with the operator's words, and the pair of the next pod is trusted (ADR-0021)", async () => {
  const { api, port } = cluster();
  try {
    const { custodian } = readyStatus();
    const first = { name: NAME, uid: "uid-cr-0", pod: { ...pod(NAME, "uid-s-0", []), ready: false } };
    await placed(api, port, { phase: "Pending", custodian, sandbox: first });
    // A wire that asks for the key now must not pin the UID of a pod that the operator can replace.
    assert.equal(await port.harnessKeys(NAME), undefined, "the pod did not start: the pair has no whole identity");

    const waits: unknown[] = [];
    const replaced: unknown[] = [];
    const p = port.provision(NAME, { onWait: (w) => waits.push(w), onReplaced: (r) => replaced.push(r) });
    await until(() => waits.length === 1);
    assert.deepEqual(waits.splice(0), [undefined], "no replacement goes on");
    api.setStatus("workspaces", NAME, {
      phase: "Pending",
      message: `waiting until the pod is gone; ${REPLACED.message}`,
      custodian,
      sandbox: first,
      replaced: REPLACED,
    });
    await until(() => waits.length === 1);
    api.setStatus("workspaces", NAME, {
      phase: "Pending",
      message: `making the Sandbox CR; ${REPLACED.message}`,
      custodian,
      replaced: REPLACED,
    });
    await until(() => waits.length === 2);
    assert.deepEqual(waits, [
      { on: "replacement", message: `waiting until the pod is gone; ${REPLACED.message}` },
      { on: "replacement", message: `making the Sandbox CR; ${REPLACED.message}` },
    ]);
    api.setStatus("workspaces", NAME, { ...readyStatus(), replaced: REPLACED });
    assert.deepEqual(await p, { endpoint: "https://10.96.0.12:8443" });
    assert.deepEqual(replaced, [{ uid: "uid-s-0", at: REPLACED.at, message: REPLACED.message }], "told one time");
    assert.equal(await port.harnessKeys(NAME), HARNESS.publicKey);
    const seen: Continuity[] = [];
    const off = port.continuity(NAME, (c) => seen.push(c));
    await until(() => seen.length === 1);
    assert.deepEqual(seen[0], { present: true, uid: "uid-s" }, "the replacement is no loss");
    off();
  } finally {
    port.stop();
  }
});

test("provision: a replacement that the operator took back is no wait (ADR-0021)", async () => {
  const { api, port } = cluster();
  try {
    const { custodian, sandbox } = readyStatus();
    const first = { ...sandbox, started: false, pod: { ...sandbox.pod, ready: false } };
    await placed(api, port, { phase: "Pending", custodian, sandbox: first, message: "going", replaced: REPLACED });
    const waits: unknown[] = [];
    const p = port.provision(NAME, { onWait: (w) => waits.push(w), onReplaced: () => {} });
    await until(() => waits.length === 1);
    api.setStatus("workspaces", NAME, {
      phase: "Pending",
      custodian,
      sandbox: { ...first, started: true },
      message: "started",
    });
    await until(() => waits.length === 2);
    assert.deepEqual(waits, [{ on: "replacement", message: "going" }, undefined]);
    api.setStatus("workspaces", NAME, readyStatus());
    await p;
  } finally {
    port.stop();
  }
});

test("provision: a later fault of a pair whose Sandbox was made again names the first fault too (ADR-0021)", async () => {
  const { api, port } = cluster({ readyTimeoutMs: 300 });
  try {
    const { custodian } = readyStatus();
    const sandbox = { name: NAME, uid: "uid-cr", pod: { ...pod(NAME, "uid-s", []), ready: false } };
    await placed(api, port, { phase: "Pending", custodian, sandbox });
    api.setStatus("workspaces", NAME, {
      phase: "Pending",
      message: `the Sandbox's pod is not Ready; ${REPLACED.message}`,
      custodian,
      sandbox,
      replaced: REPLACED,
    });
    await assert.rejects(
      port.provision(NAME),
      /was not Ready within .*the Sandbox's pod is not Ready; .*did not start on the node node-1/,
    );
    api.setStatus("workspaces", NAME, {
      phase: "Lost",
      custodian,
      sandbox,
      replaced: REPLACED,
      lost: { pod: "sandbox", name: NAME, reason: "PodDeleted", message: "gone" },
    });
    const told: unknown[] = [];
    const lost = port.provision(NAME, { onWait: () => {}, onReplaced: (r) => told.push(r) });
    await assert.rejects(lost, /is Lost .*PodDeleted.*; before it, .*did not start on the node node-1/);
    assert.equal(told.length, 1, "the replacement is told also when the same status ends the provision");
    api.setStatus("workspaces", NAME, { phase: "Refused", message: "no RuntimeClass", custodian, replaced: REPLACED });
    let refused = false;
    const off = port.continuity(NAME, (c) => (refused ||= c.present && c.lost?.reason === "Refused"));
    await until(() => refused);
    off();
    await assert.rejects(
      port.provision(NAME),
      /refused .*no RuntimeClass.*; before it, .*did not start on the node node-1/,
    );
  } finally {
    port.stop();
  }
});

test("a status of wrong types is data: each such field is absent, nothing throws, and no key or address comes from it", async () => {
  const { api, port } = cluster({ readyTimeoutMs: 300 });
  try {
    await placed(api, port, { phase: "Pending", sandbox: { pod: pod(NAME, "uid-s", []) } });
    for (const status of [
      "not an object",
      [1, 2],
      { phase: 5 },
      { phase: "Ready", custodian: "x", sandbox: null },
      {
        phase: "Ready",
        custodian: {
          pod: { uid: { $ne: 1 }, containers: "harness" },
          address: "evil.example.com",
          keys: { harness: "not-a-key", effector: 12 },
        },
        sandbox: {
          pod: { uid: 7, containers: [null, 5, { name: 9 }, { name: "sandbox", restarts: "x", lastEnd: [] }] },
        },
      },
      {
        phase: "Ready",
        custodian: {
          pod: pod("jr2-p-1", "uid-c", []),
          address: "10.96.0.12:8443",
          keys: { harness: `${HARNESS.publicKey}AAAA` },
        },
        sandbox: { pod: pod(NAME, "uid-s", []) },
      },
    ]) {
      api.setStatus("workspaces", NAME, status);
      await assert.rejects(port.provision(NAME), /was not Ready within/, JSON.stringify(status).slice(0, 80));
      assert.equal(await port.harnessKeys(NAME), undefined);
      assert.equal(port.custodianAddress(NAME), undefined);
    }
    // The shape read alone, on each of them and on objects that are not objects.
    for (const v of [undefined, null, 1, "x", [], { metadata: { name: 5 } }, { metadata: {} }]) {
      assert.equal(workspaceView(v), undefined);
    }
    const view = workspaceView({
      metadata: { name: NAME },
      status: { custodian: { pod: { containers: [{ name: "harness", restarts: 2 ** 40, ready: "yes" }] } } },
    });
    assert.deepEqual(view?.custodian.pod?.containers, [{ name: "harness", init: false, ready: false, restarts: 0 }]);
  } finally {
    port.stop();
  }
});

test("placing hears why no Sandbox is made while no node has the Proofs, also before the pair has a pod (ADR-0089)", async () => {
  const { api, port } = cluster();
  try {
    const waits: PlacingWait[] = [];
    const p = port.place(req(), { onWait: (w) => waits.push(w) });
    await until(() => api.object("workspaces", NAME) !== undefined);
    const unproven = "no node has the Proof of kernel for the RuntimeClass kata-jr2";
    api.setStatus("workspaces", NAME, { phase: "Pending", message: unproven, unproven });
    await until(() => waits.length === 1);
    assert.deepEqual(waits, [{ on: "node", message: unproven }]);
    api.setStatus("workspaces", NAME, { phase: "Refused", message: "no" });
    await assert.rejects(p);
  } finally {
    port.stop();
  }
});

test("huge strings and control characters in the status are cut to the bound and made safe to print (ADR-0063)", async () => {
  const huge = `\u001b]52;c;cGF5bG9hZA==\u0007${"x".repeat(10 * 1024 * 1024)}`;
  const view = workspaceView({
    metadata: { name: NAME, annotations: { "jr2.dev/hold": huge } },
    spec: { run: huge, path: huge },
    status: {
      phase: "Lost",
      message: huge,
      unproven: huge,
      custodian: {
        refusal: huge,
        pod: {
          name: huge,
          uid: huge,
          containers: Array.from({ length: 1000 }, (_, i) => ({ name: `c${i}`, waiting: { message: huge } })),
        },
      },
      lost: { pod: huge, reason: huge, message: huge },
    },
  })!;
  assert.ok(view.message!.length <= MAX_STATUS_TEXT);
  assert.doesNotMatch(view.message!, /[\u0000-\u0008\u000b-\u001f\u007f]/);
  assert.ok(view.message!.startsWith("�]52;c;"), "the escape is no escape");
  assert.ok(view.custodian.refusal!.length <= MAX_STATUS_TEXT);
  assert.ok(view.unproven!.length <= MAX_STATUS_TEXT);
  assert.equal(view.custodian.pod!.containers.length, 16, "the containers are cut to the CRD's bound");
  assert.ok(view.custodian.pod!.containers.every((c) => (c.waiting?.message?.length ?? 0) <= MAX_STATUS_TEXT));
  assert.ok(view.custodian.pod!.name!.length <= 253);
  assert.equal(view.spec.run, undefined, "a spec field over its bound is absent");
  assert.ok(view.hold!.length <= 64);
  assert.ok(view.lost!.reason.length <= 253);
  // A cut in the middle of a surrogate pair leaves no lone half.
  assert.equal(statusText(`${"a".repeat(3)}\u{1F600}`, 4), "aaa�");
  assert.equal(statusText("line\nand\ttab"), "line\nand\ttab");

  const { api, port } = cluster({ readyTimeoutMs: 300 });
  try {
    const waits: PlacingWait[] = [];
    const p = port.place(req(), { onWait: (w) => waits.push(w) });
    await until(() => api.object("workspaces", NAME) !== undefined);
    api.setStatus("workspaces", NAME, { phase: "Pending", custodian: { refusal: huge } });
    await until(() => waits.length === 1);
    assert.ok(waits[0]!.message.length <= MAX_STATUS_TEXT);
    api.setStatus("workspaces", NAME, { phase: "Refused", message: huge });
    await assert.rejects(p, (err: Error) => err.message.length < MAX_STATUS_TEXT + 200);
  } finally {
    port.stop();
  }
});

test("an attach's stale slots reach the port, each a slot of the answer, cut and with no control character (ADR-0051, ADR-0053)", async () => {
  const pins = placementKey(KEY, NAME).publicKey;
  const warning = "jr2: remote fetch failed (fatal: x\u001b[31m); serving the cache as of 2026-12-05T09:30:00Z";
  const harness = pinnedHarness(HARNESS, pins, (_r, res) =>
    json(res, 200, {
      repos: { app: "/work/app" },
      bases: { app: "main" },
      stale: { app: warning + "x".repeat(4000), other: "a slot that the attach did not answer" },
    }),
  );
  const { api, port } = cluster({ connect: harness.connect });
  try {
    await placed(api, port);
    await port.provision(NAME);
    const out = await port.attach({ name: NAME, repos: [{ slot: "app", url: "https://github.com/acme/app.git" }] });
    assert.deepEqual(Object.keys(out.stale ?? {}), ["app"]);
    assert.equal(out.stale!.app!.length, 1024);
    assert.ok(out.stale!.app!.startsWith("jr2: remote fetch failed (fatal: x [31m); serving the cache as of"));
  } finally {
    port.stop();
  }
});

test("the Harness's key of the status reaches the mutual TLS of the attach: no bearer, and another key is refused (ADR-0058)", async () => {
  const pins = placementKey(KEY, NAME).publicKey;
  const harness = pinnedHarness(HARNESS, pins, (r, res) =>
    json(res, 200, { repos: { app: "/work/app" }, bases: { app: "main" } }),
  );
  const { api, port } = cluster({ connect: harness.connect });
  try {
    await placed(api, port);
    await port.provision(NAME);
    const out = await port.attach({ name: NAME, repos: [{ slot: "app", url: "https://github.com/acme/app.git" }] });
    assert.deepEqual(out, { repos: { app: "/work/app" }, bases: { app: "main" } });
    assert.equal(harness.requests.length, 1);
    assert.equal(harness.requests[0]!.url, "/attach");
    assert.equal(harness.requests[0]!.authorization, undefined, "the key is the credential, not a bearer");
    const sent = JSON.parse(harness.requests[0]!.body.toString()) as unknown;
    assert.deepEqual(sent, { slots: [{ slot: "app", url: "https://github.com/acme/app.git" }] });

    // A Harness that proves another key than the status gives: refused on its key, a fault.
    const other = pinnedHarness(makeKeyCert(), pins, (_r, res) => json(res, 200, { repos: {}, bases: {} }));
    const { api: api2, port: port2 } = cluster({ connect: other.connect, attachWindowMs: 500 });
    try {
      await placed(api2, port2);
      await port2.provision(NAME);
      await assert.rejects(
        port2.attach({ name: NAME, repos: [{ slot: "app", url: "https://github.com/acme/app.git" }] }),
        /refused on its key/,
      );
      assert.equal(other.requests.length, 0, "no request reached a Harness of another key");
    } finally {
      port2.stop();
    }
  } finally {
    port.stop();
  }
});

test("an attach that dials its Harness again counts a dial retry of the process (ADR-0087)", async () => {
  const pins = placementKey(KEY, NAME).publicKey;
  const harness = pinnedHarness(HARNESS, pins, (_r, res) =>
    json(res, 200, { repos: { app: "/work/app" }, bases: { app: "main" } }),
  );
  let dials = 0;
  // The first dial is refused before a byte is sent, as a Service with no backend yet refuses it.
  const connect = (): Duplex => {
    if (dials++ > 0) return harness.connect();
    const refused = new PassThrough();
    setImmediate(() => refused.destroy(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })));
    return refused;
  };
  const { api, port } = cluster({ connect });
  try {
    await placed(api, port);
    await port.provision(NAME);
    const before = attachDialRetries();
    const out = await port.attach({ name: NAME, repos: [{ slot: "app", url: "https://github.com/acme/app.git" }] });
    assert.deepEqual(out, { repos: { app: "/work/app" }, bases: { app: "main" } });
    assert.equal(dials, 2);
    assert.ok(attachDialRetries() - before >= 1, String(attachDialRetries() - before));
  } finally {
    port.stop();
  }
});

test("the Lease: renew moves shutdownTime and writes the hold mark; releaseHold and releaseRun mark it released; destroy deletes the object and waits for it (ADR-0021)", async () => {
  const { api, port } = cluster();
  try {
    await placed(api, port);
    await port.renew(NAME);
    const renew = api.writes.filter((c) => c.method === "PATCH").at(-1)!;
    assert.equal(renew.target, `workspaces/${NAME}`);
    assert.deepEqual(Object.keys(renew.body).sort(), ["metadata", "spec"]);
    assert.deepEqual(renew.body.metadata, { annotations: { "jr2.dev/hold": "held" } });
    assert.deepEqual(Object.keys(renew.body.spec), ["shutdownTime"]);
    await port.releaseHold(NAME);
    assert.equal(api.object("workspaces", NAME).metadata.annotations["jr2.dev/hold"], "released");
    await port.renew(NAME);
    await port.releaseRun!("run-1");
    assert.equal(api.object("workspaces", NAME).metadata.annotations["jr2.dev/hold"], "released");
    assert.ok(api.calls.some((c) => c.target === "workspaces" && c.query.labelSelector === "jr2.dev/run=run-1"));
    await assert.rejects(port.releaseRun!("run-1,jr2.dev/run"), /not a label value/);
    await port.destroy(NAME);
    assert.equal(api.object("workspaces", NAME), undefined);
    const del = api.writes.find((c) => c.method === "DELETE")!;
    assert.equal(del.target, `workspaces/${NAME}`);
    // Not a foreground delete: the pair's NetworkPolicies go after its pods (ADR-0084).
    assert.equal(del.query.propagationPolicy, undefined);
    await port.destroy(NAME); // absent is success
  } finally {
    port.stop();
  }
});

test("runSandboxes lists the names of a run's Sandboxes by its label, and refuses a run id that is not a label value (ADR-0007)", async () => {
  const { api, port } = cluster();
  try {
    await placed(api, port);
    assert.deepEqual(await port.runSandboxes!("run-1"), [NAME]);
    assert.ok(api.calls.some((c) => c.target === "workspaces" && c.query.labelSelector === "jr2.dev/run=run-1"));
    await assert.rejects(port.runSandboxes!("run-1,jr2.dev/run"), /not a label value/);
  } finally {
    port.stop();
  }
});

test("a new object of the same name is a new pair: its keys are trusted, not taken for a changed key (ADR-0021, ADR-0058)", async () => {
  const { api, port } = cluster();
  try {
    await placed(api, port);
    await port.provision(NAME);
    assert.equal(await port.harnessKeys(NAME), HARNESS.publicKey);
    // The object goes (a `jr2 workspace rm`), and a retry of the same invoke makes it again.
    api.remove("workspaces", NAME);
    const seen: Continuity[] = [];
    const off = port.continuity(NAME, (c) => seen.push(c));
    await until(() => seen.some((c) => !c.present));
    off();
    const next = makeKeyCert();
    await placed(api, port, readyStatus({ harness: next.publicKey, custodianUid: "uid-c2" }));
    assert.deepEqual(await port.provision(NAME), { endpoint: "https://10.96.0.12:8443" });
    assert.equal(await port.harnessKeys(NAME), next.publicKey);
  } finally {
    port.stop();
  }
});

test("a restarted Orchestrator pins the identity again from a status that says Pending after Ready (ADR-0021, ADR-0058)", async () => {
  const { api, port } = cluster();
  const client = kubeClient({ baseUrl: "https://kube.test", fetch: api.fetch, token: async () => api.token });
  const again = kubeWorkspaces({ namespace: "jr2-test", client, signingKey: KEY, log: () => {} });
  try {
    await placed(api, port);
    await port.provision(NAME);
    // The `harness` container restarts: the operator writes Pending, with the same UIDs, address and keys.
    const pending = readyStatus();
    (pending as { phase: string }).phase = "Pending";
    (pending.custodian.pod as { ready: boolean }).ready = false;
    api.setStatus("workspaces", NAME, pending);
    await until(() => api.object("workspaces", NAME).status.phase === "Pending");
    assert.equal(await port.harnessKeys(NAME), HARNESS.publicKey, "the pin holds through Pending");
    port.stop();
    // A restart: a new port on the same cluster, with no pin in memory.
    assert.equal(await again.harnessKeys(NAME), HARNESS.publicKey);
    assert.equal(again.effectorKey(NAME), EFFECTOR.publicKey);
    assert.equal(again.custodianAddress(NAME), "10.96.0.12");
    assert.equal(effectorTarget({ sandbox: NAME }, { sandboxCustodians: again }, KEY)?.missing, undefined);
    // The pin is the one of that status: another key after it is not trusted.
    api.setStatus("workspaces", NAME, readyStatus({ harness: makeKeyCert().publicKey }));
    await until(() => api.object("workspaces", NAME).status.phase === "Ready");
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(await again.harnessKeys(NAME), undefined, "a changed key after the pin");
  } finally {
    port.stop();
    again.stop();
  }
});

test("a key read before the watch's first list is not known yet: an error before the connection, never a key refusal (ADR-0021, ADR-0058)", async () => {
  const { api, port } = cluster({ keySyncMs: 100 });
  try {
    await placed(api, port);
    await port.provision(NAME);
    port.stop();
    // A restart while the API server answers no list.
    let down = true;
    api.refuse((call) =>
      down && call.method === "GET" && call.target === "workspaces"
        ? api.status(503, "ServiceUnavailable", "hiccup")
        : undefined,
    );
    const client = kubeClient({ baseUrl: "https://kube.test", fetch: api.fetch, token: async () => api.token });
    const again = kubeWorkspaces({ namespace: "jr2-test", client, signingKey: KEY, keySyncMs: 100, log: () => {} });
    try {
      again.start();
      const err = await Promise.resolve()
        .then(() => again.harnessKeys(NAME))
        .then(
          () => assert.fail("a key before the first list"),
          (e: unknown) => e,
        );
      assert.ok(err instanceof KeyUnknown);
      assert.equal(isKeyRefusal(err), false);
      assert.equal(neverDelivered(err), true, "a wire sends it again");
      // Through the mutual TLS of the Harness's wire: a transport error before any connection.
      let dialed = false;
      const wire = pinnedFetch({
        own: placementKey(KEY, NAME),
        peerKey: again.harnessPinned(NAME).harnessKey as () => Promise<string>,
        connect: () => {
          dialed = true;
          throw new Error("no dial");
        },
      });
      const fetchErr = await wire(harnessUrlOf("10.96.0.12")).then(
        () => assert.fail("a fetch with no known key"),
        (e: unknown) => e,
      );
      assert.equal(isKeyRefusal(fetchErr), false, "not a refused key: no SettlementFault");
      assert.equal(neverDelivered(fetchErr), true);
      assert.equal(dialed, false);
      // The Effector's target is not known either, and is not missing.
      assert.equal(again.known(), false);
      const target = effectorTarget({ sandbox: NAME }, { sandboxCustodians: again }, KEY);
      assert.equal(target?.missing, undefined);
      assert.match(target?.unknown ?? "", /has not read the status/);
      // The list comes: the key is known.
      down = false;
      await until(() => again.known());
      assert.equal(await again.harnessKeys(NAME), HARNESS.publicKey);
      assert.equal(effectorTarget({ sandbox: NAME }, { sandboxCustodians: again }, KEY)?.unknown, undefined);
    } finally {
      again.stop();
    }
  } finally {
    port.stop();
  }
});

test("finalRead: the last report and the pod's kills over the mutual TLS, with the Sandbox pod's UID; a 403 is no report; the caller's signal ends it (ADR-0087)", async () => {
  const pins = placementKey(KEY, NAME).publicKey;
  const report = { at: "2026-12-14T10:00:00.000Z", memory: { peakBytes: 900, containerLimitBytes: 1000 } };
  const kill = { id: "k-1", at: "2026-12-14T10:00:01.000Z", peak: "1.4Gi", limit: "1.5Gi", told: [] };
  let reportStatus = 200;
  let hang = false;
  const harness = pinnedHarness(HARNESS, pins, (r, res) => {
    if (hang) return void setTimeout(() => res.destroy(), 2_000).unref();
    if (r.url === "/report") return json(res, reportStatus, reportStatus === 200 ? report : { error: "no report" });
    if (r.url === "/memory-kills") return json(res, 200, { kills: [kill] });
    json(res, 404, { error: "no route" });
  });
  const { api, port } = cluster({ connect: harness.connect });
  try {
    const open = new AbortController().signal;
    await placed(api, port);
    await port.provision(NAME);
    assert.deepEqual(await port.finalRead!("ws-unknown", { signal: open }), {}, "a name that the watch does not hold");
    assert.deepEqual(await port.finalRead!(NAME, { signal: open }), { sandboxUid: "uid-s", report, kills: [kill] });
    assert.deepEqual(harness.requests.map((r) => r.url).sort(), ["/memory-kills", "/report"]);
    assert.ok(
      harness.requests.every((r) => r.authorization === undefined),
      "the key is the credential, not a bearer",
    );

    // The Instance Harness answers 403, and a Harness from before the report 404: no report.
    for (const status of [403, 404]) {
      reportStatus = status;
      assert.deepEqual(await port.finalRead!(NAME, { signal: open }), { sandboxUid: "uid-s", kills: [kill] });
    }

    // A Harness that never answers: the caller's signal ends the read, which gives what came.
    hang = true;
    const ended = new AbortController();
    setTimeout(() => ended.abort(new Error("the final read took too long")), 50);
    const started = Date.now();
    assert.deepEqual(await port.finalRead!(NAME, { signal: ended.signal }), { sandboxUid: "uid-s" });
    assert.ok(Date.now() - started < 1_000, "ended by the signal, not by the Harness");

    // A Lost pair has no last report: nothing is read.
    hang = false;
    const asked = harness.requests.length;
    api.setStatus("workspaces", NAME, { ...readyStatus(), phase: "Lost", lost: { pod: "sandbox", reason: "Evicted" } });
    await until(() => port.custodianAddress(NAME) === undefined);
    assert.deepEqual(await port.finalRead!(NAME, { signal: open }), {});
    assert.equal(harness.requests.length, asked);
  } finally {
    port.stop();
  }
});

test("the Workspace object of a Sandbox: its UID and the Assembly that it names, and a destroy says the UID before the delete (ADR-0001)", async () => {
  const heard: Array<[string, boolean]> = [];
  const { api, port } = cluster({
    onDestroy: (uid) => void heard.push([uid, api.object("workspaces", NAME) !== undefined]),
  });
  try {
    api.seed("workspaces", {
      metadata: { name: NAME, uid: "uid-of-the-object", labels: { "jr2.dev/run": "run-1" } },
      spec: { assembly: ASSEMBLY },
    });
    assert.deepEqual(await port.workspaceObject(NAME), { uid: "uid-of-the-object", assembly: ASSEMBLY });
    assert.equal(await port.workspaceObject("ws-other"), undefined);
    await port.destroy(NAME);
    assert.deepEqual(heard, [["uid-of-the-object", true]]);
  } finally {
    port.stop();
  }
});
