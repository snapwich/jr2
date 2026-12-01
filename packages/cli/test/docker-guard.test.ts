// The admission policy of Docker access (ADR-0085): its objects, its rule as TypeScript, and the two
// server-side dry runs that check it, against a recorded API. The @kind tier applies it on a real
// API server, which judges the CEL.

import { test } from "node:test";
import assert from "node:assert/strict";
import { KIT_VERSION } from "../src/deploy.ts";
import {
  applyDockerGuard,
  checkDockerGuard,
  dockerGuardObjects,
  dockerGuardRefusal,
  PRIVILEGED_GUARD,
  removeDockerGuard,
  SANDBOX_POD_LABEL,
} from "../src/docker-guard.ts";
import { policyCluster } from "./support/policy-cluster.ts";

test("the policy judges only a Sandbox's pod in an Instance's namespace, and denies a privileged one off kata-jr2", () => {
  const { items } = dockerGuardObjects() as { items: Array<Record<string, any>> };
  const [policy, binding] = items;
  assert.equal(policy!.kind, "ValidatingAdmissionPolicy");
  assert.equal(policy!.metadata.name, "jr2-sandbox-privileged");
  assert.equal(policy!.spec.failurePolicy, "Fail");
  assert.deepEqual(policy!.spec.matchConstraints.namespaceSelector, {
    matchExpressions: [{ key: "jr2.dev/instance", operator: "Exists" }],
  });
  assert.deepEqual(policy!.spec.matchConstraints.resourceRules[0].operations, ["CREATE"]);
  assert.match(policy!.spec.matchConditions[0].expression, new RegExp(`'${SANDBOX_POD_LABEL}' in object`));
  assert.equal(policy!.spec.validations[0].expression, "!variables.privileged || variables.kata");
  // The message is one CEL string literal: a quote inside it ends the literal, and the API server refuses the policy.
  const message = policy!.spec.validations[0].messageExpression as string;
  assert.doesNotMatch(message.slice(1, message.indexOf("' + object")), /'/);
  assert.doesNotMatch(message.slice(message.indexOf("object.metadata.name + '") + 25, -1), /'/);
  assert.match(PRIVILEGED_GUARD.kata, /'kata-jr2'/);
  assert.match(PRIVILEGED_GUARD.privileged, /initContainers/);
  assert.deepEqual(binding!.spec, { policyName: "jr2-sandbox-privileged", validationActions: ["Deny"] });
});

test("the rule in TypeScript: privileged off kata-jr2 is refused; on it, or unprivileged, is admitted", () => {
  const privileged = { securityContext: { privileged: true } };
  const plain = { securityContext: { privileged: false } };
  assert.match(dockerGuardRefusal({ containers: [plain, privileged] })!, /must name the RuntimeClass kata-jr2/);
  assert.match(dockerGuardRefusal({ containers: [plain], initContainers: [privileged] })!, /kata-jr2/);
  assert.match(dockerGuardRefusal({ runtimeClassName: "kata", containers: [privileged] })!, /kata-jr2/);
  assert.equal(dockerGuardRefusal({ runtimeClassName: "kata-jr2", containers: [privileged] }), undefined);
  assert.equal(dockerGuardRefusal({ containers: [plain, {}] }), undefined);
});

/** A recorded API for the dry runs: `answer` says what each one gets. */
function dryRuns(answer: (pod: Record<string, any>, n: number) => string | undefined) {
  const seen: Array<Record<string, any>> = [];
  return {
    seen,
    kube: {
      async dryRunCreate(opts: { manifest: string }) {
        const pod = JSON.parse(opts.manifest) as Record<string, any>;
        seen.push(pod);
        const refused = answer(pod, seen.length);
        if (refused !== undefined) throw new Error(refused);
        return pod;
      },
    },
  };
}

const DENIED =
  "Error from server (Forbidden): ValidatingAdmissionPolicy 'jr2-sandbox-privileged' with binding " +
  "'jr2-sandbox-privileged' denied request: the pod ...";

test("the check passes when kata-jr2 admits privilege and the policy denies a Sandbox pod with none", async () => {
  const { kube, seen } = dryRuns((pod) => (pod.spec.runtimeClassName ? undefined : DENIED));
  await checkDockerGuard(kube, { namespace: "inst" });
  assert.deepEqual(
    seen.map((p) => [p.metadata.namespace, p.spec.runtimeClassName ?? null, p.metadata.labels ?? null]),
    [
      ["inst", "kata-jr2", null],
      ["inst", null, { [SANDBOX_POD_LABEL]: "jr2-docker-check" }],
    ],
  );
  assert.ok(seen.every((p) => p.spec.containers[0].securityContext.privileged === true));
});

test("a namespace that refuses privilege, a policy not in force and a foreign refusal each stop the converge", async () => {
  const pss = dryRuns(() => 'pods "jr2-docker-check" is forbidden: violates PodSecurity "baseline:latest"');
  await assert.rejects(
    checkDockerGuard(pss.kube, { namespace: "inst" }),
    /the namespace inst refuses a pod with a privileged container on the RuntimeClass kata-jr2 .*enforce=privileged/,
  );
  // Admitted past the settle time: the policy is not in force. Tried again until then.
  let clock = 0;
  const admitted = dryRuns(() => undefined);
  await assert.rejects(
    checkDockerGuard(admitted.kube, { namespace: "inst", settleMs: 3, pollMs: 0, now: () => clock++ }),
    /the cluster admits a Sandbox pod with a privileged container and no RuntimeClass .*is not in force/,
  );
  assert.ok(admitted.seen.length > 2, "an admitted dry run is tried again while the policy may settle");
  const foreign = dryRuns((pod) => (pod.spec.runtimeClassName ? undefined : "admission webhook said no"));
  await assert.rejects(
    checkDockerGuard(foreign.kube, { namespace: "inst" }),
    /refused, but not by that policy \(admission webhook said no\)/,
  );
});

test("jr2 down --all deletes the binding, then the policy, and a failed delete warns", async () => {
  const deleted: string[] = [];
  const lines: string[] = [];
  await removeDockerGuard(
    {
      async deleteObject(opts: { kind: string; name: string }) {
        deleted.push(`${opts.kind}/${opts.name}`);
        if (opts.kind === "validatingadmissionpolicy") throw new Error("forbidden");
      },
    },
    { log: (l) => lines.push(l) },
  );
  assert.deepEqual(deleted, [
    "validatingadmissionpolicybinding/jr2-sandbox-privileged",
    "validatingadmissionpolicy/jr2-sandbox-privileged",
  ]);
  assert.equal(lines[0], "uninstalling the admission policy of Docker access jr2-sandbox-privileged and its binding");
  assert.match(lines.join("\n"), /warning: jr2 could not delete the validatingadmissionpolicy jr2-sandbox-privileged/);
});

test("the apply: an absent object is applied when the other is a newer Kit's, and the newer one stays", async () => {
  const name = "jr2-sandbox-privileged";
  const absentBinding = policyCluster({ [`validatingadmissionpolicy/${name}`]: "999.0.0" });
  const lines: string[] = [];
  await applyDockerGuard(absentBinding, { log: (l) => lines.push(l) });
  assert.deepEqual(absentBinding.applied, [[`validatingadmissionpolicybinding/${name}`]]);
  assert.deepEqual(lines, [`docker: applying the admission policy ${name} with its binding`]);
  const absentPolicy = policyCluster({ [`validatingadmissionpolicybinding/${name}`]: "999.0.0" });
  await applyDockerGuard(absentPolicy, { log: () => {} });
  assert.deepEqual(absentPolicy.applied, [[`validatingadmissionpolicy/${name}`]]);
  // Both newer: nothing; both of this Kit: both again (an apply that changes nothing changes nothing).
  const newer = policyCluster({
    [`validatingadmissionpolicy/${name}`]: "999.0.0",
    [`validatingadmissionpolicybinding/${name}`]: "999.0.0",
  });
  await applyDockerGuard(newer, { log: () => {} });
  assert.deepEqual(newer.applied, []);
  const same = policyCluster({
    [`validatingadmissionpolicy/${name}`]: KIT_VERSION,
    [`validatingadmissionpolicybinding/${name}`]: KIT_VERSION,
  });
  const quiet: string[] = [];
  await applyDockerGuard(same, { log: (l) => quiet.push(l) });
  assert.equal(same.applied.length, 1);
  assert.deepEqual(quiet, []);
});
