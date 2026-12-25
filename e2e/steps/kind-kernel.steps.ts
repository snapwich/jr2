// The kernel boundary of a Sandbox (ADR-0085), as the tier sees it from outside the pod. In the Kata case (`@kvm`, a
// cluster whose node has KVM) the Sandbox's pod is one VM on jr2's RuntimeClass: its containers run on the guest's
// kernel, its folders on disk are block devices of the guest, the pod's seccomp profile holds there, and it mounts no
// folder of its node. In the node's-kernel case (`@nokvm`, `just e2e-kind-nokvm`) the pod is
// regular containers on the node's kernel, and `jr2 up` warns at each converge.

import { Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { kernelKillNotice } from "../lib/kernel-notice.ts";
import { workspaceView, type WorkspaceView } from "@jr2/orchestrator/internal";
import { kubectl, SANDBOX_CONTAINER, sandboxPodOf, toolResultWith, waitForAttached } from "./kind.steps.ts";
import type { E2EWorld } from "./world.ts";

/** jr2's RuntimeClass (`packages/cli/src/converge/kata-install.ts`). */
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
    // `jr2 up` installs no Kata, so the warning names what the Sandbox nodes lack (jr2's Kata) and the command that
    // gives a kernel of its own on a node with KVM; the line under it names the node and what jr2's read of it found:
    // the tier's node has a /dev/kvm that is not the KVM device (e2e/clusters/kind-nokvm.yaml).
    const lines = said.split("\n");
    const at = lines.findIndex((l) => l.startsWith("warning: isolation: the node's kernel"));
    const shown = `the converge's lines of the case:\n${lines.slice(Math.max(at, 0), at + 4).join("\n")}`;
    assert.match(
      lines[at] ?? "",
      /^warning: isolation: the node's kernel — no Sandbox node has Kata with jr2's handler, so each Sandbox is a pod of regular containers that shares the kernel of its node, with no kernel boundary; the Fence still holds\. `jr2 cluster init` gives each Sandbox a kernel of its own on a node with KVM \(ADR-0085\):$/,
      shown,
    );
    assert.match(lines[at + 1] ?? "", /^ {2}\S+: \/dev\/kvm on the node is not a character device$/, shown);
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
  const status = await inContainer(this, name, "sandbox", "grep '^Seccomp:' /proc/self/status");
  assert.match(status, /^Seccomp:\s+2$/m, "the Sandbox container's processes have the seccomp mode 2");
  // Its folders on disk are block devices of the guest, not virtio-fs shares of the node (block-plain): /work, and
  // the fallback seat's HOME of the tier's image, which states no USER (ADR-0037).
  const mounts = await inContainer(this, name, "sandbox", "cat /proc/self/mounts");
  for (const path of ["/work", "/home/jr2"]) {
    const m = mountOf(mounts, path);
    assert.ok(m, `${path} is mounted`);
    assert.match(m.source, /^\/dev\//, `${path} is a block device of the guest, got ${m.source} (${m.type})`);
    assert.equal(m.type, "ext4", `${path} is ext4 on a block device`);
  }
  // A Sandbox mounts no folder of its node: its clone comes over the network (ADR-0051).
  const hostPaths = (pod.spec.volumes ?? []).filter((v) => v.hostPath !== undefined).map((v) => v.name);
  assert.deepEqual(hostPaths, [], "the Sandbox pod has no hostPath volume");
});

Then("the run's Sandbox shares the node's kernel", { timeout: 120_000 }, async function (this: E2EWorld) {
  const { name, pod, nodeKernel } = await podOf(this);
  assert.equal(pod.spec.runtimeClassName, undefined, "the Sandbox pod names no RuntimeClass");
  const guest = (await inContainer(this, name, "sandbox", "uname -r")).trim();
  assert.equal(guest, nodeKernel, "the Sandbox runs on the node's kernel");
  const status = await inContainer(this, name, "sandbox", "grep '^Seccomp:' /proc/self/status");
  assert.match(status, /^Seccomp:\s+2$/m, "the pod's seccomp profile holds on the node's kernel too");
});

// ---- the memory guard in the guest (ADR-0061, ADR-0085) -----------------------------------------------------------

/** The Sandbox Image's own node, on its PATH: jr2 brings no node into a Sandbox (ADR-0037). The tier's image is
 * `node:24-slim` (`e2e/kind-instance/images/default`). */
const IMAGE_NODE = "node";

