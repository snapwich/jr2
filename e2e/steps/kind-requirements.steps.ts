// The Requirements of a Sandbox at its cluster (ADR-0089), as a person sees them: the report that `jr2 up` prints, the
// same report in `jr2 status`, a node that proves nothing, and what a converge and `jr2 cluster prove` say when a fixture
// makes a Requirement false.

import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { acceptedOf, kataOnQemu, readRecordData } from "../lib/cluster-record.ts";
import { reportIn, reportLinesIn, type ReportPart } from "../lib/requirements-report.ts";
import { kubectl, sandboxPodOf } from "./kind.steps.ts";
import type { E2EWorld } from "./world.ts";

const exec = promisify(execFile);

/** What the last `jr2` command printed. */
export const saidBy = (world: E2EWorld): string => `${world.last?.stdout ?? ""}\n${world.last?.stderr ?? ""}`;

/** The converge's report: one part, because the record of each cluster of the tier names one RuntimeClass or none. */
function converged(world: E2EWorld): ReportPart {
  const said = saidBy(world);
  const parts = reportIn(said);
  assert.equal(parts.length, 1, `jr2 up printed one report of the Requirements:\n${said.slice(-6000)}`);
  return parts[0]!;
}

function rowOf(world: E2EWorld, name: string): { state: string; text: string } {
  const row = converged(world).rows.get(name);
  assert.ok(row, `the report has a line of "${name}":\n${reportLinesIn(saidBy(world)).join("\n")}`);
  return row;
}

Then("jr2 up reports the Requirement {string} as proven", function (this: E2EWorld, name: string): void {
  const row = rowOf(this, name);
  assert.equal(row.state, "proven", `${name}: ${JSON.stringify(row)}`);
});

Then(
  "jr2 up reports the Requirement {string} as proven, needed by the workflow {string}",
  function (this: E2EWorld, name: string, workflow: string): void {
    const row = rowOf(this, name);
    assert.equal(row.state, "proven", `${name}: ${JSON.stringify(row)}`);
    const needed = /\(needed by workflow (.*)\)$/.exec(row.text)?.[1] ?? "";
    assert.ok(needed.split(", ").includes(JSON.stringify(workflow)), `${name}: ${JSON.stringify(row)}`);
  },
);

async function assertLowered(world: E2EWorld, name: string, level: string): Promise<void> {
  const accepted = acceptedOf(await readRecordData(), name.replace(" ", "-"));
  assert.equal(accepted?.level, level, "the cluster's record accepts the Level");
  assert.deepEqual(rowOf(world, name), {
    state: "lowered",
    text: `${level}, accepted by the cluster's record of ${accepted!.date}`,
  });
}

Then(
  "jr2 up reports the Requirement {string} as lowered to {string}, with the date of the cluster's record",
  async function (this: E2EWorld, name: string, level: string): Promise<void> {
    await assertLowered(this, name, level);
  },
);

Then(
  "jr2 up reports the Requirement {string} as proven, or as lowered to {string} where jr2's Kata has QEMU",
  async function (this: E2EWorld, name: string, level: string): Promise<void> {
    if (await kataOnQemu()) return await assertLowered(this, name, level);
    const row = rowOf(this, name);
    assert.equal(row.state, "proven", `${name}: ${JSON.stringify(row)}`);
  },
);

// ---- jr2 status ----------------------------------------------------------------------------------------------------

type Asked = { report: string[]; asked: number; pods: string };
const statusAsked = new WeakMap<E2EWorld, Asked>();

When("I ask jr2 status of the Instance while I watch the pods of its namespace", async function (this: E2EWorld) {
  const report = reportLinesIn(saidBy(this));
  assert.ok(report.length > 1, "jr2 up printed the report of the Requirements");
  // Each pod that is made in the namespace from now on. The Instance is at rest: nothing else makes one.
  const before = new Set((await kubectl(this, ["get", "pods", "-o", "name"])).split("\n"));
  const watch = spawn("kubectl", ["-n", this.namespace!, "get", "pods", "--watch", "-o", "name"]);
  let seen = "";
  watch.stdout.on("data", (d: Buffer) => (seen += d.toString()));
  this.closers.push(async () => void watch.kill());
  // The watch prints each pod that is there first, so it is open when it printed one.
  for (const deadline = Date.now() + 30_000; seen === ""; await sleep(100)) {
    assert.ok(Date.now() < deadline, "the watch of the pods opened");
  }
  const asked = Date.now();
  const r = await this.runCli(["status"]);
  assert.equal(r.code, 0, `jr2 status failed: ${r.stderr}`);
  await sleep(1_000);
  watch.kill();
  const pods = seen.split("\n").filter((p) => p !== "" && !before.has(p));
  statusAsked.set(this, { report, asked, pods: pods.join(", ") });
});

