// The Trial of "no reach to the node" for vsock (ADR-0089, ADR-0085).

import assert from "node:assert/strict";
import { test } from "node:test";
import { KATA_RUNTIME_CLASS } from "../src/converge/kata-install.ts";
import { type NodeRead } from "../src/converge/node-read.ts";
import { type NodeObject } from "../src/converge/nodes.ts";
import { proofLabel } from "../src/converge/proofs.ts";
import { type EndedPod } from "../src/converge/short-pods.ts";
import {
  judgeNodeReach,
  trialVsock,
  vsockControlPod,
  vsockDialPod,
  vsockIsolationOf,
  vsockListenPod,
  vsockPrivilegedDialPod,
  type Dialed,
} from "../src/converge/vsock-trial.ts";
import { dialLine, GUEST_KERNEL, nodeDialLine } from "./_trials.ts";
import { asKube, FakeKata, fastClock, LISTENING, type Json } from "./_kata.ts";

/** The privileged dialer of a guest that ended so. */
const guest = (ended: EndedPod): Dialed => ({ ended, kernel: "own", privileged: true });

test("vsockIsolationOf judges the dialer pod strictly: must run in a VM with seccomp 0 (ADR-0085)", () => {
  const mk = (msg: string) => ({
    pod: { status: { phase: "Succeeded", containerStatuses: [{ state: { terminated: { message: msg } } }] } },
  });
  const listening = { ended: mk('jr2.vsock-control {"port":41234,"listening":true,"accepted":0}'), port: 41234 };
  assert.deepEqual(vsockIsolationOf(guest(mk(dialLine({ outcome: "refused", why: "refused" }))), "6.6.87", listening), {
    isolated: true,
    why: "refused; the listener answered the control after the dial and accepted nothing",
  });
  assert.deepEqual(
    vsockIsolationOf(guest(mk(dialLine({ outcome: "connected", matched: true, why: "reached host" }))), "6.6.87"),
    { isolated: false, why: "reached host" },
  );
  // Same kernel as node: did not prove VM isolation.
  assert.equal(
    vsockIsolationOf(guest(mk(dialLine({ kernel: "6.6.87", outcome: "refused" }))), "6.6.87", listening).isolated,
    undefined,
  );
  // Seccomp mode 2 (filtered): refusal could be guest seccomp, not VMM/host isolation.
  assert.equal(
    vsockIsolationOf(guest(mk(dialLine({ seccomp: "2", outcome: "refused" }))), "6.6.87", listening).isolated,
    undefined,
  );
  // Error outcome (EPERM, or a connect with no answer in its bound): never taken for isolated.
  for (const why of ["EPERM", "connect to host vsock cid 2 port 41234 got no answer in 5s"]) {
    assert.equal(
      vsockIsolationOf(guest(mk(dialLine({ outcome: "error", why }))), "6.6.87", listening).isolated,
      undefined,
    );
  }
  // The outcome of an older dialer ("isolated", from the errno alone) is no result.
  assert.equal(vsockIsolationOf(guest(mk(dialLine({ outcome: "isolated" }))), "6.6.87", listening).isolated, undefined);
});

