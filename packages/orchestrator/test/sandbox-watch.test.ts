// The Sandbox watch's judgement and its record (ADR-0021, ADR-0063): what the Orchestrator makes of
// agent-sandbox's CR, its pod and the Repos, and the two things it writes on the CR — the first
// pod's UID with the template label that jr2's admission policy reads, and the verdict on a pod that
// is gone or ended. Pure functions directly; the record against the fake API server.

import { test } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { kubeClient } from "../src/kube-client.ts";
import {
  judgeSandbox,
  podLoss,
  quotaRefusal,
  watchSandboxes,
  type AgentSandbox,
  type PodObject,
  type RepoObject,
} from "../src/sandbox-watch.ts";
import { fakeKube } from "./_fake-kube.ts";
import { waitFor } from "./_fixtures.ts";

const NS = "inst";
const ATTACH = `${NS}/jr2-fence-3`;

const cr = (annotations: Record<string, string> = {}, gate = true): AgentSandbox => ({
  metadata: {
    name: "sb",
    uid: "cr-1",
    labels: { "jr2.dev/run": "r" },
    annotations,
    creationTimestamp: "2026-11-29T10:00:00Z",
  },
  spec: {
    podTemplate: {
      metadata: {
        labels: { "sandbox.jr2.dev/name": "sb" },
        annotations: { "v1.multus-cni.io/default-network": ATTACH },
      },
      spec: {
        containers: [{ name: "harness", resources: { limits: { memory: "2Gi" } } }],
        volumes: gate ? [{ name: "repo-app-1", hostPath: { path: `/var/lib/jr2/${NS}/view/app-1` } }] : [],
      },
    },
  },
});

const RECORDED = { "jr2.dev/pod-uid": "u1" };
/** agent-sandbox's controller owner reference on a pod of the CR `cr()` (ADR-0001). */
const OWNED = [{ uid: "cr-1", controller: true }];

const pod = (
  over: Partial<PodObject["status"]> = {},
  meta: Partial<NonNullable<PodObject["metadata"]>> = {},
): PodObject => ({
  metadata: {
    name: "sb",
    uid: "u1",
    ownerReferences: OWNED,
    annotations: { "k8s.v1.cni.cncf.io/network-status": JSON.stringify([{ name: ATTACH, default: true }]) },
    ...meta,
  },
  spec: { nodeName: "w1", readinessGates: [{ conditionType: "jr2.dev/repos" }] },
  status: {
    phase: "Running",
    conditions: [
      { type: "PodScheduled", status: "True" },
      { type: "ContainersReady", status: "True" },
      { type: "Ready", status: "True" },
      { type: "jr2.dev/repos", status: "True", reason: "Fetched", message: "every Repo was fetched" },
    ],
    containerStatuses: [{ name: "harness", restartCount: 0 }],
    ...over,
  },
});

const none = new Map<string, RepoObject>();
const cond = (o: ReturnType<typeof judgeSandbox>, type: string) => o.status?.conditions?.find((c) => c.type === type);

test("the pod's PodReadyToStartContainers is restated as ReadyToStartContainers; a pod with none has none", () => {
  const waiting = judgeSandbox(
    cr(RECORDED),
    pod({
      phase: "Pending",
      conditions: [
        { type: "PodScheduled", status: "True" },
        { type: "PodReadyToStartContainers", status: "False" },
        { type: "Ready", status: "False" },
      ],
    }),
    none,
    NS,
  );
  assert.equal(waiting.status?.phase, "Pending");
  assert.deepEqual(cond(waiting, "ReadyToStartContainers"), { type: "ReadyToStartContainers", status: "False" });
  assert.equal(cond(judgeSandbox(cr(RECORDED), pod(), none, NS), "ReadyToStartContainers"), undefined);
});

