// The check pod's failure message (ADR-0019). `kubectl run --attach` puts the POD's output on
// kubectl's stdout and kubectl's own verdict on stderr, and execFile's rejection carries only the
// latter — so a preflight that failed inside the pod reported nothing about why. These cases pin
// the pod's words into the message the converge throws.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  awaitDefaultServiceAccount,
  ensureNamespace,
  kubeFloorRefusal,
  serviceCidrRefusal,
  kubectlAdmin,
  kubectlKube,
  LAST_APPLIED,
  onceMoreIfCreated,
  splitSecrets,
  REACH_BUDGET_MS,
  rolloutFailure,
  rolloutStatusArgs,
  type KubeAdmin,
  failedMount,
  failedSandbox,
  podPending,
  podProgress,
  waitPodEnd,
  type PodEndPorts,
} from "../src/kube.ts";

// --- two converges at once --------------------------------------------------------------------

test("an apply that fails with AlreadyExists is made once more; any other failure is thrown at once", async () => {
  // Two first converges each create a cluster-wide object (the operator's CRDs): the second create
  // fails, and the second apply then updates the object that is there.
  let calls = 0;
  const raced = await onceMoreIfCreated(async () => {
    calls++;
    if (calls === 1) {
      throw new Error(
        'Command failed: kubectl apply -f -\nError from server (AlreadyExists): error when creating "STDIN": ' +
          'customresourcedefinitions.apiextensions.k8s.io "workspaces.jr2.dev" already exists',
      );
    }
    return "applied";
  });
  assert.deepEqual([raced, calls], ["applied", 2]);

  let other = 0;
  await assert.rejects(
    onceMoreIfCreated(async () => {
      other++;
      throw new Error("Error from server (Forbidden): customresourcedefinitions is forbidden");
    }),
    /Forbidden/,
  );
  assert.equal(other, 1);

  // A second AlreadyExists is the caller's: no loop.
  let twice = 0;
  await assert.rejects(
    onceMoreIfCreated(async () => {
      twice++;
      throw new Error("Error from server (AlreadyExists): x");
    }),
    /AlreadyExists/,
  );
  assert.equal(twice, 2);
});

// --- the rollout wait's diagnosis (ADR-0046) ---------------------------------------------------
// Same philosophy one layer up: `kubectl rollout status` says "timed out waiting for the condition"
// and drops every fact, so `rolloutFailure` goes and reads the pods. These cases drive it through
// faked reads — the four named diagnoses, and the case no name matches, which must still carry the
// raw evidence. The rule under test throughout: a named diagnosis may only interpret text the
// message also prints raw.

type FakePod = {
  metadata: { name: string; deletionTimestamp?: string };
  spec?: { nodeName?: string; containers?: Array<{ name?: string; image?: string }> };
  status?: {
    phase?: string;
    containerStatuses?: Array<{
      name?: string;
      image?: string;
      ready?: boolean;
      restartCount?: number;
      state?: {
        waiting?: { reason?: string; message?: string };
        terminated?: { reason?: string; exitCode?: number; message?: string };
      };
      lastState?: { terminated?: { reason?: string; exitCode?: number; message?: string } };
    }>;
  };
};

type FakeEvent = {
  metadata: { name: string };
  type?: string;
  reason?: string;
  message?: string;
  lastTimestamp?: string;
  involvedObject?: { name?: string };
};

/** A cluster that answers only what a diagnosis asks it: pods by selector, the namespace's events,
 * one node's architecture, and a container's log tail. Everything else fails loudly — the scope
 * guard is part of the design (ADR-0046: the rollout wait only). */
function mkKube(opts: {
  pods?: FakePod[];
  events?: FakeEvent[];
  /** node name → architecture, as `.status.nodeInfo.architecture` reports it. */
  arch?: Record<string, string>;
  /** `"<pod>"` for the current container instance, `"<pod>:previous"` for the one before it. */
  logs?: Record<string, string>;
  /** `true` → the pod listing throws, as an unreachable API or a forbidden verb does. */
  podsFail?: boolean;
}): KubeAdmin & { logCalls: string[] } {
  const kube = {
    logCalls: [] as string[],
    context: async () => "kind-test",
    apply: async () => assert.fail("a diagnosis changes nothing"),
    label: async () => assert.fail("a diagnosis changes nothing"),
    deleteObject: async () => assert.fail("a diagnosis changes nothing"),
    applyFiles: async () => assert.fail("a diagnosis changes nothing"),
    apiResources: async () => undefined,
    fieldManagers: async () => [],
    deleteManifest: async () => assert.fail("a diagnosis changes nothing"),
    waitRollout: async () => assert.fail("the wait already failed"),
    awaitPodEnd: async () => assert.fail("a diagnosis runs no pods") as never,
    execIn: async () => assert.fail("a diagnosis runs no exec") as never,
    serverVersion: async () => assert.fail("a diagnosis reads no version") as never,
    dryRunCreate: async () => assert.fail("a diagnosis dry-runs nothing") as never,
    create: async () => assert.fail("unused") as never,
    createObject: async () => assert.fail("unused") as never,
    replace: async () => assert.fail("unused") as never,
    deleteIf: async () => assert.fail("unused") as never,
    patchMeta: async () => assert.fail("unused") as never,
    getJson: async <T>(o: { kind: string; name: string }): Promise<T | undefined> => {
      assert.equal(o.kind, "node");
      const architecture = opts.arch?.[o.name];
      return architecture ? ({ status: { nodeInfo: { architecture } } } as T) : undefined;
    },
    listJson: async <T>(o: { kind: string }): Promise<T[]> => {
      if (o.kind === "pod") {
        if (opts.podsFail) throw new Error("Unable to connect to the server");
        return (opts.pods ?? []) as T[];
      }
      if (o.kind === "event") return (opts.events ?? []) as T[];
      return assert.fail(`unexpected read of ${o.kind}`);
    },
    logs: async (o: { pod: string; container?: string; previous?: boolean }): Promise<string> => {
      kube.logCalls.push(`${o.pod}/${o.container}${o.previous ? " --previous" : ""}`);
      return opts.logs?.[o.previous ? `${o.pod}:previous` : o.pod] ?? "";
    },
  };
  return kube;
}

