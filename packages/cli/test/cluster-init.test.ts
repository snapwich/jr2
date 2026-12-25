// `jr2 cluster init` (ADR-0085, ADR-0019): the plan for each case, against the facts of fake nodes, with no cluster.
// The install itself, the node read and the trial pod are the steps of kata-install.ts, which kata-install.test.ts
// covers with `install: true`.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clusterInit,
  clusterInitOutcome,
  clusterInitPlan,
  clusterNodes,
  NODE_READ_NOTICE,
  type ClusterInitFacts,
} from "../src/cluster-init.ts";
import {
  KATA_ANNOTATION,
  KATA_NODE_LABEL,
  KATA_RECORD,
  KATA_RUNTIME_CLASS,
  kataManifest,
} from "../src/converge/kata-install.ts";
import type { KubeAdmin } from "../src/kube.ts";
import { OPERATOR_BOUNDARY } from "../src/converge/operator-boundary.ts";
import { kitImageRefs, publishedKitRefs, type BuildPort } from "../src/converge/build.ts";
import { cluster } from "../src/commands/cluster.ts";
import type { Io } from "../src/output.ts";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { vsockNodeLabel, type NodeObject } from "../src/converge/nodes.ts";
import { COMMANDS, commandNamed } from "../src/command-table.ts";

const none: ClusterInitFacts["kata"] = {
  owner: "none",
  current: false,
  kataNodes: [],
  noHandler: [],
  unread: [],
  noKvm: [],
  asks: false,
};

test("the VM case on a cluster with no Kata: it asks, with the list of each part, and names each node that it leaves out", () => {
  const plan = clusterInitPlan({
    kata: { ...none, unread: ["a", "b"], asks: true },
    excluded: [{ name: "cp", reason: "tainted node-role.kubernetes.io/control-plane:NoSchedule" }],
    install: ["kata: jr2 cluster init installs Kata Containers …", "  - in the namespace kube-system: …"],
  });
  assert.equal(plan.kind, "ask");
  assert.deepEqual(plan.lines, [
    "kata: jr2 cluster init installs Kata Containers …",
    "  - in the namespace kube-system: …",
    "  left out: cp (tainted node-role.kubernetes.io/control-plane:NoSchedule)",
  ]);
});

test("a second run with nothing to change says so in one line and changes nothing", () => {
  const plan = clusterInitPlan({
    kata: { ...none, owner: "jr2", current: true, kataNodes: ["a"], noKvm: [{ node: "b", why: "no /dev/kvm" }] },
    excluded: [],
  });
  assert.equal(plan.kind, "done");
  assert.deepEqual(plan.lines, [
    `cluster init: nothing to change — jr2's Kata is on a, with the RuntimeClass ${KATA_RUNTIME_CLASS}`,
    "  left out: b (no /dev/kvm)",
  ]);
});

test("a Kata of another owner with jr2's RuntimeClass is used as it is, and never changed", () => {
  const plan = clusterInitPlan({ kata: { ...none, owner: "foreign", kataNodes: ["a"] }, excluded: [] });
  assert.equal(plan.kind, "done");
  assert.match(plan.lines[0]!, /a Kata Containers of another owner .* jr2 never changes it/);
});

