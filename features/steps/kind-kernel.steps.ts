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
  // The Harness container's /dev/shm counts in its memory (ADR-0060). In the guest it is a tmpfs with no size of its own,
  // full at about half the guest's memory: the write ends at that size. The probe removes its file after it.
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

// ---- what the Harness keeps of a memory kill (ADR-0061, ADR-0062) --------------------------------------------------

/** The kills that the Sandbox's Harness keeps for `GET /memory-kills`: its file beside the conversations, as the
 * Orchestrator reads it through that route. */
async function keptKills(world: E2EWorld, pod: string): Promise<Array<Record<string, unknown>>> {
  const out = await inContainer(
    world,
    pod,
    "harness",
    'cat "$JR2_CONVERSATIONS_DIR/memory-kills.jsonl" 2>/dev/null; true',
  );
  return out
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** How long a kernel kill waits for a kill of the guard before the guard reports it alone (`FOLD_MS` of
 * `packages/harness/src/memory-guard.ts`), with room for the poll. */
const FOLD_WAIT_MS = 3_000;

Then("the Harness keeps one kill, the guard's, with its peak", { timeout: 60_000 }, async function (this: E2EWorld) {
  const pod = await sandboxPodOf(this);
  // Past the time in which a kernel kill of the same spike is folded into the guard's: one spike, one report.
  await new Promise((resolve) => setTimeout(resolve, FOLD_WAIT_MS));
  const kills = await keptKills(this, pod);
  console.log(`kept kills: ${JSON.stringify(kills)}`);
  assert.equal(kills.length, 1, `the guard's kill is kept once: ${JSON.stringify(kills)}`);
  assert.match(String(kills[0]!.peak), /^\d+(\.\d+)?(Mi|Gi)$/, "a kill of the guard has its peak");
  assert.equal(kills[0]!.limit, "2Gi");
  assert.equal(kills[0]!.processes, undefined, "a kill of the guard is no kernel kill");
});

// ---- a kernel memory kill in the guest (ADR-0061, ADR-0085) --------------------------------------------------------

type ContainerStatus = { name: string; restartCount: number; lastState?: { terminated?: unknown } };

/** The Harness container's memory.events counters and its memory.oom.group, as the guest's kernel keeps them. */
async function oomFacts(
  world: E2EWorld,
  pod: string,
): Promise<{ oomKill: number; oomGroupKill: number; oomGroup: string }> {
  const out = await inContainer(
    world,
    pod,
    "harness",
    "sed -n 's/^\\(oom_kill\\|oom_group_kill\\) //p' /sys/fs/cgroup/memory.events | tr '\\n' ' '; " +
      "echo; cat /sys/fs/cgroup/memory.oom.group",
  );
  const [events = "", oomGroup = ""] = out.trim().split("\n");
  const [oomKill, oomGroupKill] = events.trim().split(/\s+/).map(Number);
  assert.ok(Number.isFinite(oomKill) && Number.isFinite(oomGroupKill), `memory.events reads: ${out}`);
  return { oomKill: oomKill!, oomGroupKill: oomGroupKill!, oomGroup: oomGroup.trim() };
}

When(
  "the Agent's bash passes its limit with memory that the guard does not read",
  { timeout: 120_000 },
  async function (this: E2EWorld): Promise<void> {
    await waitForAttached(this);
    assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
    const before = await oomFacts(this, await sandboxPodOf(this));
    assert.equal(before.oomKill, 0, "no kernel kill in the Harness container before the spike");
    this.oomKillBefore = before.oomKill;
    // Buffers of 1 GiB, one byte written in each 2 MiB: each write costs a page of data (anon) and a page of page table,
    // which the cgroup charges and the guard does not read. In the guest this passes the limit in about a second, with
    // anon + shmem at about half of it (measured in a pod on kata-jr2 with a reader of memory.stat every 15 ms: 50 %).
    await this.provider.release("bash", {
      command:
        `${RUNTIME_NODE} -e 'const a=[];for(;;){const b=Buffer.alloc(1<<30);` +
        `for(let o=0;o<b.length;o+=2<<20)b[o]=1;a.push(b)}'; echo "SPIKE-ENDED code=$?"`,
    });
  },
);

Then(
  "the guest's kernel ended the one process, and the Harness lives",
  { timeout: 360_000 },
  async function (this: E2EWorld): Promise<void> {
    const said = await toolResultWith(this, "SPIKE-ENDED ");
    // The model reads the exit code of the killed process, and the shell of the call lived to print it.
    assert.match(said, /SPIKE-ENDED code=137/, `the spike ended by SIGKILL, and its shell lived: ${said}`);
    // The guard did not fire: the call has no text of the guard, so the Harness holds no kill to tell.
    assert.doesNotMatch(said, /killed: memory limit/, `the guard did not act; the kernel did: ${said}`);
    const name = await sandboxPodOf(this);
    const after = await oomFacts(this, name);
    // One kernel kill of one process: no group kill, because Kata's agent sets no memory.oom.group.
    assert.equal(after.oomGroup, "0", "memory.oom.group is 0 in the guest");
    assert.equal(after.oomKill, (this.oomKillBefore ?? 0) + 1, "the guest's kernel killed one process");
    assert.equal(after.oomGroupKill, 0, "the guest's kernel killed no group");
    const pod = JSON.parse(await kubectl(this, ["get", "pod", name, "-o", "json"])) as {
      status: { containerStatuses?: ContainerStatus[] };
    };
    const harness = pod.status.containerStatuses?.find((c) => c.name === "harness");
    assert.equal(harness?.restartCount, 0, `the Harness container did not restart: ${JSON.stringify(harness)}`);
    assert.equal(harness?.lastState?.terminated, undefined, "the Harness container has no last end");
    // The Sandbox publishes no last end of the Harness, so no `memory limit` fault comes from this kill (layer 5 reads a
    // last end `OOMKilled`): the Harness lives to report it itself (below).
    const sb = JSON.parse(await kubectl(this, ["get", "sandbox", "-l", `jr2.dev/run=${this.runId}`, "-o", "json"])) as {
      items: Array<{ status?: { harness?: { lastTerminated?: unknown } } }>;
    };
    assert.equal(sb.items.length, 1, "the run has one Sandbox");
    assert.equal(sb.items[0]!.status?.harness?.lastTerminated, undefined, "the Sandbox publishes no last end");
    console.log(
      `kernel kill: the bash call got: ${JSON.stringify(said.trim().slice(-300))}; memory.events oom_kill ` +
        `${this.oomKillBefore} -> ${after.oomKill}, oom_group_kill ${after.oomGroupKill}, memory.oom.group ` +
        `${after.oomGroup}; Harness restartCount ${harness?.restartCount}; Sandbox lastTerminated none`,
    );
  },
);

Then(
  "the Harness keeps one kill, the kernel's, of one process",
  { timeout: 60_000 },
  async function (this: E2EWorld): Promise<void> {
    const pod = await sandboxPodOf(this);
    // The guard counts the kernel's kill and reports it once no kill of its own came within FOLD_MS. Silence fails here.
    let kills: Array<Record<string, unknown>> = [];
    for (const deadline = Date.now() + 30_000; Date.now() < deadline; ) {
      kills = await keptKills(this, pod);
      if (kills.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    console.log(`kept kills: ${JSON.stringify(kills)}`);
    assert.equal(kills.length, 1, `the Harness keeps the kernel's kill, once: ${JSON.stringify(kills)}`);
    const [kill] = kills;
    assert.equal(kill!.processes, 1, "the kernel killed one process");
    assert.equal(kill!.limit, "2Gi", "the limit is the Harness container's");
    assert.equal(kill!.peak, undefined, "the guard read no peak: it did not act");
    assert.deepEqual(kill!.told, [], "no bash call told it: the guard cannot say whose process it was");
  },
);

/** The notice of a kernel kill of one process during the coder's Turn (`packages/harness/src/briefing.ts`). */
const KERNEL_KILL_NOTICE =
  "Notice: the kernel killed one process in the Sandbox at its memory limit of 2Gi during `coder`'s Turn. " +
  "jr2 cannot say which process it was. This kill did not end the other processes, and /dev/shm was not cleared.";

Then(
  "the Agent was told in its Turn that the kernel killed one process",
  { timeout: 120_000 },
  async function (this: E2EWorld): Promise<void> {
    assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
    // The open Turn hears a Workspace notice at its next step boundary (ADR-0062): a request to the model after the kill.
    const quoted = JSON.stringify(KERNEL_KILL_NOTICE).slice(1, -1);
    for (const deadline = Date.now() + 90_000; Date.now() < deadline; ) {
      const told = this.provider.calls.filter((c) => c.raw.includes(quoted));
      if (told.length > 0) {
        console.log(`notice: ${told.length} request(s) to the model held: ${KERNEL_KILL_NOTICE}`);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    assert.fail(`no request to the model held the notice of the kernel kill: ${KERNEL_KILL_NOTICE}`);
  },
);
