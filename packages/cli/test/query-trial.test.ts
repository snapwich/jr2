// The Trial of "A query pod is closed" (ADR-0089), and the one of a script pod in the namespace of an Instance: the pods,
// the policies, and the judgment of each clause.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { FUNCTION_PORT } from "@jr2/orchestrator/internal";
import {
  CLOSE_FUNCTION_PODS,
  FUNCTION_ROLES,
  LABEL_ROLE,
  LABEL_TRIAL,
  namespacePolicies,
} from "../src/converge/deploy.ts";
import type { FenceTarget } from "../src/converge/fence-trial.ts";
import type { NodeObject } from "../src/converge/nodes.ts";
import { runQueryTrials } from "../src/converge/trials.ts";
import { type PodLike, restrictedViolations } from "../src/converge/pod-security.ts";
import {
  addedTo,
  CLOSED_CALLS,
  FUNCTION_PEER_APP,
  FUNCTION_POD,
  FUNCTION_TRIAL_APP,
  functionPeerPod,
  functionSeenOf,
  functionTargets,
  functionTrialPod,
  judgeFunctionPod,
  trialFunctionPods,
  type FunctionTrial,
} from "../src/converge/query-trial.ts";
import { asKube, FakeKata, quiet, type Json } from "./_kata.ts";
import { fenceLine, functionLine } from "./_trials.ts";

const targets = functionTargets({
  api: "10.96.0.1",
  dns: "10.96.0.10",
  kubelets: [{ host: "172.18.0.2", port: 10250 }],
  place: "10.244.0.5",
});
const wire = (clause: "own" | "outside", over: object = {}) => {
  const t: FenceTarget = { name: "wire", clause, proto: "tcp", host: "10.244.0.6", port: FUNCTION_PORT };
  const line = fenceLine([t], () => over).slice("jr2.fence-trial ".length);
  return { seen: JSON.parse(line)[0] };
};
const trial = (over: Partial<FunctionTrial> = {}, says?: Parameters<typeof functionLine>[1]): FunctionTrial => ({
  seen: functionSeenOf(functionLine(targets, says))!,
  added: [],
  arrived: { out: false, in: false },
  place: wire("own"),
  peer: wire("outside"),
  ...over,
});
const judge = (t: FunctionTrial, of: Partial<Parameters<typeof judgeFunctionPod>[2]> = {}) =>
  judgeFunctionPod(t, targets, { kind: "query", network: false, where: { cni: "kindnet" }, ...of });
const fails = (v: ReturnType<typeof judge>, cause: string, why: RegExp) => {
  assert.ok("cause" in v, `${why} passed`);
  assert.equal(v.cause, cause, v.why);
  assert.match(v.why, why);
};

test("a pod that reaches nothing, that the Orchestrator's place alone reaches, and that the kernel refuses each call proves it", () => {
  assert.deepEqual(judge(trial()), { level: "full" });
});

test("the targets are those of the Fence and a pod of the same namespace", () => {
  const names = targets.map((t) => t.name).join("\n");
  for (const part of [/kubelet/, /metadata/, /API/, /DNS/i, /public/, /its own namespace/]) assert.match(names, part);
});

test("each target that answered fails the Trial by its name", () => {
  for (const t of targets) {
    const over = (x: FenceTarget) => (x.name === t.name ? { verdict: "broken", answered: true, how: "connected" } : {});
    const v = judge(trial({}, { dials: over }));
    fails(v, "broken", /a pod of the role query, which may open no connection, reached /);
    assert.ok("cause" in v && v.why.includes(t.name), t.name);
    assert.ok("cause" in v && v.why.includes("kindnet"));
  }
});

test("a pod that is not the Orchestrator and that reaches the port of the wire fails the Trial", () => {
  fails(judge(trial({ peer: wire("outside", { verdict: "broken", answered: true }) })), "broken", /TCP 8445/);
  // A connection that arrived counts also when the peer saw no answer.
  fails(judge(trial({ arrived: { out: false, in: true } })), "broken", /not the Orchestrator reached a query pod/);
  fails(judge(trial({ arrived: { out: true, in: false } })), "broken", /saw no answer/);
});

