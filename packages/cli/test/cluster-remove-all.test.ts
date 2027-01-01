// `jr2 cluster remove` for the whole cluster (ADR-0019, ADR-0089): it reads no Instance, refuses while one exists, removes
// each part of jr2 that belongs to the cluster, and keeps and names the parts of another owner.

import assert from "node:assert/strict";
import { test } from "node:test";
import { cluster } from "../src/commands/cluster.ts";
import type { BuildPort } from "../src/converge/build.ts";
import { KIT_VERSION } from "../src/converge/deploy.ts";
import { KATA_NODE_LABEL, KATA_RUNTIME_CLASS, kataManifest } from "../src/converge/kata-install.ts";
import type { NodeObject } from "../src/converge/nodes.ts";
import type { TrialResult } from "../src/converge/requirements.ts";
import { recordProofs } from "../src/converge/trials.ts";
import type { KubeAdmin } from "../src/kube.ts";
import type { Io } from "../src/output.ts";

type Json = Record<string, any>;
type Obj = Json & { metadata: Json & { name: string; namespace?: string; labels?: Json; annotations?: Json } };
const KATA = (await kataManifest()).version;
const KERNEL = "kernel.proof.jr2.dev.node-restriction.kubernetes.io/kata-jr2";
const QUERY = "query.proof.jr2.dev.node-restriction.kubernetes.io/query_pod";
const AGENT_SANDBOX = "sandboxes.agents.x-k8s.io";

