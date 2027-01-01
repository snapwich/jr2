// `jr2 cluster prove` (ADR-0089): it installs nothing, runs each Trial and writes the Proofs.

import assert from "node:assert/strict";
import { test } from "node:test";
import { clusterProve, type ClusterProveOpts } from "../src/cluster-prove.ts";
import { KATA_NODE_LABEL, KATA_RUNTIME_CLASS } from "../src/converge/kata-install.ts";
import type { NodeObject } from "../src/converge/nodes.ts";
import { proofLabel, proofsOf, type ProofNode } from "../src/converge/proofs.ts";
import { dialLine } from "./_trials.ts";
import { asKube, FakeKata, jr2Class, quiet, type Json } from "./_kata.ts";

const node = (name: string, more: Json = {}) =>
  ({
    metadata: { name, uid: `u-${name}`, resourceVersion: "1", labels: { [KATA_NODE_LABEL]: "true", ...more } },
    status: { nodeInfo: { kernelVersion: "6.6.87" } },
  }) as unknown as NodeObject;
const cluster = (...nodes: NodeObject[]) => {
  const k = new FakeKata(nodes);
  k.classes = [{ ...jr2Class(), scheduling: { nodeSelector: { [KATA_NODE_LABEL]: "true" } } }];
  k.clusterRecord = { version: "1", runtimeClasses: KATA_RUNTIME_CLASS };
  return k;
};
async function prove(k: FakeKata, over: Partial<ClusterProveOpts> = {}) {
  const lines: string[] = [];
  const code = await clusterProve(asKube(k), {
    images: async () => ({ operator: "op", harness: "harness" }),
    log: (l) => lines.push(l),
    pollMs: 0,
    now: quiet.now,
    ...over,
  });
  return { code, lines, text: lines.join("\n") };
}
const levels = (k: FakeKata, i = 0) =>
  Object.fromEntries(
    [...(proofsOf(k.nodes[i] as ProofNode).get(KATA_RUNTIME_CLASS) ?? [])].map(([r, p]) => [r, p.level]),
  );
const BROKEN = `jr2.fence-trial ${JSON.stringify([
  { name: "the public address", clause: "outside", verdict: "broken", answered: true, how: "connected" },
])}`;

test("it reads and records each node, runs the Trials, writes the Proofs and prints the report, and installs nothing", async () => {
  const k = cluster(node("a"));
  const { code, text } = await prove(k);
  assert.equal(code, 0, text);
  assert.deepEqual(levels(k), {
    fence: "full",
    kernel: "own",
    "node-reach": "isolated",
    limits: "full",
    privilege: "full",
    work: "full",
    docker: "full",
  });
  assert.ok(k.record?.a, "the facts of the node are recorded");
  assert.deepEqual(k.created, [], "no install");
  assert.deepEqual(k.clusterRecord, { version: "1", runtimeClasses: KATA_RUNTIME_CLASS });
  assert.match(text, /requirements: 1 node, RuntimeClass kata-jr2\n {2}fence {7}proven {7}1 of 1 node/);
});

test("a node that fails beside one that serves is left out and named, and the exit code is 0; it is 1 when no node serves (ADR-0089)", async () => {
  const k = cluster(node("a"), node("b"));
  k.fences.a = BROKEN;
  const { code, text } = await prove(k);
  assert.equal(code, 0, text);
  assert.equal(levels(k).fence, undefined);
  assert.equal(levels(k, 1).fence, "full");
  assert.match(text, /left out: a: fence: .*the public address \(connected\)/);
  assert.match(
    text,
    /cluster prove: b can serve a Sandbox\ncluster prove: a can serve none, and no Sandbox lands there/,
  );
  k.fences.b = BROKEN;
  const none = await prove(k);
  assert.equal(none.code, 1);
  assert.match(none.text, /cluster prove: a, b can serve no Sandbox/);
  assert.doesNotMatch(none.text, /jr2 cluster accept/, "the Fence has no lower Level");
});

test("a lower Level is of the whole cluster, so it is offered only when no node can serve a Sandbox (ADR-0089)", async () => {
  const k = cluster(node("a"), node("b"));
  k.vsockDials.a = dialLine({ outcome: "connected", why: "reached host" });
  const one = await prove(k);
  assert.equal(one.code, 0, one.text);
  assert.match(one.text, /cluster prove: a can serve none/);
  assert.doesNotMatch(one.text, /jr2 cluster accept/);
  k.vsockDials.b = k.vsockDials.a;
  const none = await prove(k);
  assert.equal(none.code, 1);
  assert.match(none.text, /to accept a lower Level for the whole cluster: jr2 cluster accept node-reach open/);
});

