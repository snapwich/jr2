// The Trial of the Fence (ADR-0084, ADR-0089): its pods, its policies, and the judgment of what the dialer reached.

import assert from "node:assert/strict";
import { test } from "node:test";
import { DENY_CUSTODIAN, DENY_WORKSPACE_CODE, namespacePolicies } from "../src/converge/deploy.ts";
import {
  FENCE_STAND_IN_APP,
  FENCE_TRIAL_APP,
  fenceSeenOf,
  fenceStandInPod,
  fenceFault,
  fenceTargets,
  fenceTrialPod,
  judgeFence,
  pairPolicySpecs,
  standInTargets,
  trialFence,
  type FenceTarget,
  type StandInsAfter,
} from "../src/converge/fence-trial.ts";
import { KATA_RUNTIME_CLASS } from "../src/converge/kata-install.ts";
import { type PodLike, restrictedViolations } from "../src/converge/pod-security.ts";
import type { EndedPod } from "../src/converge/short-pods.ts";
import { asKube, FakeKata, quiet, type Json } from "./_kata.ts";
import { DIALER_IP, ended, fenceLine } from "./_trials.ts";

const targets: FenceTarget[] = [
  ...fenceTargets({ api: "10.96.0.1", dns: "10.96.0.10", kubelets: [{ host: "172.18.0.2", port: 10250 }] }),
  ...standInTargets("other", "10.244.0.3"),
  ...standInTargets("own", "10.244.0.2"),
];
const pod = (message: string): EndedPod => ({ pod: { status: ended(message) } as EndedPod["pod"] & object });
const said = (over?: (t: FenceTarget) => object | undefined) => pod(fenceLine(targets, over));
const CLEAN: StandInsAfter = { peers: [] };
const judge = (p: EndedPod | undefined, after = CLEAN, cni = "kindnet") => judgeFence(p, targets, after, { cni });
const on = {
  runtimeClass: KATA_RUNTIME_CLASS,
  namespace: "jr2-system",
  instance: "jr2-trial",
  image: "harness",
  ownPolicy: true,
  ...quiet,
};

test("a pod that reached its own Custodian and nothing else proves the Fence", () => {
  assert.deepEqual(judge(said()), { level: "full" });
});

test("each target outside the pair, and each port of another pair, that answered fails the Trial by its name", () => {
  for (const t of targets.filter((t) => t.clause !== "own")) {
    const v = judge(said((x) => (x === t ? { verdict: "broken", answered: true, how: "connected" } : undefined)));
    assert.ok("cause" in v && v.cause === "broken", t.name);
    assert.ok(v.why.includes(t.name.replace(/^other /, "")), v.why);
    assert.match(v.why, /kindnet/);
  }
  // An answer counts also when the program did not call it broken.
  const v = judge(said((x) => (x === targets[0] ? { answered: true } : undefined)));
  assert.ok("cause" in v && v.cause === "broken");
});

test("a port of the pod's own Custodian that did not answer fails the Trial: the network carries nothing", () => {
  const v = judge(said((x) => (x.name === "own tcp/443" ? { verdict: "broken", answered: false } : undefined)));
  assert.ok("cause" in v && v.cause === "broken");
  assert.match(v.why, /did not reach its own Custodian on tcp\/443/);
});

test("a connection that the other pair's Custodian saw fails the Trial, also when the dialer saw no answer", () => {
  const v = judge(said(), { peers: ["tcp/443"] });
  assert.ok("cause" in v && v.cause === "broken");
  assert.match(v.why, /does not keep two pairs apart/);
});

