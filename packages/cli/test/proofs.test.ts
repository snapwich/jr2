// The Proofs of a node (ADR-0089): the format, by the operator's own cases, and the write that keeps the Proofs of
// another command.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { noClusterRecord, type Accepted } from "../src/converge/cluster-record.ts";
import {
  dropProofs,
  needsOf,
  proofLabel,
  proofsOf,
  PROOFS_ANNOTATION,
  unmetNeeds,
  workspaceKindOf,
  writeProofs,
  type Need,
  type ProofChange,
  type ProofKey,
  type ProofNode,
  type ProofValue,
} from "../src/converge/proofs.ts";

const file = JSON.parse(
  await readFile(new URL("../../operator/testdata/proofs.cases.json", import.meta.url), "utf8"),
) as {
  annotation: string;
  keys: Array<{ requirement: ProofKey; runtimeClass: string; key: string }>;
  nodes: Array<{
    name: string;
    uid: string;
    kernelVersion: string;
    labels: Record<string, string>;
    annotation?: object;
    annotationText?: string;
    proofs: Record<string, Record<string, string>>;
  }>;
  needs: Array<{
    name: string;
    accepted: Record<string, string>;
    docker: boolean;
    repoSlot: boolean;
    userContainer: boolean;
    needs: Need[];
  }>;
};

/** The Proofs that count, as RuntimeClass, Requirement and Level. */
const levels = (node: ProofNode): Record<string, Record<string, string>> =>
  Object.fromEntries(
    [...proofsOf(node)].map(([rc, of]) => [rc, Object.fromEntries([...of].map(([r, p]) => [r, p.level]))]),
  );

test("the cases of packages/operator/testdata/proofs.cases.json, which the operator reads too", async (t) => {
  assert.equal(file.annotation, PROOFS_ANNOTATION);
  for (const k of file.keys) assert.equal(proofLabel(k.requirement, k.runtimeClass), k.key);
  assert.ok(file.nodes.length > 10 && file.needs.length > 5);
  for (const c of file.nodes) {
    await t.test(c.name, () => {
      const text = c.annotationText ?? (c.annotation && JSON.stringify(c.annotation));
      const node: ProofNode = {
        metadata: {
          name: "node-1",
          uid: c.uid,
          labels: c.labels,
          ...(text !== undefined ? { annotations: { [PROOFS_ANNOTATION]: text } } : {}),
        },
        status: { nodeInfo: { kernelVersion: c.kernelVersion } },
      };
      assert.deepEqual(levels(node), c.proofs);
    });
  }
  for (const c of file.needs) {
    await t.test(c.name, () => {
      const accepted = Object.fromEntries(
        Object.entries(c.accepted).map(([r, level]) => [r, { level, date: "2026-12-20" } as Accepted]),
      );
      // As the walk of a Machine gives it, also with the User Container, which has no part in the rule.
      const kind = workspaceKindOf({
        ...(c.docker ? { docker: true as const } : {}),
        ...(c.repoSlot ? {} : { noSlot: true as const }),
        ...(c.userContainer ? { userContainer: true as const } : {}),
      });
      assert.deepEqual(needsOf({ ...noClusterRecord(), accepted }, kind), c.needs);
    });
  }
});

const AT = "2026-12-26T10:15:30.123Z";
const KATA = "kata-jr2";
const p = (requirement: ProofKey, level: ProofValue, runtimeClass = KATA) => ({
  runtimeClass,
  requirement,
  level,
  at: AT,
});
const change = (over: Partial<ProofChange> = {}): ProofChange => ({
  node: "n1",
  uid: "u1",
  kernel: "6.12.0",
  proven: [],
  taken: [],
  ...over,
});