/** A cluster that holds its objects by kind, and deletes what it is told to. `order` is each delete and each patch. */
class Cluster {
  objects = new Map<string, Obj>();
  order: string[] = [];
  nodes: Obj[] = [];
  /** kata-deploy's cleanup ends Failed, and takes no label off. */
  cleanupFails = false;
  failing?: (verb: string, kind: string) => string | undefined;
  /** Runs before each list, with its kind and how many of that kind came before. */
  onList?: (kind: string, before: number) => Promise<void> | void;
  private lists = new Map<string, number>();
  add(kind: string, name: string, more: Json = {}, namespace = ""): this {
    const { metadata, ...rest } = more;
    this.objects.set(`${namespace}/${kind}/${name}`, {
      metadata: { name, ...(namespace ? { namespace } : {}), resourceVersion: "1", ...metadata },
      ...rest,
    } as Obj);
    return this;
  }
  has = (key: string) => this.objects.has(key);
  node(name: string, labels: Json = {}, more: Json = {}): this {
    this.nodes.push({
      metadata: { name, uid: `u-${name}`, resourceVersion: "1", labels: { ...labels }, annotations: {} },
      status: { nodeInfo: { kernelVersion: "6.6.87" } },
      ...more,
    });
    return this;
  }
  proofs = () => this.nodes.flatMap((n) => Object.keys(n.metadata.labels!).filter((l) => l.includes(".proof.")));
  private check(verb: string, kind: string) {
    const why = this.failing?.(verb, kind);
    if (why !== undefined) throw new Error(why);
  }
  async listJson(o: {
    kind: string;
    selector?: string;
    fieldSelector?: string;
    namespace?: string;
    allNamespaces?: boolean;
  }) {
    const before = this.lists.get(o.kind) ?? 0;
    this.lists.set(o.kind, before + 1);
    await this.onList?.(o.kind, before);
    this.check("list", o.kind);
    if (o.kind === "pod") assert.ok(o.allNamespaces || o.selector, "the pods of each namespace");
    const all =
      o.kind === "node" ? this.nodes : [...this.objects].filter(([k]) => k.split("/")[1] === o.kind).map(([, v]) => v);
    const labels = (v: Obj) => v.metadata.labels ?? {};
    return structuredClone(
      all.filter(
        (v) =>
          (o.fieldSelector === undefined || o.fieldSelector === `metadata.name=${v.metadata.name}`) &&
          (o.namespace === undefined || v.metadata.namespace === o.namespace) &&
          (o.selector ?? "").split(",").every((s) => {
            if (s === "") return true;
            if (s.startsWith("!")) return !(s.slice(1) in labels(v));
            const [key, value] = s.split("=");
            return value === undefined ? key! in labels(v) : labels(v)[key!] === value;
          }),
      ),
    );
  }
  async getJson(o: { kind: string; name: string; namespace?: string }) {
    return this.objects.get(`${o.namespace ?? ""}/${o.kind}/${o.name}`);
  }
  async deleteObject(o: { kind: string; name: string; namespace?: string }) {
    this.check("delete", o.kind);
    this.order.push(`${o.kind}/${o.name}`);
    this.objects.delete(`${o.namespace ?? ""}/${o.kind}/${o.name}`);
  }
  async deleteManifest({ manifest }: { manifest: string }) {
    this.check("delete", "manifest");
    if (!manifest.trimStart().startsWith("{")) {
      this.order.push("operator manifest");
      for (const k of [...this.objects.keys()]) if (k.startsWith("jr2-system/")) this.objects.delete(k);
      this.objects.delete("/namespace/jr2-system");
      return;
    }
    for (const i of JSON.parse(manifest).items as Obj[]) {
      if (i.kind === "RuntimeClass") this.objects.delete(`/runtimeclass/${i.metadata.name}`);
    }
    this.order.push("kata manifest");
  }
  async apply({ manifest }: { manifest: string }) {
    const job = (JSON.parse(manifest).items as Obj[]).find((i) => i.kind === "Job")!;
    assert.match(job.metadata.name, /^kata-deploy-cleanup/, "the one apply is kata-deploy's cleanup");
    this.order.push("kata cleanup");
    if (!this.cleanupFails) for (const n of this.nodes) delete n.metadata.labels![KATA_NODE_LABEL];
    const type = this.cleanupFails ? "Failed" : "Complete";
    this.add("job", job.metadata.name, { status: { conditions: [{ type, status: "True" }] } }, "kube-system");
  }
  async patchMeta(o: { name: string; labels?: Json; annotations?: Json }) {
    this.check("patch", "node");
    this.order.push(`node/${o.name}`);
    const { metadata } = this.nodes.find((n) => n.metadata.name === o.name)!;
    for (const part of ["labels", "annotations"] as const) {
      for (const [k, v] of Object.entries(o[part] ?? {})) {
        if (v === null) delete metadata[part]![k];
        else metadata[part]![k] = v;
      }
    }
    return "patched" as const;
  }
  context = async () => "kind-test";
  create = async () => assert.fail("a removal creates nothing") as never;
  replace = async () => assert.fail("a removal writes no record") as never;
  logs = async () => "";
  async run(args: string[] = [], opts: { confirm?: boolean } = {}) {
    const err: string[] = [];
    const asked: string[] = [];
    const swept: string[] = [];
    const io: Io = {
      stdout: () => {},
      stderr: (s) => void err.push(s),
      env: {},
      cwd: "/",
      kubeAdmin: this as unknown as KubeAdmin,
      build: {
        hostImages: async () => (swept.push("host"), this.order.push("sweep"), []),
        nodeImages: async () => (swept.push("node"), []),
      } as unknown as BuildPort,
      confirm: async (q) => (asked.push(q), opts.confirm !== false),
    };
    const code = await cluster(["remove", ...args], io);
    return { code, text: err.join("\n"), asked, swept };
  }
}

/** What `jr2 cluster init` leaves on a cluster where no Instance was deployed. */
const initialized = () => {
  const c = new Cluster()
    .add("namespace", "jr2-system")
    .add("configmap", "jr2-cluster", { data: { version: "1", runtimeClasses: KATA_RUNTIME_CLASS } }, "jr2-system")
    .add("configmap", "jr2-kata-nodes", {}, "jr2-system")
    .add("runtimeclass", KATA_RUNTIME_CLASS, { metadata: { annotations: { "jr2.dev/kata": KATA } } })
    .node("a", { [KATA_NODE_LABEL]: "true", [KERNEL]: "own", [QUERY]: "full" })
    .node("b", { pool: "b", [QUERY]: "full" });
  for (const name of ["jr2-operator-boundary", "jr2-sandbox-privileged"]) {
    for (const kind of ["validatingadmissionpolicy", "validatingadmissionpolicybinding"]) {
      c.add(kind, name, { metadata: { labels: { "jr2.dev/version": KIT_VERSION } } });
    }
  }
  return c;
};
const managed = { metadata: { labels: { "app.kubernetes.io/managed-by": "jr2" } } };
/** The same, after an Instance came and went. */
const used = () =>
  initialized()
    .add(
      "deployment",
      "jr2-controller-manager",
      { metadata: { labels: { "jr2.dev/version": KIT_VERSION } } },
      "jr2-system",
    )
    .add("customresourcedefinition", AGENT_SANDBOX, {
      metadata: { annotations: { "jr2.dev/agent-sandbox": "v0.0.1" } },
    })
    .add("priorityclass", "jr2-control", managed)
    .add("priorityclass", "jr2-sandbox", managed);

