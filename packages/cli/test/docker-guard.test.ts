// The admission policy of Docker access (ADR-0085): its objects, its rule as TypeScript, and the two
// server-side dry runs that check it, against a recorded API. The @kind tier applies it on a real
// API server, which judges the CEL.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { KIT_VERSION } from "../src/converge/deploy.ts";
import {
  applyDockerGuard,
  askPrivilege,
  checkDockerGuard,
  dockerGuardObjects,
  readDockerGuard,
  removeDockerGuard,
  trialPrivilege,
} from "../src/converge/docker-guard.ts";
import { daemonProbePod } from "../src/converge/daemon-pod.ts";
import { restrictedViolations, RESTRICTED_CEL, type PodLike } from "../src/converge/pod-security.ts";
import { policyCluster } from "./support/policy-cluster.ts";
import { daemonPod, DAEMON_REFUSED, RESTRICTED_CASES } from "./support/restricted-cases.ts";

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
  const variable = (name: string) =>
    policy!.spec.variables.find((v: { name: string }) => v.name === name).expression as string;
  assert.match(variable("daemonPod"), /\[\?'jr2\.dev\/role'\]\.orValue\(''\) == 'sandbox'/);
  assert.match(variable("containers"), /c\.name == 'dockerd'/);
  // One fixed text: no parameter, and no name of a RuntimeClass. The name comes from the pod, and the Proof is the authority.
  assert.equal(policy!.spec.paramKind, undefined);
  assert.doesNotMatch(JSON.stringify(items), /kata|params/);
  assert.match(variable("onProof"), /e\.key == 'kernel\.proof\.[^']*\/' \+ variables\.runtimeClass/);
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
    assert.match(m, /kernel\.proof\.jr2\.dev\.node-restriction\.kubernetes\.io\/<RuntimeClass>.*jr2 cluster prove/);
  }
  assert.deepEqual(binding!.spec, { policyName: "jr2-sandbox-privileged", validationActions: ["Deny"] });
});

test("the rule in TypeScript: only the container dockerd of a Sandbox's pod with a RuntimeClass and the affinity to its Proof is exempt from `restricted`", () => {
  const violations = restrictedViolations;
  assert.deepEqual(violations(daemonPod("kata-jr2")), []);
  assert.deepEqual(violations(daemonPod()), DAEMON_REFUSED);
  // Another container of the same pod that is privileged is refused also on kata-jr2.
  const other = daemonPod("kata-jr2");
  other.spec.containers[0]!.securityContext = { ...other.spec.containers[0]!.securityContext, privileged: true };
  assert.deepEqual(violations(other), ["container sandbox: privileged"]);
  const init = daemonPod("kata-jr2");
  init.spec.initContainers![0]!.name = "dockerd";
  init.spec.initContainers![0]!.securityContext = { privileged: true };
  assert.ok(violations(init).includes("container dockerd: privileged"), "an init container is not exempt");
  // What `restricted` refuses of a pod: a host path, a host namespace, an unsafe sysctl, root.
  const pod = daemonPod("kata-jr2");
  pod.spec.volumes!.push({ name: "node", hostPath: { path: "/" } });
  pod.spec.hostPID = true;
  pod.spec.securityContext = { ...pod.spec.securityContext, runAsUser: 0, sysctls: [{ name: "kernel.msgmax" }] };
  assert.deepEqual(violations(pod), [
    "host namespaces",
    "volume node: its type",
    "sysctl kernel.msgmax",
    "pod securityContext",
  ]);
});

