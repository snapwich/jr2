// The Trials on a cluster and the Proofs that they give (ADR-0089): what runs for each RuntimeClass, the one retry, and
// what goes on the node.

import assert from "node:assert/strict";
import { test } from "node:test";
import { clusterRecordData, NO_RUNTIME_CLASS, type ClusterRecord } from "../src/converge/cluster-record.ts";
import { FENCE_TRIAL_APP } from "../src/converge/fence-trial.ts";
import { GUEST_TRIAL_APP } from "../src/converge/guest-trial.ts";
import { KATA_NODE_LABEL, KATA_RUNTIME_CLASS } from "../src/converge/kata-install.ts";
import type { NodeRead } from "../src/converge/node-read.ts";
import type { NodeObject } from "../src/converge/nodes.ts";
import { needsOf, proofLabel, proofsOf, unmetNeeds, writeProofs, type ProofNode } from "../src/converge/proofs.ts";
import type { TrialResult } from "../src/converge/requirements.ts";
import { EACH_TRIAL, provenStates, recordProofs, runTrials, takeProofs, triedFor } from "../src/converge/trials.ts";
import { VSOCK_CONTROL_APP, VSOCK_DIAL_APP, VSOCK_LISTEN_APP } from "../src/converge/vsock-trial.ts";
import { DOCKER_TRIAL_APP, WORK_TRIAL_APP, workTrialPod } from "../src/converge/function-trials.ts";
import { KERNEL_CONTROL_APP } from "../src/converge/guest-trial.ts";
import { controlLine, dialLine, guestLine, nodeDialLine } from "./_trials.ts";
import { asKube, FakeKata, jr2Class, LISTENING, NODE_ADDRESS, quiet, type Json } from "./_kata.ts";

const AT = "2026-12-26T10:00:00.000Z";
const record = (...runtimeClasses: string[]): ClusterRecord => ({ runtimeClasses, accepted: {} });
const KATA = record(KATA_RUNTIME_CLASS);
const READ: NodeRead = { kvm: "yes", vsock: [], vsockOk: true, firstPidNamespace: true };
const node = (name: string, over: Json = {}) =>
  ({
    metadata: { name, uid: `u-${name}`, resourceVersion: "1", labels: { [KATA_NODE_LABEL]: "true" }, ...over },
  }) as unknown as NodeObject;

const cluster = (...names: string[]) => {
  const k = new FakeKata(names.map((n) => node(n)));
  k.classes = [{ ...jr2Class(), scheduling: { nodeSelector: { [KATA_NODE_LABEL]: "true" } } }];
  return k;
};
const run = async (
  k: FakeKata,
  r: ClusterRecord = KATA,
  reads = new Map(k.nodes.map((n) => [n.metadata.name, READ])),
  tried = EACH_TRIAL,
) => {
  k.clusterRecord = clusterRecordData(r);
  return await runTrials(asKube(k), {
    nodes: k.nodes,
    reads,
    record: r,
    images: { operator: "op", harness: "harness" },
    tried,
    at: "2026-12-26T00:00:00Z",
    log: () => {},
    ...quiet,
  });
};
const said = (results: readonly TrialResult[], n = "a", c = KATA_RUNTIME_CLASS) =>
  Object.fromEntries(
    results
      .filter((r) => r.node === n && r.runtimeClass === c)
      .map((r) => [r.requirement, "level" in r ? r.level : r.cause]),
  );
/** How many pods of an app the command applied. */
const pods = (k: FakeKata, app: string) =>
  k.podRequests.filter((r) => r.startsWith("apply ") && r.endsWith(`/${app}`)).length;
const whys = (results: readonly TrialResult[]) => results.map((r) => ("why" in r ? r.why : "")).join("\n");
const ALL = {
  fence: "full",
  kernel: "own",
  "node-reach": "isolated",
  limits: "full",
  privilege: "full",
  work: "full",
  docker: "full",
};
/** What a node gives where a pod runs on the node's kernel: no privileged container runs there. */
const ON_NODE = { ...ALL, kernel: "broken", privilege: "broken", docker: "broken" };

test("each Trial passes: a Proof of each Requirement, and one pod of each Trial on each node", async () => {
  const k = cluster("a", "b");
  const results = await run(k);
  assert.deepEqual(said(results), ALL);
  assert.deepEqual(said(results, "b"), ALL);
  assert.equal(pods(k, GUEST_TRIAL_APP), 2);
  assert.equal(pods(k, FENCE_TRIAL_APP), 2);
  assert.equal(pods(k, VSOCK_DIAL_APP), 2);
  assert.equal(k.pods.size, 0);
});

