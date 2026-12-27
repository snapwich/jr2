// The Trial of the operator's bound (ADR-0089, ADR-0001): a dry run as the operator's ServiceAccount.

import assert from "node:assert/strict";
import { test } from "node:test";
import { boundFails, operatorLine, trialOperatorBound } from "../src/converge/operator-trial.ts";
import { asKube, FakeKata, quiet, type Json } from "./_kata.ts";

const run = async (change: (k: FakeKata) => void = () => {}) => {
  const k = new FakeKata(["a"]);
  change(k);
  return { k, verdict: await trialOperatorBound(asKube(k), quiet) };
};

test("the bound is proven when the policy denies outside an Instance and the cluster admits inside one", async () => {
  const { k, verdict } = await run();
  assert.deepEqual(verdict, { level: "full" });
  const { asked } = k.admission;
  assert.equal(asked.length, 2);
  for (const { as, object } of asked) {
    assert.equal(as, "system:serviceaccount:jr2-system:jr2-controller-manager");
    assert.equal(object.kind, "ConfigMap");
  }
  assert.equal(
    k.admission.namespaces.get(asked[0]!.object.metadata.namespace)!["pod-security.kubernetes.io/enforce"],
    "restricted",
    "the namespace that the operator can write in for a time admits no privileged pod",
  );
  // RBAC admits the write there, so the denial is of the policy.
  const items = k.applied.flatMap((a) => (JSON.parse(a) as Json).items);
  assert.deepEqual(
    items.map((i) => [i.kind, i.metadata.namespace]),
    [
      ["Role", asked[0]!.object.metadata.namespace],
      ["RoleBinding", asked[0]!.object.metadata.namespace],
    ],
  );
  assert.ok(k.deleted.includes(`namespace/${asked[0]!.object.metadata.namespace}`));
});

test("a policy that is not in force, and one that denies in an Instance too, fail the Trial", async () => {
  const open = (await run((k) => (k.admission.boundary = false))).verdict;
  assert.ok("cause" in open && open.cause === "broken");
  assert.match(open.why, /is not in force/);
  const shut = (
    await run((k) => {
      k.label = async () => {};
    })
  ).verdict;
  assert.ok("cause" in shut && shut.cause === "broken");
  assert.match(shut.why, /in the namespace of an Instance/);
});

test("a policy that is not on the cluster is not tried; one that jr2 cannot read is a failure", async () => {
  const { k, verdict } = await run((k) => (k.admission.boundaryThere = false));
  assert.ok("cause" in verdict && verdict.cause === "untried");
  assert.equal(boundFails(verdict), false);
  assert.equal(operatorLine(verdict).state, "not tried");
  assert.deepEqual(k.createdNamespaces, [], "no namespace of a Trial is made for it");
  const unread = (await run((k) => (k.readFails.validatingadmissionpolicy = 1))).verdict;
  assert.ok("cause" in unread && unread.cause === "unread");
  assert.equal(boundFails(unread), true);
  assert.equal(operatorLine(unread).state, "not proven");
});

test("a denial of another cause, a user that cannot impersonate and a cluster that does not answer are no result", async () => {
  for (const [change, why] of [
    [
      (k: FakeKata) => (k.admission.refuseOperator = 'configmaps is forbidden: User "x" cannot create resource'),
      /not by the admission policy jr2-operator-boundary: configmaps is forbidden/,
    ],
    [
      (k: FakeKata) =>
        (k.admission.refuseOperator =
          'Error from server (Forbidden): serviceaccounts "jr2-controller-manager" is forbidden: User "x" cannot impersonate resource "serviceaccounts"'),
      /Give it the verb impersonate/,
    ],
    [
      (k: FakeKata) => {
        k.create = async () => {
          throw new Error("namespaces is forbidden");
        };
      },
      /could not ask the cluster: namespaces is forbidden/,
    ],
  ] as const) {
    const { verdict } = await run(change);
    assert.ok("cause" in verdict && verdict.cause === "unread", String(why));
    assert.match(verdict.why, why);
  }
});
