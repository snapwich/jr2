// The operator's half of agent-sandbox (ADR-0001, ADR-0021, ADR-0063, ADR-0064): it writes the Sandbox CR with the
// whole pod in its template, records the first pod's UID with the label that jr2's created-once policy reads, and
// judges each pod of the pair — Lost when the pod is gone or ended, with the pod's own reason, written in the status of
// the Workspace object as the operator's verdict. A quota's refusal of a pod of the pair is a wait with the API server's
// words. The CR's shutdown time is the Lease's: agent-sandbox deletes a Sandbox whose Lease stopped, and the garbage
// collector what it owns.
//
// The eviction check fills the Harness's /tmp, an emptyDir with a sizeLimit, past its limit, so the kubelet evicts the
// run's Custodian pod. No check here takes another identity or goes around a boundary.

import { Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { SANDBOX_KIND, sandboxPhase, type SandboxCR } from "../lib/sandbox-cr.ts";
import { workspaceView, type WorkspaceView } from "@jr2/orchestrator/internal";
import { kubectl, waitForAttached, waitForReadySandbox } from "./kind.steps.ts";
import type { E2EWorld } from "./world.ts";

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

async function deletePod(
  world: E2EWorld,
  grace: "--grace-period=1" | "--grace-period=0" = "--grace-period=1",
): Promise<void> {
  const name = (await waitForReadySandbox(world)).metadata.name;
  sandboxName.set(world, name);
  const force = grace === "--grace-period=0" ? ["--force"] : [];
  const d = await run(world, ["delete", "pod", name, grace, ...force, "--wait=true"]);
  assert.ok(d.ok, d.said);
}

// After the attach: a pod lost while the Workspace attaches is a fault of the provision, not the body's `lost`.
When("the run's attached Sandbox pod is deleted", { timeout: 180_000 }, async function (this: E2EWorld) {
  await waitForAttached(this);
  await deletePod(this);
});

// A delete with no grace period removes the pod at once: the operator's watch never sees it with a deletionTimestamp
// (the verdict `PodTerminating`), only gone (`PodDeleted`), as a pod that a node took with it (ADR-0021).
When("the run's Sandbox pod is deleted at once", { timeout: 120_000 }, async function (this: E2EWorld): Promise<void> {
  await deletePod(this, "--grace-period=0");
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

/** The run's one Workspace object, by the Orchestrator's own reader (ADR-0001). */
async function workspaceOf(world: E2EWorld): Promise<WorkspaceView> {
  const out = JSON.parse(
    await kubectl(world, ["get", WORKSPACES, "-l", `jr2.dev/run=${world.runId}`, "-o", "json"]),
  ) as { items?: unknown[] };
  const views = (out.items ?? []).map((o) => workspaceView(o)).filter((v): v is WorkspaceView => v !== undefined);
  assert.equal(views.length, 1, `the run has one Workspace object (${JSON.stringify(views.map((v) => v.name))})`);
  return views[0]!;
}

/** The operator judges each pod of a pair by the UID that it recorded, and writes the verdict in the status of the
 * Workspace object: the phase `Lost`, with the pod, its UID, its reason and its message (ADR-0021). No Orchestrator
 * runs while this step reads it, so the verdict is the operator's alone. */
Then(
  "the run's Workspace object is Lost with the reason {string}, for the Sandbox pod that it recorded, while no orchestrator runs",
  { timeout: 120_000 },
  async function (this: E2EWorld, reason: string): Promise<void> {
    const orchestrators = await kubectl(this, ["get", "pods", "-l", "app=jr2-orchestrator", "-o", "name"]);
    assert.equal(orchestrators.trim(), "", "no Orchestrator pod runs");
    let ws: WorkspaceView | undefined;
    for (const deadline = Date.now() + 90_000; Date.now() < deadline; await sleep(1000)) {
      ws = await workspaceOf(this);
      if (ws.phase === "Lost") break;
    }
    assert.equal(ws?.phase, "Lost", `the operator judged the Workspace Lost in 90 s: ${JSON.stringify(ws)}`);
    assert.equal(ws.lost?.reason, reason, JSON.stringify(ws.lost));
    assert.equal(ws.lost?.pod, "sandbox", JSON.stringify(ws.lost));
    const uid = ws.sandbox.pod?.uid;
    assert.ok(uid, `the Sandbox pod's UID is recorded: ${JSON.stringify(ws.sandbox)}`);
    const raw = JSON.parse(await kubectl(this, ["get", WORKSPACES, ws.name, "-o", "json"])) as {
      status?: { lost?: { uid?: string } };
    };
    assert.equal(raw.status?.lost?.uid, uid, "the verdict names the pod that was recorded");
    const orchestratorsAfter = await kubectl(this, ["get", "pods", "-l", "app=jr2-orchestrator", "-o", "name"]);
    assert.equal(orchestratorsAfter.trim(), "", "still no Orchestrator pod runs");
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

/** The size of the Harness's `/tmp`, an emptyDir on the node's disk (`tmpLimit`,
 * `packages/operator/internal/workspace/compose.go`): past it the kubelet evicts the Custodian pod. */
const HARNESS_TMP_MIB = 1024;

/** A verdict that a watch of the Workspace object saw. */
type LostSeen = { pod: string; name: string; reason: string; uid: string; message: string };

/** What the eviction scenario keeps: the Custodian pod and its UID, and each verdict that the watch saw. The run's
 * teardown deletes the Workspace object soon after its verdict, so a later read could miss it. */
const evicted = new WeakMap<E2EWorld, { pod: string; uid?: string; seen: LostSeen[]; said: string[] }>();

/**
 * The kubelet evicts a pod of the run's Workspace: the Harness's `/tmp` is an emptyDir with a sizeLimit, and a write
 * past it makes the kubelet evict the Custodian pod, as a node-pressure eviction ends a pod in place (ADR-0021). The
 * `harness` container has no shell: its own node writes the file, in steps of 16 MiB, past the limit. A Sandbox pod has
 * no emptyDir on the node's disk with a sizeLimit (`/work` has none; its memory volumes are tmpfs of a fixed size, where
 * a write past the size fails with ENOSPC) and no container with a limit of the node's disk, so the tier has no way to
 * make the kubelet evict it.
 */
When(
  "the Harness writes its \\/tmp past the size limit of its volume",
  { timeout: 180_000 },
  async function (this: E2EWorld): Promise<void> {
    const ws = await workspaceOf(this);
    const pod = ws.custodian.pod?.name;
    assert.ok(pod, `the Workspace object names its Custodian pod: ${JSON.stringify(ws.custodian)}`);
    const seen: LostSeen[] = [];
    const said: string[] = [];
    evicted.set(this, { pod, uid: ws.custodian.pod?.uid, seen, said });
    const child = spawn("kubectl", [
      "--namespace",
      this.namespace!,
      "get",
      WORKSPACES,
      ws.name,
      "--watch",
      "-o",
      'jsonpath={.status.lost.pod}{"|"}{.status.lost.name}{"|"}{.status.lost.reason}{"|"}{.status.lost.uid}{"|"}{.status.lost.message}{"\\n"}',
    ]);
    let buf = "";
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        said.push(buf.slice(0, nl));
        const [lostPod = "", name = "", reason = "", uid = "", ...message] = buf.slice(0, nl).split("|");
        if (reason !== "") seen.push({ pod: lostPod, name, reason, uid, message: message.join("|") });
        buf = buf.slice(nl + 1);
      }
    });
    child.stderr.on("data", (d: Buffer) => said.push(`stderr: ${d.toString().trim()}`));
    this.closers.push(async () => void child.kill());
    const r = await run(this, [
      "exec",
      pod,
      "-c",
      "harness",
      "--",
      "/usr/local/bin/node",
      "-e",
      // Each step is synced to the disk before the next. The file's pages are charged to the `harness` container,
      // whose memory limit is the size of the volume: pages that the disk does not yet hold cannot be freed, and on a
      // slow disk they reach the limit, the kernel kills the container before the file is past the volume's limit,
      // and no eviction comes.
      `const fs=require("fs");const fd=fs.openSync("/tmp/jr2-e2e-fill","w");const b=Buffer.alloc(16<<20,1);` +
        `for(let i=0;i<${(HARNESS_TMP_MIB + 128) / 16};i++){fs.writeSync(fd,b);fs.fsyncSync(fd)}console.log("FILLED")`,
    ]);
    // The kubelet can evict the pod while the write runs, and then the exec ends with the container.
    assert.ok(r.ok || /terminated|not found|exit code 137|connection/i.test(r.said), `the write ran: ${r.said}`);
  },
);

Then(
  "the run's Workspace object is Lost with the kubelet's eviction of the Custodian pod, in the kubelet's words",
  { timeout: 300_000 },
  async function (this: E2EWorld): Promise<void> {
    const { pod, uid, seen, said } = evicted.get(this)!;
    for (const deadline = Date.now() + 270_000; seen.length === 0 && Date.now() < deadline; ) await sleep(1000);
    // With no verdict, what the containers of the Custodian pod last ended with says whether the fill ran to its end.
    const ended =
      seen.length > 0
        ? ""
        : (
            await run(this, [
              "get",
              "pod",
              pod,
              "-o",
              'jsonpath={range .status.containerStatuses[*]}{.name}{" restarts="}{.restartCount}{" last="}{.lastState.terminated.reason}{"; "}{end}',
            ])
          ).said.trim();
    assert.ok(
      seen.length > 0,
      `the Workspace was not Lost in 270 s (the watch saw: ${JSON.stringify(said.slice(-20))}; the Custodian pod's containers: ${ended})`,
    );
    const lost = seen[0]!;
    assert.equal(lost.pod, "custodian", JSON.stringify(lost));
    assert.equal(lost.name, pod, JSON.stringify(lost));
    assert.equal(lost.uid, uid, `the verdict names the pod that was recorded: ${JSON.stringify(lost)}`);
    assert.equal(lost.reason, "Evicted", JSON.stringify(lost));
    // The kubelet's own words for an emptyDir past its sizeLimit: the pod's status message, or the message of the
    // kubelet's Evicted Event of the pod when the pod ended with no reason of its own (ADR-0021).
    assert.match(
      lost.message,
      /^Usage of EmptyDir volume "harness-tmp" exceeds the limit "1Gi"\.?/,
      `the verdict has the kubelet's message: ${JSON.stringify(lost)}`,
    );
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

/** What the check of a pod that never starts keeps: the objects that it made, and the first pair. */
const stuckStart = new WeakMap<
  E2EWorld,
  { name: string; first?: { cr?: string; pod?: string; custodian?: string } | undefined }
>();

/** The RuntimeClass and the policy of the check are of the cluster, so their name has the namespace. */
const dropStuckStart = async (world: E2EWorld): Promise<void> => {
  const { name } = stuckStart.get(world)!;
  await kubectl(world, [
    "delete",
    `mutatingadmissionpolicybindings/${name}`,
    `mutatingadmissionpolicies/${name}`,
    "--ignore-not-found",
  ]);
};

/**
 * A container runtime that cannot start one pod, with no change of the node: the pod gets a RuntimeClass whose handler
 * containerd does not have, so each try of the kubelet for that pod fails at `RunPodSandbox`, as with the attach fault
 * of Cloud Hypervisor (ADR-0085). A policy of the scenario writes the class on the Sandbox pods of this namespace alone.
 * The class has the overhead and the nodes of jr2's, because the API server checks the overhead of a pod against its
 * class.
 */
When(
  "the container runtime cannot start the next Sandbox pod of the namespace",
  { timeout: 90_000 },
  async function (this: E2EWorld): Promise<void> {
    const name = `e2e-no-start-${this.namespace}`.slice(0, 63).replace(/-+$/, "");
    stuckStart.set(this, { name });
    const kata = JSON.parse(await kubectl(this, ["get", "runtimeclass", "kata-jr2", "-o", "json"])) as {
      overhead?: unknown;
      scheduling?: unknown;
    };
    const sandboxPod = { matchLabels: { "jr2.dev/role": "sandbox" } };
    const items = [
      {
        apiVersion: "node.k8s.io/v1",
        kind: "RuntimeClass",
        metadata: { name },
        handler: "e2e-no-such-handler",
        ...(kata.overhead ? { overhead: kata.overhead } : {}),
        ...(kata.scheduling ? { scheduling: kata.scheduling } : {}),
      },
      {
        apiVersion: "admissionregistration.k8s.io/v1",
        kind: "MutatingAdmissionPolicy",
        metadata: { name },
        spec: {
          failurePolicy: "Fail",
          reinvocationPolicy: "Never",
          matchConstraints: {
            resourceRules: [{ apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE"], resources: ["pods"] }],
            objectSelector: sandboxPod,
          },
          mutations: [
            {
              patchType: "ApplyConfiguration",
              applyConfiguration: { expression: `Object{spec: Object.spec{runtimeClassName: "${name}"}}` },
            },
          ],
        },
      },
      {
        apiVersion: "admissionregistration.k8s.io/v1",
        kind: "MutatingAdmissionPolicyBinding",
        metadata: { name },
        spec: {
          policyName: name,
          matchResources: {
            namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": this.namespace } },
          },
        },
      },
    ];
    this.closers.push(async () => {
      await dropStuckStart(this);
      await kubectl(this, ["delete", "runtimeclass", name, "--ignore-not-found"]);
    });
    const made = await run(this, ["create", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items }));
    assert.ok(made.ok, made.said);
    // The API server applies a new policy a moment after its create: a dry run tells when.
    const probe = {
      apiVersion: "v1",
      kind: "Pod",
      metadata: { name: "e2e-no-start-probe", namespace: this.namespace, labels: sandboxPod.matchLabels },
      spec: {
        runtimeClassName: "kata-jr2",
        securityContext: { runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: "RuntimeDefault" } },
        containers: [
          {
            name: "c",
            image: "pause",
            securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
          },
        ],
      },
    };
    let said = "";
    for (let i = 0; i < 60; i++) {
      const r = await run(
        this,
        ["create", "--dry-run=server", "-f", "-", "-o", "jsonpath={.spec.runtimeClassName}"],
        JSON.stringify(probe),
      );
      if (r.said === name) return;
      said = r.said;
      await sleep(1000);
    }
    assert.fail(`the policy did not change a Sandbox pod in 60 s: ${said}`);
  },
);

Then(
  "jr2 status says that the operator makes the run's Sandbox again, and names the pod and its node",
  { timeout: 240_000 },
  async function (this: E2EWorld): Promise<void> {
    const kept = stuckStart.get(this)!;
    const deadline = Date.now() + 210_000;
    let last = "";
    for (; Date.now() < deadline; await sleep(1000)) {
      if (kept.first === undefined) {
        const out = JSON.parse(
          await kubectl(this, ["get", WORKSPACES, "-l", `jr2.dev/run=${this.runId}`, "-o", "json"]),
        ) as {
          items: Array<{
            status?: { sandbox?: { uid?: string; pod?: { uid?: string } }; custodian?: { pod?: { uid?: string } } };
          }>;
        };
        const st = out.items[0]?.status;
        if (st?.sandbox?.pod?.uid === undefined) continue;
        kept.first = { cr: st.sandbox.uid, pod: st.sandbox.pod.uid, custodian: st.custodian?.pod?.uid };
        const cls = await kubectl(this, [
          "get",
          "pods",
          "-l",
          `jr2.dev/role=sandbox,jr2.dev/run=${this.runId}`,
          "-o",
          "jsonpath={.items[*].spec.runtimeClassName}",
        ]);
        assert.equal(cls.trim(), kept.name, "the first pod has the RuntimeClass that no node can start");
        // The next pod is a Sandbox's pod as each other.
        await dropStuckStart(this);
      }
      const r = await this.runCli(["status", this.runId!]);
      last = r.stdout;
      const status = JSON.parse(r.stdout || "{}") as {
        value?: unknown;
        waiting?: Array<{ on: string; message: string }>;
      };
      const wait = status.waiting?.find((w) => w.on === "replacement");
      if (wait === undefined) continue;
      assert.equal(status.value, "provisioning");
      assert.match(
        wait.message,
        /the operator makes the Sandbox again one time, because its first pod \S+ \(UID \S+\) did not start on the node \S+ in 60 s: the kubelet reports no sandbox for it/,
      );
      assert.ok(wait.message.includes(kept.first.pod!), `the words name the first pod: ${wait.message}`);
      return;
    }
    assert.fail(`jr2 status never said it (last: ${last.slice(0, 2000)})`);
  },
);

Then(
  "the run's Sandbox is another one with another pod, the Custodian pod is the same, and the run attaches",
  { timeout: 260_000 },
  async function (this: E2EWorld): Promise<void> {
    const { first } = stuckStart.get(this)!;
    const attached = await waitForAttached(this);
    const ws = JSON.parse(
      await kubectl(this, ["get", WORKSPACES, "-l", `jr2.dev/run=${this.runId}`, "-o", "json"]),
    ) as {
      items: Array<{
        status: {
          phase: string;
          sandbox: { uid: string; pod: { uid: string } };
          custodian: { pod: { uid: string } };
          replaced: { sandboxUid: string; uid: string };
        };
      }>;
    };
    const st = ws.items[0]!.status;
    assert.equal(st.phase, "Ready");
    assert.notEqual(st.sandbox.uid, first!.cr);
    assert.notEqual(st.sandbox.pod.uid, first!.pod);
    assert.equal(st.custodian.pod.uid, first!.custodian);
    assert.equal(st.replaced.sandboxUid, first!.cr);
    assert.equal(st.replaced.uid, first!.pod);
    assert.equal((attached as { waiting?: unknown[] }).waiting?.length ?? 0, 0, "the wait is over");
  },
);

Then(
  "the run has one sandbox-replaced Incident, of that first pod, and `jr2 status` prints it",
  { timeout: 60_000 },
  async function (this: E2EWorld): Promise<void> {
    const { first } = stuckStart.get(this)!;
    const r = await this.runCli(["status", this.runId!]);
    assert.equal(r.code, 0, r.stderr);
    const { incidents } = JSON.parse(r.stdout) as {
      incidents?: Array<{ kind: string; workspace?: string; message?: string }>;
    };
    assert.deepEqual(
      incidents?.map((i) => i.kind),
      ["sandbox-replaced"],
      JSON.stringify(incidents),
    );
    const { workspace, message } = incidents![0]!;
    assert.ok(message?.includes(first!.pod!), `the Incident names the first pod: ${message}`);
    const shown = r.stderr.split("\n").filter((l) => l.startsWith("incident: "));
    assert.equal(shown.length, 1, r.stderr);
    assert.ok(
      shown[0]!.startsWith(`incident: sandbox-replaced in ${workspace}: the operator makes the Sandbox again`),
      `jr2 status: ${shown[0]}`,
    );
    const log = await kubectl(this, ["logs", "--tail=-1", "deployment/jr2-orchestrator"]);
    const mine = log
      .split("\n")
      .filter((l) => l.startsWith(`jr2.incident level=warn kind=sandbox-replaced run=${this.runId} `));
    assert.equal(mine.length, 1, "one jr2.incident line");
  },
);