test("Ready is the recorded pod's Ready, with the Repo gate, on the Fence; the pod's facts come with it", () => {
  const ready = judgeSandbox(cr(RECORDED), pod(), none, NS);
  assert.equal(ready.status?.phase, "Ready");
  assert.equal(ready.status?.podUID, "u1");
  assert.equal(ready.status?.node, "w1");
  assert.deepEqual(ready.spec, {
    repos: [{ key: "app-1" }],
    resources: { limits: { memory: "2Gi" } },
    network: { attachment: "jr2-fence-3" },
    containers: [{ name: "harness" }],
  });
  assert.deepEqual(cond(ready, "ReposFresh"), {
    type: "ReposFresh",
    status: "True",
    reason: "Fetched",
    message: "every Repo was fetched",
  });

  // Not recorded yet: no attach reaches a pod whose UID jr2 has not recorded (ADR-0021).
  const unrecorded = judgeSandbox(cr(), pod(), none, NS);
  assert.equal(unrecorded.status?.phase, "Pending");
  assert.equal(cond(unrecorded, "Ready")?.reason, "PodNotRecorded");

  // Ready, but Multus does not report the attachment as the default network (ADR-0084).
  const off = judgeSandbox(cr(RECORDED), pod({}, { annotations: {} }), none, NS);
  assert.equal(off.status?.phase, "Pending");
  assert.equal(cond(off, "Ready")?.reason, "NotOnTheFence");

  // A fetch that failed: Ready, and stale (ADR-0051).
  const stale = judgeSandbox(
    cr(RECORDED),
    pod({
      conditions: [
        { type: "PodScheduled", status: "True" },
        { type: "Ready", status: "True" },
        {
          type: "jr2.dev/repos",
          status: "True",
          reason: "FetchFailed",
          message: 'Repo "app-1" on node w1 is stale: x',
        },
      ],
    }),
    none,
    NS,
  );
  assert.equal(stale.status?.phase, "Ready");
  assert.equal(cond(stale, "ReposFresh")?.status, "False");
});

test("the Repo gate's verdict holds the pod with its reason; containers Ready and no verdict yet is RepoPending", () => {
  const held = judgeSandbox(
    cr(RECORDED),
    pod({
      conditions: [
        { type: "PodScheduled", status: "True" },
        { type: "ContainersReady", status: "True" },
        { type: "Ready", status: "False" },
        { type: "jr2.dev/repos", status: "False", reason: "RepoCloneFailed", message: "git said no" },
      ],
    }),
    none,
    NS,
  );
  assert.deepEqual(cond(held, "Ready"), {
    type: "Ready",
    status: "False",
    reason: "RepoCloneFailed",
    message: "git said no",
  });
  const pending = judgeSandbox(
    cr(RECORDED),
    pod({
      conditions: [
        { type: "PodScheduled", status: "True" },
        { type: "ContainersReady", status: "True" },
        { type: "Ready", status: "False" },
      ],
    }),
    none,
    NS,
  );
  assert.equal(cond(pending, "Ready")?.reason, "RepoPending");
});

test("the template's containers come with their names and arguments, in order: the Docker daemon's names its access (ADR-0085)", () => {
  const withDocker = cr(RECORDED);
  withDocker.spec!.podTemplate!.spec!.containers!.push(
    { name: "effector" },
    { name: "dockerd", args: ["rootful"], securityContext: { privileged: true } },
  );
  const judged = judgeSandbox(withDocker, pod(), none, NS);
  assert.deepEqual(judged.spec?.containers, [
    { name: "harness" },
    { name: "effector" },
    { name: "dockerd", args: ["rootful"] },
  ]);
  // A daemon's container in the pod reports its facts by its name, as each other container does.
  const facts = judgeSandbox(
    withDocker,
    pod({
      containerStatuses: [
        { name: "harness", restartCount: 0, user: { linux: { uid: 1000 } } },
        {
          name: "dockerd",
          restartCount: 1,
          lastState: { terminated: { reason: "Error", exitCode: 1 } },
          user: { linux: { uid: 0 } },
        },
      ],
    }),
    none,
    NS,
  );
  assert.deepEqual(facts.status?.containers?.["dockerd"], {
    restartCount: 1,
    lastTerminated: { reason: "Error", exitCode: 1 },
    uid: 0,
  });
});

