// jr2's admission policy beside agent-sandbox (ADR-0019, ADR-0021): its shape and its apply. What the API server does
// with it is the @kind tier's (features/kind.feature). The policy jr2-repo-gate and its proof went with the node cache
// agent whose right on pods/status they limited (ADR-0019: `jr2 up` writes nothing on a node).

import { test } from "node:test";
import assert from "node:assert/strict";
import { KIT_VERSION } from "../src/deploy.ts";
import { applySandboxPolicies, CREATED_ONCE, sandboxPolicyObjects } from "../src/sandbox-policies.ts";
import { policyCluster } from "./support/policy-cluster.ts";

type Obj = Record<string, any>;
const items = (): Obj[] => (sandboxPolicyObjects() as { items: Obj[] }).items;
const policy = (name: string): Obj =>
  items().find((i) => i.kind === "ValidatingAdmissionPolicy" && i.metadata.name === name)!;

test("each policy has a binding of its name, for the namespaces of jr2's Instances, that denies", () => {
  const bindings = items().filter((i) => i.kind === "ValidatingAdmissionPolicyBinding");
  assert.deepEqual(
    bindings.map((b) => [b.metadata.name, b.spec.policyName, b.spec.validationActions]),
    [[CREATED_ONCE, CREATED_ONCE, ["Deny"]]],
  );
  for (const b of bindings) {
    assert.deepEqual(b.spec.matchResources.namespaceSelector, {
      matchExpressions: [{ key: "jr2.dev/instance", operator: "Exists" }],
    });
  }
  assert.equal(policy(CREATED_ONCE).spec.failurePolicy, "Fail");
  assert.deepEqual(
    items().map((i) => i.metadata.name),
    [CREATED_ONCE, CREATED_ONCE],
    "no jr2-repo-gate: the node cache agent that it limited is not deployed",
  );
});

test("jr2-sandbox-created-once judges the CREATE of a pod, by its agent-sandbox owner and the label jr2.dev/pod-created (ADR-0021)", () => {
  const p = policy(CREATED_ONCE);
  assert.deepEqual(p.spec.matchConstraints.resourceRules, [
    { apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE"], resources: ["pods"] },
  ]);
  const vars = Object.fromEntries(p.spec.variables.map((v: Obj) => [v.name, v.expression]));
  assert.match(vars.owner, /r\.apiVersion\.startsWith\('agents\.x-k8s\.io\/'\)/);
  assert.doesNotMatch(vars.owner, /core\.jr2\.dev/, "jr2's own controller never makes a pod again");
  assert.match(vars.created, /k == 'jr2\.dev\/pod-created'.*\['jr2\.dev\/pod-created'\] == 'true'/);
  assert.match(p.spec.validations[0].messageExpression, /already had its one pod.*empty \/work/);
});

test("the apply: an absent policy is applied when its binding is a newer Kit's, and the newer one stays", async () => {
  const kube = policyCluster({ [`validatingadmissionpolicybinding/${CREATED_ONCE}`]: "999.0.0" });
  const lines: string[] = [];
  await applySandboxPolicies(kube, { log: (l) => lines.push(l) });
  assert.deepEqual(kube.applied, [[`validatingadmissionpolicy/${CREATED_ONCE}`]]);
  assert.equal(lines.length, 1);
  // Both newer: nothing; both of this Kit: both again, with no line.
  const all = (v: string) => ({
    [`validatingadmissionpolicy/${CREATED_ONCE}`]: v,
    [`validatingadmissionpolicybinding/${CREATED_ONCE}`]: v,
  });
  const newer = policyCluster(all("999.0.0"));
  await applySandboxPolicies(newer, { log: () => {} });
  assert.deepEqual(newer.applied, []);
  const same = policyCluster(all(KIT_VERSION));
  const quiet: string[] = [];
  await applySandboxPolicies(same, { log: (l) => quiet.push(l) });
  assert.equal(same.applied[0]!.length, 2);
  assert.deepEqual(quiet, []);
});