test("a property that is false fails its own Requirement, and is not tried again", async () => {
  const limits = cluster("a");
  limits.checks.a = guestLine({ seccomp: "0" });
  assert.deepEqual(said(await run(limits)), { ...ALL, limits: "broken" });
  assert.equal(pods(limits, GUEST_TRIAL_APP), 1);

  const fence = cluster("a");
  fence.fences.a = `jr2.fence-trial ${JSON.stringify([{ name: "x", clause: "outside", verdict: "broken", answered: true, how: "connected" }])}`;
  assert.deepEqual(said(await run(fence)), { ...ALL, fence: "broken" });
  assert.equal(pods(fence, FENCE_TRIAL_APP), 1);

  const reach = cluster("a");
  reach.vsockDials.a = dialLine({ outcome: "connected", why: "reached" });
  assert.deepEqual(said(await run(reach)), { ...ALL, "node-reach": "no-listeners" });
  assert.equal(pods(reach, VSOCK_DIAL_APP), 1);
  const container = new Map([["a", { ...READ, firstPidNamespace: false }]]);
  assert.deepEqual(said(await run(reach, KATA, container)), { ...ALL, "node-reach": "broken" });

  // The node's kernel: the dialer has no privilege there, and dials the kernel's own loopback too.
  const kernel = cluster("a");
  kernel.checks.a = guestLine({ kernel: "6.6.87" });
  assert.deepEqual(said(await run(kernel)), ON_NODE);
  assert.equal(pods(kernel, VSOCK_DIAL_APP), 1);
  assert.equal(pods(kernel, DOCKER_TRIAL_APP), 0);
  kernel.vsockDials.a = nodeDialLine({ outcome: "connected", why: "reached on the cid 1" });
  assert.deepEqual(said(await run(kernel, KATA, container)), { ...ON_NODE, "node-reach": "broken" });

  for (const [app, prefix, key] of [
    [WORK_TRIAL_APP, "jr2.work-trial", "work"],
    [DOCKER_TRIAL_APP, "jr2.docker-read", "docker"],
  ] as const) {
    const k = cluster("a");
    k.says[app] = { a: `${prefix} {"result":"broken","why":"ENOTSUP"}` };
    const results = await run(k);
    assert.deepEqual(said(results), { ...ALL, [key]: "broken" });
    assert.match(whys(results), /ENOTSUP/);
    assert.equal(pods(k, app), 1);
  }
});

test("the two users of the Trial of `work` have the pod's fsGroup in common alone, so a runtime that drops it fails (ADR-0005)", () => {
  const { spec } = workTrialPod({ name: "w", node: "a", image: "i", runtimeClass: "kata-jr2" }) as Record<string, any>;
  const steps = [...spec.initContainers, ...spec.containers];
  const { fsGroup } = spec.securityContext;
  const groups = steps.map((c) => c.securityContext.runAsGroup);
  assert.deepEqual(
    steps.map((c) => c.command[c.command.indexOf("--step") + 1]),
    ["acl", "file", "read"],
  );
  assert.equal(groups[0], groups[2], "the first user reads");
  assert.equal(new Set([...groups, fsGroup]).size, 3, `the groups ${groups.join(", ")} and the fsGroup ${fsGroup}`);
  for (const c of steps) assert.equal(c.command[c.command.indexOf("--group") + 1], String(fsGroup));
});

test("each other Trial with a fact that it cannot read is a failure with the cause, after a second try", async () => {
  for (const [app, line, key] of [
    [WORK_TRIAL_APP, 'jr2.work-trial {"result":"unread","why":"no folder"}', "work"],
    [WORK_TRIAL_APP, "the program died", "work"],
    [DOCKER_TRIAL_APP, 'jr2.docker-read {"result":"unread","why":"no folder"}', "docker"],
    [DOCKER_TRIAL_APP, "the program died", "docker"],
  ] as const) {
    const k = cluster("a");
    k.says[app] = { a: line };
    const results = await run(k);
    assert.deepEqual(said(results), { ...ALL, [key]: "unread" }, line);
    assert.match(whys(results), /no folder|the program died/);
    assert.equal(pods(k, app), 2);
  }
});