Then(
  "jr2 status shows the report that jr2 up printed, with the time of that converge",
  function (this: E2EWorld): void {
    const { report, asked } = statusAsked.get(this)!;
    const lines = this.last!.stdout.split("\n");
    const at = lines.findIndex((l) => l.startsWith("requirements of the last converge, "));
    assert.ok(at >= 0, `jr2 status shows the Requirements:\n${this.last!.stdout}`);
    const time = Date.parse(/^requirements of the last converge, (\S+) /.exec(lines[at]!)?.[1] ?? "");
    assert.ok(time < asked, `the time is that of the converge, before jr2 status ran: ${lines[at]}`);
    assert.deepEqual(lines.slice(at + 1, at + 1 + report.length), report);
  },
);

Then("jr2 status made no pod", function (this: E2EWorld): void {
  assert.equal(statusAsked.get(this)!.pods, "", "no pod was made in the namespace while jr2 status ran");
});

// ---- a node that proves nothing ------------------------------------------------------------------------------------

/** The label and the taint of the node with no machine. No kubelet runs its pods: the step plays the part of one. It
 * answers jr2's node read, because a node that jr2 cannot read refuses the converge (ADR-0085), and it refuses each
 * other pod. */
const NO_MACHINE = "e2e.jr2.test/no-machine";
const REFUSAL = "this node of the e2e suite has no machine";
/** What the node read tells of the node: KVM, and a /dev/shm that holds the VM of each Size. */
const NODE_READ = { kvm: "yes", vsock: [], vsockOk: true, firstPidNamespace: false, shmBytes: 2 ** 40 };
const REFUSED = { status: { phase: "Failed", reason: "E2ENoMachine", message: REFUSAL } };
const READ_ANSWER = {
  status: {
    phase: "Succeeded",
    containerStatuses: [
      {
        name: "read",
        image: "none",
        imageID: "none",
        ready: false,
        restartCount: 0,
        state: {
          terminated: { exitCode: 0, reason: "Completed", message: `jr2.node-read ${JSON.stringify(NODE_READ)}` },
        },
      },
    ],
  },
};
const noMachine = new WeakMap<E2EWorld, string>();

async function input(args: string[], object: unknown): Promise<void> {
  const child = execFile("kubectl", args);
  child.stdin?.end(JSON.stringify(object));
  let stderr = "";
  child.stderr?.on("data", (d: Buffer | string) => (stderr += d.toString()));
  const code = await new Promise<number>((resolve) => child.on("close", (c) => resolve(c ?? 1)));
  assert.equal(code, 0, `kubectl ${args.join(" ")}: ${stderr}`);
}

/** Make the node with no machine, and play its kubelet until the scenario ends. A `ready` one says so of itself again and
 * again, as a kubelet does, so that the cluster gives it no taint of its own. */
async function addNodeWithNoMachine(
  world: E2EWorld,
  opts: { effect: "NoSchedule" | "PreferNoSchedule"; labels: Record<string, string>; ready: boolean },
): Promise<void> {
  const name = `no-machine-${world.namespace}`;
  const nodes = JSON.parse((await exec("kubectl", ["get", "nodes", "-o", "json"])).stdout) as {
    items: Array<{ status: { nodeInfo: Record<string, unknown> } }>;
  };
  noMachine.set(world, name);
  // It goes before the namespace: a pod on it is deleted at once only while the step below ends each one.
  let stopped = false;
  world.closers.push(async () => {
    stopped = true;
    await exec("kubectl", ["delete", "node", name, "--ignore-not-found", "--wait=false"]);
    // The entry of the node in jr2's record of the node reads.
    const gone = JSON.stringify({ data: { [name]: null } });
    await exec("kubectl", ["patch", "configmap", "jr2-kata-nodes", "-n", "jr2-system", "--type=merge", "-p", gone]);
  });
  await input(["create", "-f", "-"], {
    apiVersion: "v1",
    kind: "Node",
    metadata: {
      name,
      // Not kubernetes.io/os: each DaemonSet of the cluster selects it.
      labels: { [NO_MACHINE]: "", "kubernetes.io/hostname": name, ...opts.labels },
    },
    spec: { taints: [{ key: NO_MACHINE, effect: opts.effect }] },
  });
  const room = { cpu: "256", memory: "1Ti", "ephemeral-storage": "10Ti", pods: "110" };
  const status = { nodeInfo: nodes.items[0]!.status.nodeInfo, capacity: room, allocatable: room };
  const patch = (status: unknown) =>
    exec("kubectl", ["patch", "node", name, "--subresource=status", "--type=merge", "-p", JSON.stringify({ status })]);
  const since = new Date().toISOString();
  const beat = () => {
    const says = { reason: "E2E", message: "", lastHeartbeatTime: new Date().toISOString(), lastTransitionTime: since };
    return patch({ conditions: [{ type: "Ready", status: "True", ...says }] });
  };
  await patch(status);
  if (opts.ready) await beat();
  let beaten = Date.now();
  void (async () => {
    const onNode = ["get", "pods", "-A", "--field-selector", `spec.nodeName=${name},status.phase=Pending`];
    const columns = "NS:.metadata.namespace,NAME:.metadata.name,APP:.metadata.labels.app";
    while (!stopped) {
      if (opts.ready && Date.now() - beaten > 10_000) {
        beaten = Date.now();
        await beat().catch(() => {});
      }
      const pods = await exec("kubectl", [...onNode, "--no-headers", "-o", `custom-columns=${columns}`]).catch(() => ({
        stdout: "",
      }));
      for (const line of pods.stdout.split("\n").filter(Boolean)) {
        const [ns, pod, app] = line.trim().split(/\s+/) as [string, string, string];
        const status = JSON.stringify(app === "jr2-node-read" ? READ_ANSWER : REFUSED);
        const patch = ["patch", "pod", pod, "-n", ns, "--subresource=status", "--type=merge", "-p", status];
        await exec("kubectl", patch).catch(() => {});
      }
      await sleep(500);
    }
  })();
}