test("each container in one way: restarts, last end, uid; waiting containers init first", () => {
  const facts = judgeSandbox(
    cr(RECORDED),
    pod({
      initContainerStatuses: [{ name: "preflight", state: { waiting: { reason: "PodInitializing" } } }],
      containerStatuses: [
        {
          name: "harness",
          restartCount: 2,
          lastState: { terminated: { reason: "Error", exitCode: 137, finishedAt: "2026-11-29T10:01:00Z" } },
          user: { linux: { uid: 1000 } },
        },
        { name: "effector", restartCount: 0, state: { waiting: { reason: "CrashLoopBackOff", message: "back-off" } } },
      ],
    }),
    none,
    NS,
  );
  assert.deepEqual(facts.status?.containers, {
    preflight: { restartCount: 0 },
    harness: {
      restartCount: 2,
      lastTerminated: { reason: "Error", exitCode: 137, finishedAt: "2026-11-29T10:01:00Z" },
      uid: 1000,
    },
    effector: { restartCount: 0 },
  });
  assert.deepEqual(facts.status?.waiting, [
    { container: "preflight", reason: "PodInitializing" },
    { container: "effector", reason: "CrashLoopBackOff", message: "back-off" },
  ]);
});

test("a quota's refusal is read off agent-sandbox's Ready message, because no pod exists (ADR-0064)", () => {
  const words = 'pods "sb" is forbidden: exceeded quota: q, requested: pods=1, used: pods=1, limited: pods=1';
  const refused: AgentSandbox = {
    ...cr(),
    status: {
      conditions: [{ type: "Ready", status: "False", reason: "ReconcilerError", message: `Error seen: ${words}` }],
    },
  };
  assert.deepEqual(cond(judgeSandbox(refused, undefined, none, NS), "Scheduled"), {
    type: "Scheduled",
    status: "False",
    reason: "QuotaExceeded",
    message: words,
  });
  // The created-once policy's refusal shows on the same condition, and is no wait.
  assert.equal(quotaRefusal('Error seen: pods "sb" is forbidden: ValidatingAdmissionPolicy ...'), undefined);
  // The scheduler's words, verbatim, from the pod.
  const unplaced = judgeSandbox(
    cr(),
    pod({ conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message: "0/1 nodes" }] }),
    none,
    NS,
  );
  assert.deepEqual(cond(unplaced, "Scheduled"), {
    type: "Scheduled",
    status: "False",
    reason: "Unschedulable",
    message: "0/1 nodes",
  });
});

test("Lost: the verdict on the CR, another UID, a pod being deleted for its node, a pod that ended (ADR-0021)", () => {
  const verdict = judgeSandbox(
    cr({ ...RECORDED, "jr2.dev/lost": JSON.stringify({ reason: "Evicted", message: "the node was low on memory" }) }),
    undefined,
    none,
    NS,
  );
  assert.equal(verdict.status?.phase, "Lost");
  assert.deepEqual(cond(verdict, "Lost"), {
    type: "Lost",
    status: "True",
    reason: "Evicted",
    message: "the node was low on memory",
  });
  assert.equal(judgeSandbox(cr(RECORDED), pod({}, { uid: "u2" }), none, NS).status?.phase, "Lost");
  assert.deepEqual(
    podLoss("sb", "u1", {
      ...pod({
        conditions: [{ type: "DisruptionTarget", status: "True", reason: "DeletionByTaintManager", message: "taint" }],
      }),
      metadata: { name: "sb", uid: "u1", deletionTimestamp: "2026-11-29T10:05:00Z" },
    }),
    { reason: "NodeLost", message: "taint" },
  );
  assert.deepEqual(podLoss("sb", "u1", pod({ phase: "Failed", reason: "Evicted", message: "low on memory" })), {
    reason: "Evicted",
    message: "low on memory",
  });
  assert.deepEqual(podLoss("sb", "u1", undefined), {
    reason: "PodDeleted",
    message: "pod sb was deleted; its work volume went with it",
  });
  assert.equal(podLoss("sb", "u1", pod()), undefined, "the recorded pod, running: no loss");
  // A CR that is being deleted is Terminating, never judged Lost.
  const ending = cr(RECORDED);
  ending.metadata!.deletionTimestamp = "2026-11-29T10:06:00Z";
  assert.equal(judgeSandbox(ending, undefined, none, NS).status?.phase, "Terminating");
});

