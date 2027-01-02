// jr2's Kata (ADR-0085): the shipped kata-deploy manifest, what a command reads before it asks, the question, the install
// and the removal. Through a fake cluster.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  convergeKataInstall,
  describeKataInstall,
  installKata,
  KATA_ANNOTATION,
  KATA_DIRECT_VOLUME_FOLDERS,
  KATA_INSTALL_DISPATCHER,
  KATA_INSTALLING,
  KATA_NODES_ANNOTATION,
  KATA_RUNTIME_CLASS,
  KATA_TOKEN_ANNOTATION,
  kataGuestOverheadBytes,
  qemuNodesOf,
  kataImageRef,
  type KataManifest,
  kataObjects,
  type KataPlan,
  SHM_FIX,
  planKata,
  shmGaps,
  uninstallKata,
} from "../src/converge/kata-install.ts";
import { installVersion, KATA_VMM_ANNOTATION, type Vmm, VMMS } from "../src/converge/kata-vmm.ts";
import { type NodeRead, recordNodes } from "../src/converge/node-read.ts";
import { KATA_NODE_LABEL, type NodeObject } from "../src/converge/nodes.ts";
import { type PollOpts } from "../src/converge/short-pods.ts";
import {
  asKube,
  dispatcherFor,
  factsEntry,
  FakeKata,
  handlers,
  jr2Class,
  type Json,
  m,
  quiet,
  versionOf,
} from "./_kata.ts";
import type { KubeAdmin } from "../src/kube.ts";

/** The nodes of an install that all run QEMU, as a node with no architecture in its status does. */
const onQemu = (nodes: string[]) => ({
  nodes,
  vmms: Object.fromEntries(nodes.map((n) => [n, "qemu" as const])),
});

/** The read and the install step of `jr2 cluster init`. Gives the names of the nodes with Kata after it. */
async function converge(
  kube: KubeAdmin,
  plan: KataPlan,
  opts: { manifest: KataManifest; nodes: NodeObject[]; image: string; log: (line: string) => void } & PollOpts,
): Promise<string[]> {
  const reads = await recordNodes(kube, opts);
  const { nodes } = await convergeKataInstall(kube, plan, { ...opts, reads });
  return nodes.filter((n) => n.metadata.labels?.[KATA_NODE_LABEL] === "true").map((n) => n.metadata.name);
}

/** The world after an install of this version on `nodes` ended Complete, and its converge stopped before it named
 * the version: the dispatcher lists its nodes and token "t1", and jr2's RuntimeClass says `installing t1`. */
function stoppedAfterInstall(k: FakeKata, nodes: string[]): void {
  const job = dispatcherFor(nodes);
  job.metadata.annotations = {
    ...job.metadata.annotations,
    [KATA_NODES_ANNOTATION]: nodes.join(","),
    [KATA_TOKEN_ANNOTATION]: "t1",
  };
  k.dispatch(job);
  k.classes = [
    {
      metadata: { name: KATA_RUNTIME_CLASS, resourceVersion: "4", annotations: { [KATA_ANNOTATION]: "installing t1" } },
      handler: KATA_RUNTIME_CLASS,
    },
  ];
}
/** The version that each write of jr2's RuntimeClass put on it. */
const classVersions = (k: FakeKata): string[] =>
  k.classWrites.map((w) => (JSON.parse(w) as Json).metadata.annotations[KATA_ANNOTATION] as string);