Given(
  "the cluster has a node that only this Instance tolerates, and that answers the node read and runs no other pod",
  { timeout: 120_000 },
  async function (this: E2EWorld): Promise<void> {
    await removeOldNodes();
    // The labels that the RuntimeClass kata-jr2 selects.
    const labels = {
      "katacontainers.io/kata-runtime": "true",
      "kata-deploy.katacontainers.io/default": "true",
    };
    await addNodeWithNoMachine(this, { effect: "NoSchedule", labels, ready: false });
    // The node says nothing of itself, so the cluster gives it the taints of a node that is not ready. The Instance
    // tolerates each taint.
    this.setCliEnv("JR2_E2E_SANDBOX_TOLERATIONS", JSON.stringify([{ operator: "Exists" }]));
  },
);

/** Delete a node that a run which was killed left. Two scenarios make one, and the second runs alone. */
const removeOldNodes = () => exec("kubectl", ["delete", "node", "-l", NO_MACHINE, "--wait=false"]);

type OrdinaryNode = { metadata: { name: string }; spec: { taints?: Array<{ effect: string }> } };
/** The nodes where a pod with no toleration can land. */
async function ordinaryNodes(): Promise<string[]> {
  const { items } = JSON.parse((await exec("kubectl", ["get", "nodes", "-o", "json"])).stdout) as {
    items: OrdinaryNode[];
  };
  return items
    .filter((n) => (n.spec.taints ?? []).every((t) => t.effect === "PreferNoSchedule"))
    .map((n) => n.metadata.name);
}

Given("an Instance with a Menu-only Agent and no Workspace", function (this: E2EWorld): void {
  this.useMenuInstance();
});

Given("an Instance whose Workspaces have no Repo Slot", function (this: E2EWorld): void {
  this.useScratchInstance();
});

Given(
  "the cluster has a node that takes ordinary pods, and that runs none",
  { timeout: 120_000 },
  async function (this: E2EWorld): Promise<void> {
    await removeOldNodes();
    // The scheduler prefers the other nodes, so the Orchestrator's pod and each check pod go there. It is no bound: a pod
    // can land on this node, so jr2 has to try it.
    await addNodeWithNoMachine(this, { effect: "PreferNoSchedule", labels: {}, ready: true });
    for (const deadline = Date.now() + 60_000; !(await ordinaryNodes()).includes(noMachine.get(this)!); ) {
      assert.ok(Date.now() < deadline, "the cluster takes the node as ready");
      await sleep(500);
    }
  },
);

When("I converge that Instance", { timeout: 1_200_000 }, async function (this: E2EWorld): Promise<void> {
  await this.modelService();
  await this.runCli(["up", "--yes"]);
  assert.equal(this.last?.code, 0, `jr2 up failed:\n${saidBy(this).slice(-6000)}`);
});

Then(
  "jr2 up names that node as one where no Trial showed that the Fence holds, and it holds on each other node",
  async function (this: E2EWorld): Promise<void> {
    const node = noMachine.get(this)!;
    const said = saidBy(this);
    const shown = said.slice(-6000);
    const others = (await ordinaryNodes()).filter((n) => n !== node);
    const holds = /^fence: holds for the Instance Custodian on (.*)$/m.exec(said)?.[1]?.split(", ");
    assert.deepEqual(holds?.sort(), others.sort(), shown);
    const at = said.indexOf(`warning: fence: jr2 keeps the Instance Custodian off ${node}, `);
    assert.ok(at >= 0, `the warning names the node:\n${shown}`);
    // The Node object has no address. With one, the cluster's network would make a route to it.
    assert.ok(said.slice(at).includes(`  ${node}: the node reports no InternalIP`), `it names the cause:\n${shown}`);
  },
);

