// M-1 and M-10 (red-team v0.12.0): jr2's record of the nodes (`jr2-system/jr2-kata-nodes`, ADR-0085).
// Invariant: a node is recorded as `vsockIsolated` only when a trial of THIS node, as it is now (its uid and its kernel
// version), proved it; and a write of the record loses no entry of another command.
// Each test runs the real `recordNodes` / `recordVsockIsolation` / `planKata` with a fake cluster that keeps the record
// with a resourceVersion, as the API does. From tmp/redteam-v0.12.0/D/m1-record.redteam.test.ts; changed to the
// decision of the user (report 7.10, M-1): an entry is bound to the node's uid and kernel version, NOT to its boot.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  KATA_RECORD,
  NODE_READ_PREFIX,
  planKata,
  recordNodes,
  recordVsockIsolation,
  type NodeFacts,
} from "../src/converge/kata-install.ts";

type Json = Record<string, any>;
const readLine = NODE_READ_PREFIX + JSON.stringify({ kvm: "yes", vsockOk: true, vsock: [], shmBytes: 2 ** 30 });

/** A cluster that answers each node read at once, and keeps jr2's record with a resourceVersion. */
class Fake {
  pods = new Map<string, Json>();
  data?: Record<string, string>;
  version = 0;
  /** Runs before each conditional write of the record: another command writes between this one's read and write. */
  beforeWrite?: () => void;
  constructor(record?: Record<string, NodeFacts>) {
    if (record) this.put(Object.fromEntries(Object.entries(record).map(([k, v]) => [k, JSON.stringify(v)])));
  }
  put(data: Record<string, string>) {
    this.data = data;
    this.version++;
  }
  async create(o: { manifest: string }) {
    const m = JSON.parse(o.manifest) as Json;
    if (m.kind === "Namespace") return "exists";
    assert.equal(m.metadata.name, KATA_RECORD);
    this.beforeWrite?.();
    if (this.data !== undefined) return "exists";
    this.put(m.data);
    return "created";
  }
  async replace(o: { manifest: string }) {
    const m = JSON.parse(o.manifest) as Json;
    this.beforeWrite?.();
    if (this.data === undefined || m.metadata.resourceVersion !== String(this.version)) return "changed";
    this.put(m.data);
    return "replaced";
  }
  async apply(o: { manifest: string }) {
    const m = JSON.parse(o.manifest) as Json;
    assert.notEqual(m.kind, "ConfigMap", "jr2's record is never written with no version");
    for (const p of m.kind === "List" ? m.items : []) this.pods.set(p.metadata.name, p);
  }
  async getJson(o: { kind: string; name: string }) {
    if (o.kind !== "pod" || !this.pods.has(o.name)) return undefined;
    return { status: { phase: "Succeeded", containerStatuses: [{ state: { terminated: { message: readLine } } }] } };
  }
  async listJson(o: { kind: string }) {
    if (o.kind !== "configmap" || this.data === undefined) return [];
    return [{ metadata: { name: KATA_RECORD, resourceVersion: String(this.version) }, data: this.data }];
  }
  async deleteObject() {}
  record(): Record<string, NodeFacts> {
    return Object.fromEntries(Object.entries(this.data ?? {}).map(([k, v]) => [k, JSON.parse(v)]));
  }
}
const node = (name: string, uid: string, more: Json = {}) =>
  ({ metadata: { name, uid }, status: { nodeInfo: { bootID: "boot-1", kernelVersion: "6.6.0", ...more } } }) as any;
const prior = (more: Json): NodeFacts =>
  ({ kvm: "yes", vsockOk: true, vsock: [], at: "2026-01-01T00:00:00.000Z", vsockIsolated: true, ...more }) as NodeFacts;

test("M-1a: an entry with NO uid does not give its vsockIsolated to a node (recordNodes)", async () => {
  const k = new Fake();
  // Who wrote this entry is unknown: it names no node object. `planKata` refuses it as a read too.
  await recordNodes(
    k as any,
    { record: { a: prior({ kernel: "6.6.0" }) } },
    {
      nodes: [node("a", "uid-now")],
      image: "i",
      pollMs: 1,
    },
  );
  const got = k.record().a!;
  assert.notEqual(got.vsockIsolated, true, "the entry of no node became the proof of node uid-now");
  assert.equal(got.uid, "uid-now");
  assert.equal(got.kernel, "6.6.0");
});

// The fixture of the red team had no kernel in the prior entry; with the decision (7.10, M-1) such an entry is not the
// node's, so it carries nothing. This test gives the entry the node's kernel, so that the carry happens and its time is
// what it checks.
test("M-1b: a carried vsockIsolated keeps the time of its trial, not the time of the last read", async () => {
  const k = new Fake();
  await recordNodes(
    k as any,
    { record: { a: prior({ uid: "u", kernel: "6.6.0", vsockIsolatedAt: "2026-01-01T00:00:00.000Z" }) } },
    { nodes: [node("a", "u")], image: "i", pollMs: 1, now: () => Date.parse("2026-12-20T00:00:00Z") },
  );
  const got = k.record().a!;
  assert.equal(got.vsockIsolated, true, "the node's own entry carries its result");
  assert.equal(
    got.vsockIsolatedAt,
    "2026-01-01T00:00:00.000Z",
    `the record says the proof is of ${got.vsockIsolatedAt}`,
  );
  assert.equal(got.at, "2026-12-20T00:00:00.000Z", "the read is of now");
});