test("vsockIsolationOf: a refused dial is isolated only when the listener answered the control after it", () => {
  const mk = (msg: string) => ({
    pod: { status: { phase: "Succeeded", containerStatuses: [{ state: { terminated: { message: msg } } }] } },
  });
  const refused = mk(
    dialLine({ outcome: "refused", why: "connect to host vsock cid 2 port 41234 refused (connection reset by peer)" }),
  );
  const judge = (control?: Parameters<typeof vsockIsolationOf>[2]) =>
    vsockIsolationOf(guest(refused), "6.6.87", control);
  const control = (line: string, port = 41234) => ({ ended: mk(line), port });
  const cases: Array<[string, ReturnType<typeof vsockIsolationOf>]> = [
    ["no control", judge()],
    ["a control pod that could not start", judge({ ended: { stuck: "FailedMount: x" }, port: 41234 })],
    ["a control with no result", judge(control("nothing"))],
    [
      "a listener that is gone",
      judge(control('jr2.vsock-control {"listening":false,"accepted":0,"error":"connect: connection refused"}')),
    ],
    [
      "a socket that does not listen",
      judge(control('jr2.vsock-control {"port":41234,"listening":false,"accepted":0}')),
    ],
    ["another listener's port", judge(control('jr2.vsock-control {"port":9,"listening":true,"accepted":0}'))],
    [
      "a listener that accepted from the host",
      judge(control('jr2.vsock-control {"port":41234,"listening":true,"accepted":1,"peers":[1]}')),
    ],
  ];
  for (const [what, got] of cases) {
    assert.equal(got.isolated, undefined, `${what}: ${JSON.stringify(got)}`);
    assert.match(got.why, /connection reset by peer/, what);
  }
  assert.deepEqual(judge(control('jr2.vsock-control {"port":41234,"listening":true,"accepted":1,"peers":[3]}')), {
    isolated: false,
    why: "the node's vsock listener on port 41234 accepted a connection from the cid 3",
  });
  assert.equal(judge(control('jr2.vsock-control {"port":41234,"listening":true,"accepted":0}')).isolated, true);
});

test("vsockListenPod, vsockDialPod and vsockControlPod are non-root with zero capabilities in jr2-system (ADR-0085)", () => {
  const listen = vsockListenPod({ name: "l", node: "a", image: "op", token: "tok" }) as Json;
  assert.equal(listen.metadata.namespace, "jr2-system");
  assert.equal(listen.spec.hostNetwork, true);
  assert.equal(listen.spec.securityContext.runAsNonRoot, true);
  assert.equal(listen.spec.securityContext.seccompProfile.type, "Unconfined");
  assert.deepEqual(listen.spec.containers[0].securityContext.capabilities.drop, ["ALL"]);
  const dial = vsockDialPod({
    name: "d",
    node: "a",
    image: "op",
    port: 41234,
    token: "tok",
    runtimeClass: KATA_RUNTIME_CLASS,
    kernel: "node",
  }) as Json;
  assert.equal(
    dial.spec.containers[0].command.join(" "),
    "/manager vsock-dial --port 41234 --token tok --cid 2,1 --timeout 5s",
  );
  // The listener outlives the pods that can run while it serves: two privileged dialers, the plain one and the control.
  const life = Number(String(listen.spec.containers[0].command.at(-1)).replace(/s$/, ""));
  assert.ok(life >= dial.spec.activeDeadlineSeconds * 4, `the listener serves ${life} s`);
  assert.ok(listen.spec.activeDeadlineSeconds > life);
  assert.equal(dial.metadata.namespace, "jr2-system");
  assert.equal(dial.spec.runtimeClassName, KATA_RUNTIME_CLASS);
  assert.equal(dial.spec.hostNetwork, undefined);
  assert.equal(dial.spec.securityContext.runAsNonRoot, true);
  assert.equal(dial.spec.securityContext.seccompProfile.type, "Unconfined");
  assert.deepEqual(dial.spec.containers[0].securityContext.capabilities.drop, ["ALL"]);
  const control = vsockControlPod({ name: "c", node: "a", image: "op", port: 40001, token: "tok" }) as Json;
  assert.equal(control.metadata.namespace, "jr2-system");
  assert.equal(control.spec.hostNetwork, true);
  assert.equal(control.spec.runtimeClassName, undefined);
  assert.equal(control.spec.securityContext.seccompProfile.type, "RuntimeDefault");
  assert.deepEqual(control.spec.containers[0].securityContext.capabilities.drop, ["ALL"]);
  assert.deepEqual(control.spec.containers[0].command, [
    "/manager",
    "vsock-control",
    "--port",
    "40001",
    "--token",
    "tok",
  ]);
});