Then(
  "the Instance Custodian's pod must stay off that node, and runs on another one",
  async function (this: E2EWorld): Promise<void> {
    const pod = JSON.parse(await kubectl(this, ["get", "pod", "jr2-instance-custodian-0", "-o", "json"])) as {
      spec: { nodeName: string; affinity?: { nodeAffinity?: Record<string, unknown> } };
      status: { conditions: Array<{ type: string; status: string }> };
    };
    const node = noMachine.get(this)!;
    assert.deepEqual(pod.spec.affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution, {
      nodeSelectorTerms: [{ matchFields: [{ key: "metadata.name", operator: "NotIn", values: [node] }] }],
    });
    assert.notEqual(pod.spec.nodeName, node);
    assert.equal(pod.status.conditions.find((c) => c.type === "Ready")?.status, "True");
  },
);

Then("jr2 up left out that node with the cause, and proved each other Sandbox node", function (this: E2EWorld): void {
  const node = noMachine.get(this)!;
  const part = converged(this);
  const shown = reportLinesIn(saidBy(this)).join("\n");
  assert.deepEqual(
    part.leftOut.map((l) => l.node),
    [node],
    shown,
  );
  assert.ok(part.leftOut[0]!.why.includes(REFUSAL), `the cause is in the words of the node:\n${shown}`);
  assert.ok(part.nodes >= 2, shown);
  for (const name of ["fence", "limits"]) {
    assert.deepEqual(part.rows.get(name), { state: "proven", text: `${part.nodes - 1} of ${part.nodes} nodes` }, shown);
  }
  const lands = /^sandbox nodes: (.*)$/m.exec(saidBy(this))?.[1]?.split(", ");
  assert.equal(lands?.length, part.nodes - 1, `the converge names the nodes where a Sandbox lands: ${lands}`);
  assert.ok(!lands!.includes(node), `the node is not one of them: ${lands}`);
});

type NodeMeta = { metadata: { labels?: Record<string, string>; annotations?: Record<string, string> } };
const proofsOn = async (node: string): Promise<{ labels: string[]; annotation?: string }> => {
  const { metadata } = JSON.parse((await exec("kubectl", ["get", "node", node, "-o", "json"])).stdout) as NodeMeta;
  const annotation = metadata.annotations?.["jr2.dev/proofs"];
  return {
    labels: Object.keys(metadata.labels ?? {}).filter((l) =>
      l.includes(".proof.jr2.dev.node-restriction.kubernetes.io/"),
    ),
    ...(annotation !== undefined ? { annotation } : {}),
  };
};

Then("that node has no Proof", async function (this: E2EWorld): Promise<void> {
  assert.deepEqual((await proofsOn(noMachine.get(this)!)).labels, []);
});

/** The required node affinity of a pod, in the form that the operator writes: labels with `In`, in one term. */
type NodeTerm = { matchExpressions?: Array<{ key: string; operator: string; values?: string[] }> };

Then(
  "the run's Sandbox is on a node that has its Proofs, and no other node can take it",
  async function (this: E2EWorld): Promise<void> {
    const pod = JSON.parse(await kubectl(this, ["get", "pod", await sandboxPodOf(this), "-o", "json"])) as {
      spec: {
        nodeName: string;
        affinity?: {
          nodeAffinity?: { requiredDuringSchedulingIgnoredDuringExecution?: { nodeSelectorTerms: NodeTerm[] } };
        };
      };
    };
    const node = pod.spec.nodeName;
    assert.notEqual(node, noMachine.get(this), "the Sandbox is not on the node that was left out");
    const { labels, annotation } = await proofsOn(node);
    assert.ok(annotation, `${node} has the annotation of its Proofs`);
    // The scheduler can prefer the other node for another cause, such as the node of the Custodian. So the pod must
    // also require each Proof: the terms are alternatives, and there is one.
    const required = pod.spec.affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution;
    const terms = required?.nodeSelectorTerms ?? [];
    assert.equal(terms.length, 1, `the pod requires a node by one term: ${JSON.stringify(pod.spec.affinity)}`);
    const keys = (terms[0]!.matchExpressions ?? []).filter((e) => e.operator === "In").map((e) => e.key);
    for (const requirement of ["fence", "limits"]) {
      const key = keys.find((k) => k.startsWith(`${requirement}.proof.jr2.dev.node-restriction.kubernetes.io/`));
      assert.ok(key, `the pod requires the Proof of ${requirement}: ${JSON.stringify(terms)}`);
      assert.ok(labels.includes(key), `${node} has the Proof ${key}: ${labels.join(", ")}`);
    }
  },
);

// ---- a fixture that makes a Requirement false ----------------------------------------------------------------------