test("the rule in TypeScript, case by case: an ephemeral container is judged, and never as the exempt daemon; what acts on the node is judged for dockerd too", () => {
  for (const { name, pod, violations } of RESTRICTED_CASES) {
    assert.deepEqual(restrictedViolations(pod), violations, name);
  }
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

const CEL_CASES = new URL("../testdata/restricted-cel.cases.json", import.meta.url);

test("the policy's CEL and the cases, each with the validations that the TypeScript refuses, are the golden file packages/cli/testdata/restricted-cel.cases.json", async () => {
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
    "the policy's CEL or the cases differ from packages/cli/testdata/restricted-cel.cases.json; if the change is meant, " +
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

test("the dry runs' pods are a Sandbox's pod with the daemon: the policy exempts the one with the RuntimeClass and the affinity, and denies each other one", () => {
  const violations = (opts: Parameters<typeof daemonProbePod>[1]) =>
    restrictedViolations(daemonProbePod("inst", opts) as PodLike);
  assert.deepEqual(violations({ runtimeClassName: "acme-vm", provenOn: "acme-vm" }), []);
  const others = { runtimeClassName: "acme-vm", provenOn: "other" };
  for (const opts of [{ runtimeClassName: "acme-vm" }, { provenOn: "acme-vm" }, others, {}]) {
    assert.ok(violations(opts).includes("container dockerd: privileged"), JSON.stringify(opts));
  }
});

type Question = "admit" | "no class" | "no affinity";
/** A recorded API for the dry runs: `answer` says the refusal that each question gets, or undefined for an admission. */
function dryRuns(answer: (question: Question, runtimeClass: string, n: number) => string | undefined) {
  const seen: Array<{ question: Question; runtimeClass: string; pod: Record<string, any> }> = [];
  return {
    seen,
    kube: {
      async dryRunCreate(opts: { manifest: string }) {
        const pod = JSON.parse(opts.manifest) as Record<string, any>;
        const { runtimeClassName, affinity } = pod.spec;
        const question = affinity === undefined ? "no affinity" : runtimeClassName === undefined ? "no class" : "admit";
        const key =
          affinity?.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions[0]
            .key;
        const runtimeClass = (runtimeClassName ?? key.split("/")[1]) as string;
        seen.push({ question, runtimeClass, pod });
        const refused = answer(question, runtimeClass, seen.length);
        if (refused !== undefined) throw new Error(refused);
        return pod;
      },
    },
  };
}

const DENIED =
  "Error from server (Forbidden): ValidatingAdmissionPolicy 'jr2-sandbox-privileged' with binding " +
  "'jr2-sandbox-privileged' denied request: the pod ...";
/** What a cluster answers where the policy is in force. */
const right = (question: Question) => (question === "admit" ? undefined : DENIED);
let clock = 0;
const SOON = { settleMs: 5, pollMs: 0, now: () => clock++ };

test("the check asks three questions for each named RuntimeClass, and passes only on the three right answers", async () => {
  const { kube, seen } = dryRuns(right);
  const got = await checkDockerGuard(kube, { namespace: "inst", runtimeClasses: ["kata-jr2", "acme-vm"] });
  assert.deepEqual(got, ["kata-jr2", "acme-vm"]);
  assert.deepEqual(
    seen.map((s) => [s.runtimeClass, s.question]),
    ["kata-jr2", "acme-vm"].flatMap((c) => [
      [c, "no class"],
      [c, "no affinity"],
      [c, "admit"],
    ]),
  );
  for (const { pod } of seen) {
    assert.equal(pod.metadata.namespace, "inst");
    assert.deepEqual(pod.metadata.labels, { "jr2.dev/role": "sandbox" });
    assert.equal(pod.spec.containers[0].securityContext.privileged, true);
  }
  // The pod that must be admitted asks for the Proof of its own RuntimeClass, and the policy exempts it.
  for (const { runtimeClass, pod } of seen.filter((s) => s.question === "admit")) {
    const [term, ...more] =
      pod.spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms;
    assert.deepEqual(
      [term.matchExpressions, more],
      [
        [
          {
            key: `kernel.proof.jr2.dev.node-restriction.kubernetes.io/${runtimeClass}`,
            operator: "In",
            values: ["own"],
          },
        ],
        [],
      ],
    );
    assert.equal(pod.spec.runtimeClassName, runtimeClass);
    assert.deepEqual(restrictedViolations(pod as PodLike), []);
  }
});

test("each wrong answer, and a denial by another cause, is a failure of that RuntimeClass alone", async () => {
  const OTHER = "admission webhook said no";
  const cases: Array<[what: string, question: Question, refusal: string | undefined, cause: string, why: RegExp]> = [
    [
      "not admitted",
      "admit",
      OTHER,
      "broken",
      /refuses a privileged container on the RuntimeClass bad: admission webh/,
    ],
    [
      "denied by jr2's own policy",
      "admit",
      DENIED,
      "broken",
      /refuses a privileged container on the RuntimeClass bad: .*jr2-sandbox-privileged/,
    ],
    ["no class admitted", "no class", undefined, "broken", /admits .* with no RuntimeClass, so .* is not in force/],
    ["no affinity admitted", "no affinity", undefined, "broken", /admits .* with no node affinity .* is not in force/],
    [
      "no class, another cause",
      "no class",
      OTHER,
      "unread",
      /with no RuntimeClass, and not by jr2's .*webhook said no/,
    ],
    ["no affinity, another cause", "no affinity", OTHER, "unread", /no node affinity .*, and not by jr2's .*webhook/],
  ];
  for (const [what, question, refusal, cause, why] of cases) {
    const { kube } = dryRuns((q, c) => (c === "bad" && q === question ? refusal : right(q)));
    const got = await trialPrivilege(kube, { namespace: "t", runtimeClasses: ["good", "bad"], ...SOON });
    assert.equal(got.get("good"), undefined, what);
    assert.equal(got.get("bad")?.cause, cause, what);
    assert.match(got.get("bad")?.why ?? "", why, what);
  }
});

test("a policy that the API server reads late is asked again, and an answer that stays wrong is a failure", async () => {
  // The policy comes in force after the third request, and it takes the place of an older Kit's after the eighth.
  const late = dryRuns((q, _, n) => (n <= 3 ? undefined : q === "admit" ? (n <= 8 ? DENIED : undefined) : DENIED));
  const got = await askPrivilege(late.kube, { namespace: "t", runtimeClasses: ["acme-vm"], ...SOON, settleMs: 100 });
  assert.equal(got.get("acme-vm"), undefined);
  assert.ok(late.seen.length > 8);
  // An admission from before the policy was in force is no pass: the other cause shows only in the round that counts.
  const masked = dryRuns((q, _, n) => (n <= 3 ? undefined : q === "admit" ? "webhook: no privilege" : DENIED));
  const fault = (await askPrivilege(masked.kube, { namespace: "t", runtimeClasses: ["acme-vm"], ...SOON })).get(
    "acme-vm",
  );
  assert.equal(fault?.kind, "refused");
  assert.match(fault?.why ?? "", /webhook: no privilege/);
  // The answer of another cause does not change with time: it is asked one time.
  const foreign = dryRuns((q) => (q === "admit" ? "webhook: no" : DENIED));
  await askPrivilege(foreign.kube, { namespace: "t", runtimeClasses: ["acme-vm"], ...SOON });
  assert.equal(foreign.seen.length, 3);
});

test("in the Instance's namespace, one admitted RuntimeClass is enough, and a policy that is not in force stops the converge", async () => {
  const on = { namespace: "inst", runtimeClasses: ["kata-jr2", "other"], ...SOON };
  const one = dryRuns((q, c) => (q === "admit" && c === "other" ? "webhook: no privilege on other" : right(q)));
  assert.deepEqual(await checkDockerGuard(one.kube, on), ["kata-jr2"]);
  const none = dryRuns(() => 'pods "jr2-docker-check" is forbidden: violates PodSecurity "baseline:latest"');
  await assert.rejects(
    checkDockerGuard(none.kube, on),
    /the namespace inst refuses the pod of a Sandbox with Docker access, whose daemon's container is privileged .*the RuntimeClass kata-jr2: .*jr2 up set the Pod Security level `privileged`/,
  );
  const unnamed = dryRuns(() => DENIED);
  await assert.rejects(
    checkDockerGuard(unnamed.kube, on),
    /the namespace inst refuses the pod .*on the RuntimeClass kata-jr2: .*jr2-sandbox-privileged/,
  );
  // One RuntimeClass shows the policy out of force: the other one's right answers do not count.
  for (const question of ["no class", "no affinity"] as const) {
    const open = dryRuns((q, c) => (q === question && c === "other" ? undefined : right(q)));
    await assert.rejects(
      checkDockerGuard(open.kube, on),
      /cannot see its admission policy .* in force.*the cluster admits/,
    );
    const foreign = dryRuns((q, c) => (q === question && c === "other" ? "webhook said no" : right(q)));
    await assert.rejects(checkDockerGuard(foreign.kube, on), /not by jr2's admission policy .*webhook said no/);
  }
});

test("with operator.manage: false, the stored form of the policy and its binding passes, and each change of one is refused", async () => {
  type Stored = { metadata: { name: string; labels: Record<string, string> }; spec: Record<string, any> };
  /** As the API server stores the two: with its defaults, and its own order of the keys. */
  const stored = (): [Stored, Stored] => {
    const [policy, binding] = structuredClone(dockerGuardObjects().items) as unknown as [Stored, Stored];
    policy.spec.matchConstraints.matchPolicy = "Equivalent";
    policy.spec.matchConstraints.objectSelector = {};
    for (const r of policy.spec.matchConstraints.resourceRules) r.scope = "*";
    return [policy, binding];
  };
  const read = async (policy?: Stored, binding?: Stored) =>
    await readDockerGuard(
      {
        listJson: async <T>({ kind }: { kind: string }) =>
          [kind === "validatingadmissionpolicy" ? policy : binding].filter((o) => o !== undefined) as T[],
      },
      {},
    );
  assert.equal(await read(...stored()), undefined);
  assert.match((await read()) ?? "", /ValidatingAdmissionPolicy jr2-sandbox-privileged is absent.*jr2 cluster init/);
  assert.match((await read(stored()[0])) ?? "", /Binding jr2-sandbox-privileged is absent/);
  const changes: Array<[path: string, change: (policy: Stored["spec"], binding: Stored["spec"]) => void]> = [
    ["spec.failurePolicy", (p) => (p.failurePolicy = "Ignore")],
    ["spec.paramKind", (p) => (p.paramKind = { apiVersion: "v1", kind: "ConfigMap" })],
    ["spec.variables", (p) => (p.variables[0].expression = "'kata-jr2'")],
    ["spec.validations", (p) => p.validations.pop()],
    ["spec.matchConstraints", (p) => (p.matchConstraints.namespaceSelector = { matchLabels: { a: "b" } })],
    ["spec.paramRef", (_, b) => (b.paramRef = { name: "a", parameterNotFoundAction: "Allow" })],
    ["spec.matchResources", (_, b) => (b.matchResources = { namespaceSelector: { matchLabels: { a: "b" } } })],
    ["spec.validationActions", (_, b) => (b.validationActions = ["Audit"])],
  ];
  for (const [path, change] of changes) {
    const [policy, binding] = stored();
    change(policy.spec, binding.spec);
    assert.match((await read(policy, binding)) ?? "", new RegExp(`its ${path.replace(".", "\\.")} is different`), path);
  }
  // A newer Kit's binding that does not deny holds nothing, and the fix names that Kit.
  const [policy, binding] = stored();
  binding.metadata.labels["jr2.dev/version"] = "999.0.0";
  assert.equal(await read(policy, binding), undefined);
  binding.spec.validationActions = ["Warn"];
  assert.match((await read(policy, binding)) ?? "", /jr2 cluster init` of jr2 v999\.0\.0/);
});

test("jr2 cluster remove deletes the binding, then the policy, and a failed delete warns", async () => {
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
