// The lifecycle controller and jr2's policies of it against a real API server (ADR-0001, ADR-0019, ADR-0021,
// ADR-0051). `jr2 up` installs agent-sandbox beside jr2's own Sandbox kind, so each call here names the full kind.
//
// The created-once check uses a stand-in Sandbox of agent-sandbox, whose pod runs `pause` on the cluster's network with
// the restricted posture: jr2's policy judges a pod by its owner and its label, not by what it runs. The status checks
// are server-side dry runs, which make nothing, made as the ServiceAccount that `jr2 up` makes for its proof (the same
// right on pods/status, no token, no pod), which the step makes again and removes.

import { Then, When, type DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { kubectl, waitForReadySandbox } from "./kind.steps.ts";
import type { E2EWorld } from "./world.ts";

const AGENT_SANDBOX = "sandboxes.agents.x-k8s.io";
const STAND_IN = "jr2-e2e-once";
const CHECK = "jr2-repo-gate-check";

function run(args: string[], input?: string): Promise<{ ok: boolean; said: string }> {
  return new Promise((resolve) => {
    const child = execFile("kubectl", args, { maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ ok: err === null, said: `${stdout}${stderr}`.trim() }),
    );
    if (input !== undefined) child.stdin?.end(input);
  });
}

type Condition = { type: string; status: string; reason?: string; message?: string };

Then("jr2 up installed agent-sandbox and jr2's two policies of it", async function (this: E2EWorld): Promise<void> {
  const crd = await run(["get", "crd", AGENT_SANDBOX, "-o", "json"]);
  assert.ok(crd.ok, crd.said);
  const c = JSON.parse(crd.said) as {
    metadata: { annotations?: Record<string, string> };
    spec: { versions: Array<{ name: string; served: boolean }> };
  };
  assert.match(c.metadata.annotations?.["jr2.dev/agent-sandbox"] ?? "", /^v\d+\.\d+\.\d+$/, "jr2's install");
  assert.ok(c.spec.versions.some((v) => v.name === "v1beta1" && v.served));
  const ready = await run([
    "-n",
    "agent-sandbox-system",
    "get",
    "deployment",
    "agent-sandbox-controller",
    "-o",
    "jsonpath={.status.availableReplicas} {.spec.template.spec.containers[0].args}",
  ]);
  assert.ok(ready.ok, ready.said);
  assert.match(ready.said, /^1 .*--cache-label-selectors=true/);
  for (const name of ["jr2-sandbox-created-once", "jr2-repo-gate"]) {
    const b = await run(["get", "validatingadmissionpolicybinding", name, "-o", "json"]);
    assert.ok(b.ok, b.said);
    const spec = (JSON.parse(b.said) as { spec: Record<string, any> }).spec;
    assert.equal(spec.policyName, name);
    assert.deepEqual(spec.matchResources.namespaceSelector, {
      matchExpressions: [{ key: "jr2.dev/instance", operator: "Exists" }],
    });
  }
});

/** The stand-in Sandbox's pod, or undefined while it has none. */
async function standInPod(world: E2EWorld): Promise<{ uid: string; labels: Record<string, string> } | undefined> {
  const r = await run(["-n", world.namespace!, "get", "pod", STAND_IN, "-o", "json"]);
  if (!r.ok) return undefined;
  const pod = JSON.parse(r.said) as { metadata: { uid: string; labels?: Record<string, string> } };
  return { uid: pod.metadata.uid, labels: pod.metadata.labels ?? {} };
}

const standInUid = new WeakMap<E2EWorld, string>();