test("the Repo report: asked is the later of the CR's creation and the mark, raised to the second (ADR-0053)", () => {
  const marked = cr(RECORDED);
  marked.spec!.podTemplate!.metadata!.annotations!["jr2.dev/asked-app-1"] = "2026-11-29T10:02:00.400Z";
  const repos = new Map<string, RepoObject>([
    [
      "app-1",
      {
        metadata: { name: "app-1" },
        status: {
          nodes: [
            { node: "w2", lastFetched: "2026-11-29T10:09:00Z" },
            {
              node: "w1",
              synced: false,
              lastAttempt: "2026-11-29T10:02:03Z",
              lastFetched: "2026-11-29T09:00:00Z",
              lastError: "fatal: no route",
            },
          ],
        },
      },
    ],
  ]);
  assert.deepEqual(judgeSandbox(marked, pod(), repos, NS).status?.repos, [
    {
      key: "app-1",
      asked: "2026-11-29T10:02:01Z",
      attempted: "2026-11-29T10:02:03Z",
      fetched: "2026-11-29T09:00:00Z",
      error: "fatal: no route",
    },
  ]);
});

// --- the record (ADR-0021) ------------------------------------------------------------------------

function cluster() {
  const api = fakeKube();
  const client = kubeClient({ baseUrl: "https://kube.test", fetch: api.fetch, token: async () => api.token });
  return { api, client };
}

const podObject = (uid: string) =>
  ({
    metadata: { name: "sb", uid, labels: { "sandbox.jr2.dev/name": "sb" }, ownerReferences: OWNED },
    spec: { nodeName: "w1" },
    status: { phase: "Running" },
  }) as never;

test("the first pod is recorded with the template label in ONE patch; its loss is written once, after a read by name", async (t) => {
  const { api, client } = cluster();
  api.seed("sandboxes", cr() as never);
  const watch = watchSandboxes(client, { namespace: NS, backoffMs: 5 });
  t.after(() => watch.stop());
  await watch.synced();
  api.seed("pods", podObject("u1"));
  await waitFor(() => api.object("sandboxes", "sb").metadata.annotations["jr2.dev/pod-uid"] === "u1");
  const records = api.writes.filter((w) => w.method === "PATCH" && w.target === "sandboxes/sb");
  assert.deepEqual(
    records.map((w) => w.body),
    [
      {
        metadata: { annotations: { "jr2.dev/pod-uid": "u1" } },
        spec: { podTemplate: { metadata: { labels: { "jr2.dev/pod-created": "true" } } } },
      },
    ],
  );
  assert.equal(watch.get("sb")?.status?.podUID, "u1");

  // The pod goes: a read by name confirms it, then the verdict.
  api.remove("pods", "sb");
  await waitFor(() => api.object("sandboxes", "sb").metadata.annotations["jr2.dev/lost"] !== undefined);
  assert.ok(
    api.calls.some((c) => c.method === "GET" && c.target === "pods/sb"),
    "read by name first",
  );
  assert.deepEqual(JSON.parse(api.object("sandboxes", "sb").metadata.annotations["jr2.dev/lost"]), {
    reason: "PodDeleted",
    message: "pod sb was deleted; its work volume went with it",
  });
  await waitFor(() => watch.get("sb")?.status?.phase === "Lost");
});

