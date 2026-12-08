// The Orchestrator's half of agent-sandbox (ADR-0001, ADR-0021, ADR-0063, ADR-0064): it writes the Sandbox CR with
// the whole pod in its template, records the first pod's UID with the label that jr2's created-once policy reads, and
// judges the pod from its Pod watch — Lost when the pod is gone or ended, with the pod's own reason, written on the CR
// as jr2's verdict. A quota's refusal of a pod of the pair is a wait with the API server's words. The CR's shutdown time is the
// Lease's: agent-sandbox deletes a Sandbox whose Lease stopped, and the garbage collector what it owns.
//
// The eviction check is a stand-in Sandbox in the Instance's namespace with the run label, so the Orchestrator's watch
// judges it as it judges its own: one busybox container that fills an emptyDir past its size limit, which the kubelet
// evicts. No check here takes another identity or goes around a boundary.

import { Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { SANDBOX_KIND, sandboxPhase, type SandboxCR } from "../lib/sandbox-cr.ts";
import { kubectl, waitForAttached, waitForReadySandbox } from "./kind.steps.ts";
import type { E2EWorld } from "./world.ts";

const EVICTED = "jr2-e2e-evicted";
const QUOTA = "jr2-e2e-quota";
const WORKSPACES = "workspaces.jr2.dev";

function run(world: E2EWorld, args: string[], input?: string): Promise<{ ok: boolean; said: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      "kubectl",
      ["--namespace", world.namespace!, ...args],
      { maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({ ok: err === null, said: `${stdout}${stderr}`.trim() }),
    );
    if (input !== undefined) child.stdin?.end(input);
  });
}

async function crOf(world: E2EWorld, name: string): Promise<SandboxCR | undefined> {
  const r = await run(world, ["get", SANDBOX_KIND, name, "-o", "json"]);
  return r.ok ? (JSON.parse(r.said) as SandboxCR) : undefined;
}

const sandboxName = new WeakMap<E2EWorld, string>();

async function deletePod(world: E2EWorld): Promise<void> {
  const name = (await waitForReadySandbox(world)).metadata.name;
  sandboxName.set(world, name);
  const d = await run(world, ["delete", "pod", name, "--grace-period=1", "--wait=true"]);
  assert.ok(d.ok, d.said);
}

// After the attach: a pod lost while the Workspace attaches is a fault of the provision, not the body's `lost`.
When("the run's attached Sandbox pod is deleted", { timeout: 180_000 }, async function (this: E2EWorld) {
  await waitForAttached(this);
  await deletePod(this);
});

When("the run's Sandbox pod is deleted", { timeout: 120_000 }, async function (this: E2EWorld): Promise<void> {
  await deletePod(this);
});

Then(
  "agent-sandbox makes no second pod for the run's Sandbox, and the Sandbox's Ready names jr2's refusal",
  { timeout: 120_000 },
  async function (this: E2EWorld): Promise<void> {
    const name = sandboxName.get(this)!;
    for (let i = 0; ; i++) {
      const cr = await crOf(this, name);
      assert.ok(cr, `the Sandbox ${name} is there`);
      const ready = cr.status?.conditions?.find((c) => c.type === "Ready");
      if (ready?.message?.includes("jr2-sandbox-created-once")) break;
      assert.ok(i < 90, `agent-sandbox's Ready did not name the refusal in 90 s (${JSON.stringify(ready)})`);
      await sleep(1000);
    }
    const pod = await run(this, ["get", "pod", name, "--ignore-not-found", "-o", "name"]);
    assert.equal(pod.said, "", "no second pod: it would start with an empty /work");
  },
);

/** Each value of the Sandbox's `jr2.dev/lost` that a watch of the CR saw: the run's teardown can delete the CR a
 * moment after the verdict, so a later read could miss it. */
const verdictsSeen = new WeakMap<E2EWorld, string[]>();