test("the shipped manifest: each object carries jr2's annotation, each image is pinned to its digest, and the node list is a placeholder", () => {
  const each = [...m.install, ...VMMS.flatMap((v) => m.vmms[v].install), ...m.cleanup] as Json[];
  for (const o of each) {
    assert.equal(o.metadata.annotations?.[KATA_ANNOTATION], m.version, `${o.kind}/${o.metadata.name}`);
    assert.ok(!Object.keys(o.metadata.annotations ?? {}).some((k) => k.startsWith("helm.sh/")));
  }
  assert.match(m.version, /^4\.3\.1-[0-9a-f]{12}$/);
  assert.ok(m.images.length >= 3);
  const text = JSON.stringify(m);
  for (const image of m.images) assert.match(image.digest, /^sha256:[0-9a-f]{64}$/);
  // No image of a tag alone: each one has its digest.
  const objects = JSON.stringify(each);
  for (const ref of objects.match(/(?:quay\.io|ghcr\.io)\/kata-containers\/[^\s"\\]+/g) ?? []) {
    assert.match(ref, /@sha256:[0-9a-f]{64}$/, ref);
  }
  assert.ok(text.includes(`--nodes=${m.nodes}`));
  const rc = (m.install as Json[]).find((o) => o.kind === "RuntimeClass")!;
  assert.equal(rc.metadata.name, KATA_RUNTIME_CLASS);
  assert.equal(rc.handler, KATA_RUNTIME_CLASS);
  assert.equal(rc.scheduling.nodeSelector[KATA_NODE_LABEL], "true");
  assert.ok(rc.overhead.podFixed.memory && rc.overhead.podFixed.cpu);
  // The drop-in of jr2's handler for each VMM: the same keys in the section of its hypervisor, and no other hypervisor's
  // section, which Kata would check too.
  for (const [vmm, section] of [
    ["cloud-hypervisor", "clh"],
    ["qemu", "qemu"],
  ] as const) {
    const data = (m.vmms[vmm].install as Json[]).find((o) => o.metadata.name === "kata-deploy-custom-configs")!
      .data as Record<string, string>;
    assert.equal(
      data["custom-runtimes.list"]!.trim(),
      `${KATA_RUNTIME_CLASS}:${section}-runtime-rs:::${m.vmms[vmm].arches.join(",")}`,
    );
    const dropIn = data[`dropin-${KATA_RUNTIME_CLASS}.toml`]!;
    assert.deepEqual(dropIn.match(/^\[.*\]$/gm), [`[hypervisor.${section}]`, "[runtime]", "[agent.kata]"], vmm);
    const [, hypervisor, runtime, agent] = dropIn.split(/^\[.*\]$/m) as [string, string, string, string];
    assert.match(runtime, /^disable_guest_seccomp = false$/m);
    assert.match(runtime, /^emptydir_mode = "block-plain"$/m);
    assert.match(agent, /^reconnect_timeout_ms = 30000$/m);
    // The bound of a pod on the node holds the guest's added memory and the processes of the VM.
    const added = Number(/^overhead_memory = (\d+)$/m.exec(hypervisor)![1]);
    assert.ok(added > 0 && Number.parseInt(rc.overhead.podFixed.memory, 10) > added);
    // The disks of the guest do not fill the pod's bound with the page cache of the node.
    assert.match(hypervisor, /^block_device_cache_direct = true$/m);
    // The guest's time service does not run: its DNS queries would count as refusals of the Sandbox (ADR-0085). The
    // value replaces the base's, so the base's two parameters are in it.
    assert.match(
      hypervisor,
      /^kernel_params = "cgroup_no_v1=all systemd\.unified_cgroup_hierarchy=1 systemd\.mask=chrony\.service"$/m,
    );
    assert.equal((m.vmms[vmm].install as Json[]).at(-1)!.metadata.name, KATA_INSTALL_DISPATCHER);
  }
  assert.deepEqual(m.vmms["cloud-hypervisor"].arches, ["amd64"], "no released Kata has it on another architecture");
  assert.ok(["amd64", "arm64"].every((a) => m.vmms.qemu.arches.includes(a)));
  // The cleanup is the pre-delete dispatcher alone; the install ends with its dispatcher.
  assert.deepEqual(
    (m.cleanup as Json[]).map((o) => o.metadata.name),
    ["kata-deploy-cleanup-dispatcher"],
  );
});

test("kataObjects puts in the node list, and kitRegistry re-homes each image at the same tag and digest", () => {
  const text = kataObjects(m, "install", { nodes: ["a", "b"], kitRegistry: "registry.example.com/jr2/" });
  assert.ok(text.includes("--nodes=a,b"));
  assert.ok(!text.includes(m.nodes));
  for (const image of m.images) {
    assert.ok(!text.includes(kataImageRef(image)), "no image at its home");
    const last = image.repo.split("/").pop();
    assert.equal(
      kataImageRef(image, "registry.example.com/jr2/"),
      `registry.example.com/jr2/${last}:${image.tag}@${image.digest}`,
    );
  }
  assert.throws(() => kataObjects(m, "install", { nodes: [] }), /no node/);
});

test("the plan: a cluster with no Kata reads each Sandbox node and asks; the question lists each part", async () => {
  const k = new FakeKata(["a", "b"]);
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
  assert.equal(plan.owner, "none");
  assert.deepEqual(plan.unread, ["a", "b"]);
  assert.equal(plan.asks, true);
  const said = describeKataInstall(plan, m)!.join("\n");
  for (const part of [
    "kube-system",
    KATA_INSTALL_DISPATCHER,
    "namespace default",
    "ClusterRole",
    KATA_RUNTIME_CLASS,
    KATA_NODE_LABEL,
    "/opt/kata",
    "imports",
    "/etc/modules-load.d",
    "vhost_vsock",
    "/etc/crio",
    "/run/lock",
    "/run/lock/kata-deploy.lock",
    "/run/kata and /run/kata-containers",
    "/run/kata-containers/shared/direct-volumes",
    "for each block-plain emptyDir of each pod that ran on kata-jr2",
    "one to three for each Sandbox and one for each pod of a Trial",
    "which Kata's runtime keeps until the node restarts",
    "kata-deploy-job-dispatcher/finished-at",
    "restarts containerd",
    "imports = []",
    "/dev/shm",
    "vsock_diag",
  ]) {
    assert.ok(said.includes(part), part);
  }
});

test("the plan: a node that jr2 read with no KVM, by its uid, is not asked for again; another uid, or an entry of another form, is not read", async () => {
  const k = new FakeKata([
    { metadata: { name: "a", uid: "u1" } } as NodeObject,
    { metadata: { name: "b", uid: "u2" } } as NodeObject,
    { metadata: { name: "c", uid: "u3" } } as NodeObject,
  ]);
  k.record = {
    a: factsEntry("u1", "no", { kvmWhy: "the node has no /dev/kvm" }),
    b: factsEntry("old", "no", { kvmWhy: "x" }),
    // The form of the record before it held each read node's facts: it names no node.
    c: JSON.stringify({ uid: "u3", why: "the node has no /dev/kvm" }),
  };
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
  assert.deepEqual(plan.noKvm, [{ node: "a", why: "the node has no /dev/kvm" }]);
  assert.deepEqual(plan.unread, ["b", "c"]);
  assert.deepEqual(Object.keys(plan.read), ["a"], "only an entry of the record's form, with the node's uid, is a read");
  assert.deepEqual(Object.keys(plan.record), ["a", "b"]);
  // An entry whose KVM is unknown, or with no time of its read, is not of the record's form.
  for (const bad of [
    factsEntry("u2", "no").replace('"kvm":"no"', '"kvm":"unknown"'),
    JSON.stringify({ uid: "u2", kvm: "no", vsockOk: true }),
    factsEntry("u2", "no", { shmBytes: "1G" }),
    "[]",
  ]) {
    k.record.b = bad;
    assert.deepEqual((await planKata(asKube(k), { nodes: k.nodes, manifest: m })).read.b, undefined, bad);
  }
  k.record.b = factsEntry("u2", "no", { kvmWhy: "y" });
  k.record.c = factsEntry("u3", "no", { kvmWhy: "y" });
  assert.equal((await planKata(asKube(k), { nodes: k.nodes, manifest: m })).asks, false);
});

test("a node whose name is also the name of a property of each object (constructor, toString) is read only when the record has an entry of its own (ADR-0085)", async () => {
  const names = ["constructor", "toString", "valueOf"];
  for (const name of names) {
    // A node with no uid, so that an inherited value with no uid is not told apart by its uid.
    const k = new FakeKata([{ metadata: { name } } as NodeObject]);
    k.classes = [jr2Class()];
    const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
    assert.equal(Object.hasOwn(plan.read, name), false, name);
    assert.equal(plan.read[name], undefined, name);
  }
  // A record key `__proto__` (a ConfigMap key may have underscores) is an entry of no node, and changes no lookup:
  // a node named `kvm` is not read from the fields of that entry.
  const k = new FakeKata([{ metadata: { name: "kvm" } } as NodeObject]);
  k.record = JSON.parse(`{"__proto__": ${JSON.stringify(factsEntry("x", "no"))}}`) as Record<string, string>;
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
  assert.equal(plan.read.kvm, undefined);
});

test("a record that jr2 cannot read is a refusal that names the ConfigMap and the right that the cluster's admin grants", async () => {
  const k = new FakeKata(["a"]);
  const list = k.listJson.bind(k);
  k.listJson = (async (opts: { kind: string }) => {
    if (opts.kind === "configmap") {
      throw new Error(
        'configmaps is forbidden: User "dev" cannot list resource "configmaps" in the namespace "jr2-system"',
      );
    }
    return list(opts as never);
  }) as typeof k.listJson;
  await assert.rejects(planKata(asKube(k), { nodes: k.nodes, manifest: m }), (err: Error) => {
    assert.match(err.message, /cannot read its record of the nodes, the ConfigMap jr2-system\/jr2-kata-nodes/);
    assert.match(err.message, /grants the user of this command `list` on ConfigMaps in jr2-system/);
    return true;
  });
});

test("the plan: jr2's Kata of this version asks nothing; of another version, it asks", async () => {
  const k = new FakeKata([{ metadata: { name: "a", labels: { [KATA_NODE_LABEL]: "true" } } }]);
  k.classes = [
    {
      metadata: { name: KATA_RUNTIME_CLASS, annotations: { [KATA_ANNOTATION]: m.version } },
      handler: KATA_RUNTIME_CLASS,
    },
  ];
  const now = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
  assert.equal(now.owner, "jr2");
  assert.equal(now.asks, false);
  assert.equal(describeKataInstall(now, m), undefined);
  k.classes[0]!.metadata.annotations[KATA_ANNOTATION] = "4.3.1-000000000000";
  const old = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
  assert.equal(old.asks, true);
  assert.match(describeKataInstall(old, m)![0]!, /updates jr2's Kata/);
});

test("a Kata of another owner with no RuntimeClass kata-jr2 is refused, with the values that its owner adds", async () => {
  const k = new FakeKata([{ metadata: { name: "a", labels: { [KATA_NODE_LABEL]: "true" } } }]);
  k.classes = [{ metadata: { name: "kata-qemu" }, handler: "kata-qemu" }];
  await assert.rejects(planKata(asKube(k), { nodes: k.nodes, manifest: m }), (err: Error) => {
    assert.match(err.message, /did not install \(the RuntimeClass kata-qemu\)/);
    assert.match(err.message, /customRuntimes:/);
    assert.match(err.message, /disable_guest_seccomp = false/);
    assert.match(err.message, /Nothing was applied/);
    return true;
  });
  // With the RuntimeClass kata-jr2 of its own, that Kata is used as it is: nothing to install, nothing asked.
  k.classes.push({ metadata: { name: KATA_RUNTIME_CLASS }, handler: KATA_RUNTIME_CLASS });
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
  assert.equal(plan.owner, "foreign");
  assert.equal(plan.asks, false);
});

test("a node that the record names, and that has KVM now, is not installed on without the question", async () => {
  const k = new FakeKata([{ metadata: { name: "a", uid: "u" } } as NodeObject]);
  k.record = { a: factsEntry("u", "no", { kvmWhy: "no /dev/kvm" }) };
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
  assert.equal(plan.asks, false);
  await assert.rejects(
    converge(asKube(k), plan, { manifest: m, nodes: k.nodes, image: "op", log: () => {}, ...quiet }),
    /has KVM now, and no Kata\. jr2 asks before it installs Kata on a node: run `jr2 cluster init` again/,
  );
});

test("a node that another converge installed this version on since the read is not installed on again", async () => {
  const k = new FakeKata(["a"]);
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
  assert.deepEqual(plan.unread, ["a"]);
  // Another converge's install ends between this converge's read and its install.
  k.nodes[0]!.metadata.labels = { [KATA_NODE_LABEL]: "true" };
  k.classes.push({ metadata: { name: "kata-jr2", annotations: { "jr2.dev/kata": m.version } } });
  const lines: string[] = [];
  const found = await converge(asKube(k), plan, {
    manifest: m,
    nodes: k.nodes,
    image: "op",
    log: (l) => lines.push(l),
    ...quiet,
  });
  assert.deepEqual(found, ["a"]);
  assert.ok(!k.created.some((a) => a.includes(KATA_INSTALL_DISPATCHER)), "no second install");
  assert.ok(lines.includes("kata: another converge installed Kata on a"));
});

test("a failed install names the step that failed", async () => {
  const k = new FakeKata(["a"]);
  k.installFails = true;
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
  await assert.rejects(
    converge(asKube(k), plan, { manifest: m, nodes: k.nodes, image: "op", log: () => {}, ...quiet }),
    /the install of Kata failed[\s\S]*jr2 cluster remove` removes it/,
  );
});

test("the removal: jr2's Kata goes by kata-deploy's cleanup, then the objects; a Kata of another owner stays", async () => {
  const k = new FakeKata(["a"]);
  k.classes = [
    {
      metadata: { name: KATA_RUNTIME_CLASS, annotations: { [KATA_ANNOTATION]: m.version } },
      handler: KATA_RUNTIME_CLASS,
    },
  ];
  const lines: string[] = [];
  assert.equal(await uninstallKata(asKube(k), { log: (l) => lines.push(l), ...quiet }), "removed");
  assert.ok(k.applied[0]!.includes("kata-deploy-cleanup-dispatcher"));
  assert.equal(k.deletedManifests.length, 2);
  assert.ok(k.deletedManifests[1]!.includes(KATA_INSTALL_DISPATCHER));
  assert.match(lines.at(-1)!, /imports = \[\]/);
  assert.match(lines.at(-1)!, /\/run\/lock with the empty file kata-deploy\.lock/);
  assert.match(
    lines.at(-1)!,
    /at most one folder of about 12 KiB in it for each pod that ran on kata-jr2\), \/run\/kata-containers\/shared\/direct-volumes with /,
  );
  assert.ok(lines.at(-1)!.includes(KATA_DIRECT_VOLUME_FOLDERS));
  assert.match(lines.at(-1)!, /vhost_vsock, and vsock_diag, which jr2's read of each node loads/);
  const other = new FakeKata(["a"]);
  other.classes = [{ metadata: { name: KATA_RUNTIME_CLASS }, handler: KATA_RUNTIME_CLASS }];
  assert.equal(await uninstallKata(asKube(other), { log: () => {}, ...quiet }), "none");
  assert.deepEqual(other.applied, []);
  assert.deepEqual(other.deletedManifests, []);
});

test("the removal stops an install that did not end, and waits for its Jobs and pods, before the cleanup", async () => {
  const k = new FakeKata(["a"]);
  k.classes = [jr2Class()];
  // An install whose dispatcher waits for its image: no condition. Its node Job goes with it, some reads later.
  k.jobs.set(KATA_INSTALL_DISPATCHER, { metadata: { name: KATA_INSTALL_DISPATCHER, uid: "stuck" }, status: {} });
  const left = { pod: 2, job: 1 };
  const order: string[] = [];
  const kube = asKube(k);
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);
  const removed = await uninstallKata(
    {
      ...kube,
      getJson: (o) => kube.getJson(o),
      logs: (o) => kube.logs(o),
      deleteManifest: (o) => kube.deleteManifest(o),
      deleteObject: async (o) => {
        order.push(`delete ${o.name}`);
        await kube.deleteObject(o);
      },
      apply: async (o) => {
        order.push(o.manifest.includes("kata-deploy-cleanup-dispatcher") ? "cleanup" : "apply");
        await kube.apply(o);
      },
      listJson: async <T>(o: Parameters<typeof kube.listJson>[0]) => {
        if ((o.kind !== "pod" && o.kind !== "job") || o.fieldSelector !== undefined) return kube.listJson<T>(o);
        const some = left[o.kind]-- > 0;
        order.push(`${o.kind}s ${some ? "left" : "gone"}`);
        return (some ? [{ metadata: { name: "kata-deploy-install-a" } }] : []) as T[];
      },
    },
    { log, ...quiet },
  );
  assert.equal(removed, "removed");
  assert.deepEqual(order, [
    `delete ${KATA_INSTALL_DISPATCHER}`,
    "pods left",
    "pods left",
    "pods gone",
    "jobs left",
    "pods gone",
    "jobs gone",
    "delete kata-deploy-cleanup-dispatcher",
    "cleanup",
  ]);
  assert.ok(lines.some((l) => l.startsWith("kata: an install did not end; stopping its Job")));

  // An install that ended is not stopped: its Job goes with the objects of the install.
  const ended = new FakeKata(["a"]);
  ended.classes = [jr2Class()];
  ended.jobs.set(KATA_INSTALL_DISPATCHER, {
    metadata: { name: KATA_INSTALL_DISPATCHER, uid: "done" },
    status: { conditions: [{ type: "Complete", status: "True" }] },
  });
  assert.equal(await uninstallKata(asKube(ended), { log: () => {}, ...quiet }), "removed");
  assert.ok(!ended.deleted.includes(`job/${KATA_INSTALL_DISPATCHER}`));
});

test("a node of jr2's Kata whose containerd lists no handler kata-jr2 is asked for, and installed on again", async () => {
  const k = new FakeKata([
    { metadata: { name: "a", labels: { [KATA_NODE_LABEL]: "true" } }, status: handlers("", "runc") } as NodeObject,
    {
      metadata: { name: "b", labels: { [KATA_NODE_LABEL]: "true" } },
      status: handlers("", KATA_RUNTIME_CLASS, "runc"),
    } as NodeObject,
    // A container runtime that lists no handler: jr2 cannot see it, and the trial does.
    { metadata: { name: "c", labels: { [KATA_NODE_LABEL]: "true" } } } as NodeObject,
  ]);
  k.classes = [jr2Class()];
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
  assert.deepEqual(plan.noHandler, ["a"]);
  assert.equal(plan.asks, true);
  const said = describeKataInstall(plan, m)!.join("\n");
  assert.match(said, /reads each of a with a short pod/);
  assert.match(said, /again on a: containerd there lists no runtime handler kata-jr2/);
  assert.doesNotMatch(said, /updates jr2's Kata/);
  const lines: string[] = [];
  const found = await converge(asKube(k), plan, {
    manifest: m,
    nodes: k.nodes,
    image: "op",
    log: (l) => lines.push(l),
    ...quiet,
  });
  assert.deepEqual(found, ["a", "b", "c"]);
  assert.deepEqual(
    k.created.filter((c) => c.includes(KATA_INSTALL_DISPATCHER)).map((c) => /--nodes=([^"]+)"/.exec(c)![1]),
    ["a"],
  );
  assert.ok(lines.includes("kata: installed"));
  // The next converge finds the handler, and asks nothing.
  assert.equal((await planKata(asKube(k), { nodes: k.nodes, manifest: m })).asks, false);
});

test("a /dev/shm that cannot hold one VM of the largest Size, or that the read could not measure, is named; no other node is", () => {
  const overhead = kataGuestOverheadBytes(m);
  assert.ok(overhead > 0);
  const sizes = new Map(["small", "large", "unknown", "nokvm", "unread"].map((n) => [n, 2 * 2 ** 30]));
  const kvm = { kvm: "yes", vsockOk: true } as const;
  const gaps = shmGaps(
    m,
    new Map<string, NodeRead>([
      ["small", { ...kvm, shmBytes: 64 * 2 ** 20 }],
      ["large", { ...kvm, shmBytes: 3 * 2 ** 30 }],
      ["unknown", { ...kvm, shmWhy: "EACCES" }],
      ["nokvm", { kvm: "no", vsockOk: true, shmBytes: 1 }],
    ]),
    sizes,
  );
  const mib = overhead / 2 ** 20;
  assert.deepEqual(gaps, [
    {
      node: "small",
      why:
        `/dev/shm holds 64 MiB, and the VM of a Sandbox of the largest Size that can run there needs ${2048 + mib} MiB ` +
        `(2 GiB and ${mib} MiB for the guest's own use)`,
    },
    {
      node: "unknown",
      why:
        "jr2 cannot read the size of /dev/shm (EACCES), and the VM of a Sandbox of the largest Size that can run there " +
        `needs ${2048 + mib} MiB there`,
    },
  ]);
  assert.match(SHM_FIX, /its size is an option of its mount/);
  assert.match(SHM_FIX, /The \/dev\/shm of a kind node is 64 MiB/);
});

test("the install deletes only the finished dispatcher that it read: another converge's new one stays, and its nodes are not installed again", async () => {
  const k = new FakeKata(["a"]);
  // An earlier install's finished dispatcher.
  k.dispatch(JSON.parse(kataObjects(m, "install", { nodes: ["x"] })).items.at(-1));
  const old = k.jobs.get(KATA_INSTALL_DISPATCHER)!.metadata.uid;
  // Between this converge's read and its delete, another converge deletes that one and installs on a.
  k.beforeDeleteIf = () => {
    k.beforeDeleteIf = undefined;
    k.jobs.delete(KATA_INSTALL_DISPATCHER);
    k.classes = [jr2Class()];
    k.dispatch(JSON.parse(kataObjects(m, "install", { nodes: ["a"] })).items.at(-1));
  };
  const lines: string[] = [];
  await installKata(asKube(k), { manifest: m, ...onQemu(["a"]), log: (l) => lines.push(l), ...quiet });
  const now = k.jobs.get(KATA_INSTALL_DISPATCHER)!;
  assert.notEqual(now.metadata.uid, old);
  assert.ok(!k.deleted.includes(`job/${KATA_INSTALL_DISPATCHER}`), "the other converge's dispatcher stays");
  assert.equal(k.created.length, 0, "no second install");
  assert.ok(lines.includes("kata: another converge installed Kata on a"));
});

test("the install creates its dispatcher: when another converge created one first, it waits for that one and reads again", async () => {
  const k = new FakeKata(["a"]);
  // The other converge's install ends, and that converge puts the version on jr2's RuntimeClass.
  k.beforeCreate = () => {
    k.beforeCreate = undefined;
    k.dispatch(JSON.parse(kataObjects(m, "install", { nodes: ["a"] })).items.at(-1));
    k.classes = [jr2Class()];
  };
  const lines: string[] = [];
  await installKata(asKube(k), { manifest: m, ...onQemu(["a"]), log: (l) => lines.push(l), ...quiet });
  assert.equal(k.created.length, 1, "one create, which found the other converge's dispatcher");
  assert.equal(k.jobs.get(KATA_INSTALL_DISPATCHER)!.metadata.uid, "job-1");
  assert.ok(lines.includes("kata: another converge started an install first; waiting for it, then reading again"));
  assert.ok(lines.includes("kata: another converge installed Kata on a"));
  // With the earlier dispatcher finished and this converge alone, it deletes that one by its uid and creates its own.
  const alone = new FakeKata(["b"]);
  alone.dispatch(JSON.parse(kataObjects(m, "install", { nodes: ["x"] })).items.at(-1));
  await installKata(asKube(alone), { manifest: m, ...onQemu(["b"]), log: () => {}, ...quiet });
  assert.deepEqual(alone.deleted, [`job/${KATA_INSTALL_DISPATCHER}`]);
  assert.equal(alone.jobs.get(KATA_INSTALL_DISPATCHER)!.metadata.uid, "job-2");
  assert.equal(alone.nodes[0]!.metadata.labels?.[KATA_NODE_LABEL], "true");
});

test("a node with KVM that has no label of jr2's Kata after the install is given with its cause; with no other node it is a refusal", async () => {
  const run = async (nodes: string[]) => {
    const k = new FakeKata(nodes);
    k.noLabel = ["a"];
    const opts = { manifest: m, nodes: k.nodes, image: "op", log: () => {}, ...quiet };
    const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
    const reads = await recordNodes(asKube(k), opts);
    return await convergeKataInstall(asKube(k), plan, { ...opts, reads });
  };
  const { nodes, missing } = await run(["b", "a"]);
  const why = "the install of this command ended, and the node has no label katacontainers.io/kata-runtime";
  assert.deepEqual(missing, [{ node: "a", why }]);
  assert.deepEqual(
    nodes.map((n) => n.metadata.labels?.[KATA_NODE_LABEL]),
    ["true", undefined],
  );
  await assert.rejects(run(["a"]), (err: Error) => {
    assert.match(
      err.message,
      /^kata: a node has KVM and no Kata with jr2's handler after the install \(ADR-0085\):\n {2}a: the install of this command ended, and the node has no label katacontainers\.io\/kata-runtime\n/,
    );
    assert.match(err.message, /run `jr2 cluster init` again: it asks, and installs Kata on the node again/);
    return true;
  });
});

test("an upgrade whose install fails leaves jr2's RuntimeClass naming no version: the next converge asks, and a converge after it installs again", async () => {
  const k = new FakeKata([{ metadata: { name: "a", labels: { [KATA_NODE_LABEL]: "true" } } } as NodeObject]);
  k.classes = [
    {
      metadata: { name: KATA_RUNTIME_CLASS, annotations: { [KATA_ANNOTATION]: "4.3.1-000000000000" } },
      handler: KATA_RUNTIME_CLASS,
    },
  ];
  k.installFails = true;
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
  assert.equal(plan.current, false);
  await assert.rejects(
    converge(asKube(k), plan, { manifest: m, nodes: k.nodes, image: "op", log: () => {}, ...quiet }),
    /the install of Kata failed[\s\S]*it asks, and applies the install again/,
  );
  assert.match(
    versionOf(k),
    /^installing [0-9a-f]{12}$/,
    "the RuntimeClass names no version while the install has not passed",
  );
  const next = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
  assert.equal(next.current, false);
  assert.equal(next.asks, true);
  assert.match(describeKataInstall(next, m)![0]!, /updates jr2's Kata/);
  // A converge that reads the cluster now, as one that waited for the failed install does, does not take node a for
  // a node of this version: it installs there, and then the RuntimeClass names the version.
  k.installFails = false;
  const lines: string[] = [];
  await installKata(asKube(k), { manifest: m, ...onQemu(["a"]), log: (l) => lines.push(l), ...quiet });
  assert.ok(!lines.some((l) => l.startsWith("kata: another converge installed")));
  assert.ok(lines.includes("kata: installed"));
  assert.equal(k.created.filter((c) => c.includes(KATA_INSTALL_DISPATCHER)).length, 2);
  const written = classVersions(k).at(-2)!;
  assert.match(written, /^installing [0-9a-f]{12}$/, "the write before the dispatcher names no version");
  // The dispatcher lists its nodes and the token of its install.
  const claim = JSON.parse(k.created.at(-1)!) as Json;
  assert.equal(claim.metadata.annotations[KATA_NODES_ANNOTATION], "a");
  // It stays after it ends: the record of a Complete install for a later converge, which the chart's TTL would delete.
  assert.ok(claim.spec.template, "the dispatcher keeps its pod template");
  assert.ok(!("ttlSecondsAfterFinished" in claim.spec), "the dispatcher has no TTL");
  assert.equal(`${KATA_INSTALLING} ${claim.metadata.annotations[KATA_TOKEN_ANNOTATION]}`, written);
  assert.equal(versionOf(k), m.version, "the version, after the dispatcher ended Complete");
  assert.equal((await planKata(asKube(k), { nodes: k.nodes, manifest: m })).asks, false);
});

test("an install of this version keeps the version on jr2's RuntimeClass: it only adds nodes", async () => {
  const k = new FakeKata([{ metadata: { name: "b", labels: { [KATA_NODE_LABEL]: "true" } } } as NodeObject, "a"]);
  k.classes = [jr2Class()];
  await installKata(asKube(k), { manifest: m, ...onQemu(["a"]), log: () => {}, ...quiet });
  assert.deepEqual(classVersions(k), [m.version], "one write, and no stamp");
});

test("an install of this version that ended Complete, whose converge stopped before it named the version: the next jr2 up asks nothing, names it, and installs on no node again", async () => {
  const k = new FakeKata(["a"]);
  stoppedAfterInstall(k, ["a"]);
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
  assert.equal(plan.current, true);
  assert.equal(plan.stamp, "t1");
  assert.equal(plan.asks, false);
  assert.equal(describeKataInstall(plan, m), undefined, "no question to update to the version that is installed");
  const lines: string[] = [];
  const found = await converge(asKube(k), plan, {
    manifest: m,
    nodes: k.nodes,
    image: "op",
    log: (l) => lines.push(l),
    ...quiet,
  });
  assert.deepEqual(found, ["a"]);
  assert.equal(k.created.length, 0, "no install again");
  assert.equal(versionOf(k), m.version);
  assert.ok(lines.some((l) => /^kata: the install of .* ended Complete .*; this converge named it$/.test(l)));
  // A dispatcher whose list leaves out a node with the label proves nothing for that node: the converge asks.
  const part = new FakeKata([{ metadata: { name: "b", labels: { [KATA_NODE_LABEL]: "true" } } } as NodeObject, "a"]);
  stoppedAfterInstall(part, ["a"]);
  const asked = await planKata(asKube(part), { nodes: part.nodes, manifest: m });
  assert.equal(asked.current, false);
  assert.equal(asked.stamp, undefined);
  // A token that is not the RuntimeClass's (another install applied it since) names nothing.
  const other = new FakeKata(["a"]);
  stoppedAfterInstall(other, ["a"]);
  other.classes[0]!.metadata.annotations[KATA_ANNOTATION] = "installing t2";
  assert.equal((await planKata(asKube(other), { nodes: other.nodes, manifest: m })).current, false);
});

test("the install does not install again on the nodes of a dispatcher of this version that ended Complete: it names the version when they are all its nodes, and installs on the others", async () => {
  const k = new FakeKata(["a"]);
  stoppedAfterInstall(k, ["a"]);
  const lines: string[] = [];
  await installKata(asKube(k), { manifest: m, ...onQemu(["a"]), log: (l) => lines.push(l), ...quiet });
  assert.equal(k.created.length, 0, "no second install");
  assert.ok(lines.includes("kata: another converge installed Kata on a"));
  assert.equal(versionOf(k), m.version);
  // Node b has the label of an older version, and is not in the list of that dispatcher: the install is on b alone.
  const part = new FakeKata([{ metadata: { name: "b", labels: { [KATA_NODE_LABEL]: "true" } } } as NodeObject, "a"]);
  stoppedAfterInstall(part, ["a"]);
  await installKata(asKube(part), { manifest: m, ...onQemu(["a", "b"]), log: () => {}, ...quiet });
  assert.deepEqual(
    part.created.map((c) => /--nodes=([^"]+)"/.exec(c)![1]),
    ["b"],
  );
  assert.equal(versionOf(part), m.version);
});

test("an install whose RuntimeClass another install wrote after this one's read does not name its version (ADR-0085)", async () => {
  const k = new FakeKata([{ metadata: { name: "a", labels: { [KATA_NODE_LABEL]: "true" } } } as NodeObject]);
  k.classes = [
    {
      metadata: { name: KATA_RUNTIME_CLASS, annotations: { [KATA_ANNOTATION]: "4.3.1-000000000000" } },
      handler: KATA_RUNTIME_CLASS,
    },
  ];
  // After this install's dispatcher ended and before its write of the version, the install of an older Kit deletes
  // that dispatcher and applies the RuntimeClass with its own token.
  k.beforeReplace = () => {
    if (!k.jobs.has(KATA_INSTALL_DISPATCHER)) return; // the write before the dispatcher
    k.beforeReplace = undefined;
    k.jobs.delete(KATA_INSTALL_DISPATCHER);
    const [rc] = k.classes as [Json];
    rc.metadata.resourceVersion = "9";
    rc.metadata.annotations = { [KATA_ANNOTATION]: "installing old" };
  };
  const lines: string[] = [];
  await installKata(asKube(k), { manifest: m, ...onQemu(["a"]), log: (l) => lines.push(l), ...quiet });
  assert.equal(versionOf(k), "installing old", "the RuntimeClass keeps the value of the later install");
  assert.ok(lines.some((l) => l.startsWith("kata: another install changed jr2's RuntimeClass kata-jr2")));
});

test("a read of the dispatcher that fails while kata-deploy restarts containerd is read again, never taken for a Job that went", async () => {
  const k = new FakeKata(["a"]);
  k.beforeCreate = () => {
    k.readFails.job = 1;
  };
  const lines: string[] = [];
  await installKata(asKube(k), { manifest: m, ...onQemu(["a"]), log: (l) => lines.push(l), ...quiet });
  assert.ok(lines.includes("kata: installed"));
  // A read that fails for each try stops the install with kubectl's cause.
  const down = new FakeKata(["a"]);
  down.beforeCreate = () => {
    down.readFails.job = 99;
  };
  await assert.rejects(
    installKata(asKube(down), { manifest: m, ...onQemu(["a"]), log: () => {}, ...quiet }),
    /^Error: kata: jr2 cannot read the job kube-system\/kata-deploy-install-dispatcher \(Unable to connect to the server/,
  );
});

test("an install of another converge that does not end stops this converge after one wait, with the Job to read", async () => {
  const k = new FakeKata(["a"]);
  k.dispatch(dispatcherFor(["x"]), false);
  await assert.rejects(
    installKata(asKube(k), { manifest: m, ...onQemu(["a"]), log: () => {}, ...quiet }),
    /^Error: kata: the install of another converge, the Job kube-system\/kata-deploy-install-dispatcher, did not end in 900 s/,
  );
  assert.equal(k.created.length, 0);
});

test("the removal waits through a read that fails, and never stops jr2 cluster remove: each step that fails is a warning, and the objects of the install stay until the cleanup passed", async () => {
  const jr2s = () => {
    const k = new FakeKata(["a"]);
    k.classes = [jr2Class()];
    return k;
  };
  // A read of the cleanup's Job that fails once: the removal waits for the cleanup, then removes the objects.
  const blip = jr2s();
  blip.readFails.job = 1;
  const lines: string[] = [];
  await uninstallKata(asKube(blip), { log: (l) => lines.push(l), ...quiet });
  assert.ok(!lines.some((l) => l.startsWith("warning:")), lines.join("\n"));
  assert.equal(blip.deletedManifests.length, 2);
  assert.match(lines.at(-1)!, /^kata: removed\./);

  // The cleanup cannot be applied, or it fails: a warning, and the objects of the install stay.
  for (const [what, set, said] of [
    [
      "apply",
      (k: FakeKata) => (k.refuse = (s) => s.includes("kata-deploy-cleanup-dispatcher")),
      /did not run to its end \(error: jobs\.batch "x" is forbidden/,
    ],
    ["failed", (k: FakeKata) => (k.cleanupFails = true), /^warning: kata-deploy's cleanup failed\./],
  ] as const) {
    const k = jr2s();
    set(k);
    const out: string[] = [];
    await uninstallKata(asKube(k), { log: (l) => out.push(l), ...quiet });
    const warning = out.find((l) => l.startsWith("warning:")) ?? "";
    assert.match(warning, said, what);
    assert.match(warning, /jr2 keeps the objects of its Kata install, with the RuntimeClass kata-jr2/, what);
    assert.match(warning, /a later `jr2 cluster remove` on this cluster runs the cleanup again/, what);
    assert.deepEqual(k.deletedManifests, [], what);
    assert.ok(!out.some((l) => l.startsWith("kata: removed")), what);
  }

  // A delete of the install's objects that fails: a warning that names each object to delete.
  const kept = jr2s();
  kept.refuse = (s) => s.includes(KATA_INSTALL_DISPATCHER);
  const out: string[] = [];
  await uninstallKata(asKube(kept), { log: (l) => out.push(l), ...quiet });
  assert.match(
    out.find((l) => l.startsWith("warning:")) ?? "",
    /^warning: jr2 could not delete each object of kata-deploy's install \(error: the server has asked[^)]*\); delete those that stay with kubectl: .*RuntimeClass kata-jr2/,
  );
  assert.ok(!out.some((l) => l.startsWith("kata: removed")));

  // A read of jr2's RuntimeClass that fails for each try: nothing is removed, and the warning says so.
  const blind = jr2s();
  blind.readFails.runtimeclass = 99;
  const said: string[] = [];
  await uninstallKata(asKube(blind), { log: (l) => said.push(l), ...quiet });
  assert.match(
    said[0]!,
    /^warning: jr2 cannot read whether it installed Kata Containers \(kata: jr2 cannot read the runtimeclass kata-jr2/,
  );
  assert.deepEqual(blind.applied, []);
});

const labeled = (name: string, more: object = {}) =>
  ({ metadata: { name, labels: { [KATA_NODE_LABEL]: "true", ...more } } }) as NodeObject;

test("the removal from some nodes: the cleanup gets their names, never the selector of each Kata node, and the objects stay while a node keeps Kata", async () => {
  const k = new FakeKata([labeled("a"), labeled("b"), "c"]);
  k.classes = [jr2Class()];
  k.cleaned = ["a"];
  assert.equal(await uninstallKata(asKube(k), { ...onQemu(["a"]), log: () => {}, ...quiet }), "partial");
  const job = JSON.parse(k.applied[0]!).items.find((o: Json) => o.kind === "Job") as Json;
  const args = job.spec.template.spec.containers[0].command as string[];
  assert.ok(args.includes("--nodes=a"));
  assert.ok(!args.some((a) => a.startsWith("--node-selector")), "the selector is each node with Kata");
  assert.deepEqual(k.deletedManifests, []);
  // The last one takes the objects with it.
  k.cleaned = ["b"];
  assert.equal(await uninstallKata(asKube(k), { ...onQemu(["b"]), log: () => {}, ...quiet }), "removed");
  assert.equal(k.deletedManifests.length, 2);
  // A cleanup that leaves its label on the node is no removal.
  const stays = new FakeKata([labeled("a")]);
  stays.classes = [jr2Class()];
  assert.equal(await uninstallKata(asKube(stays), { ...onQemu(["a"]), log: () => {}, ...quiet }), "failed");
  assert.throws(() => kataObjects(m, "cleanup", { nodes: [] }), /a cleanup with no node/);
});

test("the install's dispatcher has no template of a cleanup Job, so it takes Kata from no node that its list leaves out", async () => {
  const k = new FakeKata([labeled("old"), "a"]);
  k.classes = [jr2Class()];
  await installKata(asKube(k), { manifest: m, ...onQemu(["a"]), log: () => {}, ...quiet });
  const command = JSON.parse(k.created.at(-1)!).spec.template.spec.containers[0].command as string[];
  assert.ok(command.includes("--nodes=a"));
  assert.ok(command.some((c) => c.startsWith("--job-template=")));
  assert.ok(!command.some((c) => c.startsWith("--cleanup-job-template=")));
});

test("a Kata of another owner is never installed on, and its nodes are given back as they are", async () => {
  const k = new FakeKata(["a"]);
  k.classes = [{ metadata: { name: KATA_RUNTIME_CLASS }, handler: KATA_RUNTIME_CLASS }];
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m });
  assert.equal(plan.owner, "foreign");
  assert.equal(plan.asks, false);
  assert.deepEqual(
    await converge(asKube(k), plan, { manifest: m, nodes: k.nodes, image: "op", log: () => {}, ...quiet }),
    [],
  );
  assert.deepEqual(k.created, []);
});

/** A node of an architecture, with no Kata, or with jr2's. */
const nodeOf = (name: string, architecture: string, kata = false): NodeObject => ({
  metadata: { name, labels: kata ? { [KATA_NODE_LABEL]: "true" } : {} },
  status: { nodeInfo: { architecture } },
});
/** What a plan and an install of `vmm` do on the cluster: the shim and the nodes of each dispatcher, in order. */
async function installOn(k: FakeKata, vmm?: Vmm): Promise<{ installs: string[]; said: string; plan: KataPlan }> {
  const plan = await planKata(asKube(k), { nodes: k.nodes, manifest: m, ...(vmm ? { vmm } : {}) });
  const [from, applied] = [k.created.length, k.applied.length];
  await converge(asKube(k), plan, { manifest: m, nodes: k.nodes, image: "op", log: () => {}, ...quiet });
  // Each dispatcher comes after the configuration of its handler.
  const shims = k.applied
    .slice(applied)
    .flatMap((a) => /kata-jr2:([a-z-]+):::/.exec(a)?.[1] ?? [])
    .map((shim, i) => `${shim} on ${/--nodes=([^"]+)"/.exec(k.created[from + i]!)![1]}`);
  assert.equal(shims.length, k.created.length - from);
  return { installs: shims, said: describeKataInstall(plan, m)?.join("\n") ?? "", plan };
}
const forcedOn = (k: FakeKata) => k.classes[0]!.metadata.annotations[KATA_VMM_ANNOTATION] as string | undefined;

test("the VMM of a node follows from its architecture: Cloud Hypervisor on amd64, QEMU on arm64, one dispatcher after the other, and one RuntimeClass (ADR-0085)", async () => {
  const amd = new FakeKata([nodeOf("a", "amd64")]);
  const one = await installOn(amd);
  assert.deepEqual(one.installs, ["clh-runtime-rs on a"]);
  assert.match(one.said, /The virtual machine monitor is Cloud Hypervisor on a \(by the architecture of the node\)/);
  assert.equal(versionOf(amd), m.version);
  assert.equal(forcedOn(amd), undefined);
  const arm = new FakeKata([nodeOf("b", "arm64")]);
  assert.deepEqual((await installOn(arm)).installs, ["qemu-runtime-rs on b"]);
  assert.equal(forcedOn(arm), undefined);

  const mixed = new FakeKata([nodeOf("b", "arm64"), nodeOf("a", "amd64"), nodeOf("c", "amd64")]);
  const two = await installOn(mixed);
  assert.deepEqual(two.installs, ["clh-runtime-rs on a,c", "qemu-runtime-rs on b"]);
  assert.match(two.said, /Cloud Hypervisor on a, c; QEMU on b \(/);
  // The RuntimeClass names no version until the last dispatcher ended, and the last one lists the nodes of each: a
  // command that stops before it names the version leaves a record that is right for each node.
  assert.deepEqual(
    classVersions(mixed).map((v) => v.replace(/ .*/, "")),
    ["installing", "installing", m.version],
  );
  assert.equal(mixed.jobs.get(KATA_INSTALL_DISPATCHER)!.metadata.annotations[KATA_NODES_ANNOTATION], "a,c,b");
  assert.equal((await planKata(asKube(mixed), { nodes: mixed.nodes, manifest: m })).asks, false);
});

test("--vmm qemu gives each node QEMU, a later run with no --vmm keeps it, and --vmm cloud-hypervisor takes it off again", async () => {
  const k = new FakeKata([nodeOf("a", "amd64")]);
  const forced = await installOn(k, "qemu");
  assert.deepEqual(forced.installs, ["qemu-runtime-rs on a"]);
  assert.match(forced.said, /is QEMU on a \(--vmm, or an earlier run with it\)/);
  assert.equal(forcedOn(k), "qemu");
  assert.equal(versionOf(k), installVersion(m.version, "qemu"));
  // The same VMM again, by the flag or by what the install has, installs nothing.
  for (const vmm of [undefined, "qemu"] as const) {
    const again = await installOn(k, vmm);
    assert.deepEqual([again.installs, again.plan.asks, again.plan.forced], [[], false, "qemu"]);
  }
  // A new node gets the VMM that the install has.
  k.nodes.push(nodeOf("b", "amd64"));
  assert.deepEqual((await installOn(k)).installs, ["qemu-runtime-rs on b"]);
  assert.equal(forcedOn(k), "qemu");
  // A change of the VMM is an update of each node, after the question.
  const back = await installOn(k, "cloud-hypervisor");
  assert.match(back.said, /updates jr2's Kata to .* The virtual machine monitor is Cloud Hypervisor on a, b/s);
  assert.deepEqual(back.installs, ["clh-runtime-rs on a,b"]);
  assert.equal(forcedOn(k), undefined);
  assert.equal(versionOf(k), m.version);
});

test("the Kata that an earlier Kit installed with QEMU on amd64 gets Cloud Hypervisor by an update, after the question", async () => {
  const k = new FakeKata([nodeOf("a", "amd64", true)]);
  k.classes = [
    { ...jr2Class(), metadata: { name: KATA_RUNTIME_CLASS, annotations: { [KATA_ANNOTATION]: "4.3.1-0" } } },
  ];
  const { installs, plan, said } = await installOn(k);
  assert.equal(plan.asks, true);
  assert.match(said, /updates jr2's Kata/);
  assert.deepEqual(installs, ["clh-runtime-rs on a"]);
});

test("--vmm cloud-hypervisor with a node that is not amd64, and --vmm with a Kata of another owner, are refusals before anything is applied", async () => {
  const k = new FakeKata([nodeOf("a", "amd64"), nodeOf("b", "arm64")]);
  await assert.rejects(installOn(k, "cloud-hypervisor"), (err: Error) => {
    assert.match(err.message, /--vmm cloud-hypervisor: b \(arm64\) cannot have it: no released Kata Containers has/);
    assert.match(err.message, /Nothing was applied/);
    return true;
  });
  const foreign = new FakeKata([nodeOf("a", "amd64")]);
  foreign.classes = [{ metadata: { name: KATA_RUNTIME_CLASS }, handler: KATA_RUNTIME_CLASS }];
  await assert.rejects(installOn(foreign, "qemu"), /is of another owner, whose Kata jr2 never changes/);
  assert.deepEqual([k.applied, k.classWrites, foreign.applied], [[], [], []]);
  // An annotation that this CLI does not know is no architecture's choice.
  const odd = new FakeKata([nodeOf("a", "amd64", true)]);
  odd.classes = [jr2Class()];
  (odd.classes[0] as Json).metadata.annotations[KATA_VMM_ANNOTATION] = "firecracker";
  await assert.rejects(installOn(odd), /jr2\.dev\/kata-vmm="firecracker", which this version of jr2 does not know/);
});

test("the values for a Kata of another owner are those of the VMM of each architecture of the cluster", async () => {
  for (const [nodes, sections] of [
    [[nodeOf("a", "amd64", true)], ["clh"]],
    [[nodeOf("b", "arm64", true)], ["qemu"]],
    [
      [nodeOf("a", "amd64", true), nodeOf("b", "arm64", true)],
      ["clh", "qemu"],
    ],
  ] as const) {
    const k = new FakeKata([...nodes]);
    await assert.rejects(planKata(asKube(k), { nodes: k.nodes, manifest: m }), (err: Error) => {
      assert.deepEqual(
        [...err.message.matchAll(/\[hypervisor\.(\w+)\]/g)].map((x) => x[1]),
        sections,
      );
      return true;
    });
  }
});

test("the rule for /dev/shm is for the nodes where the Kata that jr2 installed runs QEMU", () => {
  const nodes = [nodeOf("a", "amd64", true), nodeOf("b", "arm64", true), nodeOf("c", "arm64")];
  const names = (rc: Json) => qemuNodesOf(rc as never, nodes, m.version).map((n) => n.metadata.name);
  assert.deepEqual(names(jr2Class()), ["b"]);
  const forced = jr2Class() as Json;
  forced.metadata.annotations[KATA_VMM_ANNOTATION] = "qemu";
  assert.deepEqual(names(forced), ["a", "b"]);
  // An earlier Kit gave QEMU to each architecture and wrote no VMM, and an install in progress names no version.
  for (const version of ["4.3.1-87ada508a648", "installing 0a1b"]) {
    const other = jr2Class() as Json;
    other.metadata.annotations[KATA_ANNOTATION] = version;
    assert.deepEqual(names(other), ["a", "b"], version);
  }
  assert.deepEqual(names({ metadata: { name: KATA_RUNTIME_CLASS }, handler: KATA_RUNTIME_CLASS }), []);
  assert.deepEqual(names({ ...jr2Class(), metadata: { ...jr2Class().metadata, name: "kata-other" } }), []);
});

test("the cleanup starts with the configuration of QEMU, which is for each architecture, and the removal takes the objects of each VMM", async () => {
  const items = (JSON.parse(kataObjects(m, "cleanup", {})) as { items: Json[] }).items;
  assert.deepEqual(
    items.map((o) => `${o.kind}/${o.metadata.name}`),
    [
      "ConfigMap/kata-deploy-custom-configs",
      "ConfigMap/kata-deploy-job-templates",
      "Job/kata-deploy-cleanup-dispatcher",
    ],
  );
  assert.match(items[0]!.data["custom-runtimes.list"], /^kata-jr2:qemu-runtime-rs:::.*arm64/);
  const k = new FakeKata([nodeOf("a", "amd64", true)]);
  k.classes = [jr2Class()];
  assert.equal(await uninstallKata(asKube(k), { log: () => {}, ...quiet }), "removed");
  const gone = new Set(
    k.deletedManifests.flatMap((l) => (JSON.parse(l).items as Json[]).map((o) => `${o.kind}/${o.metadata.name}`)),
  );
  for (const o of [...m.install, ...VMMS.flatMap((v) => m.vmms[v].install)] as Json[]) {
    assert.ok(gone.has(`${o.kind}/${o.metadata.name}`), o.metadata.name);
  }
});

test("another command that wrote jr2's RuntimeClass after the read is read again before the dispatcher is made", async () => {
  const k = new FakeKata([nodeOf("a", "amd64", true)]);
  k.classes = [
    { ...jr2Class(), metadata: { name: KATA_RUNTIME_CLASS, annotations: { [KATA_ANNOTATION]: "4.3.1-0" } } },
  ];
  k.beforeReplace = () => {
    k.beforeReplace = undefined;
    k.classes[0]!.metadata.resourceVersion = "7";
  };
  const lines: string[] = [];
  await installKata(asKube(k), {
    manifest: m,
    nodes: ["a"],
    vmms: { a: "cloud-hypervisor" },
    log: (l) => lines.push(l),
    ...quiet,
  });
  assert.ok(lines.some((l) => /another converge changed jr2's RuntimeClass kata-jr2; reading again/.test(l)));
  assert.equal(versionOf(k), m.version);
});