const target = { name: "jr2-orchestrator", namespace: "demo", selector: "app=jr2-orchestrator" };
const timedOut = new Error("error: timed out waiting for the condition");

/** One crashing container, with whatever the kubelet said about it. */
function crashPod(over: {
  reason: string;
  message?: string;
  image?: string;
  node?: string;
  last?: { reason?: string; exitCode?: number; message?: string };
}): FakePod {
  return {
    metadata: { name: "jr2-orchestrator-77d-abc" },
    spec: { nodeName: over.node ?? "kind-worker", containers: [{ name: "orchestrator", image: over.image }] },
    status: {
      phase: "Pending",
      containerStatuses: [
        {
          name: "orchestrator",
          ready: false,
          restartCount: 4,
          state: { waiting: { reason: over.reason, ...(over.message ? { message: over.message } : {}) } },
          ...(over.last ? { lastState: { terminated: over.last } } : {}),
        },
      ],
    },
  };
}

test("an exec format error names both platforms, and the way back", async () => {
  const kube = mkKube({
    pods: [
      crashPod({
        reason: "CrashLoopBackOff",
        message: "back-off 40s restarting failed container",
        image: "jr2-instance-demo:4a77b1-amd64",
        last: { reason: "StartError", exitCode: 128, message: "failed to create task: exec format error" },
      }),
    ],
    arch: { "kind-worker": "arm64" },
  });
  const err = await rolloutFailure(kube, timedOut, target);

  // The evidence is printed raw — the diagnosis below only interprets what is already there.
  assert.match(err.message, /exec format error/);
  assert.match(err.message, /image jr2-instance-demo:4a77b1-amd64/);
  assert.match(err.message, /diagnosis: .* built for another platform/);
  assert.match(err.message, /its tag names amd64/);
  assert.match(err.message, /kind-worker runs arm64/);
  assert.match(err.message, /--force/);
  assert.match(err.message, /`platforms`/);
  // One crash gets ONE name: the crash-loop entry yields to the cause that explains it.
  assert.doesNotMatch(err.message, /starts and exits/);
  // kubectl's verdict is kept, and kept last.
  assert.match(err.message, /timed out waiting for the condition$/);
});

test("a pre-ADR-0045 tag says it names no platform rather than guessing one", async () => {
  const kube = mkKube({
    pods: [
      crashPod({
        reason: "CrashLoopBackOff",
        image: "registry.example.com/some/tool:v3",
        last: { message: "standard_init_linux.go: exec format error" },
      }),
    ],
    arch: { "kind-worker": "arm64" },
  });
  const err = await rolloutFailure(kube, timedOut, target);
  assert.match(err.message, /its tag names no platform/);
});

test("a pull failure names the ref and the registry it resolves to", async () => {
  const kube = mkKube({
    pods: [crashPod({ reason: "ImagePullBackOff", image: "jr2-instance-demo:4a77b1-amd64" })],
    events: [
      {
        metadata: { name: "e1" },
        type: "Warning",
        reason: "Failed",
        message: 'Failed to pull image "jr2-instance-demo:4a77b1-amd64": not found',
        involvedObject: { name: "jr2-orchestrator-77d-abc" },
      },
    ],
  });
  const err = await rolloutFailure(kube, timedOut, target);
  assert.match(err.message, /event Warning Failed: Failed to pull image/);
  assert.match(err.message, /diagnosis: the kubelet could not pull jr2-instance-demo:4a77b1-amd64/);
  // The normalization trap, spelled out: a bare ref is a Docker Hub ref.
  assert.match(err.message, /resolves to docker\.io\/library\/jr2-instance-demo:4a77b1-amd64/);
  assert.match(err.message, /kind load/);
});

test("a pull failure of a registry ref does not invent a Docker Hub resolution", async () => {
  const kube = mkKube({ pods: [crashPod({ reason: "ErrImagePull", image: "registry.local:5000/jr2-harness:0.0.0" })] });
  const err = await rolloutFailure(kube, timedOut, target);
  assert.match(err.message, /resolves to registry\.local:5000\/jr2-harness:0\.0\.0/);
  assert.doesNotMatch(err.message, /docker\.io/);
});

test("a crash loop leads with the log tail, which is the diagnosis", async () => {
  const kube = mkKube({
    pods: [crashPod({ reason: "CrashLoopBackOff", image: "jr2-instance-demo:4a77b1-amd64" })],
    logs: { "jr2-orchestrator-77d-abc:previous": "Error: JR2_SIGNING_KEY is required\n    at boot\n" },
  });
  const err = await rolloutFailure(kube, timedOut, target);
  assert.match(err.message, /\| Error: JR2_SIGNING_KEY is required/);
  assert.match(err.message, /diagnosis: .* starts and exits — the log tail above/);
  // The crashed instance is gone by the time anyone asks, so the read falls back to `--previous`.
  assert.deepEqual(kube.logCalls, [
    "jr2-orchestrator-77d-abc/orchestrator",
    "jr2-orchestrator-77d-abc/orchestrator --previous",
  ]);
});