const on = {
  runtimeClass: KATA_RUNTIME_CLASS,
  image: "op",
  kernelOf: () => "own" as const,
  privileged: { namespace: "jr2-trial-x" },
  pollMs: 0,
  now: fastClock(),
};
/** `tryClass` writes the Proof of the kernel on a node before a privileged pod goes there. */
const provenKernel = (k: FakeKata): void => {
  for (const n of k.nodes) (n.metadata.labels ??= {})[proofLabel("kernel", KATA_RUNTIME_CLASS)] = "own";
};
const NO_VSOCK = { terminated: 'jr2.vsock-listen {"kernel":"6.6.87","noVsock":true,"why":"EAFNOSUPPORT"}' };

test("the privileged dialer has the container of a Docker daemon, on the RuntimeClass, in the command's namespace", () => {
  const p = vsockPrivilegedDialPod({
    name: "d",
    node: "a",
    image: "op",
    port: 1,
    token: "t",
    runtimeClass: KATA_RUNTIME_CLASS,
    kernel: "own",
    namespace: "jr2-trial-x",
  }) as Json;
  assert.equal(p.metadata.namespace, "jr2-trial-x");
  assert.equal(p.metadata.labels["jr2.dev/role"], "sandbox");
  assert.ok(p.metadata.labels["jr2.dev/trial"]);
  assert.equal(p.spec.runtimeClassName, KATA_RUNTIME_CLASS);
  const [c] = p.spec.containers;
  assert.equal(c.name, "dockerd");
  assert.equal(c.securityContext.privileged, true);
  assert.equal(c.securityContext.seccompProfile.type, "Unconfined");
  assert.deepEqual(c.command.slice(-4), ["--cid", "2", "--timeout", "5s"]);
});

const terminated = (message: string): EndedPod => ({
  pod: { status: { phase: "Succeeded", containerStatuses: [{ state: { terminated: { message } } }] } },
});
const controlled = (over: object = {}) => ({
  ended: terminated(`jr2.vsock-control ${JSON.stringify({ port: 41234, listening: true, accepted: 0, ...over })}`),
  port: 41234,
});

test("a privileged dialer that has not each capability, or that tells of no dial, proves nothing", () => {
  for (const [over, why] of [
    [{ allCaps: false, allCapsWhy: "CAP_NET_ADMIN" }, /CAP_NET_ADMIN/],
    [{ allCaps: undefined }, /did not have each capability/],
    [{ dials: undefined }, /did not tell of a dial of each CID \(2\)/],
    [{ outcome: "no-transport" }, /can load a module/],
  ] as const) {
    const got = vsockIsolationOf(guest(terminated(dialLine(over))), "6.6.87", controlled());
    assert.equal(got.isolated, undefined, String(why));
    assert.match(got.why, why);
  }
});

test("on the node's kernel the dialer has no privilege, dials the loopback too, and each connection counts", () => {
  const judge = (over: object, control: object = {}) =>
    vsockIsolationOf(
      { ended: terminated(nodeDialLine(over)), kernel: "node", privileged: false },
      "6.6.87",
      controlled(control),
    );
  assert.equal(judge({}).isolated, true);
  // The listener is on the same kernel, so a CID with no way to it is an answer there.
  assert.equal(judge({ outcome: "no-transport" }).isolated, true);
  assert.equal(judge({ outcome: "connected", why: "cid 1" }).isolated, false);
  assert.equal(judge({ dials: [{ cid: 2, outcome: "refused" }] }).isolated, undefined, "the loopback was not dialed");
  assert.equal(judge({ kernel: GUEST_KERNEL }).isolated, undefined, "another kernel than the one that was judged");
  assert.equal(judge({}, { accepted: 1, peers: [1] }).isolated, false, "a peer of the node's own CID counts");
  assert.equal(judge({}, { accepted: 1 }).isolated, undefined);
});