test("M-1b: an entry of the node before a change of its kernel carries nothing (recordNodes)", async () => {
  const k = new Fake();
  await recordNodes(
    k as any,
    { record: { a: prior({ uid: "u", kernel: "7.0.1" }) } },
    {
      nodes: [node("a", "u", { kernelVersion: "6.12.0" })],
      image: "i",
      pollMs: 1,
    },
  );
  const got = k.record().a!;
  assert.equal(got.vsockIsolated, undefined, "the proof of kernel 7.0.1 became the proof of kernel 6.12.0");
  assert.equal(got.vsockIsolatedAt, undefined);
  assert.equal(got.kernel, "6.12.0");
});

test("M-1c: a node with another kernel is not read as isolated from the record of the earlier kernel (planKata)", async () => {
  // operator.manage: false takes the facts from the record alone (`fromRecord`), so `plan.read` is the proof.
  const kube = new Fake({ a: prior({ uid: "u", kernel: "6.6.0" }) });
  const read = async (more: Json) =>
    (await planKata(kube as any, { nodes: [node("a", "u", more)], manifest: { version: "x" } as any })).read.a;
  assert.equal((await read({ kernelVersion: "6.12.0" }))?.vsockIsolated, undefined, "another kernel");
  // An entry with no kernel names no node.
  const noKernel = new Fake({ a: prior({ uid: "u" }) });
  const plan = await planKata(noKernel as any, { nodes: [node("a", "u")], manifest: { version: "x" } as any });
  assert.equal(plan.read.a, undefined, "an entry with no kernel");
  // The decision binds the entry to the uid and the kernel, not to the boot: a restart on the same kernel keeps it.
  assert.equal((await read({ bootID: "boot-2" }))?.vsockIsolated, true, "another boot on the same kernel");
});

test("M-10: two commands that write the record at one time do not lose an entry", async () => {
  // Command 1 and command 2 each read the record (empty), then each writes the node that it tried.
  const k = new Fake();
  const reads = (n: string) => new Map([[n, { kvm: "yes" as const, vsockOk: true }]]);
  const one = { isolated: false, why: "connected" };
  const two = { isolated: true, why: "x" };
  await recordVsockIsolation(k as any, { record: {} }, reads("a"), [node("a", "ua")], new Map([["a", one]]), {});
  await recordVsockIsolation(k as any, { record: {} }, reads("b"), [node("b", "ub")], new Map([["b", two]]), {});
  assert.deepEqual(Object.keys(k.record()).sort(), ["a", "b"], "the entry of node a is lost");
  assert.equal(k.record().a!.vsockIsolated, false);
});

test("M-10: a write that another command's write overtakes reads the record again, and keeps that entry", async () => {
  const k = new Fake({ a: prior({ uid: "ua", kernel: "6.6.0" }) });
  // Between this command's read and its write, another command writes the entry of node c.
  let once = true;
  k.beforeWrite = () => {
    if (!once) return;
    once = false;
    k.put({ ...k.data!, c: JSON.stringify(prior({ uid: "uc", kernel: "6.6.0" })) });
  };
  const reads = new Map([["b", { kvm: "yes" as const, vsockOk: true }]]);
  await recordVsockIsolation(k as any, { record: {} }, reads, [node("b", "ub")], new Map([["b", { why: "none" }]]), {});
  assert.deepEqual(Object.keys(k.record()).sort(), ["a", "b", "c"]);
});

test("M-10: eight commands that write the record at one time each write their entry", async () => {
  // All of them read the same version, so one write is taken in each round and the others read again.
  const k = new Fake({});
  const names = [..."abcdefgh"];
  await Promise.all(
    names.map((n) =>
      recordVsockIsolation(
        k as any,
        { record: {} },
        new Map([[n, { kvm: "yes" as const, vsockOk: true }]]),
        [node(n, `u${n}`)],
        new Map([[n, { why: "none" }]]),
        {},
      ),
    ),
  );
  assert.deepEqual(Object.keys(k.record()).sort(), names);
});

test("M-10: a record that changes at each write is a refusal that names it, not a write with no version", async () => {
  const k = new Fake({});
  k.beforeWrite = () => k.put({ ...k.data! });
  const reads = new Map([["b", { kvm: "yes" as const, vsockOk: true }]]);
  await assert.rejects(
    recordVsockIsolation(k as any, { record: {} }, reads, [node("b", "ub")], new Map([["b", { why: "none" }]]), {}),
    /jr2-system\/jr2-kata-nodes, changed 8 times between jr2's read of it and its write/,
  );
});
