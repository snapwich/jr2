// M-1 and M-10 (red-team v0.12.0): jr2's record of the nodes (`jr2-system/jr2-kata-nodes`, ADR-0085).
// Invariant: an entry holds only what a read of THIS node saw, as the node is now (its uid and its kernel version), and
// a write of the record loses no entry of another command. What a Trial showed is a Proof on the node, which is bound to
// the same two facts (proofs.test.ts).
// Each test runs the real `recordNodes` / `planKata` with a fake cluster that keeps the record with a resourceVersion,
// as the API does. An entry is bound to the node's uid and kernel version, NOT to its boot (report 7.10, M-1).
import assert from "node:assert/strict";
import { test } from "node:test";
import { planKata } from "../src/converge/kata-install.ts";
import { KATA_RECORD, NODE_READ_PREFIX, recordNodes, type NodeFacts } from "../src/converge/node-read.ts";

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
  }
  async createObject(o: { manifest: string }) {
    const m = JSON.parse(o.manifest) as Json;
    const pod = { ...m, metadata: { ...m.metadata, uid: `pod-${m.metadata.name}` } };
    this.pods.set(m.metadata.name, pod);
    return pod;
  }
  async getJson(o: { kind: string; name: string }) {
    if (o.kind !== "pod" || !this.pods.has(o.name)) return undefined;
    return {
      ...this.pods.get(o.name),
      status: { phase: "Succeeded", containerStatuses: [{ state: { terminated: { message: readLine } } }] },
    };
  }
  async listJson(o: { kind: string }) {
    if (o.kind !== "configmap" || this.data === undefined) return [];
    return [{ metadata: { name: KATA_RECORD, resourceVersion: String(this.version) }, data: this.data }];
  }
  async deleteObject() {}
  /** The entries of the record. */
  record(): Record<string, NodeFacts> {
    return Object.fromEntries(Object.entries(this.data ?? {}).map(([k, v]) => [k, JSON.parse(v)]));
  }
}
const node = (name: string, uid: string, more: Json = {}) =>
  ({ metadata: { name, uid }, status: { nodeInfo: { bootID: "boot-1", kernelVersion: "6.6.0", ...more } } }) as any;
const prior = (more: Json): NodeFacts =>
  ({
    kvm: "yes",
    vsockOk: true,
    vsock: [],
    at: "2026-01-01T00:00:00.000Z",
    firstPidNamespace: true,
    ...more,
  }) as NodeFacts;

const read = (k: Fake, nodes: Json[]) => recordNodes(k as any, { nodes: nodes as any, image: "i", pollMs: 1 });

test("M-1: an entry of another node, of no node, or of the kernel before gives nothing to the entry of the node as it is now (recordNodes)", async () => {
  for (const was of [
    { kernel: "6.6.0" },
    { uid: "other", kernel: "6.6.0" },
    { uid: "u", kernel: "7.0.1" },
    { uid: "u" },
  ]) {
    const k = new Fake({ a: prior(was) });
    await read(k, [node("a", "u")]);
    const got = k.record().a!;
    // This read answered nothing of the PID namespace, so the entry does not have it.
    assert.equal(got.firstPidNamespace, undefined, JSON.stringify(was));
    assert.equal(got.uid, "u");
    assert.equal(got.kernel, "6.6.0");
  }
});

test("M-1c: a node with another kernel is not read from the record of the earlier kernel (planKata)", async () => {
  const plan = async (kube: Fake, more: Json = {}) =>
    (await planKata(kube as any, { nodes: [node("a", "u", more)], manifest: { version: "x" } as any })).read.a;
  const kube = new Fake({ a: prior({ uid: "u", kernel: "6.6.0" }) });
  assert.equal(await plan(kube, { kernelVersion: "6.12.0" }), undefined, "another kernel");
  assert.equal(await plan(new Fake({ a: prior({ uid: "u" }) })), undefined, "an entry with no kernel");
  // The entry is bound to the uid and the kernel, not to the boot: a restart on the same kernel keeps it.
  assert.equal((await plan(kube, { bootID: "boot-2" }))?.firstPidNamespace, true, "another boot on the same kernel");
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
  await read(k, [node("b", "ub")]);
  assert.deepEqual(Object.keys(k.record()).sort(), ["a", "b", "c"]);
});

test("M-10: eight commands that write the record at one time each write their entry", async () => {
  // All of them read the same version, so one write is taken in each round and the others read again.
  const k = new Fake({});
  const names = [..."abcdefgh"];
  await Promise.all(names.map((n) => read(k, [node(n, `u${n}`)])));
  assert.deepEqual(Object.keys(k.record()).sort(), names);
});

test("M-10: a record that changes at each write is a refusal that names it, not a write with no version", async () => {
  const k = new Fake({});
  k.beforeWrite = () => k.put({ ...k.data! });
  await assert.rejects(
    read(k, [node("b", "ub")]),
    /jr2-system\/jr2-kata-nodes, changed 8 times between jr2's read of it and its write/,
  );
});
