// `jr2 cluster init` (ADR-0089, ADR-0085): the plan, the one question, the steps, and the images of its pods.

import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { clusterInit, clusterInitPlan, type ClusterInitFacts, type ClusterInitOpts } from "../src/cluster-init.ts";
import { cluster } from "../src/commands/cluster.ts";
import { kitImageRefs, publishedKitRefs, type BuildPort } from "../src/converge/build.ts";
import type { ClusterRecord } from "../src/converge/cluster-record.ts";
import { KATA_INSTALL_DISPATCHER, KATA_NODE_LABEL, KATA_RUNTIME_CLASS } from "../src/converge/kata-install.ts";
import type { NodeObject } from "../src/converge/nodes.ts";
import { proofLabel, proofsOf, type ProofNode } from "../src/converge/proofs.ts";
import type { Offer } from "../src/converge/requirements.ts";
import type { Io } from "../src/output.ts";
import { guestLine } from "./_trials.ts";
import { asKube, factsEntry, FakeKata, jr2Class, m, quiet, type Json } from "./_kata.ts";

type Kata = Extract<ClusterInitFacts["runtime"], { kata: unknown }>["kata"];
const none: Kata = {
  owner: "none",
  current: false,
  kataNodes: [],
  noHandler: [],
  unread: [],
  noKvm: [],
  controlPlane: [],
  asks: false,
};
const record = (over: Partial<ClusterRecord> = {}): ClusterRecord => ({ runtimeClasses: [], accepted: {}, ...over });
const plan = ({ kata = none, ...over }: Partial<ClusterInitFacts> & { kata?: Kata }) =>
  clusterInitPlan({
    nodes: ["a"],
    runtime: { kata },
    record: record(),
    otherKata: [],
    excluded: [],
    person: false,
    ...over,
  });

test("the plan of an install: six steps in order, with each part of the install and each node that is left out", () => {
  const p = plan({
    nodes: ["a", "b"],
    kata: { ...none, unread: ["a", "b"], asks: true },
    excluded: [{ name: "old", reason: "cordoned (spec.unschedulable)" }],
    install: ["kata: jr2 cluster init installs Kata Containers …", "  - in the namespace kube-system: …"],
    person: true,
  });
  assert.ok(p.kind === "run" && p.runtime === "install");
  assert.deepEqual(p.lines, [
    "cluster init: the plan:",
    "  1. nodes: a, b",
    "     left out: old: cordoned (spec.unschedulable)",
    "  2. runtime:",
    "     kata: jr2 cluster init installs Kata Containers …",
    "       - in the namespace kube-system: …",
    "  3. policies: applies the admission policies of the operator's bound (ADR-0001) and of the rule for privilege (ADR-0085)",
    "  4. record: names the RuntimeClass kata-jr2 in jr2-system/jr2-cluster",
    "  5. Trials: runs each Trial on each node, and writes the Proofs on it, as jr2 cluster prove does",
    "  6. lower Levels: when no node can serve a Sandbox, asks for each Requirement that failed and has one",
  ]);
});