test("no node with KVM is a refusal that names each node, and says the case that jr2 up finds", () => {
  const facts: ClusterInitFacts = {
    kata: { ...none, noKvm: [{ node: "a", why: "the node has no /dev/kvm" }] },
    excluded: [],
  };
  const plain = clusterInitPlan(facts);
  assert.equal(plain.kind, "refuse");
  assert.match(plain.lines[0]!, /^cluster init: no node has KVM/);
  assert.equal(plain.lines[1], "  a: the node has no /dev/kvm");
  assert.match(plain.lines.join("\n"), /the node's-kernel case/);
  // The same refusal after the read, when the read found no KVM.
  const after = clusterInitOutcome({ case: "node", nodes: [{ node: "a", why: "the node has no /dev/kvm" }] });
  assert.equal(after.code, 1);
  assert.deepEqual(after.lines, plain.lines);
});

test("a cluster whose each node is cordoned is a refusal, and each node is named", () => {
  const plan = clusterInitPlan({ kata: none, excluded: [{ name: "old", reason: "cordoned" }] });
  assert.equal(plan.kind, "refuse");
  assert.match(plan.lines[0]!, /each node of the cluster is cordoned/);
  assert.deepEqual(plan.lines.slice(1), ["  left out: old (cordoned)"]);
});

test("the VM case after the install names its nodes and the command that removes it", () => {
  const out = clusterInitOutcome({ case: "kata", runtimeClass: KATA_RUNTIME_CLASS, nodes: ["a", "b"], left: [] });
  assert.equal(out.code, 0);
  assert.match(
    out.lines[0]!,
    /the VM case — jr2's Kata, with the RuntimeClass kata-jr2, on a, b\. .*jr2 cluster remove/,
  );
});

/** The operator image of an installed kit: the published tag. */
const published = async () => publishedKitRefs().operator;

/** A cluster that the API alone describes: nodes, RuntimeClasses, and no record of jr2's. Each write throws. */
function fakeKube(nodes: NodeObject[], classes: Array<Record<string, any>>) {
  const writes: string[] = [];
  const write = async (what: string) => {
    writes.push(what);
    throw new Error(`a write: ${what}`);
  };
  const kube = {
    context: async () => "kind-test",
    listJson: async (opts: { kind: string }) =>
      (opts.kind === "node" ? nodes : opts.kind === "runtimeclass" ? classes : []) as any,
    getJson: async () => undefined,
    apply: async () => write("apply"),
    create: async () => write("create"),
    replace: async () => write("replace"),
    deleteObject: async () => write("delete"),
    deleteIf: async () => write("delete"),
    logs: async () => "",
  } as unknown as KubeAdmin;
  return { kube, writes };
}

/** A cluster whose node read answers: each node read's pod ends at once with the node's facts (`answer`, KVM by
 * default), and each write is recorded, as `<kind> <namespace>/<name or app>`. `record` is jr2's record of the nodes
 * (each entry as text), and a write of the record replaces it. */
function readingKube(
  nodes: NodeObject[],
  classes: Array<Record<string, any>>,
  opts: { record?: Record<string, string>; answer?: Record<string, unknown> } = {},
) {
  const writes: string[] = [];
  /** The image of each container of each pod that the run made. */
  const images: string[] = [];
  const pods = new Map<string, unknown>();
  const podLogs = new Map<string, string>();
  let record = opts.record;
  let recordVersion = 1;
  /** A write of jr2's record names the version that it read (ADR-0085). */
  const writeRecord = (o: { metadata: { namespace: string; name: string }; data: Record<string, string> }) => {
    writes.push(`ConfigMap ${o.metadata.namespace}/${o.metadata.name}`);
    writes.push(`data ${JSON.stringify(o.data)}`);
    record = o.data;
    recordVersion++;
  };
  const answer = opts.answer ?? { kvm: "yes", vsockOk: true, shmBytes: 2 ** 30 };
  const kube = {
    context: async () => "kind-test",
    listJson: async (o: { kind: string }) =>
      (o.kind === "node"
        ? nodes
        : o.kind === "runtimeclass"
          ? classes
          : o.kind === "configmap" && record !== undefined
            ? [{ metadata: { name: KATA_RECORD, resourceVersion: String(recordVersion) }, data: record }]
            : []) as any,
    getJson: async (opts: { kind: string; name: string }) =>
      opts.kind === "pod"
        ? pods.get(opts.name)
        : opts.kind === "namespace" || opts.kind === "serviceaccount"
          ? {}
          : undefined,
    apply: async (opts: { manifest: string }) => {
      const doc = JSON.parse(opts.manifest) as { kind: string; items?: any[] };
      for (const o of doc.kind === "List" ? doc.items! : [doc]) {
        writes.push(`${o.kind} ${o.metadata.namespace}/${o.metadata.labels?.app ?? o.metadata.name}`);
        if (o.kind === "Pod") {
          images.push(...(o.spec?.containers ?? []).map((c: { image: string }) => c.image));
          const app = o.metadata.labels?.app;
          if (app === "jr2-vsock-listen") {
            pods.set(o.metadata.name, { status: { phase: "Running" } });
            podLogs.set(o.metadata.name, 'jr2.vsock-listen {"port":41234,"control":40001}\n');
          } else {
            const message =
              app === "jr2-vsock-dial"
                ? 'jr2.vsock-dial {"kernel":"6.18.56","seccomp":"0","outcome":"refused","why":"connect refused"}'
                : app === "jr2-vsock-control"
                  ? 'jr2.vsock-control {"port":41234,"listening":true,"accepted":0}'
                  : app === "jr2-kata-trial"
                    ? 'jr2.kata-trial {"kernel":"6.18.56","seccomp":"2","emptyDirFs":"ext4","emptyDirSource":"/dev/sda"}'
                    : `jr2.node-read ${JSON.stringify(answer)}`;
            pods.set(o.metadata.name, {
              status: {
                phase: "Succeeded",
                containerStatuses: [
                  {
                    state: {
                      terminated: {
                        message,
                      },
                    },
                  },
                ],
              },
            });
          }
        }
        if (o.kind === "ConfigMap") {
          writes.push(`data ${JSON.stringify(o.data)}`);
          record = o.data;
        }
      }
    },
    create: async (opts: { manifest: string }) => {
      const o = JSON.parse(opts.manifest);
      // Each namespace is there, as `getJson` says: the API answers AlreadyExists, and nothing is written.
      if (o.kind === "Namespace") return "exists";
      if (o.kind === "ConfigMap" && o.metadata.name === KATA_RECORD) {
        if (record !== undefined) return "exists";
        writeRecord(o);
        return "created";
      }
      writes.push(`create ${opts.manifest}`);
      return "created";
    },
    replace: async (opts: { manifest: string }) => {
      const o = JSON.parse(opts.manifest);
      if (o.kind !== "ConfigMap" || o.metadata.name !== KATA_RECORD) throw new Error("a replace");
      if (record === undefined || o.metadata.resourceVersion !== String(recordVersion)) return "changed";
      writeRecord(o);
      return "replaced";
    },
    deleteObject: async () => {},
    deleteIf: async () => {
      throw new Error("a delete");
    },
    // A label of a node: `label <node> <key>=<value>` or `label <node> <key>-`, in the order of the keys.
    label: async (o: { kind: string; name: string; labels: Record<string, string | null> }) => {
      for (const [k, v] of Object.entries(o.labels))
        writes.push(`label ${o.name} ${v === null ? `${k}-` : `${k}=${v}`}`);
    },
    logs: async (o: { pod?: string }) => (o?.pod ? (podLogs.get(o.pod) ?? "") : ""),
  } as unknown as KubeAdmin;
  return { kube, writes, images };
}

test("jr2 cluster init on a cluster where it has nothing to install asks nothing, changes no node, and reads each node into the record (ADR-0085)", async () => {
  const m = await kataManifest();
  const { kube, writes } = readingKube(
    [
      {
        metadata: { name: "a", uid: "ua", labels: { [KATA_NODE_LABEL]: "true" } },
        status: { nodeInfo: { kernelVersion: "6.6.87" } },
      },
      { metadata: { name: "cp" }, spec: { unschedulable: true } },
    ] as NodeObject[],
    [{ metadata: { name: KATA_RUNTIME_CLASS, annotations: { [KATA_ANNOTATION]: m.version } }, handler: "kata-jr2" }],
  );
  const lines: string[] = [];
  const asked: string[] = [];
  const code = await clusterInit(kube, {
    manifest: m,
    operatorImage: published,
    confirm: async (q) => {
      asked.push(q);
      return true;
    },
    log: (l) => lines.push(l),
    pollMs: 0,
  });
  assert.equal(code, 0);
  assert.deepEqual(asked, []);
  // The node read's pod, the vsock-isolation trial pods on the Kata node, and the record writes in jr2-system.
  assert.deepEqual(writes.slice(0, 2), ["Pod jr2-system/jr2-node-read", "ConfigMap jr2-system/jr2-kata-nodes"]);
  // The control after the dial proves that the listener was alive at it (ADR-0085).
  assert.deepEqual(writes.slice(3, 7), [
    "Pod jr2-system/jr2-vsock-listen",
    "Pod jr2-system/jr2-vsock-dial",
    "Pod jr2-system/jr2-vsock-control",
    "ConfigMap jr2-system/jr2-kata-nodes",
  ]);
  const data = JSON.parse(writes[7]!.slice("data ".length)) as Record<string, string>;
  // The admission policy that holds the operator's writes, with its binding (ADR-0001). Then the trial of jr2's runtime
  // on the node, and jr2's labels of each sandbox.vsock value that the node meets: a Sandbox is placed only on a node
  // with the label of its Instance's value (ADR-0085).
  assert.deepEqual(writes.slice(8), [
    `ValidatingAdmissionPolicy undefined/${OPERATOR_BOUNDARY}`,
    `ValidatingAdmissionPolicyBinding undefined/${OPERATOR_BOUNDARY}`,
    "Pod jr2-system/jr2-kata-trial",
    `label a ${vsockNodeLabel("isolated")}=true`,
    `label a ${vsockNodeLabel("no-listeners")}=true`,
    `label a ${vsockNodeLabel("warn")}=true`,
  ]);
  assert.deepEqual(Object.keys(data), ["a"]);
  const entry = JSON.parse(data.a!);
  assert.equal(entry.uid, "ua");
  assert.equal(entry.kvm, "yes");
  assert.equal(entry.shmBytes, 2 ** 30);
  assert.equal(entry.vsockIsolated, true);
  assert.ok(!Number.isNaN(Date.parse(entry.at)), "the time of the read");
  // No question comes before this read, so the first line says what the read does to a node.
  assert.equal(lines[0], NODE_READ_NOTICE);
  assert.match(lines[0]!, /loads the kernel module vsock_diag/);
  assert.match(lines[1]!, /^vsock: a: isolated —/);
  assert.equal(lines[2], `operator: applying the admission policy ${OPERATOR_BOUNDARY} with its binding`);
  assert.match(lines[3]!, /^kata: a: labeled sandbox-vsock\.jr2\.dev\/isolated, /);
  assert.match(lines[4]!, /^cluster init: nothing to change — jr2's Kata is on a/);
  assert.match(lines[5]!, /^ {2}left out: cp \(cordoned/);
});

test("jr2 cluster init reads again each node that its record names with no KVM before it refuses or leaves the node out, so a node that has KVM now is asked for, and a refusal comes from a fresh read (ADR-0085)", async () => {
  const m = await kataManifest();
  const stale = {
    a: JSON.stringify({
      uid: "ua",
      kernel: "6.6.87",
      kvm: "no",
      kvmWhy: "no /dev/kvm",
      vsockOk: true,
      at: "2026-11-01T00:00:00Z",
    }),
  };
  // The node as its kubelet reports it: the record's entry is its own by its uid and its kernel version (ADR-0085).
  const nodeA = [{ metadata: { name: "a", uid: "ua" }, status: { nodeInfo: { kernelVersion: "6.6.87" } } }];
  // The node has KVM now: the run reads it, records it, and asks to install there.
  {
    const { kube, writes } = readingKube(nodeA as unknown as NodeObject[], [], {
      record: { ...stale },
    });
    const lines: string[] = [];
    const asked: Array<readonly string[]> = [];
    const code = await clusterInit(kube, {
      manifest: m,
      operatorImage: published,
      confirm: async (_q, l) => {
        asked.push(l);
        return false;
      },
      log: (l) => lines.push(l),
      pollMs: 0,
    });
    assert.equal(asked.length, 1, lines.join("\n"));
    assert.match(asked[0]!.join("\n"), /installs Kata Containers/);
    assert.deepEqual(writes.slice(0, 2), ["Pod jr2-system/jr2-node-read", "ConfigMap jr2-system/jr2-kata-nodes"]);
    const entry = JSON.parse((JSON.parse(writes[2]!.slice("data ".length)) as Record<string, string>).a!);
    assert.equal(entry.kvm, "yes");
    assert.notEqual(entry.at, "2026-11-01T00:00:00Z");
    assert.equal(code, 1);
    assert.deepEqual(lines, [
      NODE_READ_NOTICE,
      "cluster init: aborted — no node was changed; the record of the nodes was written",
    ]);
  }
  // The node still has no KVM: the refusal names the reason of this run's read, and the record is fresh.
  {
    const { kube, writes } = readingKube(nodeA as unknown as NodeObject[], [], {
      record: { ...stale },
      answer: { kvm: "no", kvmWhy: "the node has no /dev/kvm now", vsockOk: true },
    });
    const lines: string[] = [];
    const code = await clusterInit(kube, {
      manifest: m,
      operatorImage: published,
      confirm: async () => assert.fail("a refusal asks nothing"),
      log: (l) => lines.push(l),
      pollMs: 0,
    });
    assert.equal(code, 1);
    assert.match(lines.join("\n"), /no node has KVM/);
    assert.match(lines.join("\n"), /a: the node has no \/dev\/kvm now/);
    assert.doesNotMatch(lines.join("\n"), /a: no \/dev\/kvm$/m);
    assert.deepEqual(writes.slice(0, 2), ["Pod jr2-system/jr2-node-read", "ConfigMap jr2-system/jr2-kata-nodes"]);
    // With no KVM, jr2 up still runs the operator: the refusal applies the policy that holds its writes (ADR-0001).
    assert.deepEqual(writes.slice(3), [
      `ValidatingAdmissionPolicy undefined/${OPERATOR_BOUNDARY}`,
      `ValidatingAdmissionPolicyBinding undefined/${OPERATOR_BOUNDARY}`,
    ]);
  }
});

test("jr2 cluster init reads a tainted node, because an Instance may put its Sandboxes there (ADR-0052)", async () => {
  const m = await kataManifest();
  const pool = { key: "jr2.dev/sandbox", value: "true", effect: "NoSchedule" };
  const { kube, writes } = fakeKube(
    [{ metadata: { name: "sandbox-pool-1" }, spec: { taints: [pool] } }] as NodeObject[],
    [],
  );
  const lines: string[] = [];
  const asked: Array<readonly string[]> = [];
  const code = await clusterInit(kube, {
    manifest: m,
    operatorImage: published,
    confirm: async (_q, l) => {
      asked.push(l);
      return false;
    },
    log: (l) => lines.push(l),
  });
  // It asks to install on the tainted node, and leaves out no node.
  assert.equal(asked.length, 1);
  assert.doesNotMatch(asked[0]!.join("\n"), /left out/);
  assert.doesNotMatch(asked[0]!.join("\n"), /sandbox\.tolerations/);
  assert.deepEqual(writes, []);
  assert.equal(code, 1);
  assert.deepEqual(lines, ["cluster init: aborted — nothing was changed"]);
  // A cordoned node is still left out, and its reason names no setting of an Instance.
  const { nodes, excluded } = clusterNodes([
    { metadata: { name: "a" }, spec: { taints: [pool] } },
    { metadata: { name: "b" }, spec: { unschedulable: true } },
  ]);
  assert.deepEqual(
    nodes.map((n) => n.metadata.name),
    ["a"],
  );
  assert.deepEqual(excluded, [{ name: "b", reason: "cordoned (spec.unschedulable)" }]);
});

test("jr2 cluster init asks before it writes, and a no writes nothing", async () => {
  const m = await kataManifest();
  const { kube, writes } = fakeKube([{ metadata: { name: "a" } }] as NodeObject[], []);
  const lines: string[] = [];
  const asked: Array<{ q: string; lines: readonly string[] }> = [];
  const code = await clusterInit(kube, {
    manifest: m,
    operatorImage: published,
    confirm: async (q, l) => {
      asked.push({ q, lines: l });
      return false;
    },
    log: (l) => lines.push(l),
  });
  assert.equal(code, 1);
  assert.equal(asked.length, 1);
  assert.match(
    asked[0]!.q,
    /install Kata Containers .* on each node with KVM in the list above, and restart containerd/,
  );
  assert.match(asked[0]!.lines.join("\n"), /kata: jr2 cluster init installs Kata Containers/);
  assert.match(asked[0]!.lines.join("\n"), /jr2 cluster remove removes it/);
  assert.deepEqual(writes, []);
  assert.deepEqual(lines, ["cluster init: aborted — nothing was changed"]);
});

test("jr2 cluster init and jr2 cluster remove are in the command table, with ADR-0085", () => {
  for (const name of ["cluster init", "cluster remove"] as const) {
    const c = commandNamed(name);
    assert.ok(c.adrs.includes("0085"), name);
    assert.deepEqual(
      c.flags.map((f) => f.name),
      ["yes", "kit-registry", "context"],
    );
  }
  assert.equal(COMMANDS.filter((c) => c.verb === "cluster").length, 2);
});

test("the bring-up of the @kind tier runs jr2 cluster init after it makes the cluster, so the tier runs in the VM case (ADR-0010)", async () => {
  const { readFile } = await import("node:fs/promises");
  const justfile = await readFile(new URL("../../../justfile", import.meta.url), "utf8");
  // The recipe takes the kind config file as a parameter, with the one-node file as its default.
  const recipe = /^e2e-kind-up(?: [^:\n]*)?:\n((?: {4}.*\n)+)/m.exec(justfile)?.[1] ?? "";
  const lines = recipe.split("\n").map((l) => l.trim());
  const create = lines.findIndex((l) => l.includes("kind create cluster"));
  const init = lines.findIndex((l) => /packages\/cli\/bin\/jr2\.js cluster init --yes --context kind-/.test(l));
  assert.ok(create >= 0, "the recipe makes the cluster");
  assert.ok(init > create, "the recipe runs jr2 cluster init after it makes the cluster");
});

/** The run of `jr2 cluster init` as the bin runs it, on a kind node with KVM and jr2's Kata (nothing to install), with
 * `kitDir` as the place where the checkout detection starts. Each docker step is recorded. `held` is the tags of the
 * jr2-labeled images that the host daemon holds. */
async function initFrom(kitDir: string, opts: { context?: string; held?: string[] } = {}) {
  const m = await kataManifest();
  const { kube, writes, images } = readingKube(
    [
      {
        metadata: { name: "a", uid: "ua", labels: { [KATA_NODE_LABEL]: "true" } },
        status: { nodeInfo: { architecture: "amd64", kernelVersion: "6.6.87" } },
      },
    ] as unknown as NodeObject[],
    [{ metadata: { name: KATA_RUNTIME_CLASS, annotations: { [KATA_ANNOTATION]: m.version } }, handler: "kata-jr2" }],
  );
  const docker: string[] = [];
  const build = {
    build: async (req: { tag: string; platforms: readonly string[]; dockerfile?: string }) =>
      void docker.push(`build ${req.tag} ${req.platforms.join(",")} -f ${req.dockerfile}`),
    kindLoad: async (tag: string, cluster: string) => void docker.push(`kind-load ${tag} → ${cluster}`),
    push: async (tag: string) => void docker.push(`push ${tag}`),
    hostImages: async () =>
      (opts.held ?? []).map((tag) => ({ id: `sha256:${tag}`, tags: [tag], bytes: 1, labels: {} })),
    buildablePlatforms: async () => ["linux/amd64"],
  } as unknown as BuildPort;
  let err = "";
  const io: Io = {
    stdout: () => {},
    stderr: (s) => void (err += s),
    env: {},
    cwd: tmpdir(),
    kubeAdmin: kube,
    build,
    kitDir,
  };
  const run = cluster(["init", "--yes", "--context", opts.context ?? "kind-test"], io);
  return { run, writes, images, docker, err: () => err };
}

const CHECKOUT = fileURLToPath(new URL("../../..", import.meta.url));
const checkoutOperator = async () => (await kitImageRefs(CHECKOUT, { platforms: ["linux/amd64"] })).operator;

test("jr2 cluster init in a kit checkout runs its node read on the operator image of the checkout, built and loaded into the kind cluster as jr2 up builds and loads it, never on the published tag (ADR-0038)", async () => {
  const ref = await checkoutOperator();
  const { run, images, docker, err } = await initFrom(CHECKOUT);
  assert.equal(await run, 0, err());
  assert.deepEqual(docker, [
    `build ${ref} linux/amd64 -f ${join(CHECKOUT, "images", "operator", "Dockerfile")}`,
    `kind-load ${ref} → test`,
  ]);
  assert.deepEqual(
    images,
    [ref, ref, ref, ref, ref],
    "the node read, the vsock trial and the trial of the runtime run the image of the checkout",
  );
  assert.ok(err().includes(`images: kit checkout at ${CHECKOUT.replace(/\/$/, "")} — building the Kit image operator`));
  assert.ok(err().includes(`operator image: building ${ref}\n`), err());
});

test("jr2 cluster init in a kit checkout loads the operator image that the host holds at its tag, and builds nothing", async () => {
  const ref = await checkoutOperator();
  const { run, images, docker, err } = await initFrom(CHECKOUT, { held: [ref] });
  assert.equal(await run, 0, err());
  assert.deepEqual(docker, [`kind-load ${ref} → test`]);
  assert.deepEqual(images, [ref, ref, ref, ref, ref]);
  // The command has no --force, so the line names none.
  assert.ok(err().includes(`operator image: ${ref} (host-built — build skipped, delivering)\n`), err());
});

test("jr2 cluster init installed from npm runs its node read on the published operator image, and builds nothing", async () => {
  const installed = await mkdtemp(join(tmpdir(), "jr2-installed-"));
  const { run, images, docker, err } = await initFrom(installed);
  assert.equal(await run, 0, err());
  assert.deepEqual(docker, []);
  assert.deepEqual(images, Array(5).fill(publishedKitRefs().operator));
});

test("jr2 cluster init in a kit checkout refuses a context that is not a kind cluster, before it builds or writes anything", async () => {
  const { run, writes, docker } = await initFrom(CHECKOUT, { context: "prod" });
  await assert.rejects(run, (e: Error) => {
    assert.equal(
      e.message,
      "context prod is not a kind cluster — in a kit checkout, jr2 cluster init builds the operator image of its node " +
        "read and its trial pods, and delivers it by kind load only: it reads no jr2.config.ts, so it has no " +
        "`registry` to push to. Run it against a kind cluster, or run the jr2 CLI installed from npm, which uses the " +
        "published image (ADR-0038)",
    );
    return true;
  });
  assert.deepEqual(docker, []);
  assert.deepEqual(writes, []);
});
