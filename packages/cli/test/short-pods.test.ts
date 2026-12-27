// The short pods of jr2 (ADR-0085): a late start, a pod that an interrupted command left, a pod that cannot start.

import assert from "node:assert/strict";
import { test } from "node:test";
import { GUEST_TRIAL_APP, runGuestTrial } from "../src/converge/guest-trial.ts";
import { KATA_RUNTIME_CLASS } from "../src/converge/kata-install.ts";
import { NODE_READ_APP, readNodes } from "../src/converge/node-read.ts";
import { KATA_NODE_LABEL } from "../src/converge/nodes.ts";
import { noResult, resultLineOf, SHORT_POD_LEFT_MS } from "../src/converge/short-pods.ts";
import { asKube, FakeKata, quiet } from "./_kata.ts";

test("a trial pod whose first sandbox fails passes at the kubelet's next try", async () => {
  const k = new FakeKata(["a"]);
  k.checks.a = "late";
  const ended = await runGuestTrial(asKube(k), {
    nodes: ["a"],
    runtimeClass: KATA_RUNTIME_CLASS,
    image: "op",
    ...quiet,
  });
  assert.equal(ended.get("a")?.guest?.stuck, undefined);
  assert.ok(ended.get("a")?.guest?.pod);
  assert.equal(k.late.size, 0, "the command waited past the first failure until the trial pod passed");
});

test("a short pod that an interrupted command left is deleted by the next one; a young one, which a command may still wait for, stays (ADR-0085)", async () => {
  const k = new FakeKata([{ metadata: { name: "a", labels: { [KATA_NODE_LABEL]: "true" } } }]);
  const old = new Date(Date.now() - SHORT_POD_LEFT_MS - 60_000).toISOString();
  const young = new Date(Date.now() - 60_000).toISOString();
  k.leftPods = [
    { metadata: { name: "jr2-guest-trial-old", creationTimestamp: old, labels: { app: GUEST_TRIAL_APP } } },
    { metadata: { name: "jr2-guest-trial-young", creationTimestamp: young, labels: { app: GUEST_TRIAL_APP } } },
    { metadata: { name: "jr2-node-read-old", creationTimestamp: old, labels: { app: NODE_READ_APP } } },
  ];
  await readNodes(asKube(k), { nodes: ["a"], image: "op", ...quiet });
  await runGuestTrial(asKube(k), {
    nodes: ["a"],
    runtimeClass: KATA_RUNTIME_CLASS,
    image: "op",
    ...quiet,
  });
  const deletes = k.podRequests.filter((r) => r.startsWith("delete ") && /-(old|young)$/.test(r));
  assert.deepEqual(deletes, ["delete jr2-system/jr2-node-read-old", "delete jr2-system/jr2-guest-trial-old"]);
});

test("a pod that cannot start gives the runtime's cause after its second failure, and every pod goes", async () => {
  const k = new FakeKata(["a"]);
  k.checks.a = "stuck";
  const ended = await runGuestTrial(asKube(k), {
    nodes: ["a"],
    runtimeClass: KATA_RUNTIME_CLASS,
    image: "op",
    ...quiet,
  });
  assert.match(ended.get("a")!.guest!.stuck!, /^FailedCreatePodSandBox \(2 tries\): systemd dbus error/);
  assert.match(noResult(ended.get("a")!.guest), /systemd dbus error/);
  assert.equal(k.pods.size, 0);
});

test("a result line: the last one that starts with the prefix, and undefined for each other text", () => {
  assert.deepEqual(resultLineOf("p ", 'x\np {"a":1}\np {"a":2}\ny'), { a: 2 });
  for (const text of [undefined, "", "p", "p 1", "p [1]", "p null", "p {"])
    assert.equal(resultLineOf("p ", text), undefined);
});