test("the plan with nothing to install says what is there", () => {
  const kept = plan({
    kata: { ...none, owner: "jr2", current: true, kataNodes: ["a"], noKvm: [{ node: "b", why: "no /dev/kvm" }] },
    record: record({ runtimeClasses: [KATA_RUNTIME_CLASS] }),
  });
  assert.ok(kept.kind === "run" && kept.runtime === "keep");
  const text = kept.lines.join("\n");
  assert.match(text, /installs nothing\. jr2's Kata is on a\n {5}left out: b: no \/dev\/kvm/);
  assert.match(text, /jr2-system\/jr2-cluster needs no new RuntimeClass/);
  assert.match(text, /accepts none, and names the command/);
  const foreign = plan({ kata: { ...none, owner: "foreign", kataNodes: ["a"] } });
  assert.ok(foreign.kind === "run" && foreign.runtime === "foreign");
  assert.match(foreign.lines.join("\n"), /of another owner .* jr2 never changes it/);
});

test("no node with KVM is a refusal that names each node and the commands of the lower Level, unless the record says how a Sandbox runs", () => {
  const kata = { ...none, noKvm: [{ node: "a", why: "the node has no /dev/kvm" }] };
  const p = plan({ kata });
  assert.equal(p.kind, "refuse");
  assert.match(p.lines[0]!, /^cluster init: no node has KVM/);
  assert.equal(p.lines[1], "  a: the node has no /dev/kvm");
  assert.match(p.lines.at(-1)!, /jr2 cluster accept kernel node .* then jr2 cluster prove/);
  for (const r of [
    record({ accepted: { kernel: { level: "node", date: "2026-12-20" } } }),
    record({ runtimeClasses: ["acme-vm"] }),
  ]) {
    const runs = plan({ kata, record: r });
    assert.ok(runs.kind === "run" && runs.runtime === "none");
  }
  // The record of a node level of the reach says nothing of a runtime.
  assert.equal(
    plan({ kata, record: record({ accepted: { "node-reach": { level: "open", date: "2026-12-20" } } }) }).kind,
    "refuse",
  );
});

test("each node cordoned, and an update of jr2's Kata that a label selector would do on a part of its nodes, are refusals", () => {
  const p = plan({ nodes: [], excluded: [{ name: "old", reason: "cordoned" }] });
  assert.equal(p.kind, "refuse");
  assert.deepEqual(p.lines, [
    "cluster init: each node is cordoned, so there is no node to read",
    "  left out: old: cordoned",
  ]);
  const update = { ...none, owner: "jr2" as const, kataNodes: ["a"], asks: true };
  const part = plan({ kata: update, otherKata: ["b"] });
  assert.equal(part.kind, "refuse");
  assert.match(part.lines[0]!, /leaves out b\. Run jr2 cluster init with no label selector/);
  assert.equal(plan({ kata: update }).kind, "run");
  assert.equal(plan({ kata: { ...update, current: true }, otherKata: ["b"] }).kind, "run");
});

/** A run on `k`. `yes` answers the install; `accept` is a person's answer to each lower Level. */
async function init(k: FakeKata, over: Partial<ClusterInitOpts> = {}) {
  const lines: string[] = [];
  const asked: string[] = [];
  const code = await clusterInit(asKube(k), {
    manifest: m,
    images: async () => ({ operator: "op", harness: "harness" }),
    confirm: async (q) => (asked.push(q), true),
    log: (l) => lines.push(l),
    pollMs: 0,
    now: quiet.now,
    ...over,
  });
  return { code, lines, text: lines.join("\n"), asked };
}
const node = (name: string, more: Json = {}) =>
  ({
    metadata: { name, uid: `u-${name}`, resourceVersion: "1", labels: {}, ...more },
    status: { nodeInfo: { kernelVersion: "6.6.87" } },
  }) as unknown as NodeObject;
/** A cluster whose guests reach the listener of their node, as with Kata on QEMU, on nodes that are containers. */
const qemu = (...names: string[]) => {
  const k = new FakeKata(names.map((n) => ({ ...node(n), status: { nodeInfo: { kernelVersion: "6.6.87" } } })));
  for (const n of names) {
    k.vsockDials[n] = 'jr2.vsock-dial {"kernel":"6.18.56","seccomp":"0","outcome":"connected","why":"reached host"}';
  }
  return k;
};
const proofs = (k: FakeKata, i = 0) =>
  Object.fromEntries(
    [...(proofsOf(k.nodes[i] as ProofNode).get(KATA_RUNTIME_CLASS) ?? [])].map(([r, p]) => [r, p.level]),
  );
const installs = (k: FakeKata) => k.created.filter((c) => c.includes(KATA_INSTALL_DISPATCHER)).length;

test("a run asks one time, installs, names the RuntimeClass in the record and writes the Proofs; a second run asks and installs nothing, and proves again", async () => {
  const k = new FakeKata([{ ...node("a"), status: { nodeInfo: { kernelVersion: "6.6.87" } } }]);
  const first = await init(k);
  assert.equal(first.code, 0, first.text);
  assert.equal(first.asked.length, 1);
  assert.match(first.asked[0]!, /installs Kata Containers .* restarts containerd there/);
  assert.equal(installs(k), 1);
  assert.deepEqual(k.clusterRecord, { version: "1", runtimeClasses: KATA_RUNTIME_CLASS });
  const all = {
    fence: "full",
    kernel: "own",
    "node-reach": "isolated",
    limits: "full",
    privilege: "full",
    work: "full",
    docker: "full",
  };
  assert.deepEqual(proofs(k), all);
  const patched = k.patched.length;
  const second = await init(k);
  assert.equal(second.code, 0, second.text);
  assert.deepEqual(second.asked, []);
  assert.equal(installs(k), 1);
  assert.equal(k.patched.length, patched + 2, "the time of each Proof is of the new Trials");
  assert.match(
    second.text,
    /reads each node with a short pod in jr2-system/,
    "a read that no question came before is said",
  );
  assert.deepEqual(proofs(k), all);
});

test("the policies are applied before the Trials, and a no applies nothing", async () => {
  const k = new FakeKata([node("a")]);
  const { code, lines } = await init(k, { confirm: async () => false });
  assert.equal(code, 1);
  assert.equal(lines.at(-1), "cluster init: aborted — nothing was changed");
  assert.deepEqual([k.applied, k.created, k.patched, k.recordWrites], [[], [], [], []]);
  assert.equal(k.clusterRecord, undefined);
  await init(k);
  const at = (what: string) => k.applied.findIndex((a) => a.includes(what));
  for (const policy of ["jr2-operator-boundary", "jr2-sandbox-privileged"]) {
    assert.ok(at(policy) >= 0 && at(policy) < at("jr2-guest-trial"), policy);
  }
});

test("init exits 1 when the operator's bound does not hold, also when each node can serve a Sandbox (ADR-0089)", async () => {
  const k = new FakeKata([node("a")]);
  k.admission.boundary = false;
  const { code, text } = await init(k);
  assert.equal(code, 1, text);
  assert.match(text, /cluster init: each node where a Trial ran can serve a Sandbox\n/);
  assert.match(text, /cluster init: the operator's bound is not proven/);
  k.admission.boundary = true;
  assert.equal((await init(k)).code, 0);
});

test("with no person, a failure that a lower Level covers accepts nothing, names the command, and exits 1", async () => {
  const k = qemu("a");
  k.reads.a = { kvm: "yes", vsock: [], vsockOk: true, firstPidNamespace: false };
  const { code, text } = await init(k);
  assert.equal(code, 1);
  assert.match(text, /a can serve no Sandbox/);
  assert.match(text, /jr2 cluster accept node-reach open, then jr2 cluster prove/);
  assert.deepEqual(k.clusterRecord, { version: "1", runtimeClasses: KATA_RUNTIME_CLASS });
  // The Trials that passed have their Proofs.
  assert.deepEqual(proofs(k), {
    fence: "full",
    kernel: "own",
    limits: "full",
    privilege: "full",
    work: "full",
    docker: "full",
  });
});

test("a node that no lower Level can make serve a Sandbox gives no question and no command", async () => {
  const stuck = new FakeKata([node("a")]);
  stuck.checks.a = "stuck";
  const open = qemu("a");
  open.reads.a = { kvm: "yes", vsock: [], vsockOk: true, firstPidNamespace: false };
  open.fences.a = 'jr2.fence-trial [{"name":"x","answered":true,"how":"connected"}]';
  for (const k of [stuck, open]) {
    const { code, text } = await init(k, { accept: async () => assert.fail("asked for a Level that gains nothing") });
    assert.equal(code, 1);
    assert.match(text, /a can serve no Sandbox/);
    assert.doesNotMatch(text, /jr2 cluster accept/);
  }
});

test("the record named the default runtime with none: the line of the change says that a node that cannot run Kata gets no new Sandbox", async () => {
  const k = new FakeKata([node("a")]);
  k.clusterRecord = { version: "1", "accepted.kernel": "node 2026-12-20", "accepted.node-reach": "open 2026-12-20" };
  const { text } = await init(k);
  assert.match(text, /names kata-jr2 alone now, so a node that cannot run it gets no new Sandbox/);
  assert.match(text, /run jr2 cluster init --runtime-class kata-jr2 --runtime-class no_runtime_class \(ADR-0089\)/);
  assert.doesNotMatch((await init(k)).text, /alone now/, "the second run changes nothing");
});

test("a person is asked for the highest lower Level that covers the failure, and a yes writes it with the date", async () => {
  const k = qemu("a");
  k.reads.a = { kvm: "yes", vsock: [], vsockOk: true, firstPidNamespace: true };
  const offers: Offer[] = [];
  const now = () => Date.parse("2026-12-26T23:59:00Z");
  const no = await init(k, { now, accept: async (_, o) => (offers.push(o), false) });
  assert.equal(no.code, 1);
  assert.equal(k.clusterRecord!["accepted.node-reach"], undefined);
  let question = "";
  const yes = await init(k, { now, accept: async (q) => ((question = q), true) });
  assert.equal(yes.code, 0, yes.text);
  assert.deepEqual(
    offers.map((o) => [o.requirement, o.level, o.nodes]),
    [["node-reach", "no-listeners", ["a"]]],
  );
  assert.match(question, /accept the Level no-listeners of node reach for each Instance on this cluster\?/);
  assert.equal(k.clusterRecord!["accepted.node-reach"], "no-listeners 2026-12-26");
  assert.deepEqual((await init(k, { now, accept: async () => assert.fail("asked again") })).code, 0);
});

test("a node that the node record names with no KVM is read again before the plan: a refusal comes from a fresh read, and KVM that came is asked for", async () => {
  const k = new FakeKata([{ ...node("a"), status: { nodeInfo: { kernelVersion: "6.6.87" } } }]);
  k.record = { a: factsEntry("u-a", "no", { kvmWhy: "the old reason" }) };
  k.reads.a = { kvm: "no", kvmWhy: "the new reason", vsockOk: true };
  const refused = await init(k);
  assert.equal(refused.code, 1);
  assert.match(refused.text, /no node has KVM[\s\S]*a: the new reason/);
  assert.deepEqual(refused.asked, []);
  assert.ok(
    k.applied.some((a) => a.includes("jr2-operator-boundary")),
    "a refusal applies the policies",
  );
  assert.equal(k.clusterRecord, undefined);
  delete k.reads.a;
  const has = await init(k);
  assert.equal(has.code, 0, has.text);
  assert.equal(has.asked.length, 1);
  assert.equal(installs(k), 1);
});

test("nodes that no read had seen and that have no KVM are the same refusal after the question", async () => {
  const k = new FakeKata([node("a")]);
  k.reads.a = { kvm: "no", kvmWhy: "the node has no /dev/kvm", vsockOk: true };
  const { code, text } = await init(k);
  assert.equal(code, 1);
  assert.match(text, /no node has KVM[\s\S]*a: the node has no \/dev\/kvm/);
  assert.equal(installs(k), 0);
  assert.equal(k.clusterRecord, undefined);
});

test("no KVM and an accepted node's kernel: init installs nothing and proves the cluster's default runtime", async () => {
  const k = new FakeKata([{ ...node("a"), status: { nodeInfo: { kernelVersion: "6.6.87" } } }]);
  k.reads.a = { kvm: "no", kvmWhy: "x", vsockOk: true };
  k.record = { a: factsEntry("u-a", "no", { kvmWhy: "x" }) };
  k.checks.a = guestLine({ kernel: "6.6.87" });
  k.clusterRecord = { version: "1", "accepted.kernel": "node 2026-12-20", "accepted.node-reach": "open 2026-12-20" };
  const { code, text } = await init(k);
  assert.equal(code, 0, text);
  assert.match(text, /requirements: 1 node, no RuntimeClass/);
  assert.equal(k.clusterRecord.runtimeClasses, undefined);
  assert.equal(installs(k), 0);
});

test("-l: the command reads, installs on and proves only the nodes that the label selector selects", async () => {
  const k = new FakeKata([
    { ...node("a", { labels: { pool: "jr2" } }), status: { nodeInfo: { kernelVersion: "6.6.87" } } },
    { ...node("b"), status: { nodeInfo: { kernelVersion: "6.6.87" } } },
  ]);
  const { code, text } = await init(k, { selector: "pool=jr2" });
  assert.equal(code, 0, text);
  assert.ok(k.created.some((c) => c.includes('--nodes=a"')));
  assert.ok(![...k.applied, ...k.created].some((c) => c.includes('"nodeName":"b"')));
  assert.deepEqual(proofs(k, 1), {});
  await assert.rejects(init(k, { selector: "pool=none" }), /the label selector "pool=none" selects no node/);
});

test("a tainted node is in the list, because an Instance may put its Sandboxes there (ADR-0052); a cordoned one is left out and named", async () => {
  const k = new FakeKata([
    { ...node("a"), spec: { taints: [{ key: "pool", value: "jr2", effect: "NoSchedule" }] } },
    { ...node("b"), spec: { unschedulable: true } },
  ]);
  const { code, text } = await init(k);
  assert.equal(code, 0, text);
  assert.match(text, /1\. nodes: a\n {5}left out: b: cordoned/);
});

const CONTROL_PLANE = { spec: { taints: [{ key: "node-role.kubernetes.io/control-plane", effect: "NoSchedule" }] } };

test("a tainted control-plane node gets no Kata and is named, and gets its Trials; -l that selects it installs there (ADR-0085)", async () => {
  const k = new FakeKata([{ ...node("cp", { labels: { role: "cp" } }), ...CONTROL_PLANE }, node("a")]);
  const { code, text, asked } = await init(k);
  assert.equal(code, 0, text);
  assert.match(text, /left out: cp: a control-plane node, with its taint\. .*only when -l selects/);
  assert.match(asked[0]!, /restarts containerd there: a\. .*sandbox\.nodeSelector .* does not limit it.* use -l$/);
  assert.ok(k.created.some((c) => c.includes('--nodes=a"')));
  assert.equal(k.nodes[0]!.metadata.labels![KATA_NODE_LABEL], undefined);
  assert.equal(
    proofsOf(k.nodes[0] as ProofNode)
      .get("query_pod")
      ?.get("query")?.level,
    "full",
    "the Trials run there",
  );
  assert.deepEqual((await init(k)).asked, [], "a second run has nothing to install, and asks nothing");

  const named = await init(k, { selector: "role=cp" });
  assert.equal(named.code, 0, named.text);
  assert.match(named.asked[0]!, /restarts containerd there: cp\. /);
  assert.equal(k.nodes[0]!.metadata.labels![KATA_NODE_LABEL], "true");
  // It has jr2's Kata now, so a run with no selector keeps it.
  assert.match((await init(k)).text, /jr2's Kata is on cp, a/);
});

test("a cluster with tainted control-plane nodes alone is a refusal that names -l, and a control-plane node with no taint is a node like each other", async () => {
  const k = new FakeKata([{ ...node("cp"), ...CONTROL_PLANE }]);
  const { code, text, asked } = await init(k);
  assert.equal(code, 1);
  assert.match(text, /no node can get jr2's Kata, and it installs nothing:\n {2}cp: a control-plane node/);
  assert.match(text, /jr2 cluster init -l kubernetes\.io\/hostname=<node>/);
  assert.doesNotMatch(text, /no node has KVM/);
  assert.deepEqual([asked, installs(k)], [[], 0]);
  // The other node has no KVM: the refusal after the question names both causes.
  const two = new FakeKata([{ ...node("cp"), ...CONTROL_PLANE }, node("a")]);
  two.reads.a = { kvm: "no", kvmWhy: "the node has no /dev/kvm", vsockOk: true };
  const late = await init(two);
  assert.equal(late.code, 1);
  assert.match(late.text, /a: the node has no \/dev\/kvm\n {2}cp: a control-plane node/);
  const kind = new FakeKata([node("cp", { labels: { "node-role.kubernetes.io/control-plane": "" } })]);
  assert.equal((await init(kind)).code, 0);
  assert.equal(installs(kind), 1);
});

test("a person is not asked for a lower Level while one node can serve a Sandbox: the run names that node first, and exits 0 (ADR-0089)", async () => {
  const k = new FakeKata([node("a"), node("b")]);
  k.vsockDials.a = 'jr2.vsock-dial {"kernel":"6.18.56","seccomp":"0","outcome":"connected","why":"reached host"}';
  const { code, text } = await init(k, { accept: async () => assert.fail("asked for a Level of the whole cluster") });
  assert.equal(code, 0, text);
  assert.match(text, /cluster init: b can serve a Sandbox\ncluster init: a can serve none/);
});

test("a cluster's record that is not valid stops the run before anything is applied", async () => {
  const k = new FakeKata([node("a")]);
  k.clusterRecord = { version: "9" };
  await assert.rejects(init(k), /the cluster's record, .* is not valid/);
  assert.deepEqual(k.applied, []);
});

test("the bring-up of the @kind tier runs jr2 cluster init after it makes the cluster, so each node has its runtime and its Proofs (ADR-0010)", async () => {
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
  const k = new FakeKata([
    {
      ...node("a", { labels: { [KATA_NODE_LABEL]: "true" } }),
      status: { nodeInfo: { architecture: "amd64", kernelVersion: "6.6.87" } },
    } as NodeObject,
  ]);
  k.classes = [jr2Class()];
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
    kubeAdmin: asKube(k),
    build,
    kitDir,
  };
  const run = cluster(["init", "--yes", "--context", opts.context ?? "kind-test"], io);
  /** Each image of a pod that the command made. */
  const images = () =>
    new Set(
      k.applied
        .map((a) => JSON.parse(a) as Json)
        .flatMap((o) => (o.kind === "List" ? o.items : [o]))
        .filter((o: Json) => o.kind === "Pod")
        .map((o: Json) => o.spec.containers[0].image as string),
    );
  return { run, k, images, docker, err: () => err };
}

const CHECKOUT = fileURLToPath(new URL("../../..", import.meta.url));
const checkoutRefs = async () => await kitImageRefs(CHECKOUT, { platforms: ["linux/amd64"] });

test("in a kit checkout the pods run the images of the checkout, built and loaded into the kind cluster as jr2 up does, never the published tags (ADR-0038)", async () => {
  const { operator, harness } = await checkoutRefs();
  const { run, images, docker, err } = await initFrom(CHECKOUT);
  assert.equal(await run, 0, err());
  assert.deepEqual(
    docker.filter((d) => d.includes("operator") || d.includes("harness")),
    [
      `build ${operator} linux/amd64 -f ${join(CHECKOUT, "images", "operator", "Dockerfile")}`,
      `kind-load ${operator} → test`,
      `build ${harness} linux/amd64 -f ${join(CHECKOUT, "images", "harness", "Dockerfile")}`,
      `kind-load ${harness} → test`,
    ],
  );
  assert.deepEqual(images(), new Set([operator, harness]));
  assert.ok(err().includes(`images: kit checkout at ${CHECKOUT.replace(/\/$/, "")} — building the Kit images`));
});

test("in a kit checkout the images that the host holds at their tags are loaded, and nothing is built", async () => {
  const { operator, harness } = await checkoutRefs();
  const { run, docker, err } = await initFrom(CHECKOUT, { held: [operator, harness] });
  assert.equal(await run, 0, err());
  assert.deepEqual(docker, [`kind-load ${operator} → test`, `kind-load ${harness} → test`]);
});

test("installed from npm, the pods run the published images, and nothing is built", async () => {
  const installed = await mkdtemp(join(tmpdir(), "jr2-installed-"));
  const { run, images, docker, err } = await initFrom(installed);
  assert.equal(await run, 0, err());
  assert.deepEqual(docker, []);
  const { operator, harness } = publishedKitRefs();
  assert.deepEqual(images(), new Set([operator, harness]));
});

test("in a kit checkout, a context that is not a kind cluster is refused before anything is built or written", async () => {
  const { run, k, docker } = await initFrom(CHECKOUT, { context: "prod" });
  await assert.rejects(run, /^Error: context prod is not a kind cluster — in a kit checkout, this command builds/);
  assert.deepEqual(docker, []);
  assert.deepEqual([k.applied, k.created], [[], []]);
});

test("a node that gives no read gets no install and is named, and the other node gets Kata", async () => {
  const k = new FakeKata([node("a"), node("b")]);
  k.reads.a = "stuck";
  const { code, text } = await init(k);
  assert.equal(code, 0, "no Trial ran on the node a, which has no Kata");
  assert.match(text, /installs nothing on a: jr2's read of the node failed/);
  assert.equal(installs(k), 1);
  assert.equal(k.nodes[0]!.metadata.labels?.["katacontainers.io/kata-runtime"], undefined);
  assert.equal(k.nodes[1]!.metadata.labels?.["katacontainers.io/kata-runtime"], "true");
  const none = new FakeKata([node("a")]);
  none.reads.a = "stuck";
  const all = await init(none);
  assert.equal(all.code, 1);
  assert.match(all.text, /no node answered jr2's read/);
  assert.doesNotMatch(all.text, /no node has KVM/);
  assert.equal(installs(none), 0);
});

test("a node where the install gave no Kata is left out and named, and the other node gets its Proofs (ADR-0089)", async () => {
  const k = new FakeKata([node("a"), node("b")]);
  k.noLabel = ["a"];
  const { code, text } = await init(k);
  assert.equal(code, 0, text);
  assert.match(
    text,
    /a: the install of this command ended, and the node has no label katacontainers\.io\/kata-runtime/,
  );
  assert.match(text, /cluster init: leaves out a, and goes on with the other nodes/);
  assert.match(text, /left out: a: the node lacks the label/);
  const label = proofLabel("fence", KATA_RUNTIME_CLASS);
  assert.equal(k.nodes[0]!.metadata.labels?.[label], undefined);
  assert.equal(k.nodes[1]!.metadata.labels?.[label], "full");
  // No node has Kata: the command stops, and names no RuntimeClass in the record.
  const none = new FakeKata([node("a")]);
  none.noLabel = ["a"];
  await assert.rejects(init(none), /no Kata with jr2's handler after the install/);
  assert.equal(none.clusterRecord?.runtimeClasses, undefined);
});

test("the plan with --runtime-class: no install, and the record's names in the admin's order before the others that it had", () => {
  const p = plan2({ named: ["acme-vm", "kata-qemu"] }, record({ runtimeClasses: ["kata-qemu", "old"] }));
  assert.ok(p.kind === "run" && p.runtime === "named");
  const text = p.lines.join("\n");
  assert.match(text, /runtime: installs nothing\. Uses the RuntimeClasses acme-vm, kata-qemu of the cluster as it is/);
  assert.match(
    text,
    /names the RuntimeClasses acme-vm, kata-qemu, old in jr2-system\/jr2-cluster, the preferred one first/,
  );
  assert.doesNotMatch(text, /Kata|KVM/);
  const same = plan2({ named: ["acme-vm"] }, record({ runtimeClasses: ["acme-vm", "old"] }));
  assert.match(same.lines.join("\n"), /jr2-cluster needs no new RuntimeClass/);
});
const plan2 = (runtime: ClusterInitFacts["runtime"], r: ClusterRecord) =>
  clusterInitPlan({ nodes: ["a"], runtime, record: r, otherKata: [], excluded: [], person: false });

test("--runtime-class on nodes with no KVM and a Kata of another owner: init names the RuntimeClasses, installs nothing and proves each one", async () => {
  const k = new FakeKata([node("a")]);
  k.reads.a = { kvm: "no", kvmWhy: "the node has no /dev/kvm", vsockOk: true };
  k.classes = [
    { metadata: { name: "kata-foreign" }, handler: "kata-x" },
    { metadata: { name: "acme-vm" }, handler: "acme" },
  ];
  const { code, text, asked } = await init(k, { runtimeClasses: ["acme-vm", "kata-foreign"] });
  assert.equal(code, 0, text);
  assert.deepEqual(asked, []);
  assert.equal(installs(k), 0);
  assert.equal(k.clusterRecord!.runtimeClasses, "acme-vm\nkata-foreign");
  for (const c of ["acme-vm", "kata-foreign"]) {
    assert.equal(k.nodes[0]!.metadata.labels![proofLabel("kernel", c)], "own", c);
    assert.equal(k.nodes[0]!.metadata.labels![proofLabel("privilege", c)], "full", c);
  }
  const other = await init(k, { runtimeClasses: ["kata-foreign"] });
  assert.equal(other.code, 0, other.text);
  assert.equal(k.clusterRecord!.runtimeClasses, "kata-foreign\nacme-vm", "a name of the record stays");
});

test("--runtime-class no_runtime_class writes the entry of the default runtime, with no RuntimeClass on the cluster, and proves it (ADR-0089)", async () => {
  const k = new FakeKata([node("a")]);
  k.classes = [{ metadata: { name: "acme-vm" }, handler: "acme" }];
  k.clusterRecord = { version: "1", "accepted.kernel": "node 2026-12-20", "accepted.node-reach": "open 2026-12-20" };
  const err: string[] = [];
  const io = {
    stdout: () => {},
    stderr: (l: string) => void err.push(l),
    env: {},
    cwd: "/",
    kubeAdmin: Object.assign(asKube(k), { context: async () => "kind-test" }),
  } as unknown as Io;
  // As a person types it, up to the refusal of the images: the flag takes the word.
  await cluster(["init", "--yes", "--runtime-class", "no_runtime_class"], io).catch((e: Error) =>
    assert.doesNotMatch(e.message, /--runtime-class|has no RuntimeClass/),
  );
  const { text } = await init(k, { runtimeClasses: ["acme-vm", "no_runtime_class"] });
  assert.match(
    text,
    /Uses the RuntimeClass acme-vm of the cluster and the cluster's default runtime \(no_runtime_class\) as it is/,
  );
  assert.equal(k.clusterRecord["runtimeClasses"], "acme-vm\nno_runtime_class");
  assert.equal(installs(k), 0);
  assert.equal(k.nodes[0]!.metadata.labels![proofLabel("fence", "no_runtime_class")], "full");
  assert.doesNotMatch(text, /alone now/, "the default runtime stays");
});

test("--runtime-class with a name that the cluster does not have is refused before anything is applied", async () => {
  const k = new FakeKata([node("a")]);
  k.classes = [{ metadata: { name: "acme-vm" }, handler: "acme" }];
  await assert.rejects(
    init(k, { runtimeClasses: ["acme-vm", "missing"] }),
    /the cluster has no RuntimeClass missing\. It has acme-vm\..*jr2 installs no runtime.*Nothing was applied/,
  );
  assert.deepEqual([k.applied, k.created, k.clusterRecord], [[], [], undefined]);
});

test("--runtime-class with no name, a name that is none or one name two times is refused before the cluster is read", async () => {
  const io = { kube: {} } as unknown as Io;
  for (const [args, why] of [
    [["--runtime-class", ""], /needs the name of a RuntimeClass/],
    [["--runtime-class", "A b"], /--runtime-class: /],
    [["--runtime-class", "a", "--runtime-class", "a"], /names a two times/],
  ] as const) {
    await assert.rejects(cluster(["init", "--yes", "--context", "kind-test", ...args], io), why);
  }
});

test("--vmm takes qemu or cloud-hypervisor, and with --runtime-class it is refused before the cluster is read (ADR-0085)", async () => {
  const kubeAdmin = new Proxy({}, { get: () => assert.fail("the cluster is not read") });
  const io = { stdout: () => {}, stderr: () => {}, kubeAdmin } as unknown as Io;
  for (const [args, why] of [
    [["--vmm", "firecracker"], /--vmm needs cloud-hypervisor or qemu \(got "firecracker"\)/],
    [["--vmm", ""], /--vmm needs cloud-hypervisor or qemu/],
    [["--vmm", "qemu", "--runtime-class", "acme-vm"], /--vmm chooses the VMM of the Kata that jr2 installs/],
  ] as const) {
    await assert.rejects(cluster(["init", "--yes", "--context", "kind-test", ...args], io), why);
  }
});

test("init with --vmm installs that VMM and says it in the plan, and a label selector cannot change it on a part of the nodes", async () => {
  const amd = (name: string): NodeObject => ({
    ...node(name),
    status: { nodeInfo: { kernelVersion: "6.6.87", architecture: "amd64" } },
  });
  const k = new FakeKata([amd("a")]);
  const { code, text } = await init(k, { vmm: "qemu" });
  assert.equal(code, 0, text);
  assert.match(text, /The virtual machine monitor is QEMU on a/);
  assert.match(text, /with jr2's handler and QEMU on a/);
  const update = clusterInitPlan({
    nodes: ["a"],
    runtime: { kata: { ...none, owner: "jr2", kataNodes: ["a"], asks: true } },
    record: record(),
    otherKata: ["b"],
    excluded: [],
    person: false,
  });
  assert.match(update.lines[0]!, /of another version or VMM than this run/);
});

test("the question for a lower Level says that a node with `work` at `group` serves only a Workspace with no Repo Slot after it", async () => {
  const k = qemu("a");
  k.reads.a = { kvm: "yes", vsock: [], vsockOk: true, firstPidNamespace: true };
  k.says["jr2-work-trial"] = { a: 'jr2.work-trial {"result":"group","why":"no default ACL"}' };
  let question = "";
  const { text } = await init(k, { accept: async (q) => ((question = q), false) });
  assert.match(question, /accept the Level no-listeners of node reach/);
  assert.match(question, /After it, a serves only a Workspace with no Repo Slot/);
  assert.match(text, /^ {2}only for a Workspace with no Repo Slot: a: work: /m);
});