When("I watch the run's Sandbox", async function (this: E2EWorld): Promise<void> {
  const name = sandboxName.get(this) ?? this.sandboxBefore!;
  sandboxName.set(this, name);
  const seen: string[] = [];
  verdictsSeen.set(this, seen);
  const child = spawn("kubectl", [
    "--namespace",
    this.namespace!,
    "get",
    SANDBOX_KIND,
    name,
    "--watch",
    "-o",
    'jsonpath={.metadata.annotations.jr2\\.dev/lost}{"|"}{.metadata.annotations.jr2\\.dev/pod-uid}{"\\n"}',
  ]);
  let buf = "";
  child.stdout.on("data", (d: Buffer) => {
    buf += d.toString();
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      seen.push(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  });
  this.closers.push(async () => void child.kill());
});

Then(
  "the run's Sandbox carried jr2's verdict {string}",
  { timeout: 120_000 },
  async function (this: E2EWorld, reason: string): Promise<void> {
    const seen = verdictsSeen.get(this)!;
    for (let i = 0; ; i++) {
      const line = seen.find((l) => l.split("|")[0] !== "");
      if (line !== undefined) {
        const [lost, uid] = line.split("|");
        assert.equal((JSON.parse(lost!) as { reason: string }).reason, reason);
        assert.ok(uid, "the first pod's UID is recorded with it");
        return;
      }
      assert.ok(i < 90, `no verdict on the Sandbox in 90 s (seen: ${JSON.stringify(seen)})`);
      await sleep(1000);
    }
  },
);

Then(
  "the run's Sandbox is agent-sandbox's, with no Service, a delete at its shutdown time thirty minutes on, and its pod recorded",
  async function (this: E2EWorld): Promise<void> {
    const name = (await waitForReadySandbox(this)).metadata.name;
    const cr = (await crOf(this, name))! as SandboxCR & {
      spec: { service?: boolean; shutdownPolicy?: string; shutdownTime?: string };
    };
    assert.equal(cr.spec.service, false);
    assert.equal(cr.spec.shutdownPolicy, "Delete");
    const left = Date.parse(cr.spec.shutdownTime ?? "") - Date.now();
    assert.ok(left > 25 * 60_000 && left <= 31 * 60_000, `the shutdown time is about 30 minutes on (${left} ms)`);
    // The record and the label of the created-once policy, one patch (ADR-0021).
    const uid = (await kubectl(this, ["get", "pod", name, "-o", "jsonpath={.metadata.uid}"])).trim();
    assert.equal(cr.metadata.annotations?.["jr2.dev/pod-uid"], uid);
    assert.equal(cr.spec.podTemplate?.metadata?.labels?.["jr2.dev/pod-created"], "true");
    // The cluster serves no Sandbox kind of jr2's own: the converge removed the CRD of before agent-sandbox (ADR-0001).
    const old = await run(this, ["get", "crd", "sandboxes.core.jr2.dev", "--ignore-not-found", "-o", "name"]);
    assert.ok(old.ok, old.said);
    assert.equal(old.said, "", "no CRD sandboxes.core.jr2.dev");
  },
);

/** The pair id of a Workspace whose Lease stopped: the label of each object of its pair (ADR-0001). */
const pairOf = new WeakMap<E2EWorld, string>();

/**
 * The Lease is on the Workspace object (ADR-0001, ADR-0021): the operator copies its shutdown time
 * to the Sandbox CR on each pass, and agent-sandbox deletes the CR at that time. So the step moves
 * the time on the Workspace object, which is the Sandbox's name, as a Lease that stopped leaves it.
 */
When(
  "the run's Sandbox's shutdown time passes while the orchestrator is down",
  { timeout: 180_000 },
  async function (this: E2EWorld): Promise<void> {
    const name = this.sandboxBefore!;
    sandboxName.set(this, name);
    const pair = (await kubectl(this, ["get", "pod", name, "-o", "jsonpath={.metadata.labels.jr2\\.dev/pair}"])).trim();
    assert.ok(pair, `the Sandbox pod ${name} names its pair`);
    pairOf.set(this, pair);
    const soon = new Date(Date.now() + 10_000).toISOString().replace(/\.\d+Z$/, "Z");
    const p = await run(this, [
      "patch",
      "workspaces.jr2.dev",
      name,
      "--type=merge",
      "-p",
      JSON.stringify({ spec: { shutdownTime: soon } }),
    ]);
    assert.ok(p.ok, p.said);
    for (let i = 0; i < 120; i++) {
      if ((await crOf(this, name)) === undefined) return;
      await sleep(1000);
    }
    assert.fail(`agent-sandbox did not delete the Sandbox ${name} in 120 s after its shutdown time`);
  },
);

/** The Sandbox's pod, the Workspace object, and the objects of its pair that the Workspace object
 * owns — the Custodian pod, its Service and the pair's NetworkPolicies — are gone: the operator
 * deletes a Workspace object whose Sandbox CR is gone and whose time has passed, and the garbage
 * collector deletes what it owns (ADR-0001). */
Then(
  "the Sandbox's pod and the objects that it owned are gone with it",
  { timeout: 120_000 },
  async function (this: E2EWorld): Promise<void> {
    const name = sandboxName.get(this)!;
    const pair = pairOf.get(this)!;
    for (let i = 0; ; i++) {
      const left = await Promise.all([
        run(this, ["get", "pod", name, "--ignore-not-found", "-o", "name"]),
        run(this, ["get", "workspaces.jr2.dev", name, "--ignore-not-found", "-o", "name"]),
        // kubectl says "No resources found" on stderr for an empty list: only stdout is the list.
        kubectl(this, ["get", "pods,services,networkpolicies", "-l", `jr2.dev/pair=${pair}`, "-o", "name"]).then(
          (said) => ({ ok: true, said: said.trim() }),
          (err: Error) => ({ ok: false, said: err.message }),
        ),
      ]);
      if (left.every((r) => r.ok && r.said === "")) return;
      assert.ok(i < 90, `still there after 90 s: ${left.map((r) => (r.ok ? r.said : `error: ${r.said}`)).join(" ")}`);
      await sleep(1000);
    }
  },
);

When(
  "a Sandbox of the run label fills an emptyDir past its size limit",
  { timeout: 180_000 },
  async function (this: E2EWorld): Promise<void> {
    const ns = this.namespace!;
    const sandbox = {
      apiVersion: "agents.x-k8s.io/v1beta1",
      kind: "Sandbox",
      metadata: { name: EVICTED, namespace: ns, labels: { "jr2.dev/run": "jr2-e2e-evicted" } },
      spec: {
        service: false,
        shutdownPolicy: "Delete",
        shutdownTime: new Date(Date.now() + 15 * 60_000).toISOString().replace(/\.\d+Z$/, "Z"),
        podTemplate: {
          metadata: { labels: { "sandbox.jr2.dev/name": EVICTED } },
          spec: {
            automountServiceAccountToken: false,
            restartPolicy: "Always",
            securityContext: { runAsNonRoot: true, runAsUser: 65532, seccompProfile: { type: "RuntimeDefault" } },
            containers: [
              {
                name: "c",
                // ECR Public, not Docker Hub: Docker Hub limits the pulls of a client with no login, which a hosted runner hits.
                image: "public.ecr.aws/docker/library/busybox:1.37",
                command: ["sh", "-c", "sleep 5; dd if=/dev/zero of=/scratch/f bs=1M count=16; sleep 3600"],
                resources: { requests: { cpu: "1m", memory: "8Mi" }, limits: { cpu: "50m", memory: "32Mi" } },
                securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
                volumeMounts: [{ name: "scratch", mountPath: "/scratch" }],
              },
            ],
            volumes: [{ name: "scratch", emptyDir: { sizeLimit: "2Mi" } }],
          },
        },
      },
    };
    const made = await run(this, ["create", "-f", "-"], JSON.stringify(sandbox));
    assert.ok(made.ok, made.said);
    sandboxName.set(this, EVICTED);
    this.closers.push(async () => {
      await run(this, ["delete", SANDBOX_KIND, EVICTED, "--ignore-not-found", "--wait=false"]);
    });
  },
);

Then(
  "the Sandbox's verdict is the kubelet's eviction, in the kubelet's words",
  { timeout: 300_000 },
  async function (this: E2EWorld): Promise<void> {
    for (let i = 0; ; i++) {
      const cr = await crOf(this, EVICTED);
      const raw = cr?.metadata.annotations?.["jr2.dev/lost"];
      if (raw !== undefined) {
        const lost = JSON.parse(raw) as { reason: string; message: string };
        assert.equal(lost.reason, "Evicted");
        assert.match(lost.message, /scratch|ephemeral|limit/i, lost.message);
        assert.ok(cr!.metadata.annotations?.["jr2.dev/pod-uid"], "the pod was recorded first");
        const pod = JSON.parse(await kubectl(this, ["get", "pod", EVICTED, "-o", "json"])) as {
          metadata: { uid: string };
          status: { phase: string; reason?: string };
        };
        assert.equal(pod.status.phase, "Failed");
        assert.equal(pod.metadata.uid, cr!.metadata.annotations?.["jr2.dev/pod-uid"], "the same pod, ended in place");
        return;
      }
      assert.ok(i < 240, `no verdict in 240 s (annotations: ${JSON.stringify(cr?.metadata.annotations)})`);
      await sleep(1000);
    }
  },
);

When(
  "a ResourceQuota of the namespace admits no more pods",
  { timeout: 60_000 },
  async function (this: E2EWorld): Promise<void> {
    const pods = JSON.parse(await kubectl(this, ["get", "pods", "-o", "json"])) as {
      items: Array<{ status: { phase: string } }>;
    };
    const live = pods.items.filter((p) => p.status.phase !== "Succeeded" && p.status.phase !== "Failed").length;
    const quota = {
      apiVersion: "v1",
      kind: "ResourceQuota",
      metadata: { name: QUOTA, namespace: this.namespace },
      spec: { hard: { pods: String(live) } },
    };
    const r = await run(this, ["create", "-f", "-"], JSON.stringify(quota));
    assert.ok(r.ok, r.said);
    this.closers.push(async () => {
      await run(this, ["delete", "resourcequota", QUOTA, "--ignore-not-found"]);
    });
  },
);

// The quota admits the pods that live now, so the first pod of the run's pair is refused: the Custodian pod, which the
// operator makes before the Sandbox CR (ADR-0001). The operator records the API server's answer to its create in
// status.custodian.refusal, and the Orchestrator reads it as the wait (ADR-0063, ADR-0064). The operator tries the
// create again every 15 seconds, and writes its record of each try before the create (ADR-0021), so a read can see
// that record beside the last refusal.
Then(
  "the run waits for quota in the API server's words",
  { timeout: 180_000 },
  async function (this: E2EWorld): Promise<void> {
    const deadline = Date.now() + 150_000;
    for (;;) {
      const r = await this.runCli(["status", this.runId!]);
      const status = JSON.parse(r.stdout || "{}") as { waiting?: Array<{ on: string; message: string }> };
      const wait = status.waiting?.find((w) => w.on === "quota");
      if (wait) {
        assert.match(wait.message, /exceeded quota: jr2-e2e-quota/);
        const ws = JSON.parse(
          await kubectl(this, ["get", WORKSPACES, "-l", `jr2.dev/run=${this.runId}`, "-o", "json"]),
        ) as { items: Array<{ status?: { phase?: string; custodian?: { refusal?: string } } }> };
        assert.equal(ws.items.length, 1);
        const st = ws.items[0]!.status;
        assert.equal(st?.phase, "Pending");
        assert.match(st?.custodian?.refusal ?? "", /exceeded quota: jr2-e2e-quota/);
        // No Sandbox CR before the Custodian pod is Ready (ADR-0001).
        const crs = JSON.parse(
          await kubectl(this, ["get", SANDBOX_KIND, "-l", `jr2.dev/run=${this.runId}`, "-o", "json"]),
        ) as { items: SandboxCR[] };
        assert.equal(crs.items.length, 0);
        return;
      }
      assert.ok(Date.now() < deadline, `the run never waited for quota (last status: ${r.stdout.slice(0, 2000)})`);
      await sleep(1000);
    }
  },
);

When("the ResourceQuota goes", async function (this: E2EWorld): Promise<void> {
  const r = await run(this, ["delete", "resourcequota", QUOTA]);
  assert.ok(r.ok, r.said);
});

// The operator tries the refused create of the Custodian pod again every 15 seconds; agent-sandbox then makes the
// Sandbox's pod from the CR (ADR-0001, ADR-0064).
Then(
  "the run's Sandbox becomes Ready once the operator tries again",
  { timeout: 300_000 },
  async function (this: E2EWorld) {
    const deadline = Date.now() + 270_000;
    while (Date.now() < deadline) {
      const out = JSON.parse(
        await kubectl(this, ["get", SANDBOX_KIND, "-l", `jr2.dev/run=${this.runId}`, "-o", "json"]),
      ) as { items: SandboxCR[] };
      if (out.items.some((s) => sandboxPhase(s) === "Ready")) return;
      await sleep(1000);
    }
    assert.fail("the run's Sandbox did not become Ready in 270 s after the quota went");
  },
);