test("a config error names the object the namespace does not hold", async () => {
  const kube = mkKube({
    pods: [
      crashPod({
        reason: "CreateContainerConfigError",
        message: 'secret "vllm-key" not found',
        image: "jr2-instance-demo:4a77b1-amd64",
      }),
    ],
  });
  const err = await rolloutFailure(kube, timedOut, target);
  assert.match(err.message, /secret "vllm-key" not found/);
  assert.match(err.message, /diagnosis: the pod's env references secret "vllm-key"/);
});

test("evidence no name matches is still carried, with no diagnosis invented", async () => {
  const kube = mkKube({
    pods: [
      {
        metadata: { name: "jr2-orchestrator-77d-abc" },
        spec: { containers: [{ name: "orchestrator", image: "jr2-instance-demo:4a77b1-amd64" }] },
        status: { phase: "Pending" },
      },
    ],
    events: [
      {
        metadata: { name: "e1" },
        type: "Warning",
        reason: "FailedScheduling",
        message: "0/1 nodes are available: 1 Insufficient memory.",
        involvedObject: { name: "jr2-orchestrator-77d-abc" },
      },
    ],
  });
  const err = await rolloutFailure(kube, timedOut, target);
  assert.match(err.message, /pod jr2-orchestrator-77d-abc \(Pending\)/);
  assert.match(err.message, /1 Insufficient memory/);
  assert.match(err.message, /image jr2-instance-demo:4a77b1-amd64/);
  assert.doesNotMatch(err.message, /diagnosis:/);
  assert.match(err.message, /timed out waiting for the condition$/);
});

test("a rollout whose ReplicaSet made no pod says so", async () => {
  const err = await rolloutFailure(mkKube({}), timedOut, target);
  assert.match(err.message, /no pod matches app=jr2-orchestrator/);
  assert.match(err.message, /the ReplicaSet made none/);
  assert.match(err.message, /timed out waiting for the condition$/);

  // The cache agent is a DaemonSet (ADR-0051), and its pods are made by no ReplicaSet.
  const agent = await rolloutFailure(mkKube({}), timedOut, {
    kind: "daemonset",
    name: "jr2-repo-cache",
    namespace: "demo",
    selector: "app=jr2-repo-cache",
  });
  assert.match(agent.message, /^jr2-repo-cache: rollout did not complete/);
  assert.match(agent.message, /the DaemonSet made none/);
});

// --- the rollout wait's argv ------------------------------------------------------------------
// `jr2 up` waits on two workload kinds: every layer's Deployment, and the cache agent's DaemonSet
// (ADR-0051). The kind → `rollout status <kind>/<name>` mapping is the one thing the port adds.

test("a rollout wait is a Deployment's unless the kind says DaemonSet", () => {
  assert.deepEqual(rolloutStatusArgs({ name: "jr2-orchestrator", namespace: "demo" }), [
    "--namespace",
    "demo",
    "rollout",
    "status",
    "deployment/jr2-orchestrator",
    "--timeout=180s",
  ]);
  assert.deepEqual(
    rolloutStatusArgs({
      kind: "daemonset",
      name: "jr2-repo-cache",
      namespace: "demo",
      context: "kind-jr2",
      timeoutSeconds: 60,
    }),
    ["--context", "kind-jr2", "--namespace", "demo", "rollout", "status", "daemonset/jr2-repo-cache", "--timeout=60s"],
  );
});

test("a read that itself fails becomes a note, never a second failure", async () => {
  const err = await rolloutFailure(mkKube({ podsFail: true }), timedOut, target);
  assert.match(err.message, /could not be listed \(Unable to connect to the server\)/);
  assert.match(err.message, /timed out waiting for the condition$/);
});

test("a pod that never started outranks the ones that came up", async () => {
  // Only a handful of pods are worth printing, so which ones is a decision. A pod with NO container
  // statuses is the kubelet never getting as far as starting it — unschedulable, still Pending —
  // which is precisely what a failed rollout is about; it must not be sorted behind the replicas
  // that are running happily just because it has no container that said "not ready".
  const running = (name: string): FakePod => ({
    metadata: { name },
    spec: { nodeName: "kind-worker", containers: [{ name: "orchestrator", image: "jr2-instance-demo:abc-amd64" }] },
    status: { phase: "Running", containerStatuses: [{ name: "orchestrator", ready: true }] },
  });
  const err = await rolloutFailure(
    mkKube({
      pods: [
        running("jr2-orchestrator-old-1"),
        running("jr2-orchestrator-old-2"),
        running("jr2-orchestrator-old-3"),
        {
          metadata: { name: "jr2-orchestrator-new-x" },
          spec: { containers: [{ name: "orchestrator", image: "jr2-instance-demo:def-amd64" }] },
          status: { phase: "Pending" },
        },
      ],
      events: [
        {
          metadata: { name: "e1" },
          type: "Warning",
          reason: "FailedScheduling",
          message: "0/3 nodes are available: 3 Insufficient memory.",
          involvedObject: { name: "jr2-orchestrator-new-x" },
        },
      ],
    }),
    timedOut,
    target,
  );
  assert.match(err.message, /pod jr2-orchestrator-new-x \(Pending\)/, "the pod that did not come up is shown");
  assert.match(err.message, /Insufficient memory/, "…with the scheduler's own words about it");
  assert.match(err.message, /1 further pod\(s\) not shown/);
});

// The BOUND on target resolution (ADR-0019), against a real child process — the only fixture that
// can witness it, because an injected `KubePort` never reaches the `execFile` where the deadline
// lives. A shim `kubectl` that sleeps stands in for a cluster whose API server accepts the
// connection and then says nothing, which is the shape a dropped SYN or a dead VPN actually takes:
// not refused, just silent. Measured before this bound existed: `--request-timeout=5s` alone bought
// a 25s command, because kubectl retries API discovery five times behind it.
test("a kubectl that never answers is killed, and the wait is bounded", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jr2-kube-shim-"));
  try {
    await writeFile(join(dir, "kubectl"), "#!/bin/sh\nsleep 600\n", { mode: 0o755 });
    // PREPENDED, not replaced: the shim must win over a real `kubectl`, while the shim itself still
    // finds `sleep`. Replacing PATH outright leaves the shim unable to run.
    const path = process.env.PATH;
    process.env.PATH = `${dir}:${path ?? ""}`;
    const started = performance.now();
    try {
      await assert.rejects(
        () => kubectlKube.readSecret({ namespace: "ns", name: "jr2-instance", key: "JR2_INSTANCE_TOKEN" }),
        /no answer after 10s/,
      );
    } finally {
      process.env.PATH = path;
    }
    const spent = Math.round(performance.now() - started);
    assert.ok(spent >= REACH_BUDGET_MS, `waited for the budget, not less (${spent}ms)`);
    assert.ok(spent < REACH_BUDGET_MS * 2, `gave up on the budget, not on the child's own clock (${spent}ms)`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ADR-0037's Kubernetes floor: 1.30, where ValidatingAdmissionPolicy is stable (ADR-0085). `jr2 up`
// reads the server's gitVersion and refuses below it — naming what it found and the floor (ADR-0046:
// the failure carries its diagnosis).
test("the Kubernetes floor: 1.30 and newer pass, whatever the distribution appends", () => {
  for (const v of ["v1.30.0", "v1.33.4", "v1.35.1-gke.1200", "v1.30.0+k3s1", "v1.40.0-eks-4f2c", "v2.0.0"]) {
    assert.equal(kubeFloorRefusal(v), undefined, v);
  }
});

test("below the floor, the refusal names the version found and the floor", () => {
  const said = kubeFloorRefusal("v1.29.2");
  assert.ok(said);
  assert.match(said, /v1\.29\.2/, "the version the server reported, verbatim");
  assert.match(said, /1\.30/, "the floor");
  assert.match(said, /ValidatingAdmissionPolicy/, "why: the mechanism that needs it");
  assert.match(said, /ADR-0037/);
  assert.ok(kubeFloorRefusal("v1.9.11"), "numeric, not lexical: 9 < 30");
});

test("the floor of a Workspace and of the Instance Custodian: 1.33, where ServiceCIDR states the Service range", () => {
  for (const v of ["v1.33.0", "v1.35.1-gke.1200", "v2.0.0"]) assert.equal(serviceCidrRefusal(v), undefined, v);
  for (const v of ["v1.30.0", "v1.32.9+k3s1"]) {
    const said = serviceCidrRefusal(v);
    assert.ok(said, v);
    assert.match(said, new RegExp(v.replace(/[.+]/g, "\\$&")), "the version the server reported");
    assert.match(said, /1\.33/, "the floor");
    assert.match(said, /ServiceCIDR/, "why: the object that states the Service range");
    assert.match(said, /ADR-0084/);
  }
});

test("a version the floor cannot read is refused by name, never passed", () => {
  const said = kubeFloorRefusal("devel");
  assert.ok(said);
  assert.match(said, /"devel"/);
});

test("podProgress: a pod that cannot start stops the wait; a pulling one does not; the check container's start is seen", () => {
  const pod = (
    phase: string,
    init: Record<string, unknown>,
    main: Record<string, unknown>,
  ): Parameters<typeof podProgress>[0] => ({
    status: {
      phase,
      initContainerStatuses: [{ name: "runtime", ...init }],
      containerStatuses: [{ name: "check", ...main }],
    },
  });
  const pulling = podProgress(
    pod(
      "Pending",
      { state: { waiting: { reason: "PodInitializing" } } },
      { state: { waiting: { reason: "ContainerCreating" } } },
    ),
    "check",
  );
  assert.deepEqual([pulling.phase, pulling.stuck, pulling.running], [undefined, undefined, false]);
  for (const reason of ["CreateContainerConfigError", "CrashLoopBackOff", "InvalidImageName"]) {
    const seen = podProgress(pod("Pending", {}, { state: { waiting: { reason } } }), "check");
    assert.equal(seen.stuck, `check: ${reason}`);
  }
  // A pull is final only when the registry says the image, or the right to it, is not there.
  const waiting = (reason: string, message?: string) =>
    podProgress(pod("Pending", {}, { state: { waiting: { reason, ...(message ? { message } : {}) } } }), "check");
  for (const message of ["manifest unknown", "pull access denied", "401 Unauthorized", "not found"]) {
    assert.equal(waiting("ErrImagePull", message).stuck, "check: ErrImagePull", message);
  }
  for (const message of ["i/o timeout", "429 Too Many Requests", "context deadline exceeded"]) {
    assert.equal(
      waiting("ImagePullBackOff", message).stuck,
      undefined,
      `a slow or limited pull comes back: ${message}`,
    );
  }
  // CreateContainerError can pass by itself (a runtime that is slow to start a container).
  assert.equal(waiting("CreateContainerError").stuck, undefined);
  const running = podProgress(pod("Running", { state: { running: {} } }, { state: { running: {} } }), "check");
  assert.deepEqual([running.stuck, running.running], [undefined, true]);
  assert.equal(podProgress(pod("Failed", {}, {}), "check").phase, "Failed");
});

/** `waitPodEnd`'s ports over a scripted pod and a fake clock: each `pod()` read is the next state,
 * the last repeated, and each sleep moves the clock. */
function scripted(
  states: Array<Parameters<typeof podProgress>[0]>,
  logs: Record<string, string | string[]> = {},
  events: Array<{ reason?: string; message?: string }> = [],
) {
  let t = 0;
  let n = 0;
  const reads: string[] = [];
  const pending: string[] = [];
  const asked: Record<string, number> = {};
  const ports: PodEndPorts = {
    pod: async () => states[Math.min(n++, states.length - 1)],
    events: async () => events,
    pending: (line) => void pending.push(line),
    logs: async (container, opts) => {
      const key = `${container}${opts.previous ? " previous" : ""}`;
      reads.push(`${key} ${opts.tailLines}`);
      const answer = logs[key] ?? "";
      // A list answers each read in turn: a read that fails first, then one that does not.
      const i = (asked[key] = (asked[key] ?? -1) + 1);
      return Array.isArray(answer) ? (answer[Math.min(i, answer.length - 1)] ?? "") : answer;
    },
    sleep: async (ms) => void (t += ms),
    now: () => t,
  };
  return { ports, reads, pending, clock: () => t };
}

const statusOf = (check: Record<string, unknown>, phase = "Pending") => ({
  status: {
    phase,
    initContainerStatuses: [{ name: "runtime", state: { terminated: { reason: "Completed" } } }],
    containerStatuses: [{ name: "check", ...check }],
  },
});

test("waitPodEnd: the run bound starts when the check container runs, and its whole log is read", async () => {
  const pulling = statusOf({ state: { waiting: { reason: "ContainerCreating" } } });
  const running = statusOf({ state: { running: {} } }, "Running");
  const { ports, reads, clock } = scripted(
    [...Array(100).fill(pulling), running, statusOf({ state: { terminated: { reason: "Completed" } } }, "Succeeded")],
    { check: "jr2.preflight model=a/b result=ok" },
  );
  // 200 s of pulls is past no bound: the start bound is 300 s, and the run bound starts later.
  const end = await waitPodEnd(ports, { container: "check", startSeconds: 300, runSeconds: 10 });
  assert.deepEqual([end.phase, end.started, end.output], ["Succeeded", true, "jr2.preflight model=a/b result=ok"]);
  assert.equal(clock(), 101 * 2000);
  assert.deepEqual(reads, ["check -1"], "the whole check log, every model's line");
});

test("waitPodEnd: a pod that never starts times out at the start bound; one that runs too long at the run bound", async () => {
  const never = scripted([statusOf({ state: { waiting: { reason: "ContainerCreating" } } })]);
  const late = await waitPodEnd(never.ports, { container: "check", startSeconds: 10, runSeconds: 999 });
  assert.deepEqual([late.phase, late.started, never.clock()], ["timeout", false, 10_000]);
  const slow = scripted([statusOf({ state: { running: {} } }, "Running")]);
  const long = await waitPodEnd(slow.ports, { container: "check", startSeconds: 999, runSeconds: 6 });
  assert.deepEqual([long.phase, long.started, slow.clock()], ["timeout", true, 6000]);
});

test("failedMount: the kubelet's texts for a missing Secret, Secret key or ConfigMap key, counted when said again", () => {
  const texts = [
    'MountVolume.SetUp failed for volume "harness-credentials" : secret "team" not found',
    'MountVolume.SetUp failed for volume "harness-credentials" : references non-existent secret key: anthropic',
    'MountVolume.SetUp failed for volume "config" : configmap references non-existent config key: harness.json',
  ];
  for (const message of texts) {
    const seen = new Map<string, string>();
    // The first sight, whatever its count: it can be a race with the objects of the same apply.
    assert.equal(failedMount([{ reason: "FailedMount", message, count: 3 }], seen), undefined, message);
    // The same event, not said again: still nothing.
    assert.equal(failedMount([{ reason: "FailedMount", message, count: 3 }], seen), undefined);
    // Said again: its count went up.
    assert.equal(failedMount([{ reason: "FailedMount", message, count: 4 }], seen), `FailedMount: ${message}`);
  }
  const seen = new Map<string, string>();
  const message = texts[0]!;
  failedMount([{ reason: "FailedMount", message, lastTimestamp: "2026-10-23T08:00:00Z" }], seen);
  assert.equal(
    failedMount([{ reason: "FailedMount", message, lastTimestamp: "2026-10-23T08:00:08Z" }], seen),
    `FailedMount: ${message}`,
    "or its lastTimestamp moved",
  );
  assert.equal(
    failedMount([{ reason: "FailedMount", message: "timed out waiting for the condition", count: 5 }], new Map()),
    undefined,
  );
});

test("failedSandbox: the runtime's reason counts from the kubelet's second try, with the last message", () => {
  const vsock = "failed to start sandbox: connect agent server: vsock: failed to connect within 10s";
  // One failure: the kubelet makes the sandbox again, and a guest that started late starts then.
  assert.equal(failedSandbox([{ reason: "FailedCreatePodSandBox", message: vsock }]), undefined);
  assert.equal(failedSandbox([{ reason: "FailedCreatePodSandBox", message: vsock, count: 1 }]), undefined);
  // Another reason never counts.
  assert.equal(failedSandbox([{ reason: "FailedMount", message: "x", count: 5 }]), undefined);
  // Two tries: one event said twice, or two events (each try's message names its own sandbox).
  assert.deepEqual(failedSandbox([{ reason: "FailedCreatePodSandBox", message: vsock, count: 2 }]), {
    tries: 2,
    message: vsock,
  });
  assert.deepEqual(
    failedSandbox([
      { reason: "FailedCreatePodSandBox", message: "second", lastTimestamp: "2026-11-30T01:22:40Z" },
      { reason: "Scheduled", message: "placed" },
      { reason: "FailedCreatePodSandBox", message: "first", lastTimestamp: "2026-11-30T01:22:20Z" },
    ]),
    { tries: 2, message: "second" },
  );
});

test("waitPodEnd: a volume that cannot mount stops the wait once the kubelet says it again", async () => {
  const creating = statusOf({ state: { waiting: { reason: "ContainerCreating" } } });
  const message =
    'MountVolume.SetUp failed for volume "harness-credentials" : references non-existent secret key: anthropic';
  let polls = 0;
  const { ports, clock } = scripted([creating]);
  ports.events = async () => [{ reason: "FailedMount", message, count: ++polls > 2 ? 2 : 1 }];
  const end = await waitPodEnd(ports, { container: "check", startSeconds: 300, runSeconds: 90 });
  assert.equal(end.phase, "stuck");
  assert.match(end.stuck ?? "", /^FailedMount: .*non-existent secret key/);
  assert.equal(clock(), 4000, "two polls of the same count, then the poll on which it went up");
});

test("waitPodEnd: each new reason a pod gives for not running is said once, for the person who waits", async () => {
  const unscheduled = {
    status: {
      phase: "Pending",
      conditions: [
        { type: "PodScheduled", status: "False", reason: "Unschedulable", message: "0/3 nodes are available" },
      ],
    },
  };
  const creating = statusOf({ state: { waiting: { reason: "ContainerCreating" } } });
  const { ports, pending } = scripted([unscheduled, unscheduled, creating, statusOf({}, "Succeeded")], {
    check: "jr2.preflight model=a/b result=ok",
  });
  await waitPodEnd(ports, { container: "check", startSeconds: 300, runSeconds: 90 });
  assert.deepEqual(pending, ["Unschedulable: 0/3 nodes are available", "check: ContainerCreating"]);
});

test("waitPodEnd: a log read that answers nothing after the pod ended is read again", async () => {
  const { ports, reads } = scripted([statusOf({}, "Succeeded")], {
    check: ["", "", "jr2.preflight model=a/b result=ok"],
  });
  const end = await waitPodEnd(ports, { container: "check", startSeconds: 300, runSeconds: 90 });
  assert.equal(end.output, "jr2.preflight model=a/b result=ok");
  assert.deepEqual(
    reads.filter((r) => r.startsWith("check")),
    ["check -1", "check -1", "check -1"],
  );
});

test("waitPodEnd: a container that crashes at its start is read for its last line before it exited", async () => {
  // The check pod's `proxy` refuses its config at its load and exits: the check container never starts, so its own
  // log is empty, and the cause is the last line of `proxy`'s last run.
  const crashing = {
    status: {
      phase: "Pending",
      initContainerStatuses: [
        {
          name: "proxy",
          restartCount: 3,
          state: { waiting: { reason: "CrashLoopBackOff" } },
          lastState: { terminated: { reason: "Error", exitCode: 1 } },
        },
      ],
      containerStatuses: [{ name: "check", state: { waiting: { reason: "PodInitializing" } } }],
    },
  };
  const line = 'jr2-proxy: secrets[0] (JR2_PROVIDER_API_KEY): host "172.22.2.164:8000" is not an exact lowercase name';
  const { ports, reads } = scripted([crashing], { "proxy previous": `${line}\n` });
  const end = await waitPodEnd(ports, { container: "check", startSeconds: 300, runSeconds: 90 });
  assert.equal(end.phase, "stuck");
  assert.equal(end.stuck, "proxy: CrashLoopBackOff (last ended Error)");
  assert.deepEqual(end.crashed, { container: "proxy", line });
  assert.ok(reads.includes("proxy previous 5"), reads.join(", "));

  // No line to read: nothing is said for it.
  const quiet = scripted([crashing]);
  assert.equal(
    (await waitPodEnd(quiet.ports, { container: "check", startSeconds: 300, runSeconds: 90 })).crashed,
    undefined,
  );
});

test("waitPodEnd: while the check container runs, its log goes to `log` on each poll", async () => {
  const running = statusOf({ state: { running: {} } }, "Running");
  const { ports } = scripted([running, running, statusOf({}, "Succeeded")], {
    check: "jr2.preflight model=a/b result=ok",
  });
  const logs: string[] = [];
  ports.log = (output) => void logs.push(output);
  await waitPodEnd(ports, { container: "check", startSeconds: 300, runSeconds: 90 });
  assert.deepEqual(logs, ["jr2.preflight model=a/b result=ok", "jr2.preflight model=a/b result=ok"]);
});

test('podPending: a pod that runs with no container waiting says nothing — not "not running yet"', () => {
  assert.equal(
    podPending({
      status: {
        phase: "Running",
        initContainerStatuses: [{ name: "runtime", state: { terminated: { reason: "Completed" } } }],
      },
    }),
    undefined,
  );
  assert.equal(podPending({ status: { phase: "Pending" } }), "Pending");
  assert.equal(
    podPending({
      status: {
        phase: "Pending",
        containerStatuses: [{ name: "check", state: { waiting: { reason: "PodInitializing" } } }],
      },
    }),
    "check: PodInitializing",
  );
});

// --- a Secret is applied server-side, and loses the annotation an older apply left (ADR-0059) -----
// A client-side apply copies the whole object, its values too, into the
// `last-applied-configuration` annotation, in plaintext. So every Secret `jr2 up` writes is applied
// server-side, and its old annotation is removed, because a server-side apply keeps it.

const secretOf = (name: string, stringData: Record<string, string>, data?: Record<string, string>) => ({
  apiVersion: "v1",
  kind: "Secret",
  metadata: { name, namespace: "ns", labels: { "jr2.dev/instance": "i" } },
  type: "Opaque",
  stringData,
  ...(data ? { data } : {}),
});
const deployment = { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "d", namespace: "ns" } };

test("splitSecrets: a List's Secrets go apart, their stringData in data, and the rest stays as it was", () => {
  const list = JSON.stringify({
    apiVersion: "v1",
    kind: "List",
    items: [secretOf("jr2-instance", { JR2_INSTANCE_TOKEN: "tok" }, { kept: "a2VwdA==" }), deployment],
  });
  const { secrets, identities, rest } = splitSecrets(list);
  const [secret] = JSON.parse(secrets!).items;
  assert.equal(secret.stringData, undefined, "stringData is write-only: a server-side apply would not own its keys");
  assert.deepEqual(secret.data, { kept: "a2VwdA==", JR2_INSTANCE_TOKEN: Buffer.from("tok").toString("base64") });
  assert.deepEqual(secret.metadata.labels, { "jr2.dev/instance": "i" });
  assert.deepEqual(JSON.parse(identities!).items, [
    { apiVersion: "v1", kind: "Secret", metadata: { name: "jr2-instance", namespace: "ns" } },
  ]);
  assert.ok(!identities!.includes("tok") && !identities!.includes("a2VwdA"), "the names alone, never a value");
  assert.deepEqual(JSON.parse(rest!).items, [deployment]);
});

test("splitSecrets: a stringData key wins over the same data key, as the API server merges them", () => {
  const { secrets } = splitSecrets(JSON.stringify(secretOf("s", { k: "new" }, { k: "b2xk" })));
  assert.deepEqual(JSON.parse(secrets!).items[0].data, { k: Buffer.from("new").toString("base64") });
});

test("splitSecrets: a manifest with no Secret, and one that is not JSON, pass as they were", () => {
  const json = JSON.stringify({ apiVersion: "v1", kind: "List", items: [deployment] });
  assert.deepEqual(splitSecrets(json), { rest: json });
  const yaml = "apiVersion: v1\nkind: Namespace\nmetadata:\n  name: x\n";
  assert.deepEqual(splitSecrets(yaml), { rest: yaml });
});

test("the one manifest jr2 up applies as YAML, the operator's, holds no Secret", async () => {
  const yaml = await readFile(new URL("../manifests/operator.yaml", import.meta.url), "utf8");
  assert.ok(!/^kind:\s*Secret\s*$/m.test(yaml), "a Secret there would be applied client-side");
});

test("the shipped operator manifest is the kustomize output of packages/operator/config/default (`just operator-manifest`)", async (t) => {
  // A Go change of a kind or of the operator's rights reaches jr2 up only through this file: a stale file installs a
  // CRD and rights for a kind that nothing serves, and `jr2 cluster remove` deletes by it (ADR-0001).
  const which = spawnSync("kubectl", ["version", "--client"], { encoding: "utf8" });
  if (which.error !== undefined || which.status !== 0) {
    t.skip("no kubectl on this host: the check needs `kubectl kustomize`");
    return;
  }
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const built = spawnSync("kubectl", ["kustomize", join(root, "packages/operator/config/default")], {
    encoding: "utf8",
    maxBuffer: 64 << 20,
  });
  assert.equal(built.status, 0, built.stderr);
  const shipped = await readFile(new URL("../manifests/operator.yaml", import.meta.url), "utf8");
  assert.ok(shipped === built.stdout, "packages/cli/manifests/operator.yaml is stale: run `just operator-manifest`");
});

/** A shim `kubectl` that records each call's argv and stdin, then exits 0 — or 1 for the verb
 * `failVerb`, with a reason on stderr. */
async function recordedKubectl(
  run: () => Promise<void>,
  failVerb?: string,
): Promise<Array<{ argv: string[]; stdin: string }>> {
  const dir = await mkdtemp(join(tmpdir(), "jr2-kube-apply-"));
  const log = join(dir, "calls");
  try {
    await writeFile(
      join(dir, "kubectl"),
      `#!/bin/sh\n{ printf 'ARGV'; for a in "$@"; do printf '\\t%s' "$a"; done; printf '\\n'; case "$*" in *'-f -'*) cat;; esac; printf '\\nEND\\n'; } >> '${log}'\n` +
        (failVerb
          ? `for a in "$@"; do [ "$a" = '${failVerb}' ] && { echo 'forbidden: cannot patch' >&2; exit 1; }; done\nexit 0\n`
          : ""),
      { mode: 0o755 },
    );
    const path = process.env.PATH;
    process.env.PATH = `${dir}:${path ?? ""}`;
    try {
      await run();
    } finally {
      process.env.PATH = path;
    }
    const text = await readFile(log, "utf8").catch(() => "");
    return text
      .split("\nEND\n")
      .filter((c) => c.startsWith("ARGV"))
      .map((c) => {
        const [head, ...body] = c.split("\n");
        return { argv: head!.split("\t").slice(1), stdin: body.join("\n") };
      });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("kubectlAdmin.apply: the Secrets go server-side as jr2, lose the old annotation, and only then the rest goes client-side", async () => {
  const list = JSON.stringify({
    apiVersion: "v1",
    kind: "List",
    items: [secretOf("jr2-held-secrets-instance", { ANTHROPIC_API_KEY: "sk-held-value" }), deployment],
  });
  const calls = await recordedKubectl(() => kubectlAdmin.apply({ manifest: list, context: "kind-x" }));
  assert.deepEqual(
    calls.map((c) => c.argv),
    [
      ["--context", "kind-x", "apply", "--server-side", "--force-conflicts", "--field-manager=jr2", "-f", "-"],
      ["--context", "kind-x", "annotate", "--overwrite", "-f", "-", `${LAST_APPLIED}-`],
      ["--context", "kind-x", "apply", "-f", "-"],
    ],
  );
  const encoded = Buffer.from("sk-held-value").toString("base64");
  assert.ok(calls[0]!.stdin.includes(encoded), "the value goes on stdin");
  assert.ok(!calls[0]!.stdin.includes('"stringData"'));
  assert.ok(!calls[0]!.stdin.includes('"Deployment"'), "the Secrets alone go server-side");
  assert.ok(calls[1]!.stdin.includes('"jr2-held-secrets-instance"'), "the annotation goes from that Secret");
  for (const c of calls.slice(1)) {
    assert.ok(!c.stdin.includes(encoded) && !c.stdin.includes("sk-held-value"), "no value after the first call");
  }
  assert.ok(!calls[2]!.stdin.includes('"Secret"'), "no Secret is applied client-side");
  for (const c of calls) {
    assert.ok(!c.argv.some((a) => a.includes("sk-held-value") || a.includes(encoded)), "never a value in argv");
  }
});

test("kubectlAdmin.apply: a manifest with no Secret is one apply, server-side only when asked", async () => {
  const one = JSON.stringify(deployment);
  const plain = await recordedKubectl(() => kubectlAdmin.apply({ manifest: one }));
  assert.deepEqual(
    plain.map((c) => c.argv),
    [["apply", "-f", "-"]],
  );
  assert.equal(plain[0]!.stdin, one, "as it was given");
  const server = await recordedKubectl(() => kubectlAdmin.apply({ manifest: one, serverSide: true }));
  assert.deepEqual(
    server.map((c) => c.argv),
    [["apply", "--server-side", "--force-conflicts", "--field-manager=jr2", "-f", "-"]],
  );
});

test("kubectlAdmin.apply: a fallback that cannot remove the annotation is one warning that names the Secrets, and the rest is still applied", async () => {
  const list = JSON.stringify({
    apiVersion: "v1",
    kind: "List",
    items: [
      secretOf("jr2-instance", { JR2_INSTANCE_TOKEN: "tok" }),
      secretOf("jr2-held-ca", { "ca.key": "k" }),
      deployment,
    ],
  });
  const warned: string[] = [];
  const calls = await recordedKubectl(
    () => kubectlAdmin.apply({ manifest: list, warn: (line) => warned.push(line) }),
    "annotate",
  );
  assert.equal(calls.length, 3, "the apply goes on after the fallback fails");
  assert.deepEqual(calls[2]!.argv, ["apply", "-f", "-"]);
  assert.equal(warned.length, 1);
  assert.match(
    warned[0]!,
    /^warning: the kubectl\.kubernetes\.io\/last-applied-configuration annotation was not removed from Secret jr2-instance, jr2-held-ca \(.*forbidden: cannot patch\)/,
  );
  assert.ok(!warned[0]!.includes("tok") && !warned[0]!.includes(Buffer.from("tok").toString("base64")), "no value");
});

// --- a new namespace -----------------------------------------------------------------------------

test("ensureNamespace waits for the ServiceAccount default of a new namespace, because the API refuses each pod there until it is made", async () => {
  // Directly after `kind create cluster`, `jr2 cluster init` made jr2-system and then a pod in it, and the API refused
  // the pod: `error looking up service account jr2-system/default`.
  const calls: string[] = [];
  let reads = 0;
  const kube = {
    getJson: async (o: { kind: string; name: string; namespace?: string }) => {
      calls.push(`get ${o.kind} ${o.namespace ?? ""}/${o.name}`);
      if (o.kind === "namespace") return undefined;
      return ++reads >= 3 ? { metadata: { name: "default" } } : undefined;
    },
    create: async () => {
      calls.push("create namespace");
      return {};
    },
  } as unknown as Pick<KubeAdmin, "getJson" | "create">;
  await ensureNamespace(kube, "jr2-system", { context: "kind-jr2", pollMs: 0 });
  assert.deepEqual(calls, [
    "get namespace /jr2-system",
    "create namespace",
    "get serviceaccount jr2-system/default",
    "get serviceaccount jr2-system/default",
    "get serviceaccount jr2-system/default",
  ]);
});

test("a namespace with no ServiceAccount default after the bound is a refusal that names the cause", async () => {
  let t = 0;
  const kube = { getJson: async () => undefined } as unknown as Pick<KubeAdmin, "getJson">;
  await assert.rejects(
    awaitDefaultServiceAccount(kube, "jr2-system", { timeoutMs: 5_000, pollMs: 0, now: () => (t += 1_000) }),
    /the namespace jr2-system has no ServiceAccount default after 5s, and the API refuses each pod there/,
  );
});

test("kubectlAdmin.createObject: one create that prints the stored object, and a name that is taken throws", async () => {
  const manifest = '{"kind":"Pod"}';
  let calls = await recordedKubectl(
    // The shim prints no object.
    () => assert.rejects(kubectlAdmin.createObject({ manifest, context: "kind-x" }), /JSON/),
  );
  assert.deepEqual(calls[0]!.argv, ["--context", "kind-x", "create", "-o", "json", "-f", "-"]);
  assert.equal(calls[0]!.stdin.trim(), manifest);
  calls = await recordedKubectl(() => assert.rejects(kubectlAdmin.createObject({ manifest }), /forbidden/), "create");
});

test("kubectlAdmin.patchMeta: one merge patch, on the condition of the version that was read", async () => {
  const patch = {
    kind: "node",
    name: "n1",
    resourceVersion: "7",
    labels: { "fence.proof.jr2.dev.node-restriction.kubernetes.io/kata-jr2": "full", gone: null },
    annotations: { "jr2.dev/proofs": "{}" },
    context: "kind-x",
  };
  let got: unknown;
  const calls = await recordedKubectl(async () => {
    got = await kubectlAdmin.patchMeta(patch);
  });
  assert.equal(got, "patched");
  assert.equal(calls.length, 1);
  const { argv } = calls[0]!;
  assert.deepEqual(argv.slice(0, 7), ["--context", "kind-x", "patch", "node", "n1", "--type=merge", "-p"]);
  assert.deepEqual(JSON.parse(argv[7]!), {
    metadata: { resourceVersion: "7", labels: patch.labels, annotations: patch.annotations },
  });
  await recordedKubectl(() => assert.rejects(kubectlAdmin.patchMeta(patch), /forbidden: cannot patch/), "patch");
});