/** The run's one Workspace object, by the Orchestrator's own reader. */
async function workspaceOf(world: E2EWorld): Promise<WorkspaceView> {
  const out = JSON.parse(
    await kubectl(world, ["get", "workspaces.jr2.dev", "-l", `jr2.dev/run=${world.runId}`, "-o", "json"]),
  ) as { items?: unknown[] };
  const views = (out.items ?? []).map((o) => workspaceView(o)).filter((v): v is WorkspaceView => v !== undefined);
  assert.equal(views.length, 1, `the run has one Workspace object (${JSON.stringify(views.map((v) => v.name))})`);
  return views[0]!;
}

/** The Custodian pod of the run's Workspace: its `harness` container is the Harness (ADR-0068). */
async function custodianPodOf(world: E2EWorld): Promise<string> {
  const name = (await workspaceOf(world)).custodian.pod?.name;
  assert.ok(name, "the Workspace object names its Custodian pod");
  return name;
}

When("the Agent's bash allocates memory past its limit", async function (this: E2EWorld): Promise<void> {
  await waitForAttached(this);
  assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
  // Anonymous memory in 16 MiB steps, each page written, until something ends the process.
  await this.provider.release("bash", {
    command: `${IMAGE_NODE} -e 'const a=[];for(;;){a.push(Buffer.alloc(16<<20,1))}'; ` + `echo "HOG-ENDED code=$?"`,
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
  "the guard in the guest ended the hog, and the guest agent lives",
  { timeout: 360_000 },
  async function (this: E2EWorld): Promise<void> {
    const said = await toolResultWith(this, "killed: memory limit");
    assert.match(said, /killed: memory limit \(peak .* of .*\)/, `the bash call says the guard ended it: ${said}`);
    const name = await sandboxPodOf(this);
    const pod = JSON.parse(await kubectl(this, ["get", "pod", name, "-o", "json"])) as {
      status: { containerStatuses?: Array<{ name: string; restartCount: number; lastState?: unknown }> };
    };
    const sandbox = pod.status.containerStatuses?.find((c) => c.name === SANDBOX_CONTAINER);
    assert.equal(
      sandbox?.restartCount,
      0,
      `the container of the Sandbox Image did not restart: ${JSON.stringify(sandbox)}`,
    );
    // The VM is sized from the Size: the guest has the container's whole share and more, so the guard, at the
    // container's limit, acts before the guest's OOM killer.
    const facts = await inContainer(
      this,
      name,
      SANDBOX_CONTAINER,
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
    console.log(`guard: sandbox memory.max ${max}, guest MemTotal ${memTotalKb} kB, events (oom oom_kill) ${events}`);
    assert.equal(
      Number(max),
      2 * 2 ** 30,
      "the limit of the container of the Sandbox Image is the whole Size (no other seat)",
    );
    assert.ok(Number(memTotalKb) * 1024 > Number(max), "the guest has more memory than the container's limit");
  },
);

When("the Agent's bash fills \\/dev\\/shm", async function (this: E2EWorld): Promise<void> {
  assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
  // The /dev/shm of the container of the Sandbox Image counts in its memory (ADR-0060): the write ends at the size of
  // the tmpfs in the guest. The probe removes its file after it.
  await this.provider.release("bash", {
    command:
      "dd if=/dev/zero of=/dev/shm/jr2-fill bs=16M count=200 2>&1; " +
      "echo \"SHM-FILL size_kb=$(df -k /dev/shm | awk 'NR==2{print $2}')\"; rm -f /dev/shm/jr2-fill",
  });
});

Then(
  "a full \\/dev\\/shm in the guest is ENOSPC, and the guest agent lives",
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
    const sandbox = pod.status.containerStatuses?.find((c) => c.name === SANDBOX_CONTAINER);
    assert.equal(
      sandbox?.restartCount,
      0,
      `the container of the Sandbox Image did not restart: ${JSON.stringify(sandbox)}`,
    );
  },
);

// ---- what the Harness keeps of a memory kill (ADR-0061, ADR-0062) --------------------------------------------------

/** The kills that the Workspace's Harness keeps for `GET /memory-kills`: its file beside the conversations, in the
 * `harness` container of the Custodian pod, as the Orchestrator reads it through that route (ADR-0061, ADR-0062). The
 * container has no shell: its own node reads the file, and a file that is not there yet is no kill. */
async function keptKills(world: E2EWorld): Promise<Array<Record<string, unknown>>> {
  const out = await kubectl(world, [
    "exec",
    await custodianPodOf(world),
    "-c",
    "harness",
    "--",
    "/usr/local/bin/node",
    "-e",
    'try{process.stdout.write(require("fs").readFileSync(process.env.JR2_CONVERSATIONS_DIR+"/memory-kills.jsonl","utf8"))}' +
      'catch(e){if(e.code!=="ENOENT")throw e}',
  ]);
  return out
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** How long a kernel kill waits for a kill of the guard before the guard reports it alone (`Fold` of
 * `packages/custodian/internal/memguard`, in the guest agent), with room for the poll. */
const FOLD_WAIT_MS = 3_000;

Then("the Harness keeps one kill, the guard's, with its peak", { timeout: 60_000 }, async function (this: E2EWorld) {
  // Past the time in which a kernel kill of the same spike is folded into the guard's: one spike, one report.
  await new Promise((resolve) => setTimeout(resolve, FOLD_WAIT_MS));
  const kills = await keptKills(this);
  console.log(`kept kills: ${JSON.stringify(kills)}`);
  assert.equal(kills.length, 1, `the guard's kill is kept once: ${JSON.stringify(kills)}`);
  assert.match(String(kills[0]!.peak), /^\d+(\.\d+)?(Mi|Gi)$/, "a kill of the guard has its peak");
  assert.equal(kills[0]!.limit, "2Gi");
  assert.equal(kills[0]!.processes, undefined, "a kill of the guard is no kernel kill");
});

// ---- a kernel memory kill in the guest (ADR-0061, ADR-0085) --------------------------------------------------------

type ContainerStatus = { name: string; restartCount: number; lastState?: { terminated?: unknown } };

/** A container's memory.events counters and its memory.oom.group, as the guest's kernel keeps them. */
async function oomFacts(
  world: E2EWorld,
  pod: string,
  container = SANDBOX_CONTAINER,
): Promise<{ oom: number; oomKill: number; oomGroupKill: number; oomGroup: string }> {
  const out = await inContainer(
    world,
    pod,
    container,
    "for k in oom oom_kill oom_group_kill; do sed -n \"s/^$k //p\" /sys/fs/cgroup/memory.events; done | tr '\\n' ' '; " +
      "echo; cat /sys/fs/cgroup/memory.oom.group",
  );
  const [events = "", oomGroup = ""] = out.trim().split("\n");
  const [oom, oomKill, oomGroupKill] = events.trim().split(/\s+/).map(Number);
  assert.ok(
    Number.isFinite(oom) && Number.isFinite(oomKill) && Number.isFinite(oomGroupKill),
    `memory.events of ${container} reads: ${out}`,
  );
  return { oom: oom!, oomKill: oomKill!, oomGroupKill: oomGroupKill!, oomGroup: oomGroup.trim() };
}

/** The container of the Sandbox Image, where the guest agent is PID 1: it did not restart, and has no last end. So no
 * layer-5 notice comes from a kill of one process (layer 5 reads a last end `OOMKilled`): the guest agent lives to
 * report it itself (ADR-0061). The Workspace object is Ready, not Lost: its one pod is the same pod (ADR-0021). */
async function guestAgentLives(world: E2EWorld, name: string): Promise<ContainerStatus[]> {
  const pod = JSON.parse(await kubectl(world, ["get", "pod", name, "-o", "json"])) as {
    status: { containerStatuses?: ContainerStatus[] };
  };
  const sandbox = pod.status.containerStatuses?.find((c) => c.name === SANDBOX_CONTAINER);
  assert.equal(
    sandbox?.restartCount,
    0,
    `the container of the Sandbox Image did not restart: ${JSON.stringify(sandbox)}`,
  );
  assert.equal(sandbox?.lastState?.terminated, undefined, "the container of the Sandbox Image has no last end");
  const ws = await workspaceOf(world);
  assert.equal(ws.phase, "Ready", `the Workspace is not Lost: ${JSON.stringify({ phase: ws.phase, lost: ws.lost })}`);
  return pod.status.containerStatuses ?? [];
}

When(
  "the Agent's bash passes its limit with memory that the guard does not read",
  { timeout: 120_000 },
  async function (this: E2EWorld): Promise<void> {
    await waitForAttached(this);
    assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
    const before = await oomFacts(this, await sandboxPodOf(this));
    assert.equal(before.oomKill, 0, "no kernel kill in the container of the Sandbox Image before the spike");
    this.oomBefore = before;
    // Buffers of 1 GiB, one byte written in each 2 MiB: each write costs a page of data (anon) and a page of page table,
    // which the cgroup charges and the guard does not read. In the guest this passes the limit in about a second, with
    // anon + shmem at about half of it (measured in a pod on kata-jr2 with a reader of memory.stat every 15 ms: 50 %).
    await this.provider.release("bash", {
      command:
        `${IMAGE_NODE} -e 'const a=[];for(;;){const b=Buffer.alloc(1<<30);` +
        `for(let o=0;o<b.length;o+=2<<20)b[o]=1;a.push(b)}'; echo "SPIKE-ENDED code=$?"`,
    });
  },
);

Then(
  "the guest's kernel ended the spike, and the guest agent lives",
  { timeout: 360_000 },
  async function (this: E2EWorld): Promise<void> {
    // The call's answer: the spike's exit code, when the call's shell lived to print it; or pi's line for the call, when
    // the kernel killed the call's shell too (each process of the call has the mark 1000, layer 3), which it did once
    // under the tier's 4 workers (3 processes, the shell among them).
    const said = await toolResultWith(this, /SPIKE-ENDED |Command exited with code /);
    assert.match(
      said,
      /SPIKE-ENDED code=137|Command exited with code 137/,
      `the spike ended by SIGKILL, said by its shell or by the call: ${said}`,
    );
    // The guard did not fire: the call has no text of the guard, so the Harness holds no kill to tell.
    assert.doesNotMatch(said, /killed: memory limit/, `the guard did not act; the kernel did: ${said}`);
    const name = await sandboxPodOf(this);
    const after = await oomFacts(this, name);
    const before = this.oomBefore!;
    // Kernel kills of single processes: no group kill, because Kata's agent sets no memory.oom.group.
    assert.equal(after.oomGroup, "0", "memory.oom.group is 0 in the guest");
    assert.ok(after.oomKill >= before.oomKill + 1, "the guest's kernel killed at least one process");
    assert.equal(after.oomGroupKill, 0, "the guest's kernel killed no group");
    await guestAgentLives(this, name);
    this.oomAfter = after;
    console.log(
      `kernel kill: the bash call got: ${JSON.stringify(said.trim().slice(-300))}; memory.events oom ` +
        `${before.oom} -> ${after.oom}, oom_kill ${before.oomKill} -> ${after.oomKill}, oom_group_kill ` +
        `${after.oomGroupKill}, memory.oom.group ${after.oomGroup}; sandbox restartCount 0, lastTerminated none`,
    );
  },
);

/** The kernel kills that the Harness keeps, once it has reported them: the guard reports a kernel kill one second after
 * it, if no kill of its own came (`Fold`, memguard.go). The list is read until it holds the processes that the kernel counted, then
 * once more past the fold, so that a second report of the same kill would show. Silence fails. */
async function keptKernelKills(world: E2EWorld, processes: number): Promise<Array<Record<string, unknown>>> {
  const counted = (kills: Array<Record<string, unknown>>) =>
    kills.reduce((sum, k) => sum + (typeof k.processes === "number" ? k.processes : 0), 0);
  let kills: Array<Record<string, unknown>> = [];
  for (const deadline = Date.now() + 30_000; Date.now() < deadline; ) {
    kills = await keptKills(world);
    if (counted(kills) >= processes) break;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  await new Promise((resolve) => setTimeout(resolve, FOLD_WAIT_MS));
  kills = await keptKills(world);
  console.log(`kept kills: ${JSON.stringify(kills)}`);
  assert.ok(kills.length > 0, "the Harness keeps the kernel's kill");
  assert.equal(
    counted(kills),
    processes,
    `the kept kills count each process that the kernel killed, once: ${JSON.stringify(kills)}`,
  );
  for (const kill of kills) {
    assert.equal(typeof kill.processes, "number", `each kept kill is a kernel kill: ${JSON.stringify(kill)}`);
    assert.equal(kill.peak, undefined, "the guard read no peak: it did not act");
    assert.deepEqual(kill.told, [], "no bash call told it: the guard cannot say whose process it was");
  }
  return kills;
}

Then(
  "the Harness keeps the kernel's kills, as many processes as the kernel counted, at the container's limit",
  { timeout: 60_000 },
  async function (this: E2EWorld): Promise<void> {
    const before = this.oomBefore!;
    const after = this.oomAfter!;
    const kills = await keptKernelKills(this, after.oomKill - before.oomKill);
    for (const kill of kills) {
      assert.equal(kill.limit, "2Gi", "the limit is the container's of the Sandbox Image");
      // The spike is the container's own memory, so the container reached its limit: its `oom` rose.
      assert.equal(kill.cause, "limit", `the kill was at the container's limit (oom ${before.oom} -> ${after.oom})`);
    }
    this.kernelKills = kills;
  },
);

/** Waits until a request to the model holds `notice`; fails after 90 s. */
async function toldInTurn(world: E2EWorld, notice: string): Promise<void> {
  assert.ok(world.provider, "the scenario's scripted model is running (World.setupKind)");
  // The open Turn hears a Workspace notice at its next step boundary (ADR-0062): a request to the model after the kill.
  const quoted = JSON.stringify(notice).slice(1, -1);
  for (const deadline = Date.now() + 90_000; Date.now() < deadline; ) {
    const told = world.provider.calls.filter((c) => c.raw.includes(quoted));
    if (told.length > 0) {
      console.log(`notice: ${told.length} request(s) to the model held: ${notice}`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  assert.fail(`no request to the model held the notice of the kernel kill: ${notice}`);
}

Then(
  "the Agent was told in its Turn how many processes the kernel killed",
  { timeout: 120_000 },
  async function (this: E2EWorld): Promise<void> {
    // Kills that reach one step boundary are one notice with the sum of their counts (ADR-0062).
    const kills = this.kernelKills!;
    const processes = kills.reduce((sum, k) => sum + (k.processes as number), 0);
    await toldInTurn(this, kernelKillNotice(processes, "limit", "2Gi", "coder"));
  },
);

// ---- an Agent's process killed because a User Container with no split used the guest's memory (ADR-0061, ADR-0060) ----

/** The port of the Agent's server in the `seated` Rule. */
const SEATED_SERVER_PORT = 8799;

When(
  "the Agent's bash starts a server that holds {int} MiB",
  { timeout: 120_000 },
  async function (this: E2EWorld, mib: number): Promise<void> {
    await waitForAttached(this);
    assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
    // A process that outlives its call, as a dev server does. The bash tool gives it the mark 1000 (layer 3), so of the
    // processes in the guest it is the one that the kernel kills first when the guest has no memory left; its memory
    // makes the guest run out before the User Container reaches its own limit (Size 1Gi; guest about 1.3 GiB).
    await this.provider.release("bash", {
      command:
        `nohup ${IMAGE_NODE} -e 'const b=Buffer.alloc(${mib}<<20,1);` +
        `require("http").createServer((q,r)=>r.end("up")).listen(${SEATED_SERVER_PORT});setInterval(()=>b[0]++,1000)' ` +
        `>/tmp/jr2-server.log 2>&1 & sleep 2; echo "SERVER-UP adj=$(cat /proc/$!/oom_score_adj)"`,
    });
  },
);

/** Whether the Agent's server answers, asked from the container of the Sandbox Image with the image's node. */
async function serverAnswers(world: E2EWorld, pod: string): Promise<boolean> {
  const out = await inContainer(
    world,
    pod,
    SANDBOX_CONTAINER,
    `${IMAGE_NODE} -e 'fetch("http://127.0.0.1:${SEATED_SERVER_PORT}/").then(()=>console.log("up"),()=>console.log("down"))'`,
  );
  return out.trim() === "up";
}

Then("the server runs with the mark of an Agent's process", { timeout: 360_000 }, async function (this: E2EWorld) {
  const said = await toolResultWith(this, "SERVER-UP ");
  assert.match(said, /SERVER-UP adj=1000/, `the server has the mark 1000 (ADR-0061, layer 3): ${said}`);
  const pod = await sandboxPodOf(this);
  assert.ok(await serverAnswers(this, pod), "the server answers");
  const sandbox = await oomFacts(this, pod);
  const user = await oomFacts(this, pod, "user");
  const limits = await Promise.all(
    [SANDBOX_CONTAINER, "user"].map(async (c) =>
      (await inContainer(this, pod, c, "cat /sys/fs/cgroup/memory.max")).trim(),
    ),
  );
  const memTotal = (await inContainer(this, pod, SANDBOX_CONTAINER, "sed -n 's/^MemTotal: *//p' /proc/meminfo")).trim();
  console.log(
    `seated: memory.max sandbox ${limits[0]}, user ${limits[1]}; guest MemTotal ${memTotal}; ` +
      `oom/oom_kill sandbox ${sandbox.oom}/${sandbox.oomKill}, user ${user.oom}/${user.oomKill}`,
  );
  // A User Container with no split has the whole Size as its own limit in the guest, as the container of the Sandbox
  // Image has: so the two can use more than the guest has (ADR-0060).
  assert.equal(limits[0], String(2 ** 30), "the limit of the container of the Sandbox Image is the Size");
  assert.equal(
    limits[1],
    String(2 ** 30),
    "the User Container with no split has the whole Size as its limit in the guest",
  );
  assert.equal(sandbox.oomKill, 0, "no kernel kill in the container of the Sandbox Image before the hog");
  this.oomBefore = sandbox;
  this.userOomBefore = user;
});

When("the User Container uses memory until the kernel kills", { timeout: 300_000 }, async function (this: E2EWorld) {
  const pod = await sandboxPodOf(this);
  // busybox `tail` of /dev/zero keeps one endless line in memory: anonymous memory, in the User Container.
  const out = await inContainer(
    this,
    pod,
    "user",
    "timeout 120 tail /dev/zero >/dev/null; echo user-hog-code=$?",
  ).catch((err: Error) => `the exec failed: ${err.message.slice(0, 300)}`);
  this.userHog = out.trim();
});

Then(
  "the guest's kernel killed the Agent's server for the Sandbox's memory, and the guest agent lives",
  { timeout: 120_000 },
  async function (this: E2EWorld): Promise<void> {
    const pod = await sandboxPodOf(this);
    const before = this.oomBefore!;
    const after = await oomFacts(this, pod);
    const user = await oomFacts(this, pod, "user");
    const up = await serverAnswers(this, pod);
    const statuses = await guestAgentLives(this, pod);
    console.log(
      `seated hog: ${this.userHog}; sandbox oom ${before.oom} -> ${after.oom}, oom_kill ${before.oomKill} -> ` +
        `${after.oomKill}; User Container oom ${this.userOomBefore!.oom} -> ${user.oom}, oom_kill ` +
        `${this.userOomBefore!.oomKill} -> ${user.oomKill}; server ${up ? "up" : "down"}; restarts ` +
        statuses.map((c) => `${c.name}:${c.restartCount}`).join(","),
    );
    // The guest ran out of memory: the kernel killed in the container of the Sandbox Image, which was below its own limit.
    assert.ok(
      after.oomKill >= before.oomKill + 1,
      "the guest's kernel killed a process of the container of the Sandbox Image",
    );
    assert.equal(
      after.oom,
      before.oom,
      "the container of the Sandbox Image did not reach its own limit: its oom did not rise",
    );
    assert.equal(after.oomGroupKill, 0, "the guest's kernel killed no group");
    assert.equal(up, false, "the Agent's server is gone");
    this.oomAfter = after;
  },
);

Then(
  "the Harness keeps the kernel's kill, for the Sandbox's memory",
  { timeout: 60_000 },
  async function (this: E2EWorld): Promise<void> {
    const kills = await keptKernelKills(this, this.oomAfter!.oomKill - this.oomBefore!.oomKill);
    for (const kill of kills) {
      assert.equal(kill.limit, "1Gi", "the limit is the container's of the Sandbox Image");
      assert.equal(kill.cause, "sandbox", "the kill was for memory outside the container's limit");
    }
    this.kernelKills = kills;
  },
);

Then(
  "the Agent was told in its Turn that the kernel killed its process because the Sandbox ran out of memory",
  { timeout: 120_000 },
  async function (this: E2EWorld): Promise<void> {
    const processes = this.kernelKills!.reduce((sum, k) => sum + (k.processes as number), 0);
    await toldInTurn(this, kernelKillNotice(processes, "sandbox", "1Gi", "coder"));
  },
);

Then(
  "what a kill in the User Container alone leaves is recorded, and the guest agent lives",
  { timeout: 120_000 },
  async function (this: E2EWorld): Promise<void> {
    // For the record only (ADR-0061): with no process of the Agent's mark left, the User Container's hog reaches its own
    // limit, and the kernel kills it there. The guest agent cannot read the User Container's count, so nothing is
    // reported.
    const pod = await sandboxPodOf(this);
    await new Promise((resolve) => setTimeout(resolve, FOLD_WAIT_MS));
    const sandbox = await oomFacts(this, pod);
    const user = await oomFacts(this, pod, "user");
    const kills = await keptKills(this);
    await guestAgentLives(this, pod);
    console.log(
      `seated second hog (record only): ${this.userHog}; sandbox oom/oom_kill ${sandbox.oom}/${sandbox.oomKill}; ` +
        `User Container oom/oom_kill ${user.oom}/${user.oomKill}; kept kills ${JSON.stringify(kills)}`,
    );
  },
);