test("a pod of another owner under the name is no pod of this Sandbox: it is not recorded, not judged, and its end is no loss", async (t) => {
  // A retry takes the same name (ADR-0075): a Pod watch that lags can still hold the pod of the
  // earlier CR when the new CR's event comes. agent-sandbox's owner reference tells them apart.
  const old = (uid: string) =>
    ({
      metadata: {
        name: "sb",
        uid,
        labels: { "sandbox.jr2.dev/name": "sb" },
        ownerReferences: [{ uid: "cr-0", controller: true }],
      },
      spec: { nodeName: "w1" },
      status: { phase: "Running" },
    }) as never;
  // Pure: the judgement of the new CR sees no pod, so no UID and no Ready of the old pod.
  const judged = judgeSandbox(
    cr(RECORDED),
    { ...pod(), metadata: { ...pod().metadata, ownerReferences: [] } },
    none,
    NS,
  );
  assert.equal(judged.status?.podUID, undefined);
  assert.equal(judged.status?.phase, "Pending");
  const otherOwner = judgeSandbox(
    cr(RECORDED),
    { ...pod(), metadata: { ...pod().metadata, ownerReferences: [{ uid: "cr-0", controller: true }] } },
    none,
    NS,
  );
  assert.equal(otherOwner.status?.podUID, undefined);
  assert.equal(otherOwner.status?.phase, "Pending");

  const { api, client } = cluster();
  api.seed("sandboxes", cr() as never);
  api.seed("pods", old("u0"));
  const watch = watchSandboxes(client, { namespace: NS, backoffMs: 5 });
  t.after(() => watch.stop());
  await watch.synced();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(watch.get("sb")?.status?.podUID, undefined);
  assert.deepEqual(
    api.writes.filter((w) => w.method === "PATCH" && w.target === "sandboxes/sb"),
    [],
    "the old pod's UID is not recorded on the new CR",
  );
  // The old pod goes, and the new CR's own pod comes: that one is recorded, and nothing is Lost.
  api.remove("pods", "sb");
  api.seed("pods", podObject("u1"));
  await waitFor(() => api.object("sandboxes", "sb").metadata.annotations["jr2.dev/pod-uid"] === "u1");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(api.object("sandboxes", "sb").metadata.annotations["jr2.dev/lost"], undefined);
});

test("a pod that only left the selector (its label changed) is no loss: the read by name finds it", async (t) => {
  const { api, client } = cluster();
  api.seed("sandboxes", cr(RECORDED) as never);
  api.seed("pods", podObject("u1"));
  const watch = watchSandboxes(client, { namespace: NS, backoffMs: 5 });
  t.after(() => watch.stop());
  await watch.synced();
  // The label changes: the watch with a label selector hears DELETED, and the pod is still there.
  const relabelled = { ...api.object("pods", "sb"), metadata: { ...api.object("pods", "sb").metadata, labels: {} } };
  api.remove("pods", "sb"); // what the selector's watch hears
  api.seed("pods", relabelled); // and the pod, still there, has no label
  await waitFor(() => api.calls.some((c) => c.method === "GET" && c.target === "pods/sb"));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(api.object("sandboxes", "sb").metadata.annotations["jr2.dev/lost"], undefined, "no verdict");
});

test("a pod lost while no Orchestrator ran gets its verdict from the first list after the start", async (t) => {
  const { api, client } = cluster();
  api.seed("sandboxes", cr(RECORDED) as never); // recorded, and no pod is there
  const watch = watchSandboxes(client, { namespace: NS, backoffMs: 5 });
  t.after(() => watch.stop());
  await waitFor(() => api.object("sandboxes", "sb").metadata.annotations["jr2.dev/lost"] !== undefined);
  await waitFor(() => watch.get("sb")?.status?.phase === "Lost");
});

test("a record that the API server refuses again and again keeps no listener of each try", async (t) => {
  const { api, client } = cluster();
  api.seed("sandboxes", cr() as never);
  const refusing = {
    ...client,
    patch: async () => {
      throw new Error("the API server cannot be reached");
    },
  } as typeof client;
  // Each signal that gets an abort listener, so that its listeners can be counted.
  const signals = new Set<AbortSignal>();
  const add = AbortSignal.prototype.addEventListener;
  t.mock.method(AbortSignal.prototype, "addEventListener", function (this: AbortSignal, ...args: unknown[]) {
    signals.add(this);
    return (add as (...a: unknown[]) => void).apply(this, args);
  });
  const tries: string[] = [];
  const watch = watchSandboxes(refusing, { namespace: NS, backoffMs: 5, judgeRetryMs: 1, log: (l) => tries.push(l) });
  t.after(() => watch.stop());
  await watch.synced();
  api.seed("pods", podObject("u1"));
  await waitFor(() => tries.filter((l) => /record of Sandbox "sb" failed/.test(l)).length > 20);
  const most = Math.max(...[...signals].map((s) => getEventListeners(s, "abort").length));
  assert.ok(most < 10, `at most a few abort listeners on one signal, not one for each try: ${most}`);
});
