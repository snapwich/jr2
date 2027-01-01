// The Function objects from the Orchestrator's side (ADR-0001, ADR-0058, ADR-0090): what it writes, what it reads, which ready
// pod it takes, and the pool. The API server is the suite's fake; the objects and the takes are those of
// packages/operator/testdata/function-objects.json, which a test of the operator gives to a real one.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { keyCertOf, keyFromSeed } from "@jr2/agent-protocol/key-cert";
import { kubeClient } from "../../src/cluster/kube-client.ts";
import { functionKey, functionSeed } from "../../src/cluster/function-key.ts";
import { kubeFunctions } from "../../src/cluster/function-kube.ts";
import {
  functionEnd,
  functionName,
  functionObject,
  functionValue,
  functionView,
  takePatch,
  type FunctionAsk,
} from "../../src/cluster/function-object.ts";
import { FunctionPodEnded, type FunctionWait, type FunctionWorkspace } from "../../src/effects/function-pods.ts";
import { fakeKube } from "../_fake-kube.ts";
import { acceptedOf, acceptTakes } from "../_function-pod.ts";

const KEY = Buffer.alloc(32, 7);
const ASSEMBLY = "0123456789ab";
const shared = JSON.parse(
  readFileSync(new URL("../../../operator/testdata/function-objects.json", import.meta.url), "utf8"),
) as { objects: Record<string, any>; takes: Record<string, unknown>; status: unknown };
const until = async (what: () => boolean): Promise<void> => {
  for (let n = 0; !what(); n++) {
    if (n > 600) throw new Error(`it did not come: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 40));
const wait = (waits: string[] = [], signal = new AbortController().signal): FunctionWait => ({
  signal,
  waits: (r) => void waits.push(r),
});

test("the objects and the takes are those that a real API server took (packages/operator/testdata)", () => {
  const owner = { run: "run-1", effect: "effect-1" };
  const workspace = { name: "ws-1", uid: "5b2d3c4e-1111-4222-8333-444455556666" };
  const unpinned = { workspace, unit: { kind: "unpinned" } } as const;
  const pinned = { workspace, unit: { kind: "pinned", effect: "effect-1" } } as const;
  const asks: Record<string, FunctionAsk> = {
    "a query pod": { kind: "query", assembly: ASSEMBLY, deadlineSeconds: 1200, owner },
    "a ready script pod": { kind: "script", selection: { assembly: ASSEMBLY } },
    "a ready script pod of a Node class": {
      kind: "script",
      selection: { assembly: ASSEMBLY, nodeClass: "highmem" },
    },
    "a script pod for the Scripts with no pin": { kind: "script", take: unpinned, owner },
    "a script pod for a pinned Script": { kind: "script", take: pinned, owner },
  };
  assert.deepEqual(Object.keys(asks), Object.keys(shared.objects));
  for (const [what, ask] of Object.entries(asks)) {
    const { metadata, spec } = shared.objects[what];
    const at = { name: metadata.name, namespace: "default", orchestratorKey: spec.orchestratorKey, value: spec.value };
    assert.deepEqual(functionObject(at, ask), shared.objects[what], what);
  }
  assert.deepEqual(takePatch(unpinned, owner), shared.takes["for the Scripts with no pin"]);
  assert.deepEqual(takePatch(pinned, owner), shared.takes["for a pinned Script"]);
  const view = functionView({ ...shared.objects["a ready script pod"], status: shared.status })!;
  assert.deepEqual(
    [view.phase, view.ip, view.pod?.ready, { ...view.levels }, view.accepted],
    ["Running", "10.1.2.3", true, { kernel: "own" }, false],
  );
  const taken = shared.objects["a script pod for the Scripts with no pin"];
  assert.equal(functionView({ ...taken, status: shared.status })!.accepted, true);
  const other = { ...(shared.status as object), accepted: "another-uid" };
  assert.equal(functionView({ ...taken, status: other })!.accepted, false);
});

test("a status of any shape is read, a name or a port is no address, and an object with an unreadable take is taken", () => {
  const read = (status: unknown, spec: unknown = {}) => functionView({ metadata: { name: "a" }, status, spec })!;
  for (const odd of [null, 1, "x", [], { pod: 1, levels: [], lost: 3, phase: "Ready" }]) {
    assert.equal(read(odd).phase, undefined);
  }
  for (const ip of ["pod.example.com", "10.0.0.1:80", "", 7, "10.0.0.1 "]) {
    assert.equal(read({ pod: { name: "p", ready: true, ip } }).ip, undefined);
  }
  assert.equal(read({}, { take: { workspace: "x" } }).taken, true);
  assert.equal(read({}, { value: "AB".repeat(32) }).value, undefined);
});

test("a pod that failed with no word of the kubelet gives the end of its container as the reason", () => {
  const of = (status: unknown): string | undefined =>
    functionEnd(functionView({ metadata: { name: "a" }, spec: {}, status })!)?.reason;
  const pod = (lastEnd: unknown) => ({ name: "p", containers: [{ name: "function", restarts: 0, lastEnd }] });
  assert.equal(
    of({ phase: "Failed", pod: pod({ reason: "Error", exitCode: 1, message: "Error: EACCES: mkdir '/tmp/tsx'" }) }),
    "the pod of the function is Failed: its container ended with exit code 1 (Error): Error: EACCES: mkdir '/tmp/tsx'",
  );
  assert.equal(
    of({ phase: "Failed", pod: pod({ reason: "OOMKilled", exitCode: 137 }) }),
    "the pod of the function is Failed: its container ended with exit code 137 (OOMKilled)",
  );
  assert.equal(
    of({ phase: "Failed", message: "DeadlineExceeded: late", pod: pod({ exitCode: 143 }) }),
    "the pod of the function is Failed: DeadlineExceeded: late",
  );
  assert.equal(of({ phase: "Failed" }), "the pod of the function is Failed");
});

test("the seed of a pod's key is HMAC(signing key, 'function:' + name), and no other text gets one (ADR-0058)", () => {
  const name = functionName("query");
  const seed = createHmac("sha256", KEY).update(`function:${name}`).digest();
  assert.deepEqual(functionSeed(KEY, name), seed);
  assert.equal(functionKey(KEY, name).publicKey, keyCertOf(keyFromSeed(seed)).publicKey);
  assert.match(name, /^jr2-query-[0-9a-f]{32}$/);
  assert.match(functionValue(), /^[0-9a-f]{64}$/);
  for (const bad of ["instance", "ws-1", "", `x\n${name}`, `a-${"0".repeat(31)}`]) {
    assert.throws(() => functionSeed(KEY, bad), /not the name of a Function object/);
  }
});

function cluster(t: TestContext) {
  const kube = fakeKube();
  const lines: string[] = [];
  const port = (more: { maxBackoffMs?: number } = {}) => {
    const client = kubeClient({ baseUrl: "http://kube", token: async () => kube.token, fetch: kube.fetch });
    const pods = kubeFunctions({
      namespace: "ns",
      client,
      signingKey: KEY,
      backoffMs: 5,
      unseenMs: 50,
      ...more,
      log: (l) => void lines.push(l),
    });
    t.after(() => pods.stop());
    return pods;
  };
  const created = (): string[] =>
    kube.writes.filter((w) => w.method === "POST").map((w) => (w.body as any).metadata.name);
  const deleted = (): string[] => kube.writes.filter((w) => w.method === "DELETE").map((w) => w.target.split("/")[1]!);
  const run = (name: string, levels: Record<string, string> = { kernel: "own" }, ip = "10.0.0.1"): void =>
    kube.setStatus("functions", name, {
      phase: "Running",
      pod: { name, uid: "u", ip, ready: true },
      levels,
      ...acceptedOf(kube, name),
    });
  // The rule of the API server: a take is not changed.
  kube.refuse((call) => {
    if (call.method !== "PATCH") return undefined;
    const now = kube.object("functions", call.target.split("/")[1]!)?.spec?.take;
    if (now === undefined || JSON.stringify(now) === JSON.stringify(call.body?.spec?.take)) return undefined;
    return kube.status(422, "Invalid", "take is immutable");
  });
  return { kube, port, created, deleted, run, lines };
}
const workspace = (n: number, more: Partial<FunctionWorkspace> = {}): FunctionWorkspace => ({
  name: `ws-${n}`,
  uid: `uid-${n}`,
  selection: { assembly: ASSEMBLY },
  levels: { kernel: ["own"] },
  ...more,
});
const script = (n: number, more: { pin?: boolean; effect?: string; workspace?: FunctionWorkspace } = {}) => ({
  run: "run-1",
  effect: "effect-1",
  pin: false,
  workspace: workspace(n),
  ...more,
});

test("a count of the pods starts no watch, so a scrape of an Instance with no function asks the API server for nothing (ADR-0087)", async (t) => {
  const { kube, port } = cluster(t);
  const pods = port();
  const before = kube.calls.length;
  assert.deepEqual(pods.counts(), []);
  await settle();
  assert.equal(kube.calls.length, before);
});

test("the pool holds its number of ready pods, a take is one patch before anything else, and the pool fills again", async (t) => {
  const { kube, port, created, run } = cluster(t);
  const pods = port();
  pods.keepReady([{ assembly: ASSEMBLY, size: 2 }]);
  await until(() => created().length === 2);
  await settle();
  assert.equal(created().length, 2);
  created().forEach((name) => run(name));
  await until(() => pods.counts()[0]?.count === 2);

  // Two Workspaces ask at one time: each gets a pod of its own.
  const [a, b] = await Promise.all([pods.scriptPod(script(1), wait()), pods.scriptPod(script(2), wait())]);
  assert.deepEqual([a.from, b.from], ["ready", "ready"]);
  assert.notEqual(a.name, b.name);
  acceptTakes(kube);
  run(a.name);
  // The next Script of a Workspace gets the pod that it took, also before the watch shows the take.
  assert.deepEqual(await pods.scriptPod(script(1), wait()), { name: a.name, from: "held" });
  assert.deepEqual(kube.object("functions", a.name).spec.take, {
    workspace: { name: "ws-1", uid: "uid-1" },
    unit: { kind: "unpinned" },
  });
  const pod = await pods.ready(a.name, wait());
  assert.equal(pod.value, kube.object("functions", a.name).spec.value);
  assert.equal(pod.own.publicKey, kube.object("functions", a.name).spec.orchestratorKey);
  await until(() => created().length === 4);
  await until(() => pods.counts().find((c) => c.state === "serving")?.count === 2);

  // A smaller pool, and then none.
  pods.keepReady([]);
  await until(() =>
    created()
      .slice(2)
      .every((name) => kube.object("functions", name) === undefined),
  );
  assert.ok(kube.object("functions", a.name));
});

test("a script pod is dialed only when the operator accepted its take; a take that it refuses ends the pod, and `fresh` takes no other ready pod (ADR-0001, ADR-0052)", async (t) => {
  const { kube, port, created, run } = cluster(t);
  const pods = port();
  pods.keepReady([{ assembly: ASSEMBLY, size: 2 }]);
  await until(() => created().length === 2);
  created().forEach((name) => run(name));
  await until(() => pods.counts()[0]?.count === 2);

  const { name, from } = await pods.scriptPod(script(1), wait());
  assert.equal(from, "ready");
  const told: string[] = [];
  let pod: string | undefined;
  const ready = pods.ready(name, wait(told)).then((p) => (pod = p.name));
  await until(() => told.some((why) => /did not accept the take/.test(why)));
  // The Levels alone are not the word of the operator, and neither is the UID of another Workspace.
  const status = kube.object("functions", name).status;
  kube.setStatus("functions", name, { ...status, accepted: "uid-2" });
  await settle();
  assert.equal(pod, undefined);
  kube.setStatus("functions", name, { ...status, accepted: "uid-1" });
  await ready;
  assert.equal(pod, name);

  await until(() => created().length === 3);
  run(created()[2]!);
  await until(() => pods.counts().find((c) => c.state === "ready")?.count === 2);
  const lower = await pods.scriptPod(script(2), wait());
  assert.equal(lower.from, "ready");
  kube.setStatus("functions", lower.name, { ...status, phase: "Refused", message: "the node n1 does not have" });
  await assert.rejects(pods.ready(lower.name, wait()), (err: unknown) => {
    assert.ok(err instanceof FunctionPodEnded);
    assert.equal(err.refused, "take");
    assert.match(err.message, /did not accept the take of the script pod: the node n1 does not have/);
    return true;
  });
  assert.equal((await pods.scriptPod({ ...script(2), fresh: true }, wait())).from, "new");
});

test("a pod that was made for its Workspace waits for the operator too, and says that its node has no Proof now", async (t) => {
  const { kube, port } = cluster(t);
  const pods = port();
  const { name } = await pods.scriptPod(script(1), wait());
  const live = { phase: "Running", pod: { name, uid: "u", ip: "10.0.0.1", ready: true } };
  kube.setStatus("functions", name, { ...live, levels: {} });
  const told: string[] = [];
  const ready = pods.ready(name, wait(told));
  await until(() => told.some((why) => /has no Proof now/.test(why)));
  kube.setStatus("functions", name, { ...live, levels: { kernel: "own" }, accepted: "uid-1" });
  assert.equal((await ready).name, name);
});

test("a query pod is dialed only when the operator read on its node the Proof that a query pod is closed (ADR-0089)", async (t) => {
  const { kube, port } = cluster(t);
  const pods = port();
  const name = await pods.queryPod(
    { run: "run-1", effect: "effect-1", assembly: ASSEMBLY, deadlineSeconds: 60 },
    wait(),
  );
  const live = { phase: "Running", pod: { name, uid: "u", ip: "10.0.0.1", ready: true } };
  const told: string[] = [];
  let pod: string | undefined;
  const ready = pods.ready(name, wait(told)).then((p) => (pod = p.name));
  for (const levels of [{}, { kernel: "own" }, { query: "none" }]) {
    kube.setStatus("functions", name, { ...live, levels });
    await settle();
    assert.equal(pod, undefined, JSON.stringify(levels));
  }
  assert.match(told.at(-1)!, /no Proof now that a query pod is closed/);
  kube.setStatus("functions", name, { ...live, levels: { query: "full" } });
  await ready;
  assert.equal(pod, name);
});

test("a Workspace has at most 8 script pods of pinned Scripts: the next one waits, says why, and gets its pod when one goes", async (t) => {
  const { kube, port, created } = cluster(t);
  const pods = port();
  const pinned = (n: number, effect: string, w = wait()) => pods.scriptPod(script(n, { pin: true, effect }), w);
  const got = await Promise.all(Array.from({ length: 8 }, (_, i) => pinned(1, `p-${i}`)));
  assert.equal((await pods.scriptPod(script(1), wait())).from, "new");
  const told: string[] = [];
  const order: string[] = [];
  const ninth = pinned(1, "p-8", wait(told)).then((p) => (order.push("p-8"), p));
  const exit = new AbortController();
  const left = pinned(1, "p-9", wait([], exit.signal));
  const tenth = pinned(1, "p-10").then((p) => (order.push("p-10"), p));
  await settle();
  assert.equal(created().length, 9);
  assert.match(told[0]!, /8 pinned Scripts of its Workspace have a script pod, and the bound is 8/);
  // Another Workspace does not wait, and a state that exits leaves the queue.
  assert.equal((await pinned(2, "q-0")).from, "new");
  exit.abort(new Error("the state exited"));
  await assert.rejects(left, /the state exited/);

  await pods.release(got[0]!.name);
  assert.equal((await ninth).from, "new");
  await settle();
  assert.deepEqual(order, ["p-8"]);
  // The pod of one ends by itself.
  kube.setStatus("functions", got[1]!.name, { phase: "Failed", pod: { name: "x", ready: false } });
  await tenth;
  assert.equal(created().length, 12);

  // A restarted Orchestrator counts those that are there.
  const next = port();
  const again: string[] = [];
  const after = next.scriptPod(script(1, { pin: true, effect: "p-11" }), wait(again));
  await until(() => again.length > 0);
  await next.releaseWorkspace("uid-1");
  await after;
});

test("the deletes of 8 ended pinned Scripts that the API server did not take are sent again, and the ninth gets its pod (ADR-0001)", async (t) => {
  const { kube, port } = cluster(t);
  const pods = port({ maxBackoffMs: 40 });
  const pinned = (n: number, effect: string) => pods.scriptPod(script(n, { pin: true, effect }), wait());
  const got = await Promise.all(Array.from({ length: 8 }, (_, i) => pinned(1, `p-${i}`)));
  let away = true;
  kube.refuse((call) =>
    away && call.method === "DELETE" ? kube.status(503, "ServiceUnavailable", "away") : undefined,
  );
  // Each release resolves at its bound, so its caller goes on.
  await Promise.all(got.map((g) => pods.release(g.name)));
  assert.ok(got.every((g) => kube.object("functions", g.name) !== undefined));
  const ninth = pinned(1, "p-8");
  away = false;
  assert.equal((await ninth).from, "new");
  await until(() => got.every((g) => kube.object("functions", g.name) === undefined));
});

test("a sweep sends the delete that was given up again, also when the run is live", async (t) => {
  const { kube, port } = cluster(t);
  // The next try of the process itself is 30 s away.
  const pods = port();
  const { name } = await pods.scriptPod(script(1, { pin: true }), wait());
  let refuses = true;
  kube.refuse((call) => (refuses && call.method === "DELETE" ? kube.status(403, "Forbidden", "no") : undefined));
  await pods.release(name);
  assert.ok(kube.object("functions", name) !== undefined);
  refuses = false;
  assert.deepEqual(await pods.sweep(() => true), [name]);
  assert.equal(kube.object("functions", name), undefined);
});

test("the delete of the pod of a pinned Script that the API server did not take is sent again until it does, so an ended Script keeps no place of its Workspace (ADR-0001, ADR-0090)", async (t) => {
  const { kube, port, created, lines } = cluster(t);
  const pods = port({ maxBackoffMs: 40 });
  const pinned = (effect: string, w = wait()) => pods.scriptPod(script(1, { pin: true, effect }), w);
  const got = await Promise.all(Array.from({ length: 8 }, (_, i) => pinned(`p-${i}`)));
  // A refusal ends the tries of `release` at once, as 32 seconds with no answer do.
  let tries = 0;
  let refuses = (_target: string): boolean => true;
  kube.refuse((call) => {
    if (call.method !== "DELETE" || !refuses(call.target)) return undefined;
    tries++;
    return kube.status(403, "Forbidden", "no right to delete");
  });
  await Promise.all(got.map((g) => pods.release(g.name)));
  assert.equal(tries, 8);
  const told: string[] = [];
  const ninth = pinned("p-8", wait(told));
  await until(() => tries >= 10);
  assert.ok(tries < 16, "one pass sends no delete after the first one that fails");
  assert.match(told[0]!, /the bound is 8/);
  assert.equal(lines.filter((l) => /function-delete-failed/.test(l)).length, 8, "a next try has no line of its own");

  // One object that stays does not hold up the others.
  const stuck = got[0]!.name;
  refuses = (target) => target.endsWith(stuck);
  assert.equal((await ninth).from, "new");
  await until(() => got.slice(1).every((g) => kube.object("functions", g.name) === undefined));
  assert.ok(kube.object("functions", stuck));
  refuses = () => false;
  await until(() => kube.object("functions", stuck) === undefined);
  assert.equal(created().length, 9);
});

test("a ready pod of another selection, with a lower Level or with no Level, is not taken: the Script gets a new pod", async (t) => {
  const { port, created, run } = cluster(t);
  const pods = port();
  pods.keepReady([
    { assembly: ASSEMBLY, size: 1 },
    { assembly: ASSEMBLY, nodeClass: "highmem", size: 1 },
  ]);
  await until(() => created().length === 2);
  run(created()[0]!, { kernel: "node" });
  run(created()[1]!, { kernel: "own" });
  await until(() => pods.counts()[0]?.count === 2);
  assert.equal((await pods.scriptPod(script(1), wait())).from, "new");
  const lower = workspace(2, { levels: { kernel: ["own", "node"] } });
  assert.equal((await pods.scriptPod(script(2, { workspace: lower }), wait())).from, "ready");
  const other = workspace(3, { levels: { kernel: ["own"], toString: ["own"] } });
  assert.equal((await pods.scriptPod(script(3, { workspace: other }), wait())).from, "new");
});

test("the Scripts with no pin of a Workspace share one pod, also after a restart; a pinned one never gets it (ADR-0001)", async (t) => {
  const { kube, port, created, run } = cluster(t);
  const pods = port();
  const both = await Promise.all([1, 1].map((n) => pods.scriptPod(script(n), wait())));
  assert.equal(both[0]!.name, both[1]!.name);
  assert.deepEqual(both.map((p) => p.from).sort(), ["held", "new"]);
  run(both[0]!.name);
  const pinned = await pods.scriptPod(script(1, { pin: true, effect: "p-1" }), wait());
  assert.notEqual(pinned.name, both[0]!.name);

  const next = port();
  assert.deepEqual(await next.scriptPod(script(1), wait()), { name: both[0]!.name, from: "held" });
  // The same Effect again: an object that this process did not take for it is not used.
  assert.notEqual((await next.scriptPod(script(1, { pin: true, effect: "p-1" }), wait())).name, pinned.name);
  // Another object of the same name is another Workspace.
  const later = { ...workspace(1), uid: "uid-later" };
  assert.equal((await next.scriptPod(script(1, { workspace: later }), wait())).from, "new");
  assert.equal(created().length, 4);
  await next.releaseWorkspace("uid-1");
  assert.deepEqual(created().filter((name) => kube.object("functions", name) !== undefined).length, 1);
});

test("while the watch is silent, a taken pod is that of its Workspace and of no other one", async (t) => {
  const { kube, port, created, run } = cluster(t);
  const pods = port();
  pods.keepReady([{ assembly: ASSEMBLY, size: 1 }]);
  await until(() => created().length === 1);
  run(created()[0]!);
  await until(() => pods.counts()[0]?.count === 1);
  kube.refuse((call) => (call.query["watch"] ? kube.status(500, "InternalError", "no watch") : undefined));
  kube.closeWatches();
  const first = await pods.scriptPod(script(1), wait());
  assert.equal(first.from, "ready");
  assert.deepEqual(await pods.scriptPod(script(1), wait()), { name: first.name, from: "held" });
  assert.equal((await pods.scriptPod(script(2), wait())).from, "new");
});

test("a take that the API server refuses, or whose answer is lost, gives no pod to two units", async (t) => {
  const { kube, port, created, run } = cluster(t);
  const pods = port();
  pods.keepReady([{ assembly: ASSEMBLY, size: 1 }]);
  await until(() => created().length === 1);
  run(created()[0]!);
  await until(() => pods.counts()[0]?.count === 1);
  // Another process took it, and the watch does not show it yet.
  let lose = 1;
  kube.refuse((call) => {
    if (call.method !== "PATCH" || lose === 0) return undefined;
    lose = 0;
    return kube.status(503, "ServiceUnavailable", "try later");
  });
  const got = await pods.scriptPod(script(1), wait());
  assert.equal(got.from, "new");
  assert.notEqual(got.name, created()[0]);
  await until(() => kube.object("functions", created()[0]!) === undefined);
});

test("a write with no answer is sent again and makes one object; a refusal of the API server throws", async (t) => {
  const { kube, port, created } = cluster(t);
  const pods = port();
  let busy = 2;
  kube.refuse((call) =>
    call.method === "POST" && busy-- > 0 ? kube.status(500, "InternalError", "etcd is slow") : undefined,
  );
  const waits: string[] = [];
  const ask = { run: "run-1", effect: "effect-1", assembly: ASSEMBLY, deadlineSeconds: 60 };
  const name = await pods.queryPod(ask, wait(waits));
  assert.deepEqual(new Set(created()), new Set([name]));
  assert.match(waits[0]!, /etcd is slow/);
  kube.refuse((call) => (call.method === "POST" ? kube.status(403, "Forbidden", "no right") : undefined));
  await assert.rejects(pods.queryPod(ask, wait()), /no right/);
  await assert.rejects(pods.queryPod({ ...ask, effect: "a b" }, wait()), /value of a label/);
});

test("the wait for a pod tells the scheduler's words, and ends when the pod is refused, lost or gone, or when the caller goes", async (t) => {
  const { kube, port } = cluster(t);
  const pods = port();
  const ask = { run: "run-1", effect: "effect-1", assembly: ASSEMBLY, deadlineSeconds: 60 };
  const waits: string[] = [];
  const name = await pods.queryPod(ask, wait());
  const going = pods.ready(name, wait(waits));
  await settle();
  const pod = { name, ready: false, scheduled: { status: "False", message: "0/3 nodes are available" } };
  kube.setStatus("functions", name, { phase: "Pending", pod });
  await until(() => waits.some((w) => /0\/3 nodes are available/.test(w)));
  // Ready with a name in place of an address: not dialed.
  kube.setStatus("functions", name, { phase: "Running", pod: { name, ready: true, ip: "evil.example.com" } });
  await settle();
  kube.setStatus("functions", name, { phase: "Refused", message: "no such selection" });
  await assert.rejects(going, (err: unknown) => err instanceof FunctionPodEnded && err.refused === "object");

  const second = await pods.queryPod(ask, wait());
  const heard: string[] = [];
  pods.onEnd(second, (reason) => heard.push(reason));
  const gone = pods.ready(second, wait());
  await settle();
  kube.remove("functions", second);
  await assert.rejects(gone, /the Function object is gone/);
  assert.deepEqual(heard, ["the Function object is gone"]);

  const third = await pods.queryPod(ask, wait());
  const caller = new AbortController();
  const left = pods.ready(third, wait([], caller.signal));
  caller.abort(new Error("the state exited"));
  await assert.rejects(left, /the state exited/);
  await assert.rejects(pods.ready("jr2-query-none", wait()), FunctionPodEnded);
});

test("a ready pod that ends is replaced with a back-off, and a sweep deletes the objects of runs that are not live", async (t) => {
  const { kube, port, created, deleted } = cluster(t);
  const pods = port();
  const fail = (name: string) => kube.setStatus("functions", name, { phase: "Refused", message: "no selection" });
  kube.onWrite((_plural, obj, call) => {
    if (call.method === "POST" && (obj["spec"] as any).selection) queueMicrotask(() => fail(obj.metadata.name));
  });
  pods.keepReady([{ assembly: ASSEMBLY, size: 1 }]);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(created().length >= 2 && created().length <= 8, `${created().length} objects in 300 ms`);
  pods.keepReady([]);
  await settle();
  const ask = { effect: "effect-1", assembly: ASSEMBLY, deadlineSeconds: 60 };
  const dead = await pods.queryPod({ ...ask, run: "dead" }, wait());
  const live = await pods.queryPod({ ...ask, run: "live", effect: "effect-2" }, wait());
  const over = await pods.queryPod({ ...ask, run: "live", effect: "effect-3" }, wait());
  assert.deepEqual(
    new Set(await pods.sweep((run, effect) => run === "live" && effect !== "effect-3")),
    new Set([dead, over]),
  );
  assert.ok(!deleted().includes(live));
  // The sweep asks for the Effect of a Query and of a pinned Script. The pod of the Scripts with no `pin` serves the next ones.
  const own = await pods.scriptPod({ ...script(1, { pin: true, effect: "effect-3" }), run: "live" }, wait());
  await pods.scriptPod({ ...script(1, { effect: "effect-4" }), run: "live" }, wait());
  const asked: Array<string | undefined> = [];
  const swept = await pods.sweep((_run, effect) => (asked.push(effect), effect !== "effect-3"));
  assert.deepEqual(swept, [own.name]);
  assert.deepEqual(asked.sort(), ["effect-2", "effect-3", undefined]);
  await pods.releaseEffect("effect-2", new AbortController().signal);
  assert.equal(kube.object("functions", live), undefined);
});