test("a node that no RuntimeClass of the record selects is left out, and a cluster with no other node can serve no Sandbox, also when a query pod can run there", async () => {
  const bare = node("b");
  bare.metadata.labels = {};
  const k = cluster(node("a"), bare);
  const both = await prove(k);
  assert.equal(both.code, 0, both.text);
  assert.match(both.text, /left out: b: the node lacks the label/);
  const only = await prove(cluster(bare));
  assert.equal(only.code, 1, only.text);
  assert.match(only.text, /no Trial of a Sandbox ran: no node can run a pod with the RuntimeClass kata-jr2/);
  assert.match(only.text, /query pod {3}proven {7}1 of 1 node/);
  // The node gives no read, so no Trial at all ran.
  const k2 = cluster(bare);
  k2.reads.b = "stuck";
  const none = await prove(k2);
  assert.equal(none.code, 1, none.text);
  assert.match(none.text, /cluster prove: no Trial ran: /);
});

test("an accepted Level open still runs the Trial, and its failure is no failure of the command", async () => {
  const k = cluster(node("a"));
  k.clusterRecord!["accepted.node-reach"] = "open 2026-12-20";
  k.vsockDials.a = dialLine({ outcome: "connected", why: "reached host" });
  const { code, text } = await prove(k);
  assert.equal(code, 0, text);
  assert.ok(k.trialOrder.includes("dial a"));
  assert.equal(levels(k)["node-reach"], undefined);
  assert.match(text, /node reach {2}lowered {6}open, accepted by the cluster's record of 2026-12-20/);
});

test("a user with no right to change a node gets a refusal that names the right", async () => {
  const k = cluster(node("a"));
  k.patchFails = true;
  await assert.rejects(prove(k), /cannot write the Proofs of the node a[\s\S]*needs `patch` on nodes/);
});

test("-l selects the nodes; a selector that selects none, and only cordoned nodes, are no success", async () => {
  const k = cluster(node("a", { pool: "x" }), node("b"));
  assert.equal((await prove(k, { selector: "pool=x" })).code, 0);
  assert.deepEqual(levels(k, 1), {});
  await assert.rejects(prove(k, { selector: "pool=y" }), /selects no node/);
  const cordoned = cluster({ ...node("a"), spec: { unschedulable: true } });
  const { code, text } = await prove(cordoned);
  assert.equal(code, 1);
  assert.match(text, /each node is cordoned/);
});

test("a node whose pod did not start gets no offer of a lower Level: with it the node still serves no Sandbox", async () => {
  const k = cluster(node("a"));
  k.checks.a = "stuck";
  const { code, text } = await prove(k);
  assert.equal(code, 1);
  assert.match(text, /a can serve no Sandbox/);
  assert.doesNotMatch(text, /jr2 cluster accept/);
});

test("each fault of one node leaves that node out: a node that gives no read, and the other gets its Proofs", async () => {
  const k = cluster(node("a"), node("b"));
  k.reads.a = "stuck";
  const { code, text } = await prove(k);
  assert.deepEqual(levels(k), {});
  assert.equal(levels(k, 1).fence, "full");
  assert.match(text, /left out: a: .*jr2 cannot read the node/);
  assert.equal(code, 0, "no Trial ran on the node a");
  assert.match(text, /requirements: 1 node, RuntimeClass kata-jr2/);
  assert.deepEqual(Object.keys(k.record ?? {}), ["b"], "the facts of a node that did not answer are not recorded");
});

test("no node gives a read: no Trial ran, so the exit code is 1, and the line says why", async () => {
  const k = cluster(node("a"));
  k.reads.a = "stuck";
  const { code, text } = await prove(k);
  assert.equal(code, 1);
  assert.match(text, /no Trial ran: jr2 could read no node that can run a pod with the RuntimeClass kata-jr2/);
  assert.doesNotMatch(text, /can serve no Sandbox/);
});

test("a node that fails only what Docker access needs serves a Sandbox, so the exit code is 0", async () => {
  const k = cluster(node("a"));
  k.admission.guard = false;
  const { code, text } = await prove(k);
  assert.equal(code, 0, text);
  assert.match(text, /privilege {3}not proven {3}0 of 1 node \(needed by Docker access\)/);
  assert.match(text, /left out for Docker access: a: privilege, docker: .*is not in force/);
});

test("the operator's bound: proven gives 0, and one that does not hold, or that gives no result, gives 1 with its line (ADR-0089)", async () => {
  const k = cluster(node("a"));
  const proven = await prove(k);
  assert.equal(proven.code, 0, proven.text);
  assert.match(proven.text, /\n {2}operator {4}proven(\n|$)/);
  k.admission.boundary = false;
  const { code, text } = await prove(k);
  assert.equal(code, 1);
  assert.match(text, /\n {2}operator {4}not proven {3}.*jr2-operator-boundary is not in force/);
  assert.match(text, /cluster prove: each node where a Trial ran can serve a Sandbox\n/, "the nodes have no fault");
  assert.match(text, /cluster prove: the operator's bound is not proven/);
  assert.equal(levels(k).fence, "full", "the bound is no node's: each Proof stays");

  const unread = cluster(node("a"));
  unread.admission.refuseOperator = 'User "x" cannot impersonate resource "serviceaccounts"';
  const no = await prove(unread);
  assert.equal(no.code, 1, "no result is never a pass");
  assert.match(no.text, /\n {2}operator {4}not proven {3}.*verb impersonate/);
});

test("a bound whose policy is not on the cluster is not tried, names the command that applies it, and changes no exit code", async () => {
  const k = cluster(node("a"));
  k.admission.boundaryThere = false;
  const { code, text } = await prove(k);
  assert.equal(code, 0, text);
  assert.match(
    text,
    /\n {2}operator {4}not tried {4}.*jr2-operator-boundary is not on the cluster\. jr2 cluster init applies/,
  );
  assert.doesNotMatch(text, /the operator's bound is not proven/);
  assert.ok(!k.admission.asked.some((a) => a.object.kind === "ConfigMap"), "nothing was asked as the operator");
  // It hides no other cause of the exit code 1.
  k.fences.a = BROKEN;
  assert.equal((await prove(k)).code, 1);
});

test("each live Sandbox on a tried node that lost a Proof that it needs is named with its namespace", async () => {
  const k = cluster(node("a"), node("b"));
  const live = (name: string, nodeName: string, container = "harness") => ({
    metadata: { name, namespace: "inst" },
    spec: { nodeName, runtimeClassName: KATA_RUNTIME_CLASS, containers: [{ name: container }] },
  });
  k.sandboxPods = [live("s-a", "a"), live("s-b", "b"), live("s-docker", "b", "dockerd"), live("s-else", "elsewhere")];
  k.fences.a = BROKEN;
  k.says["jr2-docker-trial"] = { b: 'jr2.docker-read {"result":"broken","why":"no overlay"}' };
  const { lines } = await prove(k);
  const warned = lines.filter((l) => l.startsWith("warning:"));
  assert.equal(warned.length, 2, warned.join("\n"));
  assert.match(warned[0]!, /live Sandbox s-a of the namespace inst is on a .*no Proof of fence now/);
  assert.match(warned[1]!, /live Sandbox s-docker of the namespace inst is on b .*no Proof of docker now/);
});

test("a node with `work` at `group` serves a Workspace with no Repo Slot: the exit code is 0, and the last line says so (ADR-0005)", async () => {
  const k = cluster(node("a"), node("b"));
  k.says["jr2-work-trial"] = { a: 'jr2.work-trial {"result":"group","why":"no default ACL"}' };
  const { code, text, lines } = await prove(k);
  assert.equal(code, 0, text);
  assert.deepEqual([levels(k).work, levels(k, 1).work], ["group", "full"]);
  assert.match(text, /^ {2}work {8}proven {7}2 of 2 nodes \(group on 1\)$/m);
  assert.match(text, /^ {2}only for a Workspace with no Repo Slot: a: work: an emptyDir that .*: no default ACL$/m);
  assert.doesNotMatch(text, /left out: a|jr2 cluster accept/);
  assert.equal(
    lines.at(-1),
    "cluster prove: each node where a Trial ran can serve a Sandbox, a only one of a Workspace with no Repo Slot (ADR-0005, ADR-0089)",
  );
});

test("a live Sandbox on a node whose `work` is now `group` is named when its pod asks for `full` alone", async () => {
  const k = cluster(node("a"));
  k.says["jr2-work-trial"] = { a: 'jr2.work-trial {"result":"group","why":"no default ACL"}' };
  const key = proofLabel("work", KATA_RUNTIME_CLASS);
  const live = (name: string, values: string[]) => ({
    metadata: { name, namespace: "inst" },
    spec: {
      nodeName: "a",
      runtimeClassName: KATA_RUNTIME_CLASS,
      containers: [{ name: "sandbox" }],
      affinity: {
        nodeAffinity: {
          requiredDuringSchedulingIgnoredDuringExecution: {
            nodeSelectorTerms: [{ matchExpressions: [{ key, operator: "In", values }] }],
          },
        },
      },
    },
  });
  k.sandboxPods = [live("s-acl", ["full"]), live("s-group", ["full", "group"])];
  const warned = (await prove(k)).lines.filter((l) => l.startsWith("warning:"));
  assert.equal(warned.length, 1, warned.join("\n"));
  assert.match(
    warned[0]!,
    /live Sandbox s-acl .*which has the Proof of work at `group` now, where the Sandbox needs `full`/,
  );
  assert.match(warned[0]!, /no default ACL/, "the cause");
  assert.doesNotMatch(warned[0]!, /no Proof of work/);
});

test("an offer of a lower Level for a node with `work` at `group` says what the node serves after the accept", async () => {
  const k = cluster(node("a"));
  k.says["jr2-work-trial"] = { a: 'jr2.work-trial {"result":"group","why":"no default ACL"}' };
  k.vsockDials.a = dialLine({ outcome: "connected", why: "reached host" });
  const { code, text } = await prove(k);
  assert.equal(code, 1);
  assert.match(text, /^ {2}left out: a: node reach: /m);
  assert.match(text, /^ {2}only for a Workspace with no Repo Slot: a: work: .*: no default ACL$/m);
  assert.match(
    text,
    /jr2 cluster accept node-reach open, then jr2 cluster prove\. After it, a serves only a Workspace with no Repo Slot/,
  );
});

const queryOf = (k: FakeKata, i = 0) =>
  proofsOf(k.nodes[i] as ProofNode)
    .get("query_pod")
    ?.get("query")?.level;

test("the Trial of a query pod runs one time on each node, whatever the record names, and gives its own Proof and row", async () => {
  const k = cluster(node("a"), node("b"));
  k.classes.push({ metadata: { name: "other" } });
  k.clusterRecord = { version: "1", runtimeClasses: `${KATA_RUNTIME_CLASS}\nother` };
  const { code, text } = await prove(k);
  assert.equal(code, 0, text);
  assert.deepEqual([queryOf(k), queryOf(k, 1)], ["full", "full"]);
  const pods = [...k.made.values()].filter((p) => p.metadata.labels.app === "jr2-function-trial");
  assert.deepEqual(pods.map((p) => p.spec.nodeName).sort(), ["a", "b"]);
  assert.ok(pods.every((p) => p.spec.runtimeClassName === undefined && p.metadata.namespace === "jr2-system"));
  assert.match(text, /^ {2}query pod +proven +2 of 2 nodes \(needed by a Query\)$/m);
});

test("the exit code is 1 when no node can serve a query pod, also when each serves a Sandbox, and 0 when one can", async () => {
  const k = cluster(node("a"), node("b"));
  await prove(k);
  k.dialed = (pod) => (pod.endsWith("-place") ? { verdict: "broken", answered: false, how: "timeout" } : undefined);
  const { code, text } = await prove(k);
  assert.equal(code, 1);
  assert.deepEqual([queryOf(k), queryOf(k, 1)], [undefined, undefined], "a Trial that fails takes the Proof");
  assert.equal(levels(k).fence, "full");
  assert.match(text, /query pod +not proven +0 of 2 nodes/);
  assert.match(text, /left out for a Query: a: query pod: a pod in the place of the Orchestrator got no answer/);
  assert.match(text, /cluster prove: a, b can serve no query pod/);
  assert.doesNotMatch(text, /can serve no Sandbox/);
  k.dialed = undefined;
  k.says["jr2-function-trial"] = { a: "the program died" };
  const one = await prove(k);
  assert.equal(one.code, 0, one.text);
  assert.match(one.text, /cluster prove: b can serve a query pod, and a can serve no query pod/);
});

test("a node with no node read gets no Trial of a query pod, and one with no result keeps no Proof", async () => {
  const k = cluster(node("a"), node("b"));
  k.reads.a = "stuck";
  const { code, text } = await prove(k);
  assert.equal(code, 0, text);
  assert.deepEqual([queryOf(k), queryOf(k, 1)], [undefined, "full"]);
  assert.match(text, /left out for a Query: a: .*jr2 cannot read the node/);
  const dead = cluster(node("a"));
  dead.says = { "jr2-function-trial": { a: "the program died" } };
  const none = await prove(dead);
  assert.equal(none.code, 1);
  assert.match(none.text, /query pod: the pod of the Trial gave no result/);
});