const ROLE = "jr2.dev/role";
/** The NetworkPolicy of another owner that a scenario makes. */
const OPENS = "e2e-opens-the-fence";

/** The Proofs of each real node: each label with its Level. The annotation must back each one, so its Levels are in the
 * value too; its times are not, because each converge that passes writes them again. */
export async function proofLevels(): Promise<Record<string, Record<string, string>>> {
  const out: Record<string, Record<string, string>> = {};
  const nodes = JSON.parse((await exec("kubectl", ["get", "nodes", "-o", "json"])).stdout) as {
    items: Array<{ metadata: NodeMeta["metadata"] & { name: string } }>;
  };
  for (const { metadata } of nodes.items) {
    if (metadata.labels?.[NO_MACHINE] !== undefined) continue;
    const { proofs = {} } = JSON.parse(metadata.annotations?.["jr2.dev/proofs"] ?? "{}") as {
      proofs?: Record<string, Record<string, { level: string }>>;
    };
    const of: Record<string, string> = (out[metadata.name] = {});
    for (const [key, level] of Object.entries(metadata.labels ?? {})) {
      const [, requirement, runtimeClass] = PROOF_LABEL.exec(key) ?? [];
      if (requirement === undefined || runtimeClass === undefined) continue;
      assert.equal(proofs[runtimeClass]?.[requirement]?.level, level, `${metadata.name}: the annotation backs ${key}`);
      of[`${requirement}/${runtimeClass}`] = level;
    }
  }
  return out;
}
/** The Proof that a query pod is closed, as {@link proofLevels} names it. It is of no RuntimeClass (ADR-0089). */
export const QUERY_PROOF = "query/query_pod";
const PROOF_LABEL = /^(.+)\.proof\.jr2\.dev\.node-restriction\.kubernetes\.io\/(.+)$/;
const proofsBefore = new WeakMap<E2EWorld, Awaited<ReturnType<typeof proofLevels>>>();

Given(
  "a NetworkPolicy of another owner in the scenario's namespace lets each Sandbox reach each Custodian",
  async function (this: E2EWorld): Promise<void> {
    // The namespace is made with the scripted model's Service, before the converge applies its own policies.
    await this.modelService();
    const role = (values: string[]) => ({ matchExpressions: [{ key: ROLE, operator: "In", values }] });
    await input(["create", "-f", "-"], {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: { name: OPENS, namespace: this.namespace },
      spec: {
        podSelector: role(["sandbox", "custodian"]),
        policyTypes: ["Ingress", "Egress"],
        ingress: [{ from: [{ podSelector: role(["sandbox"]) }] }],
        egress: [{ to: [{ podSelector: role(["custodian"]) }] }],
      },
    });
    proofsBefore.set(this, await proofLevels());
  },
);

Then(
  "the converge is refused, because a pod of the role sandbox reached the Custodian of another pair, and it names that policy",
  function (this: E2EWorld): void {
    const said = saidBy(this);
    assert.notEqual(this.last?.code, 0, `jr2 up refuses the converge:\n${said.slice(-6000)}`);
    const at = said.indexOf(`refusing: the Fence does not hold in the namespace ${this.namespace} (`);
    assert.ok(at >= 0, `the refusal names the Fence and the namespace:\n${said.slice(-6000)}`);
    const refusal = said.slice(at);
    assert.match(refusal, /reached the Custodian of another pair on (udp|tcp)\/\d+/, refusal);
    assert.ok(refusal.includes(`The policies there that jr2 did not write: ${OPENS}.`), refusal);
    // The Trial passed in jr2-system before it, so the cause is of the namespace.
    assert.ok(!said.slice(0, at).includes("refusing:"), said);
  },
);

Then("the converge started no Orchestrator", async function (this: E2EWorld): Promise<void> {
  assert.equal((await kubectl(this, ["get", "pods", "-l", "app=jr2-orchestrator", "-o", "name"])).trim(), "");
});

Then("each node has the Proofs that it had before the converge", async function (this: E2EWorld): Promise<void> {
  const before = proofsBefore.get(this)!;
  for (const [node, proofs] of Object.entries(before)) {
    assert.ok(
      Object.keys(proofs).some((k) => k.startsWith("fence/")),
      `${node} had the Proof of the Fence`,
    );
  }
  assert.deepEqual(await proofLevels(), before);
});

// ---- jr2 cluster prove ---------------------------------------------------------------------------------------------

const RECORD = ["configmap", "jr2-cluster", "-n", "jr2-system"];
/** The RuntimeClass of the fixture: the handler of an ordinary pod. */
const ON_RUNC = "e2e-runc";

const prove = (world: E2EWorld) => world.runCli(["cluster", "prove"], { namespaced: false });

async function patchRuntimeClasses(names: string[]): Promise<void> {
  const patch = JSON.stringify({ data: { runtimeClasses: names.join("\n") } });
  await exec("kubectl", ["patch", ...RECORD, "--type=merge", "-p", patch]);
}

