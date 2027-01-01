// The admission policy that bounds the operator's writes (ADR-0001): its objects, that its rules cover each write of
// the operator's ClusterRole, its apply with the operator and its removal. The @kind tier applies it on a real API
// server, which judges the CEL.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { KIT_VERSION, OPERATOR_NAMESPACE } from "../src/converge/deploy.ts";
import {
  OPERATOR_BOUNDARY,
  OPERATOR_SERVICE_ACCOUNT,
  applyOperatorBoundary,
  operatorBoundaryObjects,
  readOperatorBoundary,
  removeOperatorBoundary,
} from "../src/converge/operator-boundary.ts";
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

test("the operator's rights for the Function objects: it reads them and writes their status, it makes no Function object, and no role of its manifest names a Secret, pods/exec or pods/log (ADR-0001, ADR-0090)", () => {
  const rules = rulesOf("ClusterRole", "jr2-manager-role");
  const verbs = (resource: string) =>
    rules.filter((r) => r.resources.includes(resource)).flatMap((r) => r.verbs.map((v) => v));
  assert.deepEqual(verbs("functions"), ["get", "list", "update", "watch"]);
  assert.deepEqual(verbs("functions/status"), ["get", "patch"]);
  assert.deepEqual(verbs("functions/finalizers"), ["update"]);
  assert.deepEqual(verbs("pods"), ["create", "delete", "get", "list", "patch", "watch"]);
  const all = docs.filter((d) => /^kind: (Cluster)?Role$/m.test(d));
  assert.ok(all.length >= 3);
  for (const doc of all) assert.doesNotMatch(doc, /^ *- (secrets|pods\/(exec|log|attach)|\*|'\*'|"\*")$/m);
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

// --- the read of `jr2 up` with operator.manage: false (ADR-0001) ---------------------------------------------------

/** The policy and its binding as the API server of a kind cluster stored them after `jr2 cluster init` of this Kit
 * (`kubectl get -o json`): with the fields that the API server adds, such as `matchPolicy` and the empty selectors. */
const stored = JSON.parse(
  await readFile(fileURLToPath(new URL("./fixtures/operator-boundary-stored.json", import.meta.url)), "utf8"),
) as { policy: Record<string, any>; binding: Record<string, any> };

/** A cluster that lists these objects as the two kinds. */
const listing = (policy: Record<string, any> | undefined, binding: Record<string, any> | undefined) => ({
  async listJson<T>(o: { kind: string }): Promise<T[]> {
    const one = o.kind === "validatingadmissionpolicy" ? policy : binding;
    return (one ? [one] : []) as T[];
  },
});
/** The gap that the refusal names: its first sentence. */
const read = async (policy: Record<string, any> | undefined, binding: Record<string, any> | undefined) =>
  (await readOperatorBoundary(listing(policy, binding), {}))?.split(". With operator.manage: false")[0];

test("the stored form of the policy and its binding that jr2 cluster init of this Kit applied passes, and so does the built form", async () => {
  assert.equal(await read(stored.policy, stored.binding), undefined);
  const [policy, binding] = operatorBoundaryObjects().items;
  assert.equal(await read(policy, binding), undefined);
  // The same spec with the label of an older Kit passes: the label decides no denial.
  const older = structuredClone(stored.policy);
  older.metadata.labels["jr2.dev/version"] = "0.0.1";
  assert.equal(await read(older, stored.binding), undefined);
  // A binding whose matchResources the API server filled with its defaults matches what the policy matches.
  const defaulted = structuredClone(stored.binding);
  defaulted.spec.matchResources = { matchPolicy: "Equivalent", namespaceSelector: {}, objectSelector: {} };
  assert.equal(await read(stored.policy, defaulted), undefined);
  // The order of a list that the API server reads as a set decides nothing.
  const reordered = structuredClone(stored.policy);
  reordered.spec.matchConstraints.resourceRules.reverse();
  reordered.spec.matchConstraints.resourceRules[0].operations.reverse();
  assert.equal(await read(reordered, stored.binding), undefined);
});

test("each field that decides what the policy or its binding denies, changed or removed, is refused with a line that names it", async () => {
  const policy = (change: (spec: Record<string, any>) => void) => {
    const p = structuredClone(stored.policy);
    change(p.spec);
    return p;
  };
  const binding = (change: (spec: Record<string, any>) => void) => {
    const b = structuredClone(stored.binding);
    change(b.spec);
    return b;
  };
  const P = `the ValidatingAdmissionPolicy ${OPERATOR_BOUNDARY} (of jr2 v0.12.0) is not the one that jr2 v${KIT_VERSION} applies: its `;
  const B = `the ValidatingAdmissionPolicyBinding ${OPERATOR_BOUNDARY} (of jr2 v0.12.0) is not the one that jr2 v${KIT_VERSION} applies: its `;
  const cases: Array<[string, Record<string, any>, Record<string, any>, string]> = [
    [
      "a validation that admits each namespace",
      policy((s) => (s.validations[0].expression = "true")),
      stored.binding,
      `${P}spec.validations is different`,
    ],
    ["no validation", policy((s) => delete s.validations), stored.binding, `${P}spec.validations is different`],
    [
      "a resource that the rules do not match",
      policy((s) => {
        s.matchConstraints.resourceRules = s.matchConstraints.resourceRules.filter(
          (r: { apiGroups: string[] }) => !r.apiGroups.includes("networking.k8s.io"),
        );
      }),
      stored.binding,
      `${P}spec.matchConstraints is different (it does not match networking.k8s.io/networkpolicies, ` +
        "networking.k8s.io/networkpolicies/*)",
    ],
    [
      "an operation that the rules do not match",
      policy((s) => (s.matchConstraints.resourceRules[0].operations = ["CREATE", "UPDATE"])),
      stored.binding,
      `${P}spec.matchConstraints is different`,
    ],
    [
      "a namespace selector that leaves namespaces out",
      policy((s) => (s.matchConstraints.namespaceSelector = { matchLabels: { team: "a" } })),
      stored.binding,
      `${P}spec.matchConstraints is different`,
    ],
    [
      "a failure policy that admits when the policy fails",
      policy((s) => (s.failurePolicy = "Ignore")),
      stored.binding,
      `${P}spec.failurePolicy is different`,
    ],
    [
      "a match condition of another ServiceAccount",
      policy((s) => (s.matchConditions[0].expression = "request.userInfo.username == 'system:serviceaccount:a:b'")),
      stored.binding,
      `${P}spec.matchConditions is different`,
    ],
    [
      "two fields",
      policy((s) => {
        s.failurePolicy = "Ignore";
        s.validations = [];
      }),
      stored.binding,
      `${P}spec.failurePolicy, spec.validations are different`,
    ],
    [
      "a binding that only warns",
      stored.policy,
      binding((s) => (s.validationActions = ["Warn"])),
      `${B}spec.validationActions is different`,
    ],
    [
      "a binding with no action",
      stored.policy,
      binding((s) => delete s.validationActions),
      `${B}spec.validationActions is different`,
    ],
    [
      "a binding of another policy",
      stored.policy,
      binding((s) => (s.policyName = "other")),
      `${B}spec.policyName is different`,
    ],
    [
      "a binding that matches fewer namespaces",
      stored.policy,
      binding((s) => (s.matchResources = { namespaceSelector: { matchLabels: { team: "a" } } })),
      `${B}spec.matchResources is different`,
    ],
  ];
  for (const [what, p, b, gap] of cases) assert.equal(await read(p, b), gap, what);
  assert.equal(await read(undefined, stored.binding), `the ValidatingAdmissionPolicy ${OPERATOR_BOUNDARY} is absent`);
  assert.equal(
    await read(stored.policy, undefined),
    `the ValidatingAdmissionPolicyBinding ${OPERATOR_BOUNDARY} is absent`,
  );
});

test("a policy or a binding of a newer Kit, which jr2 cluster init of this Kit does not downgrade, is held to the minimum that each Kit's policy has", async () => {
  const newer = (o: Record<string, any>, change: (spec: Record<string, any>) => void = () => {}) => {
    const n = structuredClone(o);
    n.metadata.labels["jr2.dev/version"] = "999.0.0";
    change(n.spec);
    return n;
  };
  // A newer Kit's rules can match one more kind.
  const more = newer(stored.policy, (s) =>
    s.matchConstraints.resourceRules.push({
      apiGroups: ["apps"],
      apiVersions: ["*"],
      operations: ["CREATE"],
      resources: ["deployments"],
      scope: "Namespaced",
    }),
  );
  assert.equal(await read(more, newer(stored.binding)), undefined);
  assert.equal(
    await read(
      newer(stored.policy, (s) => (s.failurePolicy = "Ignore")),
      stored.binding,
    ),
    `the ValidatingAdmissionPolicy ${OPERATOR_BOUNDARY} of jr2 v999.0.0 does not fail closed`,
  );
  assert.equal(
    await read(
      newer(stored.policy, (s) => (s.matchConditions = [])),
      stored.binding,
    ),
    `the ValidatingAdmissionPolicy ${OPERATOR_BOUNDARY} of jr2 v999.0.0 does not name the operator's ServiceAccount ` +
      "system:serviceaccount:jr2-system:jr2-controller-manager",
  );
  // The fix names the newer Kit: jr2 cluster init of this Kit does not downgrade the object.
  const said = await readOperatorBoundary(
    listing(
      stored.policy,
      newer(stored.binding, (s) => (s.validationActions = ["Audit"])),
    ),
    {},
  );
  assert.match(said!, /The cluster's admin runs `jr2 cluster init` of jr2 v999\.0\.0 on this context/);
  assert.equal(
    await read(
      stored.policy,
      newer(stored.binding, (s) => (s.validationActions = ["Audit"])),
    ),
    `the ValidatingAdmissionPolicyBinding ${OPERATOR_BOUNDARY} of jr2 v999.0.0 does not bind the policy ` +
      `${OPERATOR_BOUNDARY} with the action Deny`,
  );
});