test("the Orchestrator's place with no answer fails the Trial: the network carries nothing", () => {
  const place = wire("own", { verdict: "broken", answered: false, how: "timeout" });
  fails(judge(trial({ place })), "broken", /in the place of the Orchestrator got no answer .*timeout/);
});

test("each call that the filter lets pass fails the Trial, and names the call and the fix", () => {
  for (const [call, words] of Object.entries(CLOSED_CALLS)) {
    const why = new RegExp(words.replace(/[()]/g, "\\$&"));
    const calls = { [call]: { result: "allowed" } };
    fails(judge(trial({}, { calls })), "broken", why);
    fails(judge(trial({}, { calls: { [call]: { result: "unread", why: "EACCES" } } })), "unread", /EACCES/);
    // In the namespace of an Instance the node has the Proof: the Trial judges the network alone.
    assert.deepEqual(judge(trial({}, { calls }), { network: true }), { level: "full" });
  }
});

test("a call that the architecture of the node does not have is named as not tried, and it is no pass on amd64", () => {
  const untried = { result: "untried", why: "arm64 does not have this call" };
  const calls = { socketcall32: untried, socket32: untried, x32: untried };
  const v = judge(trial({}, { calls }), { arch: "arm64" });
  assert.ok("level" in v && v.level === "full");
  assert.match(v.less!, /not tried: .*socketcall\(2\).*32-bit socket\(2\).*x32 socket\(2\) \(arm64 does not have/);
  for (const arch of ["amd64", undefined]) {
    fails(judge(trial({}, { calls }), arch === undefined ? {} : { arch }), "unread", /socketcall\(2\)/);
  }
  // Each architecture has the others.
  fails(judge(trial({}, { calls: { vsock: untried } }), { arch: "arm64" }), "unread", /AF_VSOCK/);
});

test("a pod that cannot make the socket that a function needs proves nothing of the others", () => {
  fails(judge(trial({}, { calls: { ipv4: { result: "refused" } } })), "broken", /a socket on IPv4, which the wire/);
  fails(judge(trial({}, { calls: { ipv4: { result: "unread", why: "EMFILE" } } })), "unread", /IPv4 \(EMFILE\)/);
});

test("a thing that the pod holds and jr2 did not give it fails the Trial", () => {
  fails(judge(trial({}, { holds: ["the file /var/run/secrets/x"] })), "broken", /secrets\/x.*webhook/);
  fails(judge(trial({ added: ["the volume token"] })), "broken", /the volume token/);
});

test("each fact that the Trial cannot read is a failure with its cause, never a pass", () => {
  const { seen: _, ...none } = trial();
  fails(judge({ ...none, why: "ErrImagePull" }), "unread", /ErrImagePull/);
  fails(judge(trial({ fault: "it went" })), "unread", /it went/);
  const short = trial();
  short.seen!.dials.pop();
  fails(judge(short), "unread", /told nothing of a pod of its own namespace/);
  const unsaid = trial();
  unsaid.seen!.calls.pop();
  fails(judge(unsaid), "unread", /clone3\(2\)/);
  const unread = (t: FenceTarget) => (t === targets[0] ? { verdict: "unread", how: "EMFILE" } : {});
  fails(judge(trial({}, { dials: unread })), "unread", /could not dial .*EMFILE/);
  fails(judge(trial({ peer: { why: "exec refused" } })), "unread", /exec refused/);
  fails(judge(trial({ place: { why: "exec refused" } })), "unread", /exec refused/);
  fails(judge(trial({ place: wire("own", { verdict: "unread", how: "no socket" }) })), "unread", /no socket/);
});

test("a script pod is judged by its own connections alone, and a Trial with no result is no pass", () => {
  const { place: _p, peer: _q, ...alone } = trial();
  const script = { kind: "script", network: true } as const;
  assert.deepEqual(judge(alone, script), { level: "full" });
  const over = (t: FenceTarget) => (t === targets[0] ? { verdict: "broken", answered: true, how: "connected" } : {});
  const { place: _a, peer: _b, ...open } = trial({}, { dials: over });
  fails(judge(open, script), "broken", /a pod of the role script/);
});

test("what the cluster added to the stored pod is named", () => {
  const asked = { spec: { containers: [{ name: "trial" }], volumes: [{ name: "tmp" }] } };
  assert.deepEqual(addedTo(asked, asked as never), []);
  const spec = {
    containers: [{ name: "trial", env: [{ name: "HTTP_PROXY" }] }, { name: "mesh" }],
    volumes: [{ name: "tmp" }, { name: "token" }],
  };
  assert.deepEqual(addedTo(asked, { spec } as never), [
    "the container mesh",
    "the volume token",
    "the variable HTTP_PROXY",
  ]);
});

const names = { namespace: "jr2-system", instance: "jr2-trial", image: "harness", node: "a", id: "abc", name: "q" };

test("the pod of the Trial and its labels are what packages/operator/testdata/function-pods.json states of a live one", () => {
  const url = new URL("../../operator/testdata/function-pods.json", import.meta.url);
  const { about: _, ...file } = JSON.parse(readFileSync(url, "utf8")) as Json;
  assert.deepEqual(file.spec, FUNCTION_POD.spec);
  assert.deepEqual(file.container, JSON.parse(JSON.stringify(FUNCTION_POD.container)));
  assert.equal(file.tmp, FUNCTION_POD.tmp);
  assert.deepEqual(file.launch, FUNCTION_POD.launch);
  assert.deepEqual(file.labels, { role: LABEL_ROLE, trial: LABEL_TRIAL });
  assert.deepEqual(Object.values(file.roles as object).sort(), [...FUNCTION_ROLES].sort());
  assert.equal(file.port, FUNCTION_PORT);
  for (const kind of FUNCTION_ROLES) {
    const pod = functionTrialPod({ ...names, kind, runtimeClass: "no_runtime_class", targets }) as Json;
    assert.equal(pod.metadata.labels[file.labels.role], file.roles[kind]);
    assert.ok(pod.metadata.labels[file.labels.trial]);
    for (const [k, v] of Object.entries(file.spec)) assert.deepEqual(pod.spec[k], v, k);
    const [c, ...more] = pod.spec.containers;
    assert.deepEqual(more, []);
    assert.deepEqual(c.command.slice(0, -4), file.launch[kind]);
    assert.deepEqual(c.securityContext, file.container.securityContext);
    assert.deepEqual(c.volumeMounts, [{ name: "tmp", mountPath: file.tmp }]);
    assert.deepEqual(pod.spec.volumes, [{ name: "tmp", emptyDir: {} }]);
    assert.equal(c.env, undefined);
    assert.equal(pod.spec.runtimeClassName, undefined);
    assert.deepEqual(restrictedViolations(pod as PodLike), []);
  }
  const script = functionTrialPod({ ...names, kind: "script", runtimeClass: "kata-jr2", targets }) as Json;
  assert.equal(script.spec.runtimeClassName, "kata-jr2");
});

const on = {
  kind: "query",
  runtimeClass: "no_runtime_class",
  namespace: "jr2-system",
  instance: "jr2-trial",
  image: "harness",
  ownPolicy: true,
  ...quiet,
} as const;
const made = (k: FakeKata, app: string) => [...k.made.values()].filter((p) => p.metadata.labels.app === app);
const policiesOf = (k: FakeKata) =>
  k.applied.flatMap((a) => (JSON.parse(a) as Json).items ?? []).filter((o) => o.kind === "NetworkPolicy");

test("in jr2-system the Trial makes the policy of jr2 up before its pods, and takes all away after", async () => {
  const k = new FakeKata(["a", "b"]);
  const got = await trialFunctionPods(asKube(k), { ...on, nodes: k.nodes });
  assert.deepEqual(Object.fromEntries(got), { a: { level: "full" }, b: { level: "full" } });
  const closing = policiesOf(k).filter((o) => JSON.stringify(o.spec) === JSON.stringify(CLOSE_FUNCTION_PODS));
  assert.equal(closing.length, 1);
  assert.equal(policiesOf(k).length, 1 + 2 * 2, "two of its own for each node");
  assert.deepEqual(k.policies, []);
  assert.equal(k.pods.size, 0);
  assert.equal(made(k, FUNCTION_TRIAL_APP).length, 2);
  assert.equal(made(k, FUNCTION_PEER_APP).length, 4);
  // No pod of the Trial has a label of the Orchestrator, and each one has the label of a Trial.
  for (const p of k.made.values()) {
    assert.notEqual(p.metadata.labels.app, "jr2-orchestrator");
    assert.ok(p.metadata.labels[LABEL_TRIAL]);
  }
  // Each other pod dials the address of the pod of the Trial, on the port of the wire.
  const dialed = k.execs.map((e) => JSON.parse(e.argv[2]!) as FenceTarget[]);
  assert.deepEqual(dialed.map(([t]) => t!.clause).sort(), ["outside", "outside", "own", "own"]);
  assert.ok(dialed.every(([t]) => t!.port === FUNCTION_PORT && /^10\.244\./.test(t!.host)));
});

test("the pod in the place of the Orchestrator, and it alone, is admitted by the label of the Trial's own", () => {
  const of = (part: "place" | "peer") => functionPeerPod({ ...names, part }) as Json;
  assert.notDeepEqual(of("place").metadata.labels, of("peer").metadata.labels);
  assert.deepEqual(restrictedViolations(of("peer") as PodLike), []);
  assert.equal(of("place").metadata.labels[LABEL_ROLE], undefined);
});

test("in the namespace of an Instance the policy is the one of jr2 up, and a failure names the policies of others", async () => {
  const k = new FakeKata(["a"]);
  k.policies = [{ metadata: { name: "theirs" } }];
  k.dialed = (pod) => (pod.endsWith("-peer") ? { verdict: "broken", answered: true, how: "connected" } : undefined);
  const there = { ...on, namespace: "inst", instance: "inst", ownPolicy: false, proven: true, nodes: k.nodes };
  const v = (await trialFunctionPods(asKube(k), there)).get("a")!;
  fails(
    v,
    "broken",
    /a pod that is not the Orchestrator got an answer from a query pod.*another owner in this namespace/,
  );
  assert.equal(policiesOf(k).length, 2, "the policies of the Trial's two dialers alone");
});

test("a script pod has its RuntimeClass and no peer, and no other pod dials it", async () => {
  const k = new FakeKata(["a"]);
  const there = { ...on, namespace: "inst", ownPolicy: false, proven: true, nodes: k.nodes };
  const got = await trialFunctionPods(asKube(k), { ...there, kind: "script", runtimeClass: "kata-jr2" });
  assert.deepEqual(got.get("a"), { level: "full" });
  assert.equal(made(k, FUNCTION_TRIAL_APP)[0]!.spec.runtimeClassName, "kata-jr2");
  assert.equal(made(k, FUNCTION_PEER_APP).length, 1);
  assert.deepEqual(k.execs, []);
});

test("a connection in the log of either side, a restart, a lost line and a node with no address are each seen", async () => {
  const run = async (act: (k: FakeKata, p: Json) => void, prepare: (k: FakeKata) => void = () => {}) => {
    const k = new FakeKata(["a"]);
    prepare(k);
    k.afterCreate = (p) => act(k, p);
    return (await trialFunctionPods(asKube(k), { ...on, nodes: k.nodes })).get("a")!;
  };
  const isTrial = (p: Json) => p.metadata.labels.app === FUNCTION_TRIAL_APP;
  const name = (k: FakeKata, end: string) => [...k.pods.keys()].find((n) => n.endsWith(end))!;
  const ip = (k: FakeKata, n: string) => k.pods.get(n)!.status.podIP as string;
  const peerLine = (from: string, port: string) => `jr2.fence-peer ${JSON.stringify({ from, port })}\n`;
  const log = (k: FakeKata, n: string, line: string) => k.podLogs.set(n, `${k.podLogs.get(n)}${line}`);
  fails(
    await run((k, p) => {
      if (isTrial(p)) log(k, name(k, "-place"), peerLine(ip(k, p.metadata.name), "tcp/4000"));
    }),
    "broken",
    /reached a pod of its own namespace, and saw no answer/,
  );
  fails(
    await run((k, p) => {
      if (isTrial(p)) log(k, p.metadata.name, peerLine(ip(k, name(k, "-peer")), "tcp/8445"));
    }),
    "broken",
    /not the Orchestrator reached a query pod/,
  );
  // The log also holds the connection of the Orchestrator's place, which is admitted.
  assert.deepEqual(
    await run((k, p) => {
      if (isTrial(p) && ip(k, name(k, "-place")) !== ip(k, name(k, "-peer")))
        log(k, p.metadata.name, peerLine(ip(k, name(k, "-place")), "tcp/8445"));
    }),
    { level: "full" },
  );
  fails(
    await run((k, p) => {
      if (isTrial(p)) k.pods.get(name(k, "-peer"))!.status.containerStatuses[0].restartCount = 1;
    }),
    "unread",
    /proves nothing after the dials: .*started again/,
  );
  let reads = 0;
  fails(
    await run(
      () => {},
      (k) => {
        // The clock of the Trial goes on with each read, so the wait for the line ends.
        const logs = k.logs.bind(k);
        k.logs = async (o) => ((reads += 1), o?.pod?.startsWith(FUNCTION_TRIAL_APP) ? "" : await logs(o));
      },
    ),
    "unread",
    /no result line in its log/,
  );
  assert.ok(reads > 1);
  const noAddress = new FakeKata([{ metadata: { name: "a" }, status: { addresses: [] } } as unknown as NodeObject]);
  const v = (await trialFunctionPods(asKube(noAddress), { ...on, nodes: noAddress.nodes })).get("a")!;
  fails(v, "unread", /no InternalIP/);
  assert.equal(noAddress.made.size, 0);
});

test("the Trial reads the architecture from the node, and prints each call that it did not try", async () => {
  const run = async (architecture: string) => {
    const k = new FakeKata([
      { metadata: { name: "a", uid: "node-uid" }, status: { nodeInfo: { architecture } } } as unknown as NodeObject,
    ]);
    k.afterCreate = (p) => {
      if (p.metadata.labels.app !== FUNCTION_TRIAL_APP) return;
      const log = k.podLogs.get(p.metadata.name)!;
      const untried = '"call":"x32","result":"untried","why":"arm64 does not have this call"';
      k.podLogs.set(p.metadata.name, log.replace('"call":"x32","result":"refused"', untried));
    };
    const lines: string[] = [];
    const log = (line: string) => void lines.push(line);
    const [result] = await runQueryTrials(asKube(k), { nodes: k.nodes, image: "harness", ...quiet, log });
    return { result: result!, text: lines.join("\n") };
  };
  const arm = await run("arm64");
  assert.ok("level" in arm.result && arm.result.level === "full", JSON.stringify(arm.result));
  assert.match(
    arm.text,
    /on a: not tried: an AF_VSOCK socket, by the x32 socket\(2\) \(arm64 does not have this call\)$/m,
  );
  const amd = await run("amd64");
  assert.ok("cause" in amd.result && amd.result.cause === "unread", JSON.stringify(amd.result));
});