test("a Proof comes only from a pod in jr2-system or in a namespace that the command made, which it deletes (ADR-0089)", async () => {
  const k = cluster("a");
  await run(k);
  const where = new Set(
    k.podRequests.filter((r) => r.startsWith("apply ")).map((r) => r.slice("apply ".length).split("/")[0]!),
  );
  const made = k.createdNamespaces.filter((n) => n !== "jr2-system");
  assert.equal(made.length, 2);
  for (const ns of where) assert.ok(ns === "jr2-system" || made.includes(ns), ns);
  for (const ns of made) assert.ok(k.deleted.includes(`namespace/${ns}`), ns);
  // The two Trials with a privileged container run in the namespace that stands for the one of an Instance.
  for (const app of [DOCKER_TRIAL_APP, VSOCK_DIAL_APP]) {
    assert.ok(
      k.podRequests.some((r) => /^apply jr2-trial-privilege-/.test(r) && r.endsWith(`/${app}`)),
      app,
    );
  }
  const labels = k.admission.namespaces.get(made.find((n) => n.includes("privilege"))!)!;
  assert.equal(labels["pod-security.kubernetes.io/enforce"], "privileged");
  // Each has the key of the Instance's label, which jr2's policy selects, and no value: the policy of the operator's bound
  // takes it for no Instance's.
  for (const ns of made) {
    assert.equal(k.admission.namespaces.get(ns)!["jr2.dev/instance"], "");
    const write = { kind: "ConfigMap", metadata: { name: "x", namespace: ns } };
    assert.match(k.admission.refusal(write) ?? "", /jr2-operator-boundary/);
  }
});

test("no privileged container of a Trial runs before jr2's policy is known to be in force", async () => {
  const privileged = (k: FakeKata) => k.applied.filter((a) => a.includes('"privileged":true'));
  // The policy is not on the cluster: no command makes a namespace that admits one.
  const none = cluster("a");
  none.admission.guard = false;
  await run(none);
  assert.deepEqual(privileged(none), []);
  assert.ok(!none.createdNamespaces.some((n) => n.includes("privilege")));
  // It is there and it is not in force, or another party answers in its place.
  for (const refuse of [undefined, 'admission webhook "x" denied the request']) {
    const k = cluster("a");
    const refusal = k.admission.refusal.bind(k.admission);
    k.admission.refusal = (o, as) =>
      o.kind === "Pod" && o.spec.runtimeClassName === undefined && o.metadata.namespace.includes("privilege")
        ? refuse
        : refusal(o, as);
    assert.notEqual(said(await run(k)).privilege, "full");
    assert.deepEqual(privileged(k), [], String(refuse));
  }
  // In force: the dry runs come before the first privileged pod.
  const k = cluster("a");
  let asked = 0;
  k.afterCreate = (p) => {
    if (p.spec.containers[0].securityContext?.privileged === true) asked ||= k.admission.asked.length;
  };
  await run(k);
  assert.ok(asked >= 3, `${asked} dry runs before the first privileged pod`);
});

test("a namespace of a Trial that another party made is not deleted, and no Trial uses it", async () => {
  const k = cluster("a");
  k.trialNamespaceExists = true;
  await assert.rejects(run(k), /was there before jr2 made it/);
  assert.ok(!k.deleted.some((d) => d.startsWith("namespace/")));
});