/** A cluster with one node, whose patch is on the condition of its version. */
function fake(over: { uid?: string; kernel?: string; labels?: Record<string, string>; annotation?: string } = {}) {
  const kube = {
    node: {
      metadata: {
        name: "n1",
        uid: over.uid ?? "u1",
        resourceVersion: "1",
        labels: { "kubernetes.io/arch": "amd64", ...over.labels } as Record<string, string>,
        annotations: { other: "kept", ...(over.annotation ? { [PROOFS_ANNOTATION]: over.annotation } : {}) } as Record<
          string,
          string
        >,
      },
      status: { nodeInfo: { kernelVersion: over.kernel ?? "6.12.0" } },
    } as
      | (ProofNode & { metadata: { labels: Record<string, string>; annotations: Record<string, string> } })
      | undefined,
    patches: 0,
    beforePatch: undefined as (() => void) | undefined,
    listJson: async <T>(o: { kind: string; fieldSelector?: string }): Promise<T[]> => {
      assert.deepEqual([o.kind, o.fieldSelector], ["node", "metadata.name=n1"]);
      return (kube.node ? [structuredClone(kube.node)] : []) as T[];
    },
    patchMeta: async (o: {
      kind: string;
      name: string;
      resourceVersion: string;
      labels?: Record<string, string | null>;
      annotations?: Record<string, string | null>;
    }): Promise<"patched" | "changed"> => {
      kube.patches++;
      kube.beforePatch?.();
      const m = kube.node?.metadata;
      if (m === undefined || o.resourceVersion !== m.resourceVersion) return "changed";
      for (const key of ["labels", "annotations"] as const) {
        for (const [k, v] of Object.entries(o[key] ?? {})) {
          if (v === null) delete m[key][k];
          else m[key][k] = v;
        }
      }
      m.resourceVersion = `${Number(m.resourceVersion) + 1}`;
      return "patched";
    },
  };
  return kube;
}

test("a write gives the labels and the annotation that count, and touches nothing else of the node", async () => {
  const kube = fake();
  const proven = [p("fence", "full"), p("node-reach", "no-listeners"), p("fence", "full", "no_runtime_class")];
  assert.equal(await writeProofs(kube, change({ proven }), {}), "written");
  assert.deepEqual(levels(kube.node!), {
    [KATA]: { fence: "full", "node-reach": "no-listeners" },
    no_runtime_class: { fence: "full" },
  });
  assert.deepEqual(kube.node!.metadata.labels, {
    "kubernetes.io/arch": "amd64",
    "fence.proof.jr2.dev.node-restriction.kubernetes.io/kata-jr2": "full",
    "node-reach.proof.jr2.dev.node-restriction.kubernetes.io/kata-jr2": "no-listeners",
    "fence.proof.jr2.dev.node-restriction.kubernetes.io/no_runtime_class": "full",
  });
  assert.deepEqual(JSON.parse(kube.node!.metadata.annotations[PROOFS_ANNOTATION]!), {
    version: 1,
    uid: "u1",
    kernel: "6.12.0",
    proofs: {
      [KATA]: { fence: { level: "full", at: AT }, "node-reach": { level: "no-listeners", at: AT } },
      no_runtime_class: { fence: { level: "full", at: AT } },
    },
  });
  assert.equal(kube.node!.metadata.annotations.other, "kept");
});

test("a Trial that fails takes its Proof away and keeps the others; the last one takes the annotation too", async () => {
  const kube = fake();
  await writeProofs(kube, change({ proven: [p("fence", "full"), p("kernel", "own")] }), {});
  await writeProofs(kube, change({ taken: [{ runtimeClass: KATA, requirement: "kernel" }] }), {});
  assert.deepEqual(levels(kube.node!), { [KATA]: { fence: "full" } });
  assert.ok(!("kernel.proof.jr2.dev.node-restriction.kubernetes.io/kata-jr2" in kube.node!.metadata.labels));
  await writeProofs(kube, change({ taken: [{ runtimeClass: KATA, requirement: "fence" }] }), {});
  assert.deepEqual(kube.node!.metadata.labels, { "kubernetes.io/arch": "amd64" });
  assert.deepEqual(kube.node!.metadata.annotations, { other: "kept" });
  const { patches } = kube;
  assert.equal(
    await writeProofs(kube, change({ taken: [{ runtimeClass: KATA, requirement: "fence" }] }), {}),
    "written",
  );
  assert.equal(kube.patches, patches, "nothing to change: no write");
});

