// The node read (ADR-0085): its pod, its entry in jr2's node record, and a node that it cannot read.

import assert from "node:assert/strict";
import { test } from "node:test";
import { nodeFactsOf, nodeReadPod, recordNodes } from "../src/converge/node-read.ts";
import { type NodeObject } from "../src/converge/nodes.ts";
import { asKube, factsEntry, FakeKata, type Json, quiet } from "./_kata.ts";

test("an entry of the record whose time of read is not an RFC 3339 time is not of the record's form", () => {
  for (const at of ["foo 1", "Tue 2026 junk 5", "2026-12-01", "2026-12-01 10:00:00Z", "2026-13-01T10:00:00Z"]) {
    assert.equal(nodeFactsOf(factsEntry("u", "yes", { at })), undefined, at);
  }
  for (const at of ["2026-12-01T10:00:00.000Z", "2026-12-01T10:00:00Z", "2026-12-01t10:00:00+01:00"]) {
    assert.equal(nodeFactsOf(factsEntry("u", "yes", { at }))?.at, at, at);
  }
});

test("the node read's pod: the node's network and /dev read-only, in its PID namespace, no privilege", () => {
  const read = nodeReadPod({ name: "r", node: "a", image: "op" }) as Json;
  assert.equal(read.spec.hostNetwork, true);
  // The PID namespace of the pod is the node's, so the read tells whether it is the first one of its kernel.
  assert.equal(read.spec.hostPID, true);
  assert.deepEqual(read.spec.volumes, [{ name: "dev", hostPath: { path: "/dev", type: "Directory" } }]);
  const c = read.spec.containers[0];
  assert.equal(c.volumeMounts[0].readOnly, true);
  // Each mount under the node's /dev (/dev/shm, /dev/pts, …) read-only too, where the runtime can.
  assert.equal(c.volumeMounts[0].recursiveReadOnly, "IfPossible");
  assert.equal(c.securityContext.privileged, undefined);
  assert.deepEqual(c.securityContext.capabilities, { drop: ["ALL"] });
  assert.equal(read.spec.securityContext.runAsNonRoot, true);
  assert.deepEqual(c.command, ["/manager", "node-read", "--dev", "/host/dev"]);
});

test("the node read makes jr2-system on a cluster where no jr2 cluster init ran (ADR-0085)", async () => {
  const k = new FakeKata([{ metadata: { name: "a", uid: "ua" } } as NodeObject]);
  k.namespaces = new Set(["default", "kube-system", "myinst"]);
  k.reads.a = { kvm: "no", kvmWhy: "the node has no /dev/kvm", vsock: [], vsockOk: true };
  const reads = await recordNodes(asKube(k), { nodes: k.nodes, image: "op", ...quiet });
  assert.equal(reads.get("a")?.kvm, "no");
  assert.ok(k.namespaces.has("jr2-system"), "the node read made the namespace of its pods");
  assert.equal(JSON.parse(k.record!.a!).kvm, "no", "the record is written in jr2-system");
  assert.deepEqual(k.createdNamespaces, ["jr2-system"]);
});

test("a node that jr2 cannot read is a fault of that node alone, and never a node with no KVM", async () => {
  const k = new FakeKata(["a", "b"]);
  k.reads.a = "stuck";
  const reads = await recordNodes(asKube(k), { nodes: k.nodes, image: "op", ...quiet });
  assert.equal(reads.get("a")?.kvm, "unknown");
  assert.match(reads.get("a")!.kvmWhy!, /jr2's read of the node failed/);
  assert.equal(reads.get("b")?.kvm, "yes");
  assert.deepEqual(Object.keys(k.record!), ["b"]);
  const none = new FakeKata(["a"]);
  none.reads.a = "stuck";
  await recordNodes(asKube(none), { nodes: none.nodes, image: "op", ...quiet });
  assert.equal(none.record, undefined);
});

test("the entry of a node holds whether its PID namespace is the first one of its kernel, and why when it is not known", async () => {
  const k = new FakeKata([
    { metadata: { name: "a", uid: "ua" } },
    { metadata: { name: "b", uid: "ub" } },
  ] as unknown as NodeObject[]);
  k.reads.a = { kvm: "yes", vsock: [], vsockOk: true, firstPidNamespace: false };
  k.reads.b = { kvm: "yes", vsock: [], vsockOk: true, pidNamespaceWhy: "permission denied" };
  await recordNodes(asKube(k), { nodes: k.nodes, image: "op", ...quiet });
  assert.equal(nodeFactsOf(k.record!.a!)?.firstPidNamespace, false);
  assert.equal(nodeFactsOf(k.record!.b!)?.pidNamespaceWhy, "permission denied");
  const entry = JSON.parse(k.record!.a!) as Json;
  assert.equal(nodeFactsOf(JSON.stringify({ ...entry, firstPidNamespace: "yes" })), undefined, "another form");
});