test("the limits: a cluster that admits a privileged pod on the node's kernel at `restricted` fails them on each node", async () => {
  const k = cluster("a", "b");
  k.admission.podSecurity = false;
  k.admission.guard = false;
  const results = await run(k);
  for (const n of ["a", "b"]) assert.equal(said(results, n).limits, "broken");
  assert.match(whys(results), /admits a privileged pod on the node's kernel/);
  // The denial of jr2's policy is a denial for the right cause too. A quota's says nothing of the next pod.
  k.admission.guard = true;
  assert.equal(said(await run(k)).limits, "full");
  k.admission.refuseBare = 'Error from server (Forbidden): pods "x" is forbidden: exceeded quota';
  const other = await run(k);
  assert.equal(said(other).limits, "unread");
  assert.match(whys(other), /exceeded quota/);
});

test("privilege: the policy must deny a pod with no RuntimeClass, and by its name", async () => {
  const open = cluster("a");
  open.admission.guard = false;
  const missing = await run(open);
  assert.deepEqual(said(missing), { ...ALL, privilege: "broken", docker: "broken" });
  assert.match(whys(missing), /does not have jr2's admission policy jr2-sandbox-privileged/);
  // Another cause denied it: that says nothing of the policy.
  const other = cluster("a");
  other.admission.refuseBare = 'admission webhook "x" denied the request';
  const results = await run(other);
  assert.deepEqual(said(results), { ...ALL, privilege: "unread", docker: "unread" });
  assert.match(whys(results), /admission webhook "x"/);
  // The cluster admits no privileged container on the RuntimeClass.
  const refused = cluster("a");
  refused.admission.refusePrivileged = "a webhook refuses privilege";
  assert.deepEqual(said(await run(refused)), { ...ALL, privilege: "broken", docker: "broken" });
});

test("a node where no privileged container runs proves its reach with an ordinary dialer, and loses privilege", async () => {
  const k = cluster("a");
  k.refuse = (manifest) => manifest.includes("jr2-vsock-dial") && manifest.includes('"privileged":true');
  // Also when the command does not try privilege: an earlier Proof of it must go.
  const plain = triedFor(KATA, false);
  assert.ok(!plain.has("privilege"));
  const results = await run(k, KATA, undefined, plain);
  assert.equal(said(results)["node-reach"], "isolated");
  assert.equal(said(results).privilege, "broken");
  assert.match(whys(results), /no privileged container ran there/);
  assert.equal(said(await run(k)).privilege, "broken");
});

test("the kernel: a control on the node's kernel that gives no result, or another kernel than the node's, is no Proof", async () => {
  for (const [line, why] of [
    ["the program died", /control pod .* gave no result/],
    [controlLine({ bootId: "", kernelWhy: "EACCES" }), /EACCES/],
    [controlLine({ kernel: "7.0" }), /default runtime gives a pod another one/],
  ] as const) {
    const k = cluster("a");
    k.says[KERNEL_CONTROL_APP] = { a: line };
    const results = await run(k);
    assert.deepEqual(new Set(Object.values(said(results))), new Set(["unread"]), line);
    assert.match(whys(results), why);
  }
  const boot = cluster("a");
  boot.checks.a = guestLine({ bootId: "node-boot" });
  assert.equal(said(await run(boot)).kernel, "broken", "the boot_id of the node is the node's kernel");
});

test("a node that the node read did not answer for has a Proof of no Trial, and none runs there", async () => {
  const k = cluster("a", "b");
  const reads = new Map<string, NodeRead>([
    ["a", { kvm: "unknown", kvmWhy: "no pod", vsockOk: false }],
    ["b", READ],
  ]);
  const results = await run(k, KATA, reads);
  assert.deepEqual(new Set(Object.values(said(results, "a"))), new Set(["untried"]));
  assert.match(whys(results), /no pod/);
  assert.equal(pods(k, GUEST_TRIAL_APP), 1);
  assert.deepEqual(said(results, "b"), ALL);
});

test("a Trial with no result is tried one time more, and then it is a failure", async () => {
  const guest = cluster("a");
  guest.checks.a = "stuck";
  const results = await run(guest);
  assert.deepEqual(new Set(Object.values(said(results))), new Set(["unread"]));
  assert.equal(pods(guest, GUEST_TRIAL_APP), 2);
  assert.equal(pods(guest, FENCE_TRIAL_APP), 0, "each other Trial would wait for the same cause");
  assert.equal(pods(guest, VSOCK_DIAL_APP), 0);
  const why = results.map((r) => ("why" in r ? r.why : "")).join("\n");
  assert.match(why, /systemd dbus error/);
  assert.match(why, /kind config file/, "the fix of jr2's Kata, with the hint for kind");

  const fence = cluster("a");
  fence.fences.a = "the program died";
  assert.deepEqual(said(await run(fence)), { ...ALL, fence: "unread" });
  assert.equal(pods(fence, FENCE_TRIAL_APP), 2);

  const reach = cluster("a");
  reach.vsockDials.a = "the program died";
  const unknown = new Map<string, NodeRead>([["a", { ...READ, vsockOk: false, vsockWhy: "x" }]]);
  assert.deepEqual(said(await run(reach, KATA, unknown)), { ...ALL, "node-reach": "unread", privilege: "broken" });
  assert.equal(pods(reach, VSOCK_DIAL_APP), 6, "two times: a privileged dialer two times, and then an ordinary one");
});

test("a second try fills only what the first did not tell: a kernel that the first pod found to be the node's stays false", async () => {
  const k = cluster("a");
  k.checks.a = guestLine({ kernel: "6.6.87", seccomp: "" });
  k.afterCreate = (pod) => {
    if (pod.metadata.labels.app === GUEST_TRIAL_APP) k.checks.a = guestLine({});
  };
  assert.deepEqual(said(await run(k)), ON_NODE);
  assert.equal(pods(k, GUEST_TRIAL_APP), 2);
});

test("a pod that another party put at the name of a Trial's pod gives no Proof (ADR-0089)", async () => {
  // The pod at the name passes each Trial, and it is not the pod that jr2 created.
  const other: Array<[string, (pod: Json) => void]> = [
    ["another uid", (p) => (p.metadata.uid = "of-another")],
    ["no uid", (p) => delete p.metadata.uid],
    ["another node", (p) => (p.spec.nodeName = "elsewhere")],
    ["another image", (p) => (p.spec.containers[0].image = "busybox")],
    ["another command", (p) => (p.spec.containers[0].command = ["sh"])],
    ["another RuntimeClass", (p) => (p.spec.runtimeClassName = "runc")],
  ];
  for (const [what, change] of other) {
    for (const [app, failed] of [
      [GUEST_TRIAL_APP, Object.keys(ALL)],
      [KERNEL_CONTROL_APP, Object.keys(ALL)],
      [WORK_TRIAL_APP, ["work"]],
      [DOCKER_TRIAL_APP, ["docker"]],
      [FENCE_TRIAL_APP, ["fence"]],
      [VSOCK_LISTEN_APP, ["node-reach"]],
      [VSOCK_DIAL_APP, ["node-reach"]],
      [VSOCK_CONTROL_APP, ["node-reach"]],
    ] as const) {
      const k = cluster("a");
      k.afterCreate = (pod) => {
        if (pod.metadata.labels.app === app) change(pod);
      };
      const reads = new Map<string, NodeRead>([["a", { ...READ, vsockOk: false }]]);
      const results = await run(k, KATA, reads);
      const want: Record<string, string> = { ...ALL, ...Object.fromEntries(failed.map((r) => [r, "unread"])) };
      if (app === VSOCK_DIAL_APP) want.privilege = "broken";
      assert.deepEqual(said(results), want, `${what}: ${app}`);
      assert.match(results.map((r) => ("why" in r ? r.why : "")).join("\n"), /not the pod that jr2 created/);
      assert.equal(k.pods.size, 0);
    }
  }
});

test("a second try that gives a result is the result, and only the node with none is tried again", async () => {
  const k = cluster("a", "b");
  const none = { terminated: "the program died" };
  k.vsockListens.a = [none, LISTENING];
  const results = await run(k);
  assert.deepEqual(said(results), ALL);
  assert.equal(pods(k, VSOCK_DIAL_APP), 2, "one for a, at its second try, and one for b");
});

test("a pod that the API refuses, and a Service that it does not give, are failures of the Trial with the cause", async () => {
  const k = cluster("a");
  k.refuse = (manifest) => manifest.includes(GUEST_TRIAL_APP);
  const results = await run(k);
  assert.deepEqual(new Set(Object.values(said(results))), new Set(["unread"]));
  assert.match(results.map((r) => ("why" in r ? r.why : "")).join("\n"), /exceeded quota/);
  const service = cluster("a");
  service.serviceFails = true;
  assert.deepEqual(said(await run(service)), { ...ALL, fence: "unread" });
});

test("a node with no kernel version or no uid fails each Trial, and none runs there", async () => {
  const k = cluster("a", "b");
  k.nodes[0]!.status = { nodeInfo: { kernelVersion: "" } };
  delete (k.nodes[1] as Json).metadata.uid;
  const results = await run(k);
  for (const n of ["a", "b"]) assert.deepEqual(new Set(Object.values(said(results, n))), new Set(["unread"]));
  assert.equal(pods(k, GUEST_TRIAL_APP), 0);
});

test("a RuntimeClass that the cluster lacks, or that does not select the node, runs no pod there", async () => {
  const k = cluster("a");
  k.nodes.push({
    ...node("b"),
    metadata: { name: "b", uid: "u-b", labels: {} },
    status: { nodeInfo: { kernelVersion: "1" } },
  } as NodeObject);
  const results = await run(k, record("gone", KATA_RUNTIME_CLASS));
  assert.deepEqual(new Set(Object.values(said(results, "a", "gone"))), new Set(["absent"]));
  assert.deepEqual(new Set(Object.values(said(results, "b"))), new Set(["absent"]));
  assert.deepEqual(said(results), ALL);
  assert.equal(pods(k, GUEST_TRIAL_APP), 1);
});

test("a record that names no RuntimeClass tries a pod that names none", async () => {
  const k = cluster("a");
  const results = await run(k, record());
  assert.deepEqual(said(results, "a", NO_RUNTIME_CLASS), { ...ALL, privilege: "broken", docker: "broken" });
  assert.ok(!k.applied.some((a) => a.includes("runtimeClassName")));
});

const proofs = (k: FakeKata, c = KATA_RUNTIME_CLASS) =>
  Object.fromEntries(
    [...(proofsOf(k.nodes[0] as ProofNode).get(c) ?? [])].map(([requirement, p]) => [requirement, p.level]),
  );
const withKernel = (k: FakeKata) => {
  for (const n of k.nodes) (n as Json).status = { ...NODE_ADDRESS, nodeInfo: { kernelVersion: "6.6.87" } };
  return k;
};
const write = async (k: FakeKata, results: readonly TrialResult[], r = KATA) => {
  k.clusterRecord = clusterRecordData(r);
  return await recordProofs(asKube(k), { nodes: k.nodes, results, record: r, at: AT });
};

test("the Proofs: the kernel's before the first privileged pod and each one after the Trials, and a later failure or no result takes that Proof away", async () => {
  const k = withKernel(cluster("a"));
  const results = await run(k);
  // The policy `jr2-sandbox-privileged` admits no privileged pod but one held to the nodes with that Proof.
  assert.deepEqual(proofs(k), { kernel: "own" });
  await write(k, results);
  assert.deepEqual(proofs(k), ALL);
  assert.equal(k.patched.length, 2);
  k.fences.a = "the program died";
  await write(k, await run(k));
  const { fence: _, ...rest } = ALL;
  assert.deepEqual(proofs(k), rest);
  assert.ok(!Object.hasOwn(k.nodes[0]!.metadata.labels!, proofLabel("fence", KATA_RUNTIME_CLASS)));
  k.checks.a = "stuck";
  await write(k, await run(k));
  assert.deepEqual(proofs(k), {});
});

test("the Proofs: a RuntimeClass that the record does not name loses its own; a Proof that this command did not try stays", async () => {
  const k = withKernel(cluster("a"));
  const proven = (runtimeClass: string, requirement: "privilege" | "fence") =>
    ({ runtimeClass, requirement, level: "full", at: AT }) as const;
  await writeProofs(
    asKube(k),
    {
      node: "a",
      uid: "u-a",
      kernel: "6.6.87",
      proven: [
        proven("old", "fence"),
        proven("old", "privilege"),
        { runtimeClass: KATA_RUNTIME_CLASS, requirement: "kernel", level: "own", at: AT },
        proven(KATA_RUNTIME_CLASS, "privilege"),
      ],
      taken: [],
    },
    {},
  );
  const plain = triedFor(KATA, false);
  await write(k, await run(k, KATA, undefined, plain));
  assert.deepEqual(proofs(k, "old"), {});
  const { docker: _, ...rest } = ALL;
  assert.deepEqual(proofs(k), rest);
});

test("a kernel that is not its own takes the Proofs that stand on it, also where the record accepts `node` and no Trial of them was asked for", async () => {
  const lower = { level: "node", date: "2026-12-26" } as const;
  const open: ClusterRecord = {
    runtimeClasses: [KATA_RUNTIME_CLASS],
    accepted: { kernel: lower, "node-reach": { level: "open", date: "2026-12-26" } },
  };
  const plain = triedFor(open, false);
  assert.ok(!plain.has("kernel") && !plain.has("privilege") && !plain.has("docker"));
  for (const [line, left] of [
    // The handler behind the RuntimeClass gives the node's kernel now. The old Proof of the reach is of the other kernel.
    [guestLine({ kernel: "6.6.87", bootId: "node-boot" }), { fence: "full", limits: "full", work: "full" }],
    ["stuck", {}],
  ] as const) {
    const k = withKernel(cluster("a"));
    await write(k, await run(k));
    assert.deepEqual(proofs(k), ALL);
    k.checks.a = line;
    const results = await run(k, open, undefined, plain);
    await write(k, results, open);
    assert.deepEqual(proofs(k), left, line);
    const labels = Object.keys(k.nodes[0]!.metadata.labels!);
    // The policy `jr2-sandbox-privileged` and the kubelet read this label alone.
    assert.ok(!labels.includes(proofLabel("kernel", KATA_RUNTIME_CLASS)), line);
    // The converge itself goes on where the record accepts the node's kernel: a Sandbox with no Docker access needs none.
    const unmet = unmetNeeds(needsOf(open), proofsOf(k.nodes[0] as ProofNode).get(KATA_RUNTIME_CLASS));
    assert.equal(unmet.length === 0, line !== "stuck");
  }
});

test("a RuntimeClass that left the record while the Trials ran gets no Proof back (ADR-0089)", async () => {
  const k = withKernel(cluster("a"));
  const results = await run(k);
  await write(k, results);
  // `jr2 cluster remove --runtime-class` of another person ends before this command writes.
  await takeProofs(asKube(k), { nodes: k.nodes, kept: [] });
  k.clusterRecord = clusterRecordData(record("other"));
  const now = await recordProofs(asKube(k), { nodes: k.nodes, results, record: KATA, at: AT });
  assert.deepEqual(proofs(k), {});
  assert.match(whys(now), /the cluster's record does not name the RuntimeClass kata-jr2 now/);
  assert.deepEqual(new Set(Object.values(said(now))), new Set(["unread"]));
});

test("a reach that was tried with no privilege never joins a Proof of privilege that came later", async () => {
  const k = withKernel(cluster("a"));
  k.refuse = (manifest) => manifest.includes("jr2-vsock-dial") && manifest.includes('"privileged":true');
  await write(k, await run(k));
  assert.equal(proofs(k)["node-reach"], "isolated");
  assert.equal(proofs(k).privilege, undefined);
  // The cluster runs privileged containers now. The record accepts `open`, so `jr2 up` tries no reach.
  delete k.refuse;
  const open: ClusterRecord = {
    runtimeClasses: [KATA_RUNTIME_CLASS],
    accepted: { "node-reach": { level: "open", date: "2026-12-26" } },
  };
  const tried = triedFor(open, true);
  assert.ok(tried.has("privilege") && !tried.has("node-reach"));
  await write(k, await run(k, open, undefined, tried), open);
  assert.equal(proofs(k).privilege, "full");
  assert.equal(proofs(k)["node-reach"], undefined);
  // With `isolated` required again, the node serves no Docker access until the reach is tried with each right.
  const unmet = () =>
    unmetNeeds(needsOf(KATA, { docker: true }), proofsOf(k.nodes[0] as ProofNode).get(KATA_RUNTIME_CLASS)).map(
      (n) => n.requirement,
    );
  assert.deepEqual(unmet(), ["node-reach"]);
  await write(k, await run(k));
  assert.deepEqual(unmet(), []);
  // A later run that does not try the reach keeps that Proof: privilege was there with it.
  await write(k, await run(k, open, undefined, tried), open);
  assert.equal(proofs(k)["node-reach"], "isolated");
});

test("a node that went or that has another kernel since the Trials has no Proof of them, and each result says so", async () => {
  for (const change of [
    (k: FakeKata) => (k.nodes = []),
    (k: FakeKata) => ((k.nodes[0] as Json).status = { nodeInfo: { kernelVersion: "7" } }),
  ]) {
    const k = withKernel(cluster("a"));
    const results = await run(k);
    const nodes = structuredClone(k.nodes);
    k.patched.length = 0;
    change(k);
    const now = await recordProofs(asKube(k), { nodes, results, record: KATA, at: AT });
    assert.equal(now.length, EACH_TRIAL.size);
    assert.deepEqual(new Set(Object.values(said(now))), new Set(["unread"]));
    assert.deepEqual(k.patched, []);
  }
});

test("takeProofs takes each Proof of one RuntimeClass, and keeps those of another", async () => {
  const k = withKernel(cluster("a"));
  k.classes.push({ metadata: { name: "other" } });
  const both = record(KATA_RUNTIME_CLASS, "other");
  await write(k, await run(k, both), both);
  assert.deepEqual(proofs(k, "other"), ALL);
  await takeProofs(asKube(k), { nodes: k.nodes, kept: ["other"] });
  assert.deepEqual(proofs(k), {});
  assert.deepEqual(proofs(k, "other"), ALL);
});

test("the Trials of an Instance with no Docker access where the record accepts `open`: no pod with a privilege", async () => {
  const k = cluster("a");
  const open: ClusterRecord = {
    runtimeClasses: [KATA_RUNTIME_CLASS],
    accepted: { "node-reach": { level: "open", date: "2026-12-26" } },
  };
  const results = await run(k, open, undefined, triedFor(open, false));
  assert.deepEqual(said(results), { kernel: "own", limits: "full", fence: "full", work: "full" });
  assert.ok(!k.applied.some((a) => a.includes('"privileged":true')));
});

test("provenStates gives the Proofs that count, runs no pod, and gives none for a RuntimeClass that the cluster lost", async () => {
  const k = cluster("a", "b");
  const results = (await run(k)).filter((r) => r.node === "a");
  await recordProofs(asKube(k), { nodes: k.nodes, results, record: KATA, at: AT });
  k.podRequests.length = 0;
  const nodes = await asKube(k).listJson<NodeObject>({ kind: "node" });
  const states = await provenStates(asKube(k), { nodes, record: KATA });
  assert.deepEqual(
    states.map((s) => [s.node, s.proofs.size, s.faults.size]),
    [
      ["a", EACH_TRIAL.size, 0],
      ["b", 1, 0], // The Proof of the kernel, which the Trials need themselves.
    ],
  );
  assert.deepEqual(k.podRequests, []);
  k.classes = [];
  const gone = await provenStates(asKube(k), { nodes, record: KATA });
  assert.equal(gone[0]!.proofs.size, 0);
  assert.match([...gone[0]!.faults.values()][0]!.why, /the cluster has no RuntimeClass kata-jr2/);
});

test("a privileged pod goes only where the Proof of a kernel of its own is, on each named RuntimeClass", async () => {
  const k = cluster("a");
  k.classes.push({ metadata: { name: "acme-vm" }, handler: "acme" });
  await run(k, record("acme-vm", KATA_RUNTIME_CLASS));
  const exempt = k.applied
    .map((a) => JSON.parse(a) as Json)
    .flatMap((o) => (o.kind === "List" ? (o.items as Json[]) : [o]))
    .filter((o) => o.kind === "Pod" && JSON.stringify(o).includes('"privileged":true'));
  assert.deepEqual(new Set(exempt.map((o) => o.spec.runtimeClassName)), new Set(["acme-vm", KATA_RUNTIME_CLASS]));
  for (const o of exempt) {
    const terms = o.spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms;
    assert.deepEqual(terms, [
      { matchExpressions: [{ key: proofLabel("kernel", o.spec.runtimeClassName), operator: "In", values: ["own"] }] },
    ]);
  }
});

test("a node whose write of the Proof of the kernel is lost runs no privileged container, and has no result of those Trials", async () => {
  const k = cluster("a");
  // The node was deleted and made again with its name after the first pods.
  k.patchMeta = async () => {
    (k.nodes[0] as Json).metadata.uid = "u-new";
    return "changed";
  };
  const results = await run(k);
  assert.ok(!k.applied.some((a) => a.includes('"privileged":true')));
  assert.equal(said(results).docker, "unread");
  assert.notEqual(said(results)["node-reach"], "isolated");
});

test("a node whose status lists handlers and not the one of the RuntimeClass has none of it, whatever the RuntimeClass", async () => {
  const k = cluster("a", "b");
  k.classes.push({ metadata: { name: "acme-vm" }, handler: "acme" });
  const names = (i: number, ...h: string[]) =>
    ((k.nodes[i] as Json).status.runtimeHandlers = h.map((name) => ({ name })));
  names(0, "", "runc");
  names(1, "", "runc", "acme");
  const results = await run(k, record("acme-vm"));
  const of = (node: string) => results.filter((r) => r.node === node);
  assert.ok(of("a").every((r) => "cause" in r && r.cause === "absent"));
  assert.match(whys(of("a")), /the node's status lists no runtime handler acme, which the RuntimeClass acme-vm names/);
  assert.doesNotMatch(whys(of("a")), /jr2 cluster init/, "jr2 did not install that runtime");
  assert.deepEqual(said(results, "b", "acme-vm"), ALL);
});