test("a write keeps the Proof that another command wrote, and the one that it took away stays away", async () => {
  const kube = fake();
  await writeProofs(kube, change({ proven: [p("kernel", "own"), p("limits", "full")] }), {});
  kube.beforePatch = () => {
    kube.beforePatch = undefined;
    // Another converge: `privilege` proven, and `limits` taken away, on the version before this write.
    const m = kube.node!.metadata;
    const a = JSON.parse(m.annotations[PROOFS_ANNOTATION]!) as { proofs: Record<string, Record<string, object>> };
    a.proofs[KATA]!.privilege = { level: "full", at: AT };
    delete a.proofs[KATA]!.limits;
    m.annotations[PROOFS_ANNOTATION] = JSON.stringify(a);
    m.labels["privilege.proof.jr2.dev.node-restriction.kubernetes.io/kata-jr2"] = "full";
    delete m.labels["limits.proof.jr2.dev.node-restriction.kubernetes.io/kata-jr2"];
    m.resourceVersion = "50";
  };
  assert.equal(await writeProofs(kube, change({ proven: [p("fence", "full")] }), {}), "written");
  assert.deepEqual(levels(kube.node!), { [KATA]: { kernel: "own", privilege: "full", fence: "full" } });
});

test("Proofs of another kernel do not come back with a new Proof: their labels go", async () => {
  const kube = fake();
  await writeProofs(kube, change({ proven: [p("fence", "full"), p("kernel", "own")] }), {});
  kube.node!.status!.nodeInfo!.kernelVersion = "6.13.0";
  assert.deepEqual(levels(kube.node!), {});
  await writeProofs(kube, change({ kernel: "6.13.0", proven: [p("fence", "full")] }), {});
  assert.deepEqual(levels(kube.node!), { [KATA]: { fence: "full" } });
  assert.ok(!("kernel.proof.jr2.dev.node-restriction.kubernetes.io/kata-jr2" in kube.node!.metadata.labels));
});

test("a label that no entry backs is taken away and is no Proof after a write", async () => {
  const kube = fake({
    labels: { "kernel.proof.jr2.dev.node-restriction.kubernetes.io/kata-jr2": "own" },
    annotation: "not jr2's",
  });
  await writeProofs(kube, change({ proven: [p("fence", "full")] }), {});
  assert.deepEqual(levels(kube.node!), { [KATA]: { fence: "full" } });
  assert.ok(!("kernel.proof.jr2.dev.node-restriction.kubernetes.io/kata-jr2" in kube.node!.metadata.labels));
});

test("a node that is not the one that the Trials saw gets no Proof", async () => {
  const proven = [p("fence", "full")];
  for (const other of [{ uid: "u2" }, { kernel: "6.13.0" }]) {
    const kube = fake(other);
    assert.equal(await writeProofs(kube, change({ proven }), {}), "changed");
    assert.equal(kube.patches, 0);
  }
  const kube = fake();
  kube.beforePatch = () => {
    kube.node!.status!.nodeInfo!.kernelVersion = "6.13.0";
    kube.node!.metadata.resourceVersion = "9";
  };
  assert.equal(
    await writeProofs(kube, change({ proven }), {}),
    "changed",
    "it restarted between the read and the write",
  );
  assert.deepEqual(levels(kube.node!), {});
  kube.node = undefined;
  assert.equal(await writeProofs(kube, change({ proven }), {}), "gone");
});

test("a write that jr2 may not make names the node, the right and the admin's command; a bad Proof is never written", async () => {
  const kube = fake();
  kube.beforePatch = () => {
    throw new Error('nodes "n1" is forbidden');
  };
  await assert.rejects(
    writeProofs(kube, change({ proven: [p("fence", "full")] }), {}),
    /node n1: nodes "n1" is forbidden.*`patch` on nodes.*jr2 cluster prove/,
  );
  kube.beforePatch = () => assert.fail("a write");
  for (const bad of [p("kernel", "full"), p("fence", "full", "Kata_JR2"), { ...p("fence", "full"), at: "today" }]) {
    await assert.rejects(writeProofs(kube, change({ proven: [bad] }), {}), /jr2 defect/);
  }
});

test("unmetNeeds: a Level that is not one of the need's is unmet, and so is no Proof", () => {
  const needs = needsOf(noClusterRecord());
  const at = AT;
  const all = new Map<ProofKey, { level: ProofValue; at: string }>([
    ["fence", { level: "full", at }],
    ["kernel", { level: "own", at }],
    ["node-reach", { level: "no-listeners", at }],
    ["limits", { level: "full", at }],
    ["work", { level: "full", at }],
  ]);
  assert.deepEqual(
    unmetNeeds(needs, all).map((n) => n.requirement),
    ["node-reach"],
  );
  assert.equal(unmetNeeds(needs, undefined).length, needs.length);
});

