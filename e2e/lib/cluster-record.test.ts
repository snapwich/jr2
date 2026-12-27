import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptedOf, missingInRecord } from "./cluster-record.ts";

const KATA = { version: "1", runtimeClasses: "kata-jr2" };
/** On QEMU a guest reaches its node, so the recipe accepts that. */
const QEMU = { ...KATA, "accepted.node-reach": "open 2026-12-27" };
const NO_KVM = { version: "1", "accepted.kernel": "node 2026-12-27", "accepted.node-reach": "open 2026-12-27" };

test("the record that each recipe writes is enough for its cluster", () => {
  assert.equal(missingInRecord("kind-jr2", KATA), undefined);
  assert.equal(missingInRecord("kind-jr2", QEMU, true), undefined);
  assert.equal(missingInRecord("kind-jr2-nokvm", NO_KVM), undefined);
});

test("a record that lacks a Level names it and the recipe of that cluster", () => {
  assert.match(
    missingInRecord("kind-jr2", KATA, true)!,
    /does not accept the Level open of node-reach .*`just e2e-kind-up`/,
  );
  assert.match(missingInRecord("kind-jr2-req", KATA, true)!, /`just cluster=jr2-req e2e-kind-up`/);
  // `no-listeners` is not enough: the read of a kind node cannot give it.
  const lower = { ...QEMU, "accepted.node-reach": "no-listeners 2026-12-27" };
  assert.match(missingInRecord("kind-jr2", lower, true)!, /the Level open of node-reach/);
  const { "accepted.kernel": __, ...noKernel } = NO_KVM;
  assert.match(missingInRecord("kind-jr2-nokvm", noKernel)!, /the Level node of kernel .*`just e2e-kind-nokvm-up`/);
});

test("a Level that the cluster does not need is refused: it would hide a Trial that fails", () => {
  assert.match(missingInRecord("kind-jr2", QEMU)!, /it accepts the Level open of node-reach, .*`just e2e-kind-up`/);
});

test("a cluster with no record, or whose record names no kata-jr2, was not made by the recipe", () => {
  assert.match(missingInRecord("kind-jr2", undefined)!, /there is none .*`just e2e-kind-up`/);
  assert.match(missingInRecord("kind-jr2", NO_KVM)!, /does not name the RuntimeClass kata-jr2/);
});

test("the cluster of another runtime names that RuntimeClass alone and accepts no Level", () => {
  assert.equal(missingInRecord("kind-jr2-gvisor", { version: "1", runtimeClasses: "gvisor" }), undefined);
  for (const data of [
    undefined,
    KATA,
    { version: "1", runtimeClasses: "gvisor", "accepted.node-reach": "open 2026-12-27" },
  ]) {
    assert.match(missingInRecord("kind-jr2-gvisor", data)!, /`just e2e-kind-gvisor-up`/);
  }
});

test("an accepted Level is read with its date", () => {
  assert.deepEqual(acceptedOf(QEMU, "node-reach"), { level: "open", date: "2026-12-27" });
  assert.equal(acceptedOf(QEMU, "kernel"), undefined);
});