When("an agent-sandbox Sandbox of the namespace has its pod", { timeout: 180_000 }, async function (this: E2EWorld) {
  const ns = this.namespace!;
  const sandbox = {
    apiVersion: "agents.x-k8s.io/v1beta1",
    kind: "Sandbox",
    metadata: { name: STAND_IN, namespace: ns },
    spec: {
      service: false,
      shutdownPolicy: "Delete",
      shutdownTime: new Date(Date.now() + 15 * 60_000).toISOString().replace(/\.\d+Z$/, "Z"),
      podTemplate: {
        metadata: { labels: { app: STAND_IN } },
        spec: {
          automountServiceAccountToken: false,
          securityContext: { runAsNonRoot: true, runAsUser: 65532, seccompProfile: { type: "RuntimeDefault" } },
          containers: [
            {
              name: "c",
              image: "registry.k8s.io/pause:3.10",
              resources: { requests: { cpu: "1m", memory: "4Mi" }, limits: { cpu: "10m", memory: "16Mi" } },
              securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
            },
          ],
        },
      },
    },
  };
  const made = await run(["create", "-f", "-"], JSON.stringify(sandbox));
  assert.ok(made.ok, made.said);
  this.closers.push(async () => {
    await run(["-n", ns, "delete", AGENT_SANDBOX, STAND_IN, "--ignore-not-found", "--wait=false"]);
  });
  for (let i = 0; i < 120; i++) {
    const pod = await standInPod(this);
    if (pod !== undefined) {
      standInUid.set(this, pod.uid);
      return;
    }
    await sleep(1000);
  }
  assert.fail(`agent-sandbox made no pod for the Sandbox ${ns}/${STAND_IN} in 120 s`);
});

Then("agent-sandbox made no Service for the Sandbox", async function (this: E2EWorld): Promise<void> {
  const r = await run(["-n", this.namespace!, "get", "service", STAND_IN, "--ignore-not-found", "-o", "name"]);
  assert.ok(r.ok, r.said);
  assert.equal(r.said, "", "service: false makes no Service");
});

When(
  "the Sandbox's pod template carries the label jr2.dev\\/pod-created and its pod is deleted",
  { timeout: 120_000 },
  async function (this: E2EWorld): Promise<void> {
    const ns = this.namespace!;
    const patch = { spec: { podTemplate: { metadata: { labels: { "jr2.dev/pod-created": "true" } } } } };
    const r = await run(["-n", ns, "patch", AGENT_SANDBOX, STAND_IN, "--type=merge", "-p", JSON.stringify(patch)]);
    assert.ok(r.ok, r.said);
    // agent-sandbox copies a template's labels onto the live pod, with no restart.
    for (let i = 0; ; i++) {
      const pod = await standInPod(this);
      assert.equal(pod?.uid, standInUid.get(this), "the label made no new pod");
      if (pod!.labels["jr2.dev/pod-created"] === "true") break;
      assert.ok(i < 60, "agent-sandbox did not copy the template's label onto the live pod in 60 s");
      await sleep(1000);
    }
    const d = await run(["-n", ns, "delete", "pod", STAND_IN, "--grace-period=1", "--wait=true"]);
    assert.ok(d.ok, d.said);
  },
);

Then(
  "agent-sandbox makes no second pod for the Sandbox, and its Ready names jr2's refusal",
  { timeout: 120_000 },
  async function (this: E2EWorld): Promise<void> {
    const ns = this.namespace!;
    let ready: Condition | undefined;
    for (let i = 0; i < 60; i++) {
      const pod = await standInPod(this);
      assert.equal(pod, undefined, `a second pod ${pod?.uid} was made`);
      const r = await run(["-n", ns, "get", AGENT_SANDBOX, STAND_IN, "-o", "json"]);
      assert.ok(r.ok, r.said);
      const conds = (JSON.parse(r.said) as { status?: { conditions?: Condition[] } }).status?.conditions ?? [];
      ready = conds.find((c) => c.type === "Ready");
      if (ready?.message?.includes("jr2-sandbox-created-once") === true && i >= 10) break;
      await sleep(1000);
    }
    assert.equal(ready?.status, "False");
    assert.equal(ready?.reason, "ReconcilerError");
    assert.match(ready?.message ?? "", /jr2-sandbox-created-once/);
    assert.match(ready?.message ?? "", new RegExp(`Sandbox ${STAND_IN} already had its one pod`));
  },
);

/** The run's Sandbox pod: the pod that agent-sandbox made for the run's Sandbox, by the Sandbox's name. */
async function runPod(world: E2EWorld): Promise<Record<string, any>> {
  const name = (await waitForReadySandbox(world)).metadata.name;
  return JSON.parse(await kubectl(world, ["get", "pod", name, "-o", "json"])) as Record<string, any>;
}

