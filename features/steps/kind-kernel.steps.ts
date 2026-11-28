// The kernel boundary of a Sandbox (ADR-0085), as the tier sees it from outside the pod. In the Kata case (`@kvm`, a
// cluster whose node has KVM) the Sandbox's pod is one VM on jr2's RuntimeClass: its containers run on the guest's
// kernel, its folders on disk are block devices of the guest, the pod's seccomp profile holds there, and its Repo cache
// is a folder of the read-only view on the node. In the node's-kernel case (`@nokvm`, `just e2e-kind-nokvm`) the pod is
// regular containers on the node's kernel, and `jr2 up` warns at each converge.

import { Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { kubectl, sandboxPodOf, toolResultWith, waitForAttached } from "./kind.steps.ts";
import type { E2EWorld } from "./world.ts";

/** jr2's RuntimeClass (`packages/cli/src/kata-install.ts`). */
const KATA_RUNTIME_CLASS = "kata-jr2";

type PodJson = {
  spec: {
    nodeName?: string;
    runtimeClassName?: string;
    overhead?: Record<string, string>;
    containers: Array<{ name: string }>;
    volumes?: Array<{ name: string; hostPath?: { path: string; type?: string }; emptyDir?: unknown }>;
  };
};

async function podOf(world: E2EWorld): Promise<{ name: string; pod: PodJson; nodeKernel: string }> {
  const name = await sandboxPodOf(world);
  const pod = JSON.parse(await kubectl(world, ["get", "pod", name, "-o", "json"])) as PodJson;
  assert.ok(pod.spec.nodeName, "the Sandbox pod has a node");
  const nodeKernel = (
    await kubectl(world, ["get", "node", pod.spec.nodeName, "-o", "jsonpath={.status.nodeInfo.kernelVersion}"])
  ).trim();
  assert.ok(nodeKernel, "the node reports its kernel");
  return { name, pod, nodeKernel };
}

const inContainer = (world: E2EWorld, pod: string, container: string, script: string): Promise<string> =>
  kubectl(world, ["exec", pod, "-c", container, "--", "sh", "-c", script]);

/** The mount on `path` in /proc/self/mounts: its source and its file system type. */
function mountOf(mounts: string, path: string): { source: string; type: string; options: string } | undefined {
  let found: { source: string; type: string; options: string } | undefined;
  for (const line of mounts.split("\n")) {
    const [source, target, type, options] = line.split(" ");
    if (target === path && source !== undefined && type !== undefined) found = { source, type, options: options ?? "" };
  }
  return found;
}

Then("jr2 up printed the Isolation case {string}", function (this: E2EWorld, which: string): void {
  const said = `${this.last?.stdout ?? ""}${this.last?.stderr ?? ""}`;
  if (which === "a kernel of its own") {
    assert.match(
      said,
      /\nisolation: a kernel of its own — each Sandbox runs on jr2's RuntimeClass kata-jr2, on the Sandbox node/,
    );
  } else if (which === "the node's kernel") {
    assert.match(
      said,
      /\nwarning: isolation: the node's kernel — no Sandbox node has KVM, so each Sandbox is a pod of regular containers that shares the kernel of its node, with no kernel boundary; the Fence still holds \(ADR-0085\):\n/,
    );
  } else {
    assert.fail(`no Isolation case "${which}"`);
  }
});

Then("the run's Sandbox runs on a kernel of its own", { timeout: 120_000 }, async function (this: E2EWorld) {
  const { name, pod, nodeKernel } = await podOf(this);
  // One VM on jr2's RuntimeClass, whose overhead the scheduler counts on top of the Size.
  assert.equal(pod.spec.runtimeClassName, KATA_RUNTIME_CLASS, "the Sandbox pod is on jr2's RuntimeClass");
  assert.ok(pod.spec.overhead?.memory && pod.spec.overhead.cpu, "the RuntimeClass's overhead is on the pod");
  // Each container runs on the guest's kernel, one for the pod, not on the node's.
  const kernels = new Set<string>();
  for (const c of pod.spec.containers) {
    // A container whose image has no shell (a User Container may have none) is not read.
    const k = await inContainer(this, name, c.name, "uname -r").catch(() => undefined);
    if (k !== undefined) kernels.add(k.trim());
  }
  assert.equal(kernels.size, 1, `each container runs on one kernel, got ${[...kernels].join(", ")}`);
  const [guest] = kernels;
  assert.notEqual(guest, nodeKernel, `the Sandbox runs on the guest's kernel, not the node's ${nodeKernel}`);
  // The pod's seccomp profile holds in the guest (jr2's handler: disable_guest_seccomp = false).
  const status = await inContainer(this, name, "harness", "grep '^Seccomp:' /proc/self/status");
  assert.match(status, /^Seccomp:\s+2$/m, "the Harness container's processes have the seccomp mode 2");
  // Its folders on disk are block devices of the guest, not virtio-fs shares of the node (block-plain).
  const mounts = await inContainer(this, name, "harness", "cat /proc/self/mounts");
  for (const path of ["/work", "/run/jr2/harness"]) {
    const m = mountOf(mounts, path);
    assert.ok(m, `${path} is mounted`);
    assert.match(m.source, /^\/dev\//, `${path} is a block device of the guest, got ${m.source} (${m.type})`);
    assert.equal(m.type, "ext4", `${path} is ext4 on a block device`);
  }
  // The Harness made its folders in its Harness folder: the conversations, the shell socket, the output.
  const folders = await inContainer(this, name, "harness", "ls /run/jr2/harness");
  for (const folder of ["conversations", "output", "shell"]) {
    assert.ok(folders.split(/\s+/).includes(folder), `the Harness folder holds ${folder}, got: ${folders.trim()}`);
  }
  // The Repo cache is a folder of the read-only view on the node, with the type Directory, read-only in the pod.
  const repos = (pod.spec.volumes ?? []).filter((v) => v.name.startsWith("repo-"));
  assert.ok(repos.length > 0, "the Sandbox mounts a Repo cache");
  for (const v of repos) {
    assert.equal(v.hostPath?.path, `/var/lib/jr2/${this.namespace}/view/${v.name.slice("repo-".length)}`);
    assert.equal(v.hostPath?.type, "Directory");
    const m = mountOf(mounts, `/repos/${v.name.slice("repo-".length)}`);
    assert.ok(m, `the Repo cache ${v.name} is mounted`);
    assert.match(m.options, /(^|,)ro(,|$)/, `the Repo cache ${v.name} is read-only in the pod`);
  }
});

Then("the run's Sandbox shares the node's kernel", { timeout: 120_000 }, async function (this: E2EWorld) {
  const { name, pod, nodeKernel } = await podOf(this);
  assert.equal(pod.spec.runtimeClassName, undefined, "the Sandbox pod names no RuntimeClass");
  const guest = (await inContainer(this, name, "harness", "uname -r")).trim();
  assert.equal(guest, nodeKernel, "the Sandbox runs on the node's kernel");
  const status = await inContainer(this, name, "harness", "grep '^Seccomp:' /proc/self/status");
  assert.match(status, /^Seccomp:\s+2$/m, "the pod's seccomp profile holds on the node's kernel too");
});

// ---- the memory guard in the guest (ADR-0061, ADR-0085) -----------------------------------------------------------

/** The Harness's own node on the runtime volume (ADR-0037). */
const RUNTIME_NODE = "/opt/jr2/bin/node";

When("the Agent's bash allocates memory past its limit", async function (this: E2EWorld): Promise<void> {
  await waitForAttached(this);
  assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
  // Anonymous memory in 16 MiB steps, each page written, until something ends the process.
  await this.provider.release("bash", {
    command: `${RUNTIME_NODE} -e 'const a=[];for(;;){a.push(Buffer.alloc(16<<20,1))}'; ` + `echo "HOG-ENDED code=$?"`,
  });
});

When("a later bash call of the Agent prints {string}", async function (this: E2EWorld, text: string): Promise<void> {
  assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
  await this.provider.release("bash", { command: `echo ${text}` });
});

Then("the Agent's bash printed {string}", { timeout: 360_000 }, async function (this: E2EWorld, text: string) {
  assert.ok((await toolResultWith(this, text)).includes(text));
});

Then(
  "the guard in the guest ended the hog, and the Harness lives",
  { timeout: 360_000 },
  async function (this: E2EWorld): Promise<void> {
    const said = await toolResultWith(this, "killed: memory limit");
    assert.match(said, /killed: memory limit \(peak .* of .*\)/, `the bash call says the guard ended it: ${said}`);
    const name = await sandboxPodOf(this);
    const pod = JSON.parse(await kubectl(this, ["get", "pod", name, "-o", "json"])) as {
      status: { containerStatuses?: Array<{ name: string; restartCount: number; lastState?: unknown }> };
    };
    const harness = pod.status.containerStatuses?.find((c) => c.name === "harness");
    assert.equal(harness?.restartCount, 0, `the Harness container did not restart: ${JSON.stringify(harness)}`);
    // The VM is sized from the Size: the guest has the Harness's whole share and more, so the guard, at the container's
    // limit, acts before the guest's OOM killer.
    const facts = await inContainer(
      this,
      name,
      "harness",
      "cat /sys/fs/cgroup/memory.max; sed -n 's/^MemTotal: *\\([0-9]*\\) kB/\\1/p' /proc/meminfo; " +
        "sed -n 's/^\\(oom\\|oom_kill\\) //p' /sys/fs/cgroup/memory.events | tr '\\n' ' '",
    );
    const [max, memTotalKb, events] = facts.trim().split("\n");
    console.log(
      `guard: ${said
        .trim()
        .split("\n")
        .find((l) => l.includes("killed: memory limit"))}`,
    );
    console.log(`guard: harness memory.max ${max}, guest MemTotal ${memTotalKb} kB, events (oom oom_kill) ${events}`);
    assert.equal(Number(max), 2 * 2 ** 30, "the Harness container's limit is the whole Size (no other seat)");
    assert.ok(Number(memTotalKb) * 1024 > Number(max), "the guest has more memory than the Harness's limit");
  },
);

When("the Agent's bash fills \\/dev\\/shm", async function (this: E2EWorld): Promise<void> {
  assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
  // The Harness container's /dev/shm counts in its memory (ADR-0060). In the guest it is the guest's own tmpfs, of about
  // half the guest's memory: the write ends at that size. The probe removes its file after it.
  await this.provider.release("bash", {
    command:
      "dd if=/dev/zero of=/dev/shm/jr2-fill bs=16M count=200 2>&1; " +
      "echo \"SHM-FILL size_kb=$(df -k /dev/shm | awk 'NR==2{print $2}')\"; rm -f /dev/shm/jr2-fill",
  });
});

Then(
  "a full \\/dev\\/shm in the guest is ENOSPC, and the Harness lives",
  { timeout: 360_000 },
  async function (this: E2EWorld): Promise<void> {
    const said = await toolResultWith(this, "SHM-FILL ");
    assert.match(said, /No space left on device/, `the write ended with ENOSPC: ${said}`);
    const copied = /^(\d+) bytes/m.exec(said)?.[1];
    const size = /SHM-FILL size_kb=(\d+)/.exec(said)?.[1];
    console.log(`shm: wrote ${copied} bytes into a /dev/shm of ${size} kB before ENOSPC`);
    const name = await sandboxPodOf(this);
    const pod = JSON.parse(await kubectl(this, ["get", "pod", name, "-o", "json"])) as {
      status: { containerStatuses?: Array<{ name: string; restartCount: number }> };
    };
    const harness = pod.status.containerStatuses?.find((c) => c.name === "harness");
    assert.equal(harness?.restartCount, 0, `the Harness container did not restart: ${JSON.stringify(harness)}`);
  },
);
