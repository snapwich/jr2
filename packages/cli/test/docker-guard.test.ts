// The admission policy of Docker access (ADR-0085): its objects, its rule as TypeScript, and the two
// server-side dry runs that check it, against a recorded API. The @kind tier applies it on a real
// API server, which judges the CEL.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { KIT_VERSION } from "../src/deploy.ts";
import {
  applyDockerGuard,
  checkDockerGuard,
  dockerGuardObjects,
  dockerProbePod,
  removeDockerGuard,
} from "../src/docker-guard.ts";
import { restrictedViolations, RESTRICTED_CEL, type PodLike } from "../src/pod-security.ts";
import { policyCluster } from "./support/policy-cluster.ts";
import { daemonPod, RESTRICTED_CASES } from "./support/restricted-cases.ts";

test("the policy judges each pod in an Instance's namespace by the checks of `restricted`, each with its message", () => {
  const { items } = dockerGuardObjects() as { items: Array<Record<string, any>> };
  const [policy, binding] = items;
  assert.equal(policy!.kind, "ValidatingAdmissionPolicy");
  assert.equal(policy!.metadata.name, "jr2-sandbox-privileged");
  assert.equal(policy!.spec.failurePolicy, "Fail");
  assert.deepEqual(policy!.spec.matchConstraints.namespaceSelector, {
    matchExpressions: [{ key: "jr2.dev/instance", operator: "Exists" }],
  });
  // A pod at its create and at each UPDATE, and an ephemeral container that an UPDATE of pods/ephemeralcontainers
  // adds. Today an UPDATE of a pod changes no field that the checks read; the rule holds if a later Kubernetes makes
  // one mutable.
  assert.deepEqual(policy!.spec.matchConstraints.resourceRules, [
    { apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE", "UPDATE"], resources: ["pods"] },
    { apiGroups: [""], apiVersions: ["v1"], operations: ["UPDATE"], resources: ["pods/ephemeralcontainers"] },
  ]);
  // Each pod of the namespace, not a Sandbox's pod alone.
  assert.equal(policy!.spec.matchConditions, undefined);
  assert.deepEqual(policy!.spec.variables, RESTRICTED_CEL.variables);
  assert.match(policy!.spec.variables[0].expression, /\[\?'jr2\.dev\/role'\]\.orValue\(''\) == 'sandbox'/);
  assert.match(policy!.spec.variables[0].expression, /'kata-jr2'/);
  assert.match(policy!.spec.variables[1].expression, /c\.name == 'dockerd'/);
  assert.deepEqual(
    policy!.spec.validations.map((v: { expression: string }) => v.expression),
    RESTRICTED_CEL.validations.map((v) => v.expression),
  );
  for (const v of policy!.spec.validations as Array<{ messageExpression: string }>) {
    // The message is one CEL string literal around the pod's name: a quote inside it ends the literal, and the API
    // server refuses the policy.
    const m = v.messageExpression;
    assert.doesNotMatch(m.slice(1, m.indexOf("' + object")), /'/);
    assert.doesNotMatch(m.slice(m.indexOf("object.metadata.name + '") + 25, -1), /'/);
  }
  assert.deepEqual(binding!.spec, { policyName: "jr2-sandbox-privileged", validationActions: ["Deny"] });
});

test("the rule in TypeScript: only the container dockerd of a Sandbox's pod on kata-jr2 is exempt from `restricted`", () => {
  assert.deepEqual(restrictedViolations(daemonPod("kata-jr2")), []);
  const daemon = [
    "container dockerd: privileged",
    "container dockerd: allowPrivilegeEscalation",
    "container dockerd: capabilities",
    "container dockerd: runAsNonRoot",
    "container dockerd: runAsUser",
    "container dockerd: seccompProfile",
  ];
  assert.deepEqual(restrictedViolations(daemonPod()), daemon, "no RuntimeClass");
  assert.deepEqual(restrictedViolations(daemonPod("kata")), daemon, "another RuntimeClass");
  assert.deepEqual(restrictedViolations(daemonPod("kata-jr2", "custodian")), daemon, "not a Sandbox's pod");
  // Another container of the same pod that is privileged is refused also on kata-jr2.
  const other = daemonPod("kata-jr2");
  other.spec.containers[0]!.securityContext = { ...other.spec.containers[0]!.securityContext, privileged: true };
  assert.deepEqual(restrictedViolations(other), ["container sandbox: privileged"]);
  const init = daemonPod("kata-jr2");
  init.spec.initContainers![0]!.name = "dockerd";
  init.spec.initContainers![0]!.securityContext = { privileged: true };
  assert.ok(restrictedViolations(init).includes("container dockerd: privileged"), "an init container is not exempt");
  // What `restricted` refuses of a pod: a host path, a host namespace, an unsafe sysctl, root.
  const pod = daemonPod("kata-jr2");
  pod.spec.volumes!.push({ name: "node", hostPath: { path: "/" } });
  pod.spec.hostPID = true;
  pod.spec.securityContext = { ...pod.spec.securityContext, runAsUser: 0, sysctls: [{ name: "kernel.msgmax" }] };
  assert.deepEqual(restrictedViolations(pod), [
    "host namespaces",
    "volume node: its type",
    "sysctl kernel.msgmax",
    "pod securityContext",
  ]);
});

test("the rule in TypeScript, case by case: an ephemeral container is judged, and never as the exempt daemon; what acts on the node is judged for dockerd too", () => {
  for (const { name, pod, violations } of RESTRICTED_CASES)
    assert.deepEqual(restrictedViolations(pod), violations, name);
});

/** The name of the CEL validation that holds the check of one line of `restrictedViolations`. */
function validationOf(line: string): string {
  if (line.startsWith("volume ")) return "volume types";
  if (line.startsWith("sysctl ")) return "sysctls";
  if (line.startsWith("annotation ")) return "AppArmor annotations";
  const container = /^container [^:]+: (.+)$/.exec(line);
  if (container) return container[1] === "securityContext" ? "container securityContext" : container[1]!;
  return line;
}

const CEL_CASES = new URL("../../../packages/operator/testdata/restricted-cel.cases.json", import.meta.url);

test("the policy's CEL and the cases, each with the validations that the TypeScript refuses, are the golden file packages/operator/testdata/restricted-cel.cases.json", async () => {
  const { items } = dockerGuardObjects() as { items: Array<Record<string, any>> };
  const names = new Set(RESTRICTED_CEL.validations.map((v) => v.name));
  const cases = RESTRICTED_CASES.map(({ name, pod, violations }) => {
    const refused = [...new Set(violations.map(validationOf))].sort();
    for (const r of refused) assert.ok(names.has(r), `${name}: no validation ${r}`);
    return { name, pod, refused };
  });
  const text = `${JSON.stringify(
    {
      variables: items[0]!.spec.variables,
      validations: items[0]!.spec.validations.map((v: { expression: string }, i: number) => ({
        name: RESTRICTED_CEL.validations[i]!.name,
        expression: v.expression,
      })),
      cases,
    },
    null,
    2,
  )}\n`;
  if (process.env.JR2_UPDATE_GOLDEN === "1") await writeFile(CEL_CASES, text);
  let want: unknown;
  try {
    want = JSON.parse(await readFile(CEL_CASES, "utf8"));
  } catch (err) {
    assert.fail(`${(err as Error).message} — write it with JR2_UPDATE_GOLDEN=1`);
  }
  assert.deepEqual(
    JSON.parse(text),
    want,
    "the policy's CEL or the cases differ from packages/operator/testdata/restricted-cel.cases.json; if the change is meant, " +
      "write it with JR2_UPDATE_GOLDEN=1, and run `go test ./internal/workspace -run TestTheRestrictedCEL` in packages/operator/",
  );
});

test("the CEL judges the ephemeral containers with the other containers, and never exempts one", () => {
  const vars = Object.fromEntries(RESTRICTED_CEL.variables.map((v) => [v.name, v.expression]));
  assert.equal(vars.ephemeralContainers, "object.spec.?ephemeralContainers.orValue([])");
  assert.doesNotMatch(vars.ephemeralContainers!, /dockerd|daemonPod/);
  // Each check of a container reads both lists: a list of Container and one of EphemeralContainer are two types, so
  // they are not joined into one list.
  for (const v of RESTRICTED_CEL.validations.filter((v) => v.expression.includes("variables.containers"))) {
    assert.match(v.expression, /variables\.ephemeralContainers\.all\(c, /, v.name);
  }
});

test("the CEL judges a hostPort, the host of a probe or a hook, seLinuxOptions and hostProcess for every container, dockerd too", () => {
  const byName = Object.fromEntries(RESTRICTED_CEL.validations.map((v) => [v.name, v.expression]));
  for (const name of ["hostPorts and hosts of probes", "seLinuxOptions and hostProcess"]) {
    const e = byName[name];
    assert.ok(e !== undefined, name);
    assert.doesNotMatch(e, /variables\.containers/, name);
    for (const list of [
      "object.spec.containers",
      "object.spec.?initContainers.orValue([])",
      "variables.ephemeralContainers",
    ]) {
      assert.ok(e.includes(`${list}.all(c, `), `${name}: ${list}`);
    }
  }
  // The exempt daemon is exempt only from what its VM holds: the other checks of a container.
  assert.doesNotMatch(byName["container securityContext"]!, /seLinuxOptions|hostProcess/);
});

test("the dry runs' pods are a Sandbox's pod with the daemon, on kata-jr2 and on no RuntimeClass", () => {
  assert.deepEqual(restrictedViolations(dockerProbePod("inst", { runtimeClassName: "kata-jr2" }) as PodLike), []);
  assert.ok(restrictedViolations(dockerProbePod("inst", {}) as PodLike).includes("container dockerd: privileged"));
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
    seen.map((p) => [p.metadata.namespace, p.spec.runtimeClassName ?? null, p.metadata.labels]),
    [
      ["inst", "kata-jr2", { "jr2.dev/role": "sandbox" }],
      ["inst", null, { "jr2.dev/role": "sandbox" }],
    ],
  );
  assert.ok(seen.every((p) => p.spec.containers[0].securityContext.privileged === true));
});

test("a namespace that refuses privilege, a policy not in force and a foreign refusal each stop the converge", async () => {
  const pss = dryRuns(() => 'pods "jr2-docker-check" is forbidden: violates PodSecurity "baseline:latest"');
  await assert.rejects(
    checkDockerGuard(pss.kube, { namespace: "inst" }),
    /the namespace inst refuses the pod of a Sandbox with Docker access, whose daemon's container is privileged, on the RuntimeClass kata-jr2 .*jr2 up set the Pod Security level `privileged`/,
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