test("trialVsock handles isolated dial, connected guest (ADR-0085)", async () => {
  const k = new FakeKata([
    { metadata: { name: "clh" }, status: { nodeInfo: { kernelVersion: "6.6.87" } } } as NodeObject,
    { metadata: { name: "qemu" }, status: { nodeInfo: { kernelVersion: "6.6.87" } } } as NodeObject,
  ]);
  k.vsockDials.clh = dialLine({ outcome: "refused", why: "ECONNREFUSED" });
  k.vsockDials.qemu = dialLine({ outcome: "connected", matched: true, why: "reached host" });
  provenKernel(k);
  const results = await trialVsock(asKube(k), { nodes: k.nodes, ...on });
  assert.deepEqual(results.get("clh"), {
    isolated: true,
    why: "ECONNREFUSED; the listener answered the control after the dial and accepted nothing",
  });
  assert.deepEqual(results.get("qemu"), { isolated: false, why: "reached host" });
  // The control comes after the dial of its node, and only after a refusal.
  assert.deepEqual(
    k.trialOrder.filter((l) => l.endsWith(" clh")),
    ["dial clh", "control clh"],
  );
  assert.deepEqual(
    k.trialOrder.filter((l) => l.endsWith(" qemu")),
    ["dial qemu"],
  );
  assert.equal(k.pods.size, 0, "all trial pods deleted");
});

test("trialVsock: a slow node holds back no other node, and gets no result", async () => {
  const k = new FakeKata([
    { metadata: { name: "fast" }, status: { nodeInfo: { kernelVersion: "6.6.87" } } } as NodeObject,
    { metadata: { name: "slow" }, status: { nodeInfo: { kernelVersion: "6.6.87" } } } as NodeObject,
  ]);
  k.vsockListens.slow = "";
  k.vsockDials.fast = dialLine({ outcome: "connected", matched: true, why: "reached host" });
  provenKernel(k);
  const results = await trialVsock(asKube(k), { nodes: k.nodes, ...on });
  assert.deepEqual(results.get("fast"), { isolated: false, why: "reached host" });
  assert.equal(results.get("slow")?.isolated, undefined);
  assert.match(results.get("slow")!.why, /was not ready in/);
  assert.deepEqual(k.trialOrder, ["dial fast"]);
});

test("trialVsock: a refusal with a listener that did not answer the control is no result", async () => {
  const k = new FakeKata([
    { metadata: { name: "a" }, status: { nodeInfo: { kernelVersion: "6.6.87" } } } as NodeObject,
  ]);
  k.vsockControls.a =
    'jr2.vsock-control {"listening":false,"accepted":0,"error":"connect to the listener control at 127.0.0.1:40001 failed: connection refused"}';
  provenKernel(k);
  const results = await trialVsock(asKube(k), { nodes: k.nodes, ...on });
  assert.equal(results.get("a")?.isolated, undefined);
  assert.match(results.get("a")!.why, /did not answer the control/);
});

test("trialVsock: a node with no vsock passes only when a second listener finds none after a guest ran there", async () => {
  const k = new FakeKata(["still", "loaded", "broken", "noguest", "shared"]);
  k.vsockListens = {
    still: [NO_VSOCK, NO_VSOCK],
    loaded: [NO_VSOCK, LISTENING],
    broken: [NO_VSOCK, { terminated: 'jr2.vsock-listen {"error":"permission denied"}' }],
    noguest: [NO_VSOCK, NO_VSOCK],
    shared: [NO_VSOCK, NO_VSOCK],
  };
  k.vsockDials.noguest = "the pod died";
  k.vsockDials.shared = dialLine({ kernel: "6.6.87", outcome: "no-vsock", why: "EAFNOSUPPORT" });
  provenKernel(k);
  const results = await trialVsock(asKube(k), { nodes: k.nodes, ...on });
  const isolated = (node: string) => results.get(node)?.isolated;
  assert.equal(isolated("still"), true);
  assert.match(results.get("still")!.why, /also after a guest ran on the node/);
  assert.deepEqual(
    k.trialOrder.filter((l) => l.endsWith(" still")),
    ["dial still"],
    "a guest ran between the two",
  );
  assert.equal(isolated("loaded"), undefined, "the start of a guest brought vsock: the first answer proves nothing");
  assert.match(results.get("loaded")!.why, /the start of a guest brought vsock/);
  assert.equal(isolated("broken"), undefined, "a second listener that gives no answer is no proof");
  assert.equal(isolated("noguest"), undefined);
  assert.equal(isolated("shared"), undefined, "a pod on the node's kernel is no guest");
  assert.equal(k.pods.size, 0);
});