Given(
  "the cluster's record also names a RuntimeClass whose handler is runc",
  async function (this: E2EWorld): Promise<void> {
    // Without the name that a run which was killed left.
    const names = ((await readRecordData())?.runtimeClasses ?? "").split("\n").filter((n) => n !== ON_RUNC);
    assert.deepEqual(names, ["kata-jr2"], "the record of the tier's cluster names kata-jr2 alone");
    this.closers.push(async () => {
      await patchRuntimeClasses(names);
      await exec("kubectl", ["delete", "runtimeclass", ON_RUNC, "--ignore-not-found"]);
      // No command of jr2's has to run for this: the labels are the Proofs, and with none the annotation holds none.
      for (const [node, proofs] of Object.entries(await proofLevels())) {
        const gone = Object.keys(proofs).flatMap((k) => {
          const [requirement, runtimeClass] = k.split("/");
          return runtimeClass === ON_RUNC
            ? [`${requirement}.proof.jr2.dev.node-restriction.kubernetes.io/${ON_RUNC}-`]
            : [];
        });
        if (gone.length > 0) await exec("kubectl", ["label", "node", node, ...gone]);
      }
    });
    await input(["apply", "-f", "-"], {
      apiVersion: "node.k8s.io/v1",
      kind: "RuntimeClass",
      metadata: { name: ON_RUNC },
      handler: "runc",
    });
    await patchRuntimeClasses([...names, ON_RUNC]);
  },
);

When("the cluster's admin runs jr2 cluster prove", async function (this: E2EWorld): Promise<void> {
  proofsBefore.set(this, await proofLevels());
  await prove(this);
});

/** The part of the report of `jr2 cluster prove` for one RuntimeClass. */
function provedOn(world: E2EWorld, runtimeClass: string): ReportPart {
  const said = saidBy(world);
  const part = reportIn(said).find((p) => p.runtimeClass === `RuntimeClass ${runtimeClass}`);
  assert.ok(part, `the report has a part for ${runtimeClass}:\n${said.slice(-6000)}`);
  return part;
}

Then(
  "jr2 cluster prove exits with 0, because each node still serves a Sandbox on kata-jr2",
  function (this: E2EWorld): void {
    assert.equal(this.last?.code, 0, saidBy(this).slice(-6000));
    assert.deepEqual(provedOn(this, "kata-jr2").leftOut, []);
  },
);

Then(
  "that RuntimeClass has no Proof of a kernel of its own on any node, because its pod ran on the node's kernel",
  async function (this: E2EWorld): Promise<void> {
    const part = provedOn(this, ON_RUNC);
    const shown = reportLinesIn(saidBy(this)).join("\n");
    const proofs = await proofLevels();
    const nodes = Object.keys(proofs);
    assert.deepEqual(
      part.rows.get("kernel"),
      { state: "not proven", text: `0 of ${nodes.length} node${nodes.length === 1 ? "" : "s"}` },
      shown,
    );
    for (const node of nodes) {
      assert.equal(proofs[node]![`kernel/${ON_RUNC}`], undefined, `${node}: ${JSON.stringify(proofs[node])}`);
      assert.equal(proofs[node]!["kernel/kata-jr2"], "own", `${node}: ${JSON.stringify(proofs[node])}`);
      const why = `kernel: a pod on the RuntimeClass ${ON_RUNC} runs on the node's kernel `;
      assert.ok(
        part.leftOut.some((l) => l.node === node && l.why.startsWith(why)),
        `${node} is left out with the Requirement and the cause:\n${shown}`,
      );
    }
  },
);

Then(
  "that RuntimeClass has no Proof that a privileged container needs, and each other Trial passed on it",
  async function (this: E2EWorld): Promise<void> {
    for (const [node, proofs] of Object.entries(await proofLevels())) {
      const on = Object.keys(proofs).flatMap((k) => (k.endsWith(`/${ON_RUNC}`) ? [k.split("/")[0]!] : []));
      // The node of a kind cluster proves no reach either: the record of the tier accepts `open`.
      assert.deepEqual(on.filter((r) => r !== "node-reach").sort(), ["fence", "limits", "work"], node);
    }
  },
);

Given(
  "a NetworkPolicy of another owner in jr2-system lets each pod of the role sandbox reach the API server",
  async function (this: E2EWorld): Promise<void> {
    const before = await proofLevels();
    this.closers.push(async () => {
      await removeOpening();
      // A step failed between the two runs: without the Proof of the Fence no Sandbox of a later scenario lands.
      if (JSON.stringify(await proofLevels()) !== JSON.stringify(before)) await prove(this);
    });
    await input(["apply", "-f", "-"], {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: { name: OPENS, namespace: "jr2-system" },
      spec: {
        podSelector: { matchLabels: { [ROLE]: "sandbox" } },
        policyTypes: ["Egress"],
        // The API server's port at its node: a CNI judges the packet after the Service's address is translated.
        egress: [{ ports: [{ protocol: "TCP", port: 6443 }] }],
      },
    });
  },
);
const removeOpening = () =>
  exec("kubectl", ["delete", "networkpolicy", OPENS, "-n", "jr2-system", "--ignore-not-found"]);