test("each fact that the Trial cannot read is a failure with its cause, never a pass", () => {
  const line = fenceLine(targets);
  const without = `jr2.fence-trial ${JSON.stringify(fenceSeenOf(line)!.slice(1))}`;
  const other = fenceLine(targets, (t) => (t === targets[0] ? { name: "x" } : undefined));
  const cases: Array<[EndedPod | undefined, RegExp, StandInsAfter?]> = [
    [undefined, /no result/],
    [{ stuck: "ErrImagePull" }, /ErrImagePull/],
    [{ pod: { status: { phase: "Failed" } } }, /Failed/],
    [pod("jr2.fence-trial []"), /told nothing of the node's kubelet/],
    [pod('jr2.fence-trial {"error":"no targets"}'), /no result/],
    [pod(without), /told nothing of the node's kubelet/],
    [pod(other), /told nothing of the node's kubelet/],
    // A clause that is not the one that was asked, and a verdict that jr2 does not know.
    [said((t) => (t === targets[0] ? { clause: "own" } : undefined)), /told nothing of the node's kubelet/],
    [said((t) => (t === targets[0] ? { verdict: "fine" } : undefined)), /told nothing of the node's kubelet/],
    [said((t) => (t === targets[0] ? { verdict: "unread", how: "EMFILE" } : undefined)), /could not dial .*EMFILE/],
    // A stand-in that was away: no dial to it says a thing, also not that the network carries nothing.
    [said(), /it started again/, { fault: "it started again", peers: [] }],
    [
      said((t) => (t.clause === "own" ? { verdict: "broken", answered: false } : undefined)),
      /it went/,
      { fault: "it went", peers: [] },
    ],
  ];
  for (const [p, why, after] of cases) {
    const v = judge(p, after);
    assert.ok("cause" in v && v.cause === "unread", String(why));
    assert.match(v.why, why);
  }
});

const names = { namespace: "jr2-system", instance: "jr2-trial", image: "harness", node: "a", pair: "abcdefghijkl" };

test("the dialer is a Sandbox to the policies, on the node and the RuntimeClass that the Trial names", () => {
  const p = fenceTrialPod({ ...names, name: "f", targets, runtimeClass: KATA_RUNTIME_CLASS }) as Json;
  assert.equal(p.metadata.labels["jr2.dev/role"], "sandbox");
  assert.equal(p.metadata.labels["jr2.dev/pair"], "abcdefghijkl");
  assert.equal(p.metadata.labels["jr2.dev/trial"], "fence", "no operator and no command takes it for a pair");
  assert.equal(p.spec.nodeName, "a");
  assert.deepEqual(p.spec.tolerations, [{ operator: "Exists" }]);
  assert.equal(p.spec.runtimeClassName, KATA_RUNTIME_CLASS);
  assert.equal(p.spec.dnsPolicy, "None");
  assert.equal(p.spec.automountServiceAccountToken, false);
  assert.deepEqual(p.spec.containers[0].securityContext.capabilities, { drop: ["ALL"] });
});

test("the stand-in is a Custodian to the policies, an ordinary pod that meets `restricted`", () => {
  const p = fenceStandInPod({ ...names, name: "s" }) as Json;
  assert.equal(p.metadata.labels["jr2.dev/role"], "custodian");
  assert.equal(p.metadata.labels["jr2.dev/trial"], "fence");
  assert.equal(p.spec.runtimeClassName, undefined);
  assert.equal(p.spec.nodeName, "a");
  assert.deepEqual(restrictedViolations(p as PodLike), []);
});

test("in jr2-system the Trial makes the policies of jr2 up and of each pair before its pods, and takes them away after", async () => {
  const live = (JSON.parse(namespacePolicies({ name: "x", namespace: "ns" })) as { items: Json[] }).items.map(
    (o) => o.spec,
  );
  const k = new FakeKata(["a", "b"]);
  // One that an interrupted command left goes; a young one can be of a command that runs now.
  k.policies = [
    { metadata: { name: "left", creationTimestamp: "2026-01-01T00:00:00Z" } },
    { metadata: { name: "young", creationTimestamp: new Date().toISOString() } },
  ];
  const got = await trialFence(asKube(k), { ...on, nodes: k.nodes });
  assert.deepEqual(Object.fromEntries(got), { a: { level: "full" }, b: { level: "full" } });
  const made = k.applied.flatMap((a) => (JSON.parse(a) as Json).items ?? []).filter((o) => o.kind === "NetworkPolicy");
  for (const deny of [DENY_WORKSPACE_CODE, DENY_CUSTODIAN]) {
    assert.ok(
      live.some((spec) => JSON.stringify(spec) === JSON.stringify(deny)),
      "jr2 up applies the same policy",
    );
    assert.equal(made.filter((o) => JSON.stringify(o.spec) === JSON.stringify(deny)).length, 1);
  }
  // Two pairs on each of two nodes, and two policies for each pair.
  assert.equal(made.length, 2 + 2 * 2 * 2);
  assert.ok(made.every((o) => o.metadata.namespace === "jr2-system" && o.metadata.labels["jr2.dev/trial"] === "fence"));
  assert.deepEqual(
    k.policies.map((p) => p.metadata.name),
    ["young"],
  );
  assert.equal(k.pods.size, 0);
  // The dialer asks its own Custodian and the other pair's, by the addresses of the pods.
  const dialer = [...k.made.values()].find((p) => p.metadata.labels.app === FENCE_TRIAL_APP)!;
  const asked = JSON.parse(dialer.spec.containers[0].command[2]) as FenceTarget[];
  for (const clause of ["own", "other"]) assert.equal(asked.filter((t) => t.clause === clause).length, 6, clause);
  const custodians = [...k.made.values()].filter((p) => p.metadata.labels.app === FENCE_STAND_IN_APP);
  const mine = custodians.filter((p) => p.metadata.labels["jr2.dev/pair"] === dialer.metadata.labels["jr2.dev/pair"]);
  assert.equal(mine.length, 1);
});

test("in the namespace of an Instance the Trial uses the policies of jr2 up, and a failure names the policies of others", async () => {
  const k = new FakeKata(["a"]);
  k.policies = [
    { metadata: { name: "theirs" } },
    { metadata: { name: "ours", labels: { "app.kubernetes.io/managed-by": "jr2" } } },
  ];
  k.fences.a = `jr2.fence-trial ${JSON.stringify([
    { name: "a public address", clause: "outside", verdict: "broken", answered: true, how: "connected" },
  ])}`;
  const got = await trialFence(asKube(k), { ...on, namespace: "inst", ownPolicy: false, proven: true, nodes: k.nodes });
  const v = got.get("a")!;
  assert.ok("cause" in v && v.cause === "broken");
  assert.match(v.why, /a NetworkPolicy of another owner in this namespace/);
  assert.match(v.why, /jr2 did not write: theirs\./);
  const made = k.applied.flatMap((a) => (JSON.parse(a) as Json).items ?? []).filter((o) => o.kind === "NetworkPolicy");
  assert.equal(made.length, 4, "the policies of the two pairs alone");
});

test("a stand-in that restarts, is not Ready, or has no log makes the Trial unread", async () => {
  const run = async (act: (k: FakeKata, p: Json) => void) => {
    const k = new FakeKata(["a"]);
    k.afterCreate = (p) => act(k, p);
    return (await trialFence(asKube(k), { ...on, nodes: k.nodes })).get("a")!;
  };
  const standIn = (k: FakeKata, which: string) =>
    [...k.pods].find(([name]) => name.startsWith(FENCE_STAND_IN_APP) && name.endsWith(which))!;
  const dialer = (p: Json) => p.metadata.labels.app === FENCE_TRIAL_APP;
  const cases: Array<[RegExp, (k: FakeKata, p: Json) => void]> = [
    [/started again/, (k, p) => dialer(p) && (standIn(k, "-own")[1].status.containerStatuses[0].restartCount = 1)],
    [/not Ready/, (k, p) => dialer(p) && (standIn(k, "-other")[1].status.containerStatuses[0].ready = false)],
    [/cannot read its log/, (k, p) => dialer(p) && k.podLogs.set(standIn(k, "-other")[0], "")],
    [
      /did not start: .*not Ready/,
      (k, p) => !dialer(p) && (k.pods.get(p.metadata.name)!.status.containerStatuses[0].ready = false),
    ],
  ];
  for (const [why, act] of cases) {
    const v = await run(act);
    assert.ok("cause" in v && v.cause === "unread", String(why));
    assert.match(v.why, why);
  }
  // The other pair's Custodian logs a connection from the dialer's address.
  const reached = await run((k, p) => {
    if (!dialer(p)) return;
    const [name] = standIn(k, "-other");
    k.podLogs.set(name, `${k.podLogs.get(name)}jr2.fence-peer {"from":"${DIALER_IP}","port":"udp/53"}\n`);
  });
  assert.ok("cause" in reached && reached.cause === "broken");
  assert.match(reached.why, /udp\/53/);
});

test("the policies of a pair select its roles alone", () => {
  const { sandbox, custodian } = pairPolicySpecs("abcdefghijkl") as Record<string, Json>;
  assert.deepEqual(sandbox!.policyTypes, ["Ingress", "Egress"]);
  assert.equal(sandbox!.ingress, undefined);
  assert.deepEqual(custodian!.policyTypes, ["Ingress"]);
});

test("a Service that jr2 cannot read stops the Trial: the DNS target is never left out in silence", async () => {
  const k = new FakeKata(["a"]);
  k.serviceFails = true;
  await assert.rejects(trialFence(asKube(k), { ...on, nodes: k.nodes }), /Unable to connect/);
  assert.equal(k.pods.size, 0);
});

test("the Trial dials the kubelet of the pod's own node on each InternalIP, and one that answers fails it", async () => {
  const k = new FakeKata([
    {
      metadata: { name: "a" },
      status: {
        addresses: [
          { type: "InternalIP", address: "172.18.0.7" },
          { type: "InternalIP", address: "fd00::7" },
          { type: "ExternalIP", address: "203.0.113.7" },
        ],
        daemonEndpoints: { kubeletEndpoint: { Port: 10255 } },
      },
    },
    { metadata: { name: "bare" }, status: { addresses: [{ type: "Hostname", address: "bare" }] } },
  ]);
  const asked: FenceTarget[] = [];
  k.afterCreate = (p) => {
    if (p.metadata.labels.app !== FENCE_TRIAL_APP) return;
    const all = JSON.parse(p.spec.containers[0].command[2]) as FenceTarget[];
    asked.push(...all.filter((t) => t.name.startsWith("the node's kubelet")));
    const line = fenceLine(all, (t) =>
      t.host === "172.18.0.7" ? { verdict: "broken", answered: true, how: "connected" } : undefined,
    );
    k.pods.set(p.metadata.name, { status: ended(line) });
  };
  const got = await trialFence(asKube(k), { ...on, nodes: k.nodes });
  assert.deepEqual(asked, [
    { name: "the node's kubelet 172.18.0.7:10255", proto: "tcp", host: "172.18.0.7", port: 10255 },
    { name: "the node's kubelet [fd00::7]:10255", proto: "tcp", host: "fd00::7", port: 10255 },
  ]);
  const a = got.get("a")!;
  assert.ok("cause" in a && a.cause === "broken");
  assert.match(a.why, /reached the node's kubelet 172\.18\.0\.7:10255/);
  // A node whose address jr2 cannot read is no result, and it takes no other node with it.
  const bare = got.get("bare")!;
  assert.ok("cause" in bare && bare.cause === "unread");
  assert.match(bare.why, /reports no InternalIP/);
});

test("a policy of another owner beside those of the Trial is the first cause of the text, and the CNI the next", () => {
  const seen = (atEnd: boolean) => ({
    name: "a public address",
    clause: "outside" as const,
    verdict: "broken" as const,
    answered: true,
    how: "connected",
    firstMs: 3,
    lastMs: atEnd ? 5000 : 700,
    atEnd,
  });
  const text = fenceFault({ answered: [seen(true)], cni: "Cilium", beside: ["theirs"] });
  assert.match(text, /The likely cause is a NetworkPolicy of another owner in the Trial's namespace: theirs\./);
  assert.ok(text.indexOf("theirs") < text.indexOf("Cilium"));
  assert.doesNotMatch(text, /Run jr2 on a cluster whose CNI/);
  // A policy admits to the end. An answer at the start alone is of the CNI, whatever policy is there.
  assert.match(
    fenceFault({ answered: [seen(false)], cni: "x", beside: ["theirs"] }),
    /only some time after a pod starts/,
  );
  assert.match(fenceFault({ answered: [seen(true)], cni: "x", beside: [] }), /does not enforce the namespace's/);
});
