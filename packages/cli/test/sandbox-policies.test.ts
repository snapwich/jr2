// jr2's admission policies beside agent-sandbox (ADR-0019, ADR-0021, ADR-0051): their shape, and the proof of
// jr2-repo-gate that `jr2 up` makes before the cache agent's Role gets its right on pods/status. What the API server
// does with them is the @kind tier's (features/kind.feature).

import { test } from "node:test";
import assert from "node:assert/strict";
import { KIT_VERSION } from "../src/deploy.ts";
import {
  applySandboxPolicies,
  checkRepoGate,
  CREATED_ONCE,
  REPO_GATE,
  REPO_GATE_CHECK,
  REPO_GATE_USERS,
  repoGateCheckObjects,
  sandboxPolicyObjects,
} from "../src/sandbox-policies.ts";
import { policyCluster } from "./support/policy-cluster.ts";

type Obj = Record<string, any>;
const items = (): Obj[] => (sandboxPolicyObjects() as { items: Obj[] }).items;
const policy = (name: string): Obj =>
  items().find((i) => i.kind === "ValidatingAdmissionPolicy" && i.metadata.name === name)!;

test("each policy has a binding of its name, for the namespaces of jr2's Instances, that denies", () => {
  const bindings = items().filter((i) => i.kind === "ValidatingAdmissionPolicyBinding");
  assert.deepEqual(
    bindings.map((b) => [b.metadata.name, b.spec.policyName, b.spec.validationActions]),
    [
      [CREATED_ONCE, CREATED_ONCE, ["Deny"]],
      [REPO_GATE, REPO_GATE, ["Deny"]],
    ],
  );
  for (const b of bindings) {
    assert.deepEqual(b.spec.matchResources.namespaceSelector, {
      matchExpressions: [{ key: "jr2.dev/instance", operator: "Exists" }],
    });
  }
  for (const p of [policy(CREATED_ONCE), policy(REPO_GATE)]) assert.equal(p.spec.failurePolicy, "Fail");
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

test("jr2-repo-gate judges the cache agent's and the proof's writes through pods/status, and nothing else (ADR-0051)", () => {
  const p = policy(REPO_GATE);
  assert.deepEqual(p.spec.matchConstraints.resourceRules, [
    { apiGroups: [""], apiVersions: ["v1"], operations: ["UPDATE"], resources: ["pods/status"] },
  ]);
  const users = new RegExp(REPO_GATE_USERS);
  assert.ok(users.test("system:serviceaccount:myinst:jr2-repo-cache"));
  assert.ok(users.test(`system:serviceaccount:myinst:${REPO_GATE_CHECK}`));
  for (const other of [
    "system:serviceaccount:myinst:jr2-orchestrator",
    "system:node:kind-control-plane",
    "system:serviceaccount:myinst:jr2-repo-cache-x",
    "jr2-repo-cache",
  ]) {
    assert.ok(!users.test(other), other);
  }
  const vars = Object.fromEntries(p.spec.variables.map((v: Obj) => [v.name, v.expression]));
  // A Sandbox pod: one whose controller owner is an agent-sandbox Sandbox.
  assert.match(vars.sandbox, /agents\.x-k8s\.io\//);
  assert.doesNotMatch(vars.sandbox, /core\.jr2\.dev/, "a Sandbox pod is agent-sandbox's");
  // Everything but metadata.managedFields and the condition jr2.dev/repos is compared, in both directions.
  assert.match(vars.metadata, /k == 'managedFields'/);
  assert.match(vars.status, /k == 'conditions'/);
  assert.match(vars.conditions, /c\.type != 'jr2\.dev\/repos'/);
  assert.equal(p.spec.validations.length, 2);
});

test("the proof's ServiceAccount has the cache agent's right on pods/status, with get for kubectl, and no token; its pod never runs", () => {
  const list = (repoGateCheckObjects("myinst") as { items: Obj[] }).items;
  assert.deepEqual(
    list.map((i) => `${i.kind}/${i.metadata.namespace}/${i.metadata.name}`),
    [
      `ServiceAccount/myinst/${REPO_GATE_CHECK}`,
      `Role/myinst/${REPO_GATE_CHECK}`,
      `RoleBinding/myinst/${REPO_GATE_CHECK}`,
      `Pod/myinst/${REPO_GATE_CHECK}`,
    ],
  );
  assert.equal(list[0]!.automountServiceAccountToken, false);
  assert.deepEqual(list[1]!.rules, [{ apiGroups: [""], resources: ["pods/status"], verbs: ["get", "patch"] }]);
  // The pod of the proof: no node takes it (a scheduling gate, so no scheduler or autoscaler acts on it), no owner, so
  // it is not a Sandbox pod, and no token.
  const pod = list[3]!;
  assert.deepEqual(pod.spec.schedulingGates, [{ name: "jr2.dev/repo-gate-check" }]);
  assert.equal(pod.metadata.ownerReferences, undefined);
  assert.equal(pod.spec.automountServiceAccountToken, false);
  assert.equal(pod.spec.nodeName, undefined);
});

/** A cluster for the proof: each dry run answers with the next of `answers` (an Error is a refusal), and the last
 * answer repeats. */
function proofCluster(answers: Array<string | Error>) {
  const calls: string[] = [];
  let n = 0;
  return {
    calls,
    kube: {
      apply: async (o: { manifest: string }) => void calls.push(`apply ${JSON.parse(o.manifest).items.length}`),
      deleteManifest: async () => void calls.push("delete proof"),
      deleteObject: async (o: { kind: string; name: string; namespace?: string }) =>
        void calls.push(`delete ${o.namespace}/${o.kind}/${o.name}`),
      dryRunPatchStatus: async (o: { namespace: string; name: string; patch: string; as: string }) => {
        calls.push(`dry-run ${o.as} ${o.namespace}/${o.name} ${o.patch}`);
        const a = answers[Math.min(n++, answers.length - 1)]!;
        if (a instanceof Error) throw a;
      },
    },
  };
}

const denied = new Error(
  `The pods "jr2-custodian-x" is invalid: : ValidatingAdmissionPolicy '${REPO_GATE}' with binding '${REPO_GATE}' denied request: no`,
);

test("the proof passes when jr2-repo-gate denies a label write on its own pod, which is not a Sandbox pod, and its objects go", async () => {
  const { calls, kube } = proofCluster([denied]);
  await checkRepoGate(kube, { namespace: "myinst", settleMs: 0, pollMs: 0 });
  assert.deepEqual(calls, [
    "apply 4",
    `dry-run system:serviceaccount:myinst:${REPO_GATE_CHECK} myinst/${REPO_GATE_CHECK} {"metadata":{"labels":{"jr2.dev/repo-gate-check":"true"}}}`,
    "delete proof",
  ]);
});

test("a new policy, Role or binding may take a moment: an admitted or RBAC-refused dry run is tried again", async () => {
  const rbac = new Error('pods "x" is forbidden: User "system:serviceaccount:myinst:jr2-repo-gate-check" cannot get');
  const { calls, kube } = proofCluster([rbac, "admitted", denied]);
  await checkRepoGate(kube, { namespace: "myinst", settleMs: 60_000, pollMs: 0 });
  assert.equal(calls.filter((c) => c.startsWith("dry-run")).length, 3);
});

test("an admitted dry run past the wait removes the cache agent's Role and refuses the converge", async () => {
  const { calls, kube } = proofCluster(["admitted"]);
  let t = 0;
  await assert.rejects(
    checkRepoGate(kube, { namespace: "myinst", settleMs: 2, pollMs: 0, now: () => t++ }),
    /admits a write through pods\/status.*jr2-repo-gate is not in force.*jr2 removed the cache agent's Role jr2-repo-cache/s,
  );
  assert.deepEqual(calls.slice(-2), ["delete proof", "delete myinst/role/jr2-repo-cache"]);
});

test("a denial by something else is no proof: the Role goes, and the refusal quotes it", async () => {
  const { calls, kube } = proofCluster([new Error('admission webhook "x.example.com" denied the request')]);
  await assert.rejects(
    checkRepoGate(kube, { namespace: "myinst", settleMs: 60_000, pollMs: 0 }),
    /cannot see its admission policy jr2-repo-gate in force.*x\.example\.com/s,
  );
  assert.equal(calls.filter((c) => c.startsWith("dry-run")).length, 1, "not tried again");
  assert.ok(calls.includes("delete myinst/role/jr2-repo-cache"));
});

test("the apply: an absent policy is applied when a sibling is a newer Kit's, and the newer one stays", async () => {
  const kube = policyCluster({
    [`validatingadmissionpolicy/${REPO_GATE}`]: "999.0.0",
    [`validatingadmissionpolicybinding/${REPO_GATE}`]: "999.0.0",
    [`validatingadmissionpolicybinding/${CREATED_ONCE}`]: KIT_VERSION,
  });
  const lines: string[] = [];
  await applySandboxPolicies(kube, { log: (l) => lines.push(l) });
  assert.deepEqual(kube.applied, [
    [`validatingadmissionpolicy/${CREATED_ONCE}`, `validatingadmissionpolicybinding/${CREATED_ONCE}`],
  ]);
  assert.equal(lines.length, 1);
  // All four newer: nothing; all four of this Kit: all four again, with no line.
  const all = (v: string) =>
    Object.fromEntries(
      [CREATED_ONCE, REPO_GATE].flatMap((n) => [
        [`validatingadmissionpolicy/${n}`, v],
        [`validatingadmissionpolicybinding/${n}`, v],
      ]),
    );
  const newer = policyCluster(all("999.0.0"));
  await applySandboxPolicies(newer, { log: () => {} });
  assert.deepEqual(newer.applied, []);
  const same = policyCluster(all(KIT_VERSION));
  const quiet: string[] = [];
  await applySandboxPolicies(same, { log: (l) => quiet.push(l) });
  assert.equal(same.applied[0]!.length, 4);
  assert.deepEqual(quiet, []);
});
