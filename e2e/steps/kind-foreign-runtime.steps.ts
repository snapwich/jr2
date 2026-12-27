// A RuntimeClass that jr2 did not install (ADR-0089), on the cluster of `just e2e-kind-gvisor-up`: two nodes, and the
// runtime on one of them.

import { Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { FOREIGN_CLASS } from "../lib/cluster-record.ts";
import { reportIn, type ReportPart } from "../lib/requirements-report.ts";
import { proofLevels, saidBy } from "./kind-requirements.steps.ts";
import { kubectl } from "./kind.steps.ts";
import type { E2EWorld } from "./world.ts";

const exec = promisify(execFile);

type NodeObject = {
  metadata: { name: string; annotations?: Record<string, string> };
  status: { runtimeHandlers?: Array<{ name: string }> };
};

/** The two nodes: the one whose status lists the handler of the RuntimeClass, and the other one. */
async function nodes(): Promise<{ has: NodeObject; lacks: NodeObject; handler: string }> {
  const { stdout } = await exec("kubectl", ["get", "runtimeclass", FOREIGN_CLASS, "-o", "jsonpath={.handler}"]);
  const { items } = JSON.parse((await exec("kubectl", ["get", "nodes", "-o", "json"])).stdout) as {
    items: NodeObject[];
  };
  const lists = (n: NodeObject) => (n.status.runtimeHandlers ?? []).some((h) => h.name === stdout);
  const [has, lacks] = [items.filter(lists), items.filter((n) => !lists(n))];
  assert.deepEqual([has.length, lacks.length], [1, 1], "the runtime is on one of the two nodes");
  return { has: has[0]!, lacks: lacks[0]!, handler: stdout };
}

const shown = (world: E2EWorld): string => saidBy(world).slice(-6000);

/** The one part of the report, which is of that RuntimeClass. */
function part(world: E2EWorld): ReportPart {
  const parts = reportIn(saidBy(world));
  assert.deepEqual(
    parts.map((p) => p.runtimeClass),
    [`RuntimeClass ${FOREIGN_CLASS}`],
    shown(world),
  );
  return parts[0]!;
}

const whysOf = (of: ReportPart["leftOut"], node: string): string[] =>
  of.filter((l) => l.node === node).map((l) => l.why);
const NO_ACL = /^work: .* the file system of an emptyDir takes no default ACL/;
const NO_FILTER =
  /^docker: .* the kernel answers for no packet filter that Docker's network can use, so the daemon cannot start/;

Then(
  "the node with that runtime proves {string}, and has those Proofs alone",
  async function (this: E2EWorld, list: string): Promise<void> {
    const { has } = await nodes();
    const names = list.split(", ");
    const { rows } = part(this);
    for (const [name, row] of rows) {
      if (name === "operator") continue;
      assert.equal(row.state, names.includes(name) ? "proven" : "not proven", `${name}:\n${shown(this)}`);
    }
    const proofs = Object.keys((await proofLevels())[has.metadata.name]!).sort();
    assert.deepEqual(proofs, names.map((n) => `${n.replace(" ", "-")}/${FOREIGN_CLASS}`).sort());
  },
);

Then(
  "it is left out for a Sandbox because no default ACL works there, and for Docker access because the kernel answers for no packet filter",
  async function (this: E2EWorld): Promise<void> {
    const { has } = await nodes();
    const { leftOut, leftOutForDocker } = part(this);
    const [sandbox, docker] = [whysOf(leftOut, has.metadata.name), whysOf(leftOutForDocker, has.metadata.name)];
    assert.equal(sandbox.length, 1, shown(this));
    assert.match(sandbox[0]!, NO_ACL);
    assert.equal(docker.length, 1, shown(this));
    assert.match(docker[0]!, NO_FILTER);
  },
);

const lacksHandler = (handler: string): string =>
  `the node's status lists no runtime handler ${handler}, which the RuntimeClass ${FOREIGN_CLASS} names`;

Then(
  "the node with no such runtime is left out, named with the handler that it lacks, and has no Proof",
  async function (this: E2EWorld): Promise<void> {
    const { lacks, handler } = await nodes();
    const { name } = lacks.metadata;
    assert.deepEqual(whysOf(part(this).leftOut, name), [lacksHandler(handler)], shown(this));
    assert.deepEqual((await proofLevels())[name], {});
  },
);

Then("jr2 cluster prove exits with 1, and offers no lower Level", async function (this: E2EWorld): Promise<void> {
  const { has } = await nodes();
  const said = saidBy(this);
  assert.equal(this.last?.code, 1, shown(this));
  assert.ok(said.includes(`cluster prove: ${has.metadata.name} can serve no Sandbox (ADR-0089)`), shown(this));
  assert.ok(!said.includes("jr2 cluster accept"), shown(this));
});

// ---- -l ------------------------------------------------------------------------------------------------------------

/** The annotation of the Proofs of each node, which has the time of each one. */
const annotations = async (): Promise<{ has: string; lacks: string | undefined }> => {
  const { has, lacks } = await nodes();
  const of = (n: NodeObject) => n.metadata.annotations?.["jr2.dev/proofs"];
  assert.ok(of(has), "the node with the runtime has Proofs");
  return { has: of(has)!, lacks: of(lacks) };
};
const before = new WeakMap<E2EWorld, Awaited<ReturnType<typeof annotations>>>();

async function proveOn(world: E2EWorld, node: NodeObject): Promise<void> {
  before.set(world, await annotations());
  const selector = `kubernetes.io/hostname=${node.metadata.name}`;
  await world.runCli(["cluster", "prove", "-l", selector], { namespaced: false });
}

When(
  "the cluster's admin runs jr2 cluster prove with -l for the node with no such runtime",
  async function (this: E2EWorld): Promise<void> {
    await proveOn(this, (await nodes()).lacks);
  },
);

When(
  "the cluster's admin runs jr2 cluster prove with -l for the node with that runtime",
  async function (this: E2EWorld): Promise<void> {
    await proveOn(this, (await nodes()).has);
  },
);

Then(
  "no Trial ran, the command exits with 1, and the Proofs of the other node are as they were, with their time",
  async function (this: E2EWorld): Promise<void> {
    const { has, lacks } = await nodes();
    assert.equal(this.last?.code, 1, shown(this));
    assert.ok(saidBy(this).includes("cluster prove: no Trial ran: "), shown(this));
    assert.deepEqual(
      part(this).leftOut.map((l) => l.node),
      [lacks.metadata.name],
      shown(this),
    );
    assert.ok(!saidBy(this).includes(has.metadata.name), `the other node is in no line:\n${shown(this)}`);
    assert.deepEqual(await annotations(), before.get(this));
  },
);

Then("the report has that node alone, and its Proofs have a new time", async function (this: E2EWorld): Promise<void> {
  const { has, lacks } = await nodes();
  const { nodes: tried, leftOut } = part(this);
  assert.equal(tried, 1, shown(this));
  assert.ok(
    leftOut.every((l) => l.node === has.metadata.name),
    shown(this),
  );
  assert.ok(!saidBy(this).includes(lacks.metadata.name), `the other node is in no line:\n${shown(this)}`);
  const now = await annotations();
  assert.notEqual(now.has, before.get(this)!.has);
  assert.equal(now.lacks, before.get(this)!.lacks);
});

// ---- an Instance ---------------------------------------------------------------------------------------------------

Then(
  "the Fence holds for the Instance Custodian on both nodes, and its pod is Ready",
  async function (this: E2EWorld): Promise<void> {
    const { has, lacks } = await nodes();
    const holds = /^fence: holds for the Instance Custodian on (.*)$/m.exec(saidBy(this))?.[1]?.split(", ");
    assert.deepEqual(holds?.sort(), [has.metadata.name, lacks.metadata.name].sort(), shown(this));
    const args = ["get", "pod", "jr2-instance-custodian-0", "-o", "json"];
    const pod = JSON.parse(await kubectl(this, args)) as {
      spec: { runtimeClassName?: string };
      status: { conditions: Array<{ type: string; status: string }> };
    };
    assert.equal(pod.spec.runtimeClassName, undefined, "it is an ordinary pod");
    assert.equal(pod.status.conditions.find((c) => c.type === "Ready")?.status, "True");
  },
);

Then(
  "the converge is refused, because no Sandbox node proves {string}, and it names both nodes",
  async function (this: E2EWorld, name: string): Promise<void> {
    const { has, lacks, handler } = await nodes();
    const said = saidBy(this);
    assert.notEqual(this.last?.code, 0, `jr2 up refuses:\n${shown(this)}`);
    const at = said.indexOf("refusing: no Sandbox node proves what a Sandbox of workflow ");
    assert.ok(at >= 0, shown(this));
    const lines = said.slice(at).split("\n");
    const on = (node: NodeObject) => {
      const start = `  ${node.metadata.name}, with the RuntimeClass ${FOREIGN_CLASS}: `;
      return lines.filter((l) => l.startsWith(start)).map((l) => l.slice(start.length));
    };
    assert.deepEqual(on(lacks), [lacksHandler(handler)], shown(this));
    const causes = on(has);
    assert.equal(causes.length, 1, `each other Requirement of a Sandbox is met there:\n${shown(this)}`);
    assert.ok(causes[0]!.startsWith(`${name}: `), shown(this));
    assert.match(causes[0]!, NO_ACL);
    assert.ok(!said.slice(at).includes("jr2 cluster accept"), `no lower Level covers it:\n${shown(this)}`);
  },
);