test("after jr2 cluster init alone, with no Instance and from any folder, it removes each part, the record and the Proofs first and Kata last", async () => {
  const c = initialized();
  const { code, text, asked, swept } = await c.run();
  assert.equal(code, 0, text);
  assert.deepEqual(asked, [
    "run this plan on context kind-test? It removes jr2 from the cluster, and restarts containerd on a",
  ]);
  assert.deepEqual(c.order, [
    "configmap/jr2-cluster",
    "configmap/jr2-kata-nodes",
    "node/a",
    "node/b",
    "validatingadmissionpolicybinding/jr2-sandbox-privileged",
    "validatingadmissionpolicy/jr2-sandbox-privileged",
    "validatingadmissionpolicybinding/jr2-sandbox-created-once",
    "validatingadmissionpolicy/jr2-sandbox-created-once",
    "operator manifest",
    "validatingadmissionpolicybinding/jr2-operator-boundary",
    "validatingadmissionpolicy/jr2-operator-boundary",
    "job/kata-deploy-cleanup-dispatcher",
    "kata cleanup",
    "kata manifest",
    "kata manifest",
    "sweep",
  ]);
  assert.deepEqual(
    [...c.objects.keys()].filter((k) => !k.includes("/job/")),
    [],
  );
  assert.deepEqual(c.proofs(), []);
  assert.deepEqual(swept, ["host", "node"]);
  const again = await c.run();
  assert.equal(again.code, 0);
  assert.match(again.text, /kind-test has no part of jr2 to remove/);
  assert.deepEqual(again.asked, []);
});

test("after an Instance, the operator, the agent-sandbox and the PriorityClasses that jr2 made go too; the plan names each", async () => {
  const c = used().add("priorityclass", "theirs", {});
  const { code, text } = await c.run();
  assert.equal(code, 0, text);
  for (const line of [
    /1\. removes the cluster's record jr2-system\/jr2-cluster \(.*each lower Level that its admin accepted\), and each Proof on each node \(a, b\)/,
    /removes the admission policies jr2-operator-boundary, jr2-sandbox-privileged/,
    /removes the agent-sandbox v0\.0\.1 that jr2 installed/,
    /the operator v.* and jr2's CRDs workspaces\.jr2\.dev, commands\.jr2\.dev and functions\.jr2\.dev, which deletes each Workspace/,
    /removes the PriorityClasses jr2-control, jr2-sandbox/,
    /removes the Kata Containers that jr2 cluster init installed on a, .* restarts containerd .*\/opt\/kata/,
  ]) {
    assert.match(text, line);
  }
  assert.deepEqual(
    [...c.objects.keys()].filter((k) => !k.includes("/job/")),
    ["/priorityclass/theirs"],
  );
  assert.ok(c.order.indexOf(`customresourcedefinition/${AGENT_SANDBOX}`) < c.order.indexOf("operator manifest"));
  assert.equal(c.order.at(-1), "sweep", "the images go when no pod names them");
});

test("a no changes nothing", async () => {
  const c = used();
  const { code, text } = await c.run([], { confirm: false });
  assert.equal(code, 1);
  assert.match(text, /aborted — nothing was changed/);
  assert.deepEqual(c.order, []);
});

