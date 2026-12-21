// The admission policy that bounds the operator's writes (ADR-0001): its objects, that its rules cover each write of
// the operator's ClusterRole, its apply with the operator and its removal. The @kind tier applies it on a real API
// server, which judges the CEL.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { OPERATOR_NAMESPACE } from "../src/deploy.ts";
import {
  OPERATOR_BOUNDARY,
  OPERATOR_SERVICE_ACCOUNT,
  applyOperatorBoundary,
  operatorBoundaryObjects,
  removeOperatorBoundary,
} from "../src/operator-boundary.ts";
import { policyCluster } from "./support/policy-cluster.ts";

const manifest = await readFile(fileURLToPath(new URL("../manifests/operator.yaml", import.meta.url)), "utf8");
/** The documents of the packaged operator manifest. */
const docs = manifest.split(/^---$/m);

/** The rules of a ClusterRole or a Role of the packaged manifest, read from its block form (the only form it has). */
function rulesOf(kind: string, name: string): Array<{ apiGroups: string[]; resources: string[]; verbs: string[] }> {
  const doc = docs.find((d) => new RegExp(`^kind: ${kind}$`, "m").test(d) && d.includes(`  name: ${name}\n`))!;
  assert.ok(doc, `${kind} ${name} is in the manifest`);
  const rules: Array<{ apiGroups: string[]; resources: string[]; verbs: string[] }> = [];
  let key: "apiGroups" | "resources" | "verbs" | undefined;
  for (const line of doc.slice(doc.indexOf("rules:")).split("\n").slice(1)) {
    const m = /^(- |  )(apiGroups|resources|verbs):$/.exec(line);
    if (m) {
      if (m[1] === "- ") rules.push({ apiGroups: [], resources: [], verbs: [] });
      key = m[2] as typeof key;
      continue;
    }
    const item = /^ {2}- (.*)$/.exec(line);
    if (item && key) rules.at(-1)![key].push(item[1]!.replace(/^"(.*)"$/, "$1"));
    else if (line.trim() !== "") break;
  }
  return rules;
}

const WRITES = ["create", "update", "patch", "delete", "deletecollection", "*"];

test("the policy matches the writes of the operator's ServiceAccount, as the packaged manifest names it", () => {
  assert.equal(OPERATOR_SERVICE_ACCOUNT, "jr2-controller-manager");
  const sa = docs.find((d) => /^kind: ServiceAccount$/m.test(d))!;
  assert.match(sa, new RegExp(`^  name: ${OPERATOR_SERVICE_ACCOUNT}$`, "m"));
  assert.match(sa, new RegExp(`^  namespace: ${OPERATOR_NAMESPACE}$`, "m"));
  assert.match(manifest, new RegExp(`^ +serviceAccountName: ${OPERATOR_SERVICE_ACCOUNT}$`, "m"));

  const { items } = operatorBoundaryObjects() as { items: Array<Record<string, any>> };
  const [policy, binding] = items;
  assert.equal(policy!.kind, "ValidatingAdmissionPolicy");
  assert.equal(policy!.metadata.name, OPERATOR_BOUNDARY);
  assert.equal(policy!.spec.failurePolicy, "Fail");
  assert.deepEqual(policy!.spec.matchConditions, [
    {
      name: "operator",
      expression: "request.userInfo.username == 'system:serviceaccount:jr2-system:jr2-controller-manager'",
    },
  ]);
  for (const rule of policy!.spec.matchConstraints.resourceRules) {
    assert.deepEqual(rule.operations, ["CREATE", "UPDATE", "DELETE"]);
    // A cluster-scoped request is not matched.
    assert.equal(rule.scope, "Namespaced");
  }
  assert.equal(policy!.spec.matchConstraints.namespaceSelector, undefined, "every namespace");
  assert.deepEqual(
    policy!.spec.validations.map((v: { expression: string }) => v.expression),
    // The label with a value: a label `jr2.dev/instance` with an empty value names no Instance.
    ["namespaceObject.metadata.?labels[?'jr2.dev/instance'].orValue('') != ''"],
  );
  assert.deepEqual(binding!.kind, "ValidatingAdmissionPolicyBinding");
  assert.deepEqual(binding!.spec, { policyName: OPERATOR_BOUNDARY, validationActions: ["Deny"] });
});