const NONE = {
  modules: "none",
  modulesWhy: "finit_module(-1): operation not permitted with CAP_SYS_MODULE",
  virtioVsock: false,
};
const ABSENT = {
  modules: "absent",
  modulesWhy: "finit_module(-1): function not implemented",
  virtioVsock: false,
};
const TAKEN = { modules: "taken", modulesWhy: "finit_module(-1): bad file descriptor", virtioVsock: false };
const noVsock = (over: object = {}) =>
  terminated(
    dialLine({
      outcome: "no-vsock",
      why: "the kernel has no AF_VSOCK (EAFNOSUPPORT)",
      dials: [{ cid: 2, outcome: "no-vsock" }],
      ...over,
    }),
  );

test("a privileged dialer with no AF_VSOCK is isolated only when its kernel takes no module (ADR-0085)", () => {
  const judge = (over: object, control: Parameters<typeof vsockIsolationOf>[2] = controlled()) =>
    vsockIsolationOf(guest(noVsock(over)), "6.6.87", control);
  const passed = judge(NONE);
  assert.equal(passed.isolated, true, passed.why);
  assert.match(
    passed.why,
    /takes no module \(finit_module\(-1\): operation not permitted with CAP_SYS_MODULE\); the listener answered/,
  );
  for (const [what, over, why] of [
    ["the kernel reads a module image", TAKEN, /takes modules .*bad file descriptor.*this is no proof/],
    [
      "an answer that says nothing",
      { modules: "unread", modulesWhy: "EPERM, no right", virtioVsock: false },
      /cannot tell .*EPERM, no right/,
    ],
    ["a dialer that did not ask", { virtioVsock: false }, /cannot tell .*did not say/],
    ["no vsock device is never the proof", TAKEN, /takes modules/],
    ["a dialer without each capability", { ...NONE, allCaps: false }, /did not have each capability/],
    ["a guest with the device of virtio-vsock", { ...NONE, virtioVsock: true }, /the guest has a virtio-vsock device/],
    [
      "a device that the dialer could not read",
      { ...NONE, virtioVsock: undefined, virtioVsockWhy: "EACCES" },
      /cannot tell whether the guest has a virtio-vsock device \(EACCES\)/,
    ],
    ["a dialer under a seccomp filter", { ...NONE, seccomp: "2" }, /seccomp mode 2/],
    ["a dialer on the node's kernel", { ...NONE, kernel: "6.6.87" }, /ran on the node's kernel/],
    // The family is there, and a transport can come with a device.
    ["a kernel with no transport", { ...NONE, outcome: "no-transport" }, /can load a module/],
    ["a socket that failed for another cause", { ...NONE, outcome: "error", why: "EPERM" }, /EPERM/],
  ] as const) {
    const got = judge(over);
    assert.equal(got.isolated, undefined, `${what}: ${JSON.stringify(got)}`);
    assert.match(got.why, why, what);
  }
  // The control of the listener counts here as for a refusal.
  assert.equal(vsockIsolationOf(guest(noVsock(NONE)), "6.6.87").isolated, undefined, "no control");
  assert.equal(judge(NONE, controlled({ listening: false })).isolated, undefined);
  assert.equal(judge(NONE, controlled({ accepted: 1 })).isolated, undefined);
  assert.equal(judge(NONE, controlled({ accepted: 1, peers: [3] })).isolated, false);
});

test("a kernel with neither AF_VSOCK nor a call to load a module needs no capability of the dialer to show it (ADR-0085)", () => {
  const judge = (over: object, control: Parameters<typeof vsockIsolationOf>[2] = controlled()) =>
    vsockIsolationOf(guest(noVsock({ allCaps: false, ...ABSENT, ...over })), "6.6.87", control);
  const passed = judge({});
  assert.equal(passed.isolated, true, passed.why);
  assert.match(passed.why, /takes no module \(finit_module\(-1\): function not implemented\); the listener answered/);
  for (const [what, over, why] of [
    // Each other answer can change with a right that the dialer did not have.
    ["the kernel has the call, and refuses it", NONE, /did not have each capability/],
    ["the kernel takes modules", TAKEN, /did not have each capability/],
    ["the family is there, and the dial was refused", { outcome: "refused" }, /did not have each capability/],
    ["the family is there, with no transport", { outcome: "no-transport" }, /did not have each capability/],
    ["the device is there", { virtioVsock: true }, /the guest has a virtio-vsock device/],
    [
      "a device that the dialer could not read",
      { ...ABSENT, virtioVsock: undefined, virtioVsockWhy: "EACCES" },
      /cannot tell whether the guest has a virtio-vsock device \(EACCES\)/,
    ],
    // A filter can give both answers.
    ["a dialer under a seccomp filter", { seccomp: "2" }, /seccomp mode 2/],
    ["a dialer whose seccomp mode is not known", { seccomp: "" }, /seccomp mode unknown/],
    ["a dialer on the node's kernel", { kernel: "6.6.87" }, /ran on the node's kernel/],
  ] as const) {
    const got = judge(over);
    assert.equal(got.isolated, undefined, `${what}: ${JSON.stringify(got)}`);
    assert.match(got.why, why, what);
  }
  assert.equal(judge({ outcome: "connected" }).isolated, false);
  assert.equal(judge({}, controlled({ listening: false })).isolated, undefined);
  assert.equal(judge({}, controlled({ accepted: 1, peers: [3] })).isolated, false);
});

test("a dialer with no privilege and no AF_VSOCK is isolated on a kernel of its own, whatever that kernel says of modules", () => {
  const judge = (over: object, kernel: "own" | "node" = "own", control = controlled()) =>
    vsockIsolationOf({ ended: noVsock(over), kernel, privileged: false }, "6.6.87", control);
  const passed = judge({ allCaps: false, modules: "unread" });
  assert.equal(passed.isolated, true, passed.why);
  assert.match(passed.why, /a process with no capability cannot load it/);
  assert.equal(judge({ allCaps: false, seccomp: "2" }).isolated, undefined, "seccomp can give the refusal");
  assert.equal(judge({ allCaps: false }, "own", controlled({ listening: false })).isolated, undefined);
  // The listener has a vsock socket on that same kernel, so the two answers do not agree.
  const node = judge(
    {
      kernel: "6.6.87",
      allCaps: false,
      dials: [
        { cid: 2, outcome: "no-vsock" },
        { cid: 1, outcome: "no-vsock" },
      ],
    },
    "node",
  );
  assert.equal(node.isolated, undefined);
  assert.match(node.why, /the listener has a vsock socket on the same kernel/);
});

test("trialVsock: a guest with no AF_VSOCK whose kernel takes no module gets the control; one whose kernel takes modules is no proof", async () => {
  const k = new FakeKata(["none", "taken"]);
  const said = { outcome: "no-vsock", why: "EAFNOSUPPORT", dials: [{ cid: 2, outcome: "no-vsock" }] };
  k.vsockDials.none = dialLine({ ...said, ...NONE });
  k.vsockDials.taken = dialLine({ ...said, ...TAKEN });
  provenKernel(k);
  const results = await trialVsock(asKube(k), { nodes: k.nodes, ...on });
  assert.equal(results.get("none")?.isolated, true, JSON.stringify(results.get("none")));
  assert.equal(results.get("none")?.unprivileged, undefined, "it was tried with each right");
  assert.equal(results.get("taken")?.isolated, undefined);
  assert.deepEqual([...k.trialOrder].sort(), ["control none", "dial none", "dial taken"]);
});

test("trialVsock: where no privileged container runs, a guest with no AF_VSOCK is isolated, and the result says that no privilege was tried", async () => {
  const k = new FakeKata(["a"]);
  k.vsockDials.a = dialLine({ allCaps: false, outcome: "no-vsock", why: "EAFNOSUPPORT", ...TAKEN });
  const got = (await trialVsock(asKube(k), { nodes: k.nodes, ...on, privileged: { why: "the policy is absent" } })).get(
    "a",
  );
  assert.equal(got?.isolated, true, JSON.stringify(got));
  assert.equal(got?.unprivileged, "the policy is absent");
});

const read = (over: Partial<NodeRead> = {}): NodeRead => ({
  kvm: "yes",
  vsock: [],
  vsockOk: true,
  firstPidNamespace: true,
  ...over,
});

test("judgeNodeReach: the vsock Trial proves isolated, and a read with no listener on the top of a kernel proves no-listeners", () => {
  assert.deepEqual(judgeNodeReach({ isolated: true, why: "" }, undefined), { level: "isolated" });
  for (const trial of [{ isolated: false, why: "reached" }, { why: "no result" }]) {
    assert.deepEqual(judgeNodeReach(trial, read()), { level: "no-listeners" });
  }
});

test("judgeNodeReach: a listener, a node that is a container, and each fact that jr2 cannot read fail the Trial", () => {
  const reached = { isolated: false, why: "a guest reached the listener" };
  const { firstPidNamespace: _, ...noNamespace } = read();
  const cases: Array<[NodeRead | undefined, RegExp]> = [
    [read({ vsock: [{ cid: 0xffffffff, port: 1024, type: "stream" }] }), /listeners on the ports 1024/],
    [read({ firstPidNamespace: false }), /a container on another machine's kernel/],
    [undefined, /did not read the node/],
    [read({ vsockOk: false, vsockWhy: "netlink" }), /cannot read the vsock listeners of the node \(netlink\)/],
    [{ ...noNamespace, pidNamespaceWhy: "EACCES" }, /cannot read whether the node is the top of its kernel \(EACCES\)/],
  ];
  for (const [r, why] of cases) {
    const v = judgeNodeReach(reached, r);
    assert.ok("cause" in v && v.cause === "broken", String(why));
    assert.match(v.why, why);
    assert.match(v.why, /a guest reached the listener/);
  }
  const unread = judgeNodeReach({ why: "no result" }, undefined);
  assert.ok("cause" in unread && unread.cause === "unread");
});

test("trialVsock: the answer of a listener counts only from the node's own kernel, which the cluster's default runtime may not give", async () => {
  const k = new FakeKata(["novsock", "listens", "second", "unknown"]);
  // Another default runtime of the cluster: no AF_VSOCK in the listener's pod, whatever the node has.
  const other = { terminated: 'jr2.vsock-listen {"kernel":"4.4.0","noVsock":true,"why":"EAFNOSUPPORT"}' };
  k.vsockListens = {
    novsock: [other, other],
    listens: 'jr2.vsock-listen {"kernel":"6.18.56","port":41234,"control":40001}\n',
    second: [NO_VSOCK, other],
    unknown: { terminated: 'jr2.vsock-listen {"noVsock":true,"why":"EAFNOSUPPORT"}' },
  };
  provenKernel(k);
  const results = await trialVsock(asKube(k), { nodes: k.nodes, ...on });
  for (const [node, kernel] of [
    ["novsock", "4.4.0"],
    ["listens", "6.18.56"],
    ["second", "4.4.0"],
    ["unknown", "(unknown)"],
  ] as const) {
    assert.equal(results.get(node)?.isolated, undefined, node);
    assert.ok(results.get(node)!.why.includes(`ran on the kernel ${kernel}, not on the node's 6.6.87`), node);
  }
});
