// The cluster's record (ADR-0089): the format, by the operator's own cases, and the write that keeps the change of
// another command.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  CLUSTER_RECORD,
  clusterRecordData,
  NO_RUNTIME_CLASS,
  noClusterRecord,
  parseClusterRecord,
  readClusterRecord,
  runtimeClassesOf,
  updateClusterRecord,
  WRITE_ROUNDS,
  type ClusterRecord,
} from "../src/converge/cluster-record.ts";

type Case = {
  name: string;
  configMap: { data?: Record<string, string>; binaryData?: Record<string, string> } | null;
  record?: ClusterRecord;
  refused?: string;
};
const { cases } = JSON.parse(
  await readFile(new URL("../../operator/testdata/cluster-record.cases.json", import.meta.url), "utf8"),
) as { cases: Case[] };

test("the cases of packages/operator/testdata/cluster-record.cases.json, which the operator reads too", async (t) => {
  assert.ok(cases.length > 10);
  for (const c of cases) {
    await t.test(c.name, () => {
      if (c.refused !== undefined) {
        assert.throws(
          () => parseClusterRecord(c.configMap!),
          (err: Error) => err.message.includes(c.refused!),
        );
        return;
      }
      const record = c.configMap === null ? noClusterRecord() : parseClusterRecord(c.configMap);
      assert.deepEqual(record, c.record);
      assert.deepEqual(parseClusterRecord({ data: clusterRecordData(record) }), record, "jr2 writes what it reads");
      if (record.runtimeClasses.length === 0) assert.deepEqual(runtimeClassesOf(record), [NO_RUNTIME_CLASS]);
    });
  }
});

type Obj = {
  metadata: { name: string; resourceVersion?: string; labels?: object; annotations?: object };
  data?: Record<string, string>;
};
/** A cluster with one ConfigMap, whose write is on the condition of its version. */
function fake(object?: Obj) {
  const kube = {
    object,
    made: [] as string[],
    beforeWrite: undefined as (() => void) | undefined,
    listJson: async <T>(o: { kind: string; namespace?: string; fieldSelector?: string }): Promise<T[]> => {
      assert.deepEqual(
        [o.kind, o.namespace, o.fieldSelector],
        ["configmap", "jr2-system", "metadata.name=jr2-cluster"],
      );
      return (kube.object ? [structuredClone(kube.object)] : []) as T[];
    },
    create: async (o: { manifest: string }): Promise<"created" | "exists"> => {
      const m = JSON.parse(o.manifest) as Obj & { kind: string };
      kube.made.push(`${m.kind}/${m.metadata.name}`);
      if (m.kind === "Namespace") return "exists";
      kube.beforeWrite?.();
      if (kube.object) return "exists";
      kube.object = { ...m, metadata: { ...m.metadata, resourceVersion: "1" } };
      return "created";
    },
    replace: async (o: { manifest: string }): Promise<"replaced" | "changed"> => {
      const m = JSON.parse(o.manifest) as Obj;
      kube.beforeWrite?.();
      const at = kube.object?.metadata.resourceVersion;
      if (at === undefined || m.metadata.resourceVersion !== at) return "changed";
      kube.object = { ...m, metadata: { ...m.metadata, resourceVersion: `${Number(at) + 1}` } };
      return "replaced";
    },
  };
  return kube;
}
const acceptOpen = (r: ClusterRecord): ClusterRecord => ({
  ...r,
  accepted: { ...r.accepted, "node-reach": { level: "open", date: "2026-12-26" } },
});

test("a write makes the record and its namespace when the cluster has none", async () => {
  const kube = fake();
  assert.deepEqual(await updateClusterRecord(kube, acceptOpen, {}), acceptOpen(noClusterRecord()));
  assert.deepEqual(kube.made, ["Namespace/jr2-system", `ConfigMap/${CLUSTER_RECORD}`]);
  assert.deepEqual(kube.object!.data, { version: "1", "accepted.node-reach": "open 2026-12-26" });
});

test("a write keeps what another command wrote between the read and the write, and the object's own metadata", async () => {
  const kube = fake({
    metadata: { name: CLUSTER_RECORD, resourceVersion: "4", labels: { team: "infra" }, annotations: { note: "x" } },
    data: { version: "1", runtimeClasses: "kata-jr2" },
  });
  let once = true;
  kube.beforeWrite = () => {
    if (!once) return;
    once = false;
    kube.object = {
      metadata: { ...kube.object!.metadata, resourceVersion: "5" },
      data: { version: "1", runtimeClasses: "acme-vm\nkata-jr2", "accepted.kernel": "node 2026-12-20" },
    };
  };
  await updateClusterRecord(kube, acceptOpen, {});
  assert.deepEqual(kube.object!.data, {
    version: "1",
    runtimeClasses: "acme-vm\nkata-jr2",
    "accepted.kernel": "node 2026-12-20",
    "accepted.node-reach": "open 2026-12-26",
  });
  assert.deepEqual(kube.object!.metadata.annotations, { note: "x" });
  assert.deepEqual(kube.object!.metadata.labels, { "app.kubernetes.io/managed-by": "jr2", team: "infra" });
});

test("a write that another command always passes is refused, with no record lost", async () => {
  const kube = fake({ metadata: { name: CLUSTER_RECORD, resourceVersion: "1" }, data: { version: "1" } });
  let n = 0;
  kube.beforeWrite = () => {
    kube.object!.metadata.resourceVersion = `${100 + n++}`;
  };
  await assert.rejects(updateClusterRecord(kube, acceptOpen, {}), /changed 8 times/);
  assert.equal(n, WRITE_ROUNDS);
  assert.deepEqual(kube.object!.data, { version: "1" });
});

test("a change that changes nothing writes nothing, and a record that jr2 cannot read is never written over", async () => {
  const kube = fake({ metadata: { name: CLUSTER_RECORD, resourceVersion: "1" }, data: { version: "1" } });
  kube.beforeWrite = () => assert.fail("a write");
  await updateClusterRecord(kube, (r) => r, {});
  kube.object!.data = { version: "2" };
  await assert.rejects(updateClusterRecord(kube, acceptOpen, {}), /jr2-system\/jr2-cluster, is not valid: version/);
  await assert.rejects(readClusterRecord(kube, {}), /is not valid: version/);
});

test("a read that fails is never `no record`", async () => {
  const failing = (text: string) => ({ listJson: () => Promise.reject(new Error(text)) });
  await assert.rejects(readClusterRecord(failing("connection refused"), {}), /connection refused/);
  await assert.rejects(
    readClusterRecord(failing('configmaps is forbidden: User "x" cannot list'), {}),
    /cannot read the cluster's record, the ConfigMap jr2-system\/jr2-cluster .*`list` on ConfigMaps/,
  );
  assert.deepEqual(await readClusterRecord(fake(), {}), noClusterRecord());
});
