// `jr2 down`, `jr2 cluster remove` and `jr2 cluster init` in turn on the tier's cluster (ADR-0019, ADR-0085, ADR-0089):
// what the last Instance leaves, what the removal of the cluster's parts takes, and that a cluster with nothing of jr2
// gets ready again. The unit tests have each refusal and each order of the steps; what needs a cluster is that the lists
// of the objects are whole, and that kata-deploy's cleanup and a second install work on one node.

import { Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { acceptedOf, kataOnQemu, readRecordData, type RecordData } from "../lib/cluster-record.ts";
import { SEED_NAMESPACE } from "../lib/seed.ts";
import { proofLevels, saidBy } from "./kind-requirements.steps.ts";
import type { E2EWorld } from "./world.ts";

const exec = promisify(execFile);
const kube = async (...args: string[]) => (await exec("kubectl", args, { maxBuffer: 64 << 20 })).stdout;
const shown = (world: E2EWorld) => saidBy(world).slice(-8000);

/** What the recipe of the tier gave the cluster, which the scenario puts back. */
type Given = { proofs: Awaited<ReturnType<typeof proofLevels>>; record: RecordData; qemu: boolean };
const before = new WeakMap<E2EWorld, Given>();

/** Run `jr2 cluster init` as the recipe does. The Levels are the ones that the recipe had accepted: on amd64, none. */
async function init(world: E2EWorld, { record }: Given): Promise<void> {
  for (const requirement of ["node-reach"]) {
    const accepted = acceptedOf(record, requirement);
    if (accepted === undefined) continue;
    await world.runCli(["cluster", "accept", requirement, accepted.level, "--yes"], { namespaced: false });
  }
  await world.runCli(["cluster", "init", "--yes"], { namespaced: false });
}

/** Each object on the cluster whose name says that it is of jr2, of its Kata or of its agent-sandbox, and each such label
 * and annotation of a node. Each kind that the API server lists is read, so no list here can go out of date. */
async function leftOfJr2(): Promise<string[]> {
  const kinds = (await kube("api-resources", "--verbs=list", "-o", "name"))
    .split("\n")
    // An Event tells what was, and the API server drops it by itself.
    .filter((k) => k !== "" && !/^events(\.|$)/.test(k));
  const rows = (await kube("get", kinds.join(","), "-A", "--ignore-not-found", "-o", "name")).split("\n");
  const left = rows.filter(
    (r) =>
      /jr2|kata|agent-sandbox|agents\.x-k8s\.io/.test(r) &&
      !r.startsWith("node/") &&
      r !== `namespace/${SEED_NAMESPACE}`,
  );
  const nodes = JSON.parse(await kube("get", "nodes", "-o", "json")) as {
    items: Array<{ metadata: { name: string; labels?: object; annotations?: object } }>;
  };
  for (const { metadata } of nodes.items) {
    const keys = [...Object.keys(metadata.labels ?? {}), ...Object.keys(metadata.annotations ?? {})];
    left.push(...keys.filter((k) => /jr2|kata/.test(k)).map((k) => `node/${metadata.name}: ${k}`));
  }
  // The names of the cluster's own objects: a kind node is `jr2-control-plane`, and each of its mirror pods, its Lease and
  // the objects that the CNI keeps of it have that name.
  const names = nodes.items.map((n) => n.metadata.name);
  return left.filter((l) => l.startsWith("node/") || !names.some((n) => l.endsWith(`/${n}`) || l.endsWith(`-${n}`)));
}

When("the cluster's admin runs jr2 cluster remove", async function (this: E2EWorld): Promise<void> {
  if (!before.has(this)) {
    const given = { proofs: await proofLevels(), record: await readRecordData(), qemu: await kataOnQemu() };
    before.set(this, given);
    // A step failed between the removal and the install: without them no later scenario has a cluster to run on.
    this.closers.push(async () => {
      if (JSON.stringify(await proofLevels()) !== JSON.stringify(given.proofs)) await init(this, given);
    });
  }
  await this.runCli(["cluster", "remove", "--yes"], { namespaced: false });
});

Then("it refuses, names the Instance, and changes nothing", async function (this: E2EWorld): Promise<void> {
  assert.equal(this.last?.code, 1, shown(this));
  assert.match(saidBy(this), /refusing: jr2 cluster remove removes the operator/, shown(this));
  assert.ok(saidBy(this).includes(`namespace "${this.namespace}"`), shown(this));
  assert.deepEqual(await proofLevels(), before.get(this)!.proofs);
});

When("I remove the Instance with jr2 down", async function (this: E2EWorld): Promise<void> {
  await this.runCli(["down", "--yes"]);
  assert.equal(this.last?.code, 0, shown(this));
});

Then(
  "jr2 down says that the parts of the cluster stay, and names jr2 cluster remove",
  async function (this: E2EWorld): Promise<void> {
    assert.match(saidBy(this), /no other Instance is on .*run jr2 cluster remove/, shown(this));
    assert.ok((await kube("get", "deployment", "-n", "jr2-system", "-o", "name")).includes("jr2-controller-manager"));
    assert.deepEqual(await proofLevels(), before.get(this)!.proofs);
  },
);

Then(
  "it exits with 0, and no object of jr2, no Proof and no Kata is on the cluster",
  async function (this: E2EWorld): Promise<void> {
    assert.equal(this.last?.code, 0, shown(this));
    // The pods of a Job that was deleted, and what the CNI keeps of a pod, go a moment after it.
    let left = await leftOfJr2();
    for (const end = Date.now() + 60_000; left.length > 0 && Date.now() < end; left = await leftOfJr2()) {
      await sleep(2_000);
    }
    assert.deepEqual(left, [], shown(this));
    for (const node of (await kube("get", "nodes", "-o", "name")).split("\n").filter(Boolean)) {
      const look = "ls -A /opt/kata; grep -rl kata-jr2 /etc/containerd || true";
      const { stdout } = await exec("docker", ["exec", node.replace("node/", ""), "sh", "-c", look]);
      assert.equal(stdout.trim(), "", `${node} keeps files of Kata`);
    }
  },
);

Then("it says that the cluster has no part of jr2, and exits with 0", function (this: E2EWorld): void {
  assert.equal(this.last?.code, 0, shown(this));
  assert.match(saidBy(this), /has no part of jr2 to remove/, shown(this));
});

When("the cluster's admin runs jr2 cluster init", async function (this: E2EWorld): Promise<void> {
  await init(this, before.get(this)!);
});

Then(
  "jr2 cluster init exits with 0, and each node has the Proofs that it had before the removal",
  async function (this: E2EWorld): Promise<void> {
    assert.equal(this.last?.code, 0, shown(this));
    assert.deepEqual(await proofLevels(), before.get(this)!.proofs);
    assert.equal(await kataOnQemu(), before.get(this)!.qemu);
  },
);