Then(
  "the run's Sandbox pod declares the Repo readiness gate, which the cache agent set True with the reason {string}",
  async function (this: E2EWorld, reason: string): Promise<void> {
    const pod = await runPod(this);
    assert.deepEqual(pod.spec.readinessGates, [{ conditionType: "jr2.dev/repos" }]);
    const gate = (pod.status.conditions as Condition[]).find((c) => c.type === "jr2.dev/repos");
    assert.equal(gate?.status, "True", JSON.stringify(gate));
    assert.equal(gate?.reason, reason, JSON.stringify(gate));
  },
);

Then("the run's Sandbox pod declares no readiness gate", async function (this: E2EWorld): Promise<void> {
  const pod = await runPod(this);
  assert.equal(pod.spec.readinessGates, undefined, "a pod that mounts no Repo declares no gate");
});

/** Each write of the status table, as a strategic merge patch through pods/status: a condition is merged by its
 * type, as the cache agent writes it, so each other condition stays. */
const WRITES: Record<string, Record<string, unknown>> = {
  "the gate's condition": {
    status: { conditions: [{ type: "jr2.dev/repos", status: "True", reason: "Fetched", message: "a dry run" }] },
  },
  "a label": { metadata: { labels: { "jr2.dev/check": "x" } } },
  "an annotation": { metadata: { annotations: { "k8s.v1.cni.cncf.io/network-status": "[]" } } },
  "a finalizer": { metadata: { finalizers: ["jr2.dev/check"] } },
  "another condition": { status: { conditions: [{ type: "jr2.dev/other", status: "True" }] } },
  "the status message": { status: { message: "a dry run" } },
};

Then(
  "the API server answers each server-side dry run of a write through pods\\/status as the table says",
  { timeout: 180_000 },
  async function (this: E2EWorld, table: DataTable): Promise<void> {
    const ns = this.namespace!;
    const sandbox = (await waitForReadySandbox(this)).metadata.name;
    const custodian = (
      await kubectl(this, ["get", "pod", "-l", "app=jr2-custodian", "-o", "jsonpath={.items[0].metadata.name}"])
    ).trim();
    assert.ok(custodian !== "", "the Instance has a pod of the Custodian");
    const objects = {
      apiVersion: "v1",
      kind: "List",
      items: [
        {
          apiVersion: "v1",
          kind: "ServiceAccount",
          metadata: { name: CHECK, namespace: ns },
          automountServiceAccountToken: false,
        },
        {
          apiVersion: "rbac.authorization.k8s.io/v1",
          kind: "Role",
          metadata: { name: CHECK, namespace: ns },
          rules: [{ apiGroups: [""], resources: ["pods/status"], verbs: ["get", "patch"] }],
        },
        {
          apiVersion: "rbac.authorization.k8s.io/v1",
          kind: "RoleBinding",
          metadata: { name: CHECK, namespace: ns },
          roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "Role", name: CHECK },
          subjects: [{ kind: "ServiceAccount", name: CHECK, namespace: ns }],
        },
      ],
    };
    const made = await run(["apply", "-f", "-"], JSON.stringify(objects));
    assert.ok(made.ok, made.said);
    this.closers.push(
      async () => void (await run(["delete", "-f", "-", "--ignore-not-found"], JSON.stringify(objects))),
    );
    const wrong: string[] = [];
    for (const row of table.hashes() as Array<Record<string, string>>) {
      const pod = row.pod === "Sandbox" ? sandbox : custodian;
      const write = WRITES[row.write!];
      assert.ok(write, `a write of the table: ${row.write}`);
      let answer = "";
      // A new Role takes a moment to be in force.
      for (let i = 0; i < 30; i++) {
        const r = await run([
          "-n",
          ns,
          "patch",
          "pod",
          pod,
          "--subresource=status",
          "--type=strategic",
          "-p",
          JSON.stringify(write),
          "--dry-run=server",
          `--as=system:serviceaccount:${ns}:${CHECK}`,
        ]);
        const policy = /ValidatingAdmissionPolicy '([^']+)' with binding '[^']+' denied request/.exec(r.said)?.[1];
        answer = r.ok ? "admit" : policy === "jr2-repo-gate" ? "deny" : `error: ${r.said.split("\n")[0]}`;
        if (!answer.includes("forbidden: User")) break;
        await sleep(1000);
      }
      if (answer !== row.answer) wrong.push(`${row.pod} / ${row.write}: ${answer}, not ${row.answer}`);
    }
    assert.deepEqual(wrong, [], wrong.join("\n"));
  },
);