test("it refuses while a namespace has the Instance label, names each one and changes nothing, with no flag that overrides it; a Trial's namespace is no Instance, and goes", async () => {
  const c = used()
    .add("namespace", "rt-d-inst", { metadata: { labels: { "jr2.dev/instance": "docker-instance" } } })
    .add("namespace", "team-b", { metadata: { labels: { "jr2.dev/instance": "team-b" } } })
    .add("namespace", "jr2-trial-x", { metadata: { labels: { "jr2.dev/instance": "x", "jr2.dev/trial": "x" } } });
  for (const args of [[], ["--yes"], ["--keep-kata", "--yes"]]) {
    const { code, text, asked } = await c.run(args);
    assert.equal(code, 1);
    assert.match(
      text,
      /^refusing: .* and Instances are there: namespace "rt-d-inst" \(instance "docker-instance"\), namespace "team-b" \(instance "team-b"\)\. Remove each of them first with jr2 down in its folder\. .* Nothing was changed\./,
    );
    assert.deepEqual([asked, c.order], [[], []]);
  }
  for (const name of ["rt-d-inst", "team-b"]) c.objects.delete(`/namespace/${name}`);
  assert.equal((await c.run()).code, 0);
  assert.ok(!c.has("/namespace/jr2-trial-x"));
  // A list that the cluster refuses is a refusal too.
  const blind = used();
  blind.failing = (_, kind) => (kind === "namespace" ? 'namespaces is forbidden: User "dev"' : undefined);
  const no = await blind.run(["--yes"]);
  assert.equal(no.code, 1);
  assert.match(
    no.text,
    /cannot list the namespaces of kind-test \(namespaces is forbidden.*cannot know that no jr2 Instance/,
  );
  assert.deepEqual(blind.order, []);
});

test("an operator with no version label is the admin's: it stays with its namespace, the policy that bounds it and its PriorityClass (ADR-0001, ADR-0060)", async () => {
  const c = used().add("deployment", "jr2-controller-manager", {}, "jr2-system");
  const { code, text } = await c.run();
  assert.equal(code, 0, text);
  assert.match(
    text,
    /keeps the operator, which jr2 did not install .* jr2-system, .* jr2-operator-boundary .* jr2-control/,
  );
  assert.doesNotMatch(text, /removes .*(jr2-operator-boundary|jr2-control|workspaces\.jr2\.dev)/);
  assert.ok(!c.order.includes("operator manifest"));
  assert.deepEqual([...c.objects.keys()].filter((k) => !k.includes("/job/")).sort(), [
    "/namespace/jr2-system",
    "/priorityclass/jr2-control",
    "/validatingadmissionpolicy/jr2-operator-boundary",
    "/validatingadmissionpolicybinding/jr2-operator-boundary",
    "jr2-system/deployment/jr2-controller-manager",
  ]);
});

test("a Kata and an agent-sandbox of another owner, and a PriorityClass with no label of jr2, stay", async () => {
  const c = used()
    .add("runtimeclass", KATA_RUNTIME_CLASS, {})
    .add("customresourcedefinition", AGENT_SANDBOX, {})
    .add("priorityclass", "jr2-sandbox", {});
  const { code, text, asked } = await c.run();
  assert.equal(code, 0, text);
  assert.match(text, /keeps the agent-sandbox, which jr2 did not install\n/);
  assert.match(text, /keeps the Kata Containers, which jr2 did not install\n/);
  assert.doesNotMatch(asked[0]!, /containerd/);
  assert.ok(!c.order.some((o) => o.includes("kata cleanup")));
  for (const k of [
    `/runtimeclass/${KATA_RUNTIME_CLASS}`,
    `/customresourcedefinition/${AGENT_SANDBOX}`,
    "/priorityclass/jr2-sandbox",
  ]) {
    assert.ok(c.has(k), k);
  }
});

test("jr2's agent-sandbox keeps its CRD and its controller while the cluster has a Sandbox of another owner (ADR-0019)", async () => {
  const c = used().add(AGENT_SANDBOX, "theirs", {}, "team");
  const { code, text } = await c.run();
  assert.equal(code, 0, text);
  assert.ok(c.has(`/customresourcedefinition/${AGENT_SANDBOX}`));
  assert.ok(!c.order.includes("namespace/agent-sandbox-system"));
  assert.match(text, /warning: the cluster has Sandboxes of another owner \(team\/theirs\)/);
});

test("--keep-kata removes the rest, restarts nothing, and takes each Proof; it takes no -l and no --runtime-class", async () => {
  const c = used().add("pod", "theirs", { spec: { runtimeClassName: KATA_RUNTIME_CLASS, nodeName: "a" } }, "team");
  const { code, text, asked } = await c.run(["--keep-kata"]);
  assert.equal(code, 0, text);
  assert.match(text, /keeps jr2's Kata Containers \(--keep-kata\)/);
  assert.doesNotMatch(asked[0]!, /containerd/);
  assert.ok(c.has(`/runtimeclass/${KATA_RUNTIME_CLASS}`));
  assert.equal(c.nodes[0]!.metadata.labels![KATA_NODE_LABEL], "true");
  assert.deepEqual([c.proofs(), c.has("/namespace/jr2-system")], [[], false]);
  assert.match((await c.run(["--keep-kata"])).text, /no part of jr2 to remove/);
  for (const more of [
    ["-l", "pool=b"],
    ["--runtime-class", "other"],
  ]) {
    await assert.rejects(c.run(["--keep-kata", ...more]), /--keep-kata is of the removal of the whole cluster/);
  }
});

test("a part of a newer jr2 is a refusal that names the version to run, and nothing changes", async () => {
  const newer = { metadata: { labels: { "jr2.dev/version": "99.1.0" } } };
  const run = /of jr2 v99\.1\.0, and this jr2 is v.* npx @jr2\/cli@99\.1\.0 cluster remove/;
  const cases: Array<[Cluster, RegExp]> = [
    [used().add("deployment", "jr2-controller-manager", newer, "jr2-system"), run],
    // `jr2 cluster init` of a newer jr2 ran alone: its policies have the version.
    [initialized().add("validatingadmissionpolicy", "jr2-sandbox-privileged", newer), run],
    [
      used().add("runtimeclass", KATA_RUNTIME_CLASS, { metadata: { annotations: { "jr2.dev/kata": "99.0.0" } } }),
      /jr2's Kata on the cluster is 99\.0\.0, and this jr2 knows/,
    ],
    [
      used().add("customresourcedefinition", AGENT_SANDBOX, {
        metadata: { annotations: { "jr2.dev/agent-sandbox": "v99.0.0" } },
      }),
      /the agent-sandbox that jr2 installed is v99\.0\.0/,
    ],
  ];
  for (const [c, why] of cases) {
    const { code, text, asked } = await c.run(["--yes"]);
    assert.equal(code, 1);
    assert.match(text, why);
    assert.deepEqual([asked, c.order], [[], []]);
  }
  // Kata stays, so its version is no matter.
  assert.equal((await cases[2]![0].run(["--keep-kata", "--yes"])).code, 0);
  // `-l` removes Kata alone, and reads its version too.
  const some = initialized().add("runtimeclass", KATA_RUNTIME_CLASS, {
    metadata: { annotations: { "jr2.dev/kata": "99.0.0" } },
  });
  const no = await some.run(["-l", "pool=b", "--yes"]);
  assert.equal(no.code, 1);
  assert.match(no.text, /is 99\.0\.0/);
});

test("a removal of Kata refuses while a pod of any owner uses it on a selected node; one that ended is no matter, and one that is being deleted is waited for", async () => {
  const pod = (nodeName: string, more: Json = {}) => ({
    spec: { runtimeClassName: KATA_RUNTIME_CLASS, nodeName },
    ...more,
  });
  const c = initialized()
    .add("pod", "theirs", pod("a", { status: { phase: "Running" } }), "team")
    .add("pod", "ended", pod("a", { status: { phase: "Succeeded" } }), "team")
    .add("pod", "plain", { spec: { nodeName: "a" } }, "team");
  for (const args of [["--yes"], ["-l", `${KATA_NODE_LABEL}=true`, "--yes"]]) {
    const { code, text } = await c.run(args);
    assert.equal(code, 1);
    assert.match(
      text,
      /refusing: a pod runs on the RuntimeClass kata-jr2.*: team\/theirs on a\. .* Nothing was changed/,
    );
    assert.doesNotMatch(text, /ended|plain/);
    assert.deepEqual(c.order, []);
  }
  // Another node: the pod is not under its runtime.
  c.nodes[1]!.metadata.labels![KATA_NODE_LABEL] = "true";
  assert.doesNotMatch((await c.run(["-l", "pool=b", "--yes"])).text, /refusing/);

  const going = initialized().add(
    "pod",
    "trial",
    pod("a", { metadata: { deletionTimestamp: "2027-01-01T00:00:00Z" } }),
    "jr2-system",
  );
  going.onList = (kind, before) =>
    void (kind === "pod" && before === 0 && setImmediate(() => going.objects.delete("jr2-system/pod/trial")));
  const { code, text } = await going.run(["--yes"]);
  assert.equal(code, 0, text);
});

test("-l removes Kata from its nodes alone, also while an Instance exists", async () => {
  const c = used().add("namespace", "mine", { metadata: { labels: { "jr2.dev/instance": "mine" } } });
  const { code, text, asked } = await c.run(["-l", `${KATA_NODE_LABEL}=true`]);
  assert.equal(code, 1, "the fake holds no write of the record, which the last node asks for");
  assert.match(asked[0]!, /from the nodes that .* selects \(a\), by kata-deploy's cleanup\?/);
  assert.ok(c.order.includes("kata cleanup"), text);
  for (const k of [
    "/namespace/jr2-system",
    "jr2-system/configmap/jr2-cluster",
    "/validatingadmissionpolicy/jr2-operator-boundary",
  ]) {
    assert.ok(c.has(k), k);
  }
  assert.ok(!c.order.includes("sweep"));
});

test("a cleanup of Kata that fails gives the exit code 1 with the rest removed, and the next run removes Kata alone", async () => {
  const c = used();
  c.cleanupFails = true;
  const first = await c.run();
  assert.equal(first.code, 1);
  assert.match(first.text, /warning: kata-deploy's cleanup failed[^]*ended, and a part of jr2 stays/);
  assert.ok(!c.has("/namespace/jr2-system"));
  assert.ok(c.has(`/runtimeclass/${KATA_RUNTIME_CLASS}`));
  c.cleanupFails = false;
  const second = await c.run();
  assert.equal(second.code, 0, second.text);
  assert.ok(!c.has(`/runtimeclass/${KATA_RUNTIME_CLASS}`));
  // A removal that ended between the RuntimeClass and another object of the install is still jr2's Kata.
  const half = new Cluster()
    .node("a")
    .add(
      "configmap",
      "kata-deploy-custom-configs",
      { metadata: { annotations: { "jr2.dev/kata": KATA } } },
      "kube-system",
    );
  assert.equal((await half.run()).code, 0);
  assert.ok(half.order.includes("kata manifest"));
});

test("with no right on the nodes, the refusal says that the record went, and the next run does the rest (ADR-0089)", async () => {
  const c = used();
  c.failing = (verb) => (verb === "patch" ? "nodes is forbidden" : undefined);
  await assert.rejects(
    c.run(),
    /cannot write the Proofs of the node a[^]*The cluster's record is deleted[^]*run jr2 cluster remove again/,
  );
  assert.deepEqual(c.order, ["configmap/jr2-cluster", "configmap/jr2-kata-nodes"]);
  c.failing = undefined;
  assert.equal((await c.run()).code, 0);
  assert.deepEqual(c.proofs(), []);
});

test("when the last look at the nodes fails, the rest is removed, and the output has the command that takes the Proof of a query pod off", async () => {
  const c = used();
  c.onList = (kind) => {
    if (kind === "node" && c.order.includes("operator manifest") && !c.order.includes("kata cleanup")) {
      throw new Error("no route to host");
    }
  };
  const { code, text } = await c.run(["--keep-kata"]);
  assert.equal(code, 1);
  assert.match(
    text,
    /could not make sure .*no route to host[^]*kubectl label nodes --all query\.proof\..*\/query_pod-/,
  );
});

test("no Proof stays when another command writes its Proofs during the removal (ADR-0089)", async () => {
  const c = used();
  const results = c.nodes.flatMap((n): TrialResult[] => [
    { node: n.metadata.name, runtimeClass: KATA_RUNTIME_CLASS, requirement: "kernel", level: "own" },
    // No record names the Proof of a query pod, so the other command keeps it: the removal takes it at its end.
    { node: n.metadata.name, runtimeClass: "query_pod", requirement: "query", level: "full" },
  ]);
  const remove = c.deleteManifest.bind(c);
  let wrote = false;
  c.deleteManifest = async (o) => {
    if (!wrote) {
      wrote = true;
      await recordProofs(c as unknown as KubeAdmin, {
        nodes: c.nodes as unknown as NodeObject[],
        results,
        record: { runtimeClasses: [KATA_RUNTIME_CLASS], accepted: {} },
        at: "2026-12-27T10:00:00.000Z",
      });
      assert.ok(c.proofs().includes(QUERY), "the other command wrote");
    }
    await remove(o);
  };
  assert.equal((await c.run()).code, 0);
  assert.ok(wrote);
  assert.deepEqual(c.proofs(), []);
});