test("the policy's rules cover each write that the operator's ClusterRole grants, and its subresources", () => {
  const { items } = operatorBoundaryObjects() as { items: Array<Record<string, any>> };
  const rules = items[0]!.spec.matchConstraints.resourceRules as Array<{ apiGroups: string[]; resources: string[] }>;
  // A rule's `<kind>/*` covers each subresource of the kind, as the API server matches it.
  const covered = (group: string, resource: string) =>
    rules.some(
      (r) =>
        r.apiGroups.includes(group) &&
        (r.resources.includes(resource) ||
          (resource.includes("/") && r.resources.includes(`${resource.split("/")[0]}/*`))),
    );
  const writes = rulesOf("ClusterRole", "jr2-manager-role").filter((r) => r.verbs.some((v) => WRITES.includes(v)));
  assert.ok(writes.length >= 8, "the ClusterRole has the operator's writes");
  for (const rule of writes) {
    for (const group of rule.apiGroups) {
      for (const resource of rule.resources) {
        assert.ok(covered(group, resource), `${group}/${resource}`);
        const kind = resource.split("/")[0]!;
        assert.ok(covered(group, `${kind}/*`), `${group}/${kind}/*`);
      }
    }
  }
  // Leader election (leases, events, in the operator's own namespace) is not matched: a policy that does not load
  // cannot stop it.
  for (const rule of rulesOf("Role", "jr2-leader-election-role")) {
    for (const resource of rule.resources) {
      for (const group of rule.apiGroups) assert.ok(!covered(group, resource), `${group}/${resource}`);
    }
  }
});

test("the operator's Role in jr2-system gives no right on its ConfigMaps: the election uses Leases, and jr2's record of the nodes and the public half of the capability key are there (H-11)", () => {
  const rules = rulesOf("Role", "jr2-leader-election-role");
  assert.deepEqual(
    rules.flatMap((r) => r.resources).sort(),
    ["events", "leases"],
    "the Role names Leases and Events alone",
  );
});

test("the apply: an absent object is applied when the other is a newer Kit's, and a newer one stays", async () => {
  const name = OPERATOR_BOUNDARY;
  const lines: string[] = [];
  const bare = policyCluster({});
  await applyOperatorBoundary(bare, { log: (l) => lines.push(l) });
  assert.deepEqual(bare.applied, [[`validatingadmissionpolicy/${name}`, `validatingadmissionpolicybinding/${name}`]]);
  assert.deepEqual(lines, [`operator: applying the admission policy ${name} with its binding`]);
  const newer = policyCluster({
    [`validatingadmissionpolicy/${name}`]: "999.0.0",
    [`validatingadmissionpolicybinding/${name}`]: "999.0.0",
  });
  await applyOperatorBoundary(newer, { log: () => {} });
  assert.deepEqual(newer.applied, []);
  const refusing = {
    ...policyCluster({}),
    async apply() {
      throw new Error("forbidden: cannot create validatingadmissionpolicies");
    },
  };
  await assert.rejects(
    applyOperatorBoundary(refusing, { log: () => {} }),
    /operator: jr2 cannot apply its admission policy jr2-operator-boundary with its binding \(forbidden: cannot create validatingadmissionpolicies\)/,
  );
});

test("the removal deletes the binding, then the policy, and a failed delete warns", async () => {
  const deleted: string[] = [];
  const lines: string[] = [];
  await removeOperatorBoundary(
    {
      async deleteObject(o: { kind: string; name: string }) {
        deleted.push(`${o.kind}/${o.name}`);
        if (o.kind === "validatingadmissionpolicy") throw new Error("forbidden");
      },
    },
    { log: (l) => lines.push(l) },
  );
  assert.deepEqual(deleted, [
    `validatingadmissionpolicybinding/${OPERATOR_BOUNDARY}`,
    `validatingadmissionpolicy/${OPERATOR_BOUNDARY}`,
  ]);
  assert.match(lines.join("\n"), /warning: jr2 could not delete the validatingadmissionpolicy jr2-operator-boundary/);
});