Then(
  "jr2 cluster prove exits with 1, and names the fence alone as what each node fails, with that policy",
  async function (this: E2EWorld): Promise<void> {
    const said = saidBy(this);
    assert.equal(this.last?.code, 1, said.slice(-6000));
    const nodes = Object.keys(proofsBefore.get(this)!);
    assert.ok(said.includes(`cluster prove: ${nodes.join(", ")} can serve no Sandbox (ADR-0089)`), said.slice(-6000));
    const parts = reportIn(said);
    assert.ok(parts.length > 0, said.slice(-6000));
    for (const part of parts) {
      const failed = [...part.rows].flatMap(([name, r]) => (r.state === "not proven" ? [name] : []));
      assert.deepEqual(failed, ["fence"], reportLinesIn(said).join("\n"));
      assert.deepEqual(part.leftOut.map((l) => l.node).sort(), [...nodes].sort());
      for (const { why } of part.leftOut) {
        assert.match(why, /^fence: .* reached the API server's Service /, why);
        assert.ok(why.includes(OPENS), `the cause names the policy: ${why}`);
      }
    }
  },
);

const withoutFence = (of: Record<string, string>) =>
  Object.fromEntries(Object.entries(of).filter(([k]) => !k.startsWith("fence/")));

Then(
  "no node has the Proof of the fence, and each node has each other Proof that it had",
  async function (this: E2EWorld): Promise<void> {
    const before = proofsBefore.get(this)!;
    const want = Object.fromEntries(Object.entries(before).map(([node, of]) => [node, withoutFence(of)]));
    assert.notDeepEqual(before, want, "each node had the Proof of the Fence before");
    assert.deepEqual(await proofLevels(), want);
  },
);

When(
  "that policy goes, and the cluster's admin runs jr2 cluster prove again",
  async function (this: E2EWorld): Promise<void> {
    await removeOpening();
    await prove(this);
  },
);

Then("jr2 cluster prove exits with 0, and each node has the Proofs that it had", async function (this: E2EWorld) {
  assert.equal(this.last?.code, 0, saidBy(this).slice(-6000));
  assert.deepEqual(await proofLevels(), proofsBefore.get(this)!);
});

// ---- a query pod is closed ------------------------------------------------------------------------------------------

Then("each node proves that a query pod is closed", async function (this: E2EWorld): Promise<void> {
  const proofs = Object.entries(await proofLevels());
  const { state, text } = reportIn(saidBy(this)).at(-1)!.rows.get("query pod")!;
  assert.equal(state, "proven", saidBy(this).slice(-6000));
  assert.ok(text.startsWith(`${proofs.length} of ${proofs.length} node`), text);
  for (const [node, of] of proofs) assert.equal(of[QUERY_PROOF], "full", node);
});

Given(
  "a NetworkPolicy of another owner in jr2-system lets each pod of the role query reach the API server",
  async function (this: E2EWorld): Promise<void> {
    const before = await proofLevels();
    this.closers.push(async () => {
      await removeOpening();
      if (JSON.stringify(await proofLevels()) !== JSON.stringify(before)) await prove(this);
    });
    await input(["apply", "-f", "-"], {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: { name: OPENS, namespace: "jr2-system" },
      spec: {
        podSelector: { matchLabels: { [ROLE]: "query" } },
        policyTypes: ["Egress"],
        // The API server's port at its node: a CNI judges the packet after the Service's address is translated.
        egress: [{ ports: [{ protocol: "TCP", port: 6443 }] }],
      },
    });
  },
);

Then(
  "jr2 cluster prove exits with 1, names each node as one that can serve no query pod, with that policy, and takes that Proof alone",
  async function (this: E2EWorld): Promise<void> {
    const said = saidBy(this);
    assert.equal(this.last?.code, 1, said.slice(-6000));
    const before = proofsBefore.get(this)!;
    const nodes = Object.keys(before);
    assert.ok(said.includes(`cluster prove: ${nodes.join(", ")} can serve no query pod (ADR-0089)`), said.slice(-6000));
    const { leftOutForQuery } = reportIn(said).at(-1)!;
    assert.deepEqual(leftOutForQuery.map((l) => l.node).sort(), [...nodes].sort());
    for (const { why } of leftOutForQuery) {
      assert.match(why, /^query pod: .* reached the API server's Service /, why);
      assert.ok(why.includes(OPENS), `the cause names the policy: ${why}`);
    }
    const without = Object.entries(before).map(([node, { [QUERY_PROOF]: _, ...rest }]) => [node, rest]);
    assert.deepEqual(await proofLevels(), Object.fromEntries(without));
  },
);

// ---- the kubelet's answer to the affinity to a Proof ---------------------------------------------------------------

const kernelProof = (runtimeClass: string): string =>
  `kernel.proof.jr2.dev.node-restriction.kubernetes.io/${runtimeClass}`;
/** The name of a RuntimeClass that no cluster has, so no node has a Proof for it. */
const NO_CLASS = "e2e-no-such-class";
const HAS_PROOF = "e2e-has-proof";
const LACKS_PROOF = "e2e-lacks-proof";

/** A pod that meets `restricted`, on the node that it names, with the node affinity that jr2-sandbox-privileged asks for. */
const podOnNode = (name: string, nodeName: string, runtimeClass: string) => ({
  apiVersion: "v1",
  kind: "Pod",
  metadata: { name },
  spec: {
    nodeName,
    affinity: {
      nodeAffinity: {
        requiredDuringSchedulingIgnoredDuringExecution: {
          nodeSelectorTerms: [
            { matchExpressions: [{ key: kernelProof(runtimeClass), operator: "In", values: ["own"] }] },
          ],
        },
      },
    },
    automountServiceAccountToken: false,
    restartPolicy: "Never",
    terminationGracePeriodSeconds: 0,
    securityContext: { runAsNonRoot: true, runAsUser: 65532, seccompProfile: { type: "RuntimeDefault" } },
    containers: [
      {
        name: "c",
        image: "registry.k8s.io/pause:3.10",
        resources: { requests: { cpu: "1m", memory: "4Mi" }, limits: { cpu: "10m", memory: "16Mi" } },
        securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
      },
    ],
  },
});

type SettledPod = {
  status: { phase: string; reason?: string; message?: string; containerStatuses?: unknown[] };
};
/** The pod, when its node ran it or refused it. */
async function settledPod(world: E2EWorld, name: string): Promise<SettledPod> {
  for (const deadline = Date.now() + 120_000; ; await sleep(500)) {
    const pod = JSON.parse(await kubectl(world, ["get", "pod", name, "-o", "json"])) as SettledPod;
    if (pod.status.phase !== "Pending") return pod;
    assert.ok(Date.now() < deadline, `${name} is Pending after 120 s: ${JSON.stringify(pod.status)}`);
  }
}

When(
  "I make two pods with the nodeName of a Sandbox node, one with the affinity to a Proof of the node and one to a Proof that no node has",
  async function (this: E2EWorld): Promise<void> {
    const { items } = JSON.parse((await exec("kubectl", ["get", "nodes", "-o", "json"])).stdout) as {
      items: Array<NodeMeta & { metadata: { name: string } }>;
    };
    const having = (runtimeClass: string) =>
      items.filter((n) => n.metadata.labels?.[kernelProof(runtimeClass)] === "own").map((n) => n.metadata.name);
    assert.deepEqual(having(NO_CLASS), [], "no node has the Proof");
    const [node] = having("kata-jr2");
    assert.ok(node, "a node has the Proof of a kernel of its own on kata-jr2 (`just e2e-kind-up` proves it)");
    // The namespace goes with the scenario, also when a step fails, and the pods go with it.
    await this.modelService();
    // The API server takes no pod before the namespace has its default ServiceAccount.
    const account = ["get", "serviceaccount", "default", "--ignore-not-found", "-o", "name"];
    for (const deadline = Date.now() + 60_000; (await kubectl(this, account)).trim() === ""; await sleep(500)) {
      assert.ok(Date.now() < deadline, "the namespace has no default ServiceAccount after 60 s");
    }
    const pods = [podOnNode(HAS_PROOF, node, "kata-jr2"), podOnNode(LACKS_PROOF, node, NO_CLASS)];
    await input(["create", "-n", this.namespace!, "-f", "-"], { apiVersion: "v1", kind: "List", items: pods });
  },
);

Then(
  "the pod with the affinity to a Proof of the node runs there",
  { timeout: 150_000 },
  async function (this: E2EWorld): Promise<void> {
    const { status } = await settledPod(this, HAS_PROOF);
    assert.equal(status.phase, "Running", JSON.stringify(status));
  },
);

Then(
  "the kubelet refused the pod with the affinity to a Proof that no node has, with the reason {string}",
  { timeout: 150_000 },
  async function (this: E2EWorld, reason: string): Promise<void> {
    const { status } = await settledPod(this, LACKS_PROOF);
    const { phase, containerStatuses = [] } = status;
    assert.deepEqual({ phase, reason: status.reason }, { phase: "Failed", reason }, JSON.stringify(status));
    assert.deepEqual(containerStatuses, [], "no container of the pod started");
  },
);