test("a new Proof of the kernel, where none counted, takes away each older Proof of its RuntimeClass: they were of another kernel (ADR-0085)", async () => {
  const older = [p("node-reach", "isolated"), p("fence", "full"), p("limits", "full"), p("work", "full")];
  const withDocker = [...older, p("privilege", "full"), p("docker", "full")];
  const kube = fake();
  await writeProofs(kube, change({ proven: [...withDocker, p("fence", "full", "other")] }), {});
  const open = { ...noClusterRecord(), accepted: { "node-reach": { level: "open", date: "2026-12-26" } } } as const;
  const serves = () => unmetNeeds(needsOf(open), proofsOf(kube.node!).get(KATA)).length === 0;
  assert.ok(!serves(), "no Proof of the kernel");
  await writeProofs(kube, change({ proven: [p("kernel", "own")] }), {});
  assert.deepEqual(levels(kube.node!), { [KATA]: { kernel: "own" }, other: { fence: "full" } });
  assert.ok(!serves(), "the early write alone places no Sandbox");
  // One write with the others is of one run, and a kernel that is proven again takes nothing away.
  await writeProofs(kube, change({ proven: older }), {});
  assert.ok(serves());
  await writeProofs(kube, change({ proven: [p("kernel", "own")] }), {});
  assert.ok(serves());
  const both = fake();
  await writeProofs(both, change({ proven: [p("kernel", "own"), ...older] }), {});
  assert.deepEqual(levels(both.node!)[KATA], levels(kube.node!)[KATA]);
});

test("dropProofs takes off each Proof and each label of a RuntimeClass that is not kept, also one that does not count", async () => {
  const kube = fake();
  const own = [p("kernel", "own"), p("kernel", "own", "other"), p("fence", "full", "old")];
  await writeProofs(kube, change({ proven: own }), {});
  assert.equal(await dropProofs(kube, { node: "n1", kept: ["other"] }), "written");
  assert.deepEqual(levels(kube.node!), { other: { kernel: "own" } });
  assert.deepEqual(
    Object.keys(kube.node!.metadata.labels).filter((k) => k.includes("proof")),
    ["kernel.proof.jr2.dev.node-restriction.kubernetes.io/other"],
  );
  // The policy and the kubelet read the label alone. So it goes with no annotation, with another kernel, and with no kernel.
  const label = { "kernel.proof.jr2.dev.node-restriction.kubernetes.io/kata-jr2": "own" };
  for (const over of [{ labels: label }, { labels: label, kernel: "" }, { labels: label, uid: "", annotation: "{}" }]) {
    const bare = fake(over);
    await dropProofs(bare, { node: "n1", kept: [] });
    assert.deepEqual(bare.node!.metadata.labels, { "kubernetes.io/arch": "amd64" });
    assert.deepEqual(bare.node!.metadata.annotations, { other: "kept" });
  }
  // The version of the read: a Proof that another command wrote in between goes too.
  const late = fake({ labels: label });
  late.beforePatch = () => {
    late.beforePatch = undefined;
    late.node!.metadata.labels["fence.proof.jr2.dev.node-restriction.kubernetes.io/kata-jr2"] = "full";
    late.node!.metadata.resourceVersion = "7";
  };
  await dropProofs(late, { node: "n1", kept: [] });
  assert.deepEqual(late.node!.metadata.labels, { "kubernetes.io/arch": "amd64" });
  late.node = undefined;
  assert.equal(await dropProofs(late, { node: "n1", kept: [] }), "gone");
});

test("the Proof of a query pod goes with query_pod alone, and no other Proof does (ADR-0089)", async () => {
  const query = { ...p("kernel", "own"), requirement: "query", level: "full", runtimeClass: "query_pod" } as const;
  const k = fake();
  await writeProofs(k as never, change({ proven: [query] }), {});
  assert.equal(k.node!.metadata.labels["query.proof.jr2.dev.node-restriction.kubernetes.io/query_pod"], "full");
  for (const wrong of [
    { ...query, runtimeClass: KATA },
    { ...query, runtimeClass: "no_runtime_class" },
    p("fence", "full", "query_pod"),
  ]) {
    await assert.rejects(writeProofs(k as never, change({ proven: [wrong] }), {}), /is no Proof for/);
  }
});
