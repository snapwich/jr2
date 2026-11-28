# A memory kill ends the Agent's processes, not the Harness

The Agent runs its programs (Playwright and its Chromium, `tsc`, `cargo`) through the `bash` Working tool, so they are
children of the Harness, in the Harness container's one cgroup (ADR-0005, ADR-0037). On cgroup v2 the kubelet sets
`memory.oom.group`, so when those programs pass the container's limit (ADR-0060) the kernel kills the whole container:
the Harness dies with them, its conversation with it, and the Turn faults as "conversation lost" (lab 2026-09-28; chaos
test T11). Worse, the bash tool that pi-agent-core 0.82.1 shipped reported a command killed by a signal as success
(`exitCode: code ?? 0`), so when a program was killed the Agent saw its output stop partway and read it as a pass.

**The Agent's processes** are every process in the Harness container except the Harness and its init: the tree of the
running `bash` call, anything the Agent left running from earlier calls (a dev server, a watcher), and a human's
`kubectl exec` session.

## Decision

Layers, each a backstop for the one before:

1. **A process killed by a signal is an error.** jr2's shell for the `bash` Working tool reads the shell's exit: a
   signal death, of the command or of the shell, is exit `128 + n` for signal `n`, and never exit 0. The model reads
   pi's text for a failed command (`Command exited with code 137`), which does not name the signal. A Harness
   conformance test holds it (ADR-0027).
2. **`tini` is PID 1 in the Harness container**, shipped on `/opt/jr2`, so killed trees leave no zombies. Not
   `shareProcessNamespace` — ADR-0005 keeps it off for good.
3. **The `bash` Working tool starts each command with `oom_score_adj=1000`**, inherited by its children. The Harness
   gives the same mark to each other process that it starts for an Agent's work: a `command` Effect's process, and the
   child that loads the project context ([ADR-0062](0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md)), which
   imports pi-coding-agent and reads files that the Agent writes. It needs no privilege, and on a node whose owner set
   the kubelet's `singleProcessOOMKill: true` the kernel then picks the Agent's process, not the Harness.
4. **The Harness guards its own cgroup.** Every 10–20 ms it reads anon + shmem from `memory.stat` against `memory.max`
   (never `memory.current`, which counts reclaimable page cache). Near the limit it kills all of the Agent's processes,
   checks usage again, clears `/dev/shm`, and the running `bash` call returns
   `killed: memory limit (peak X of Y); use fewer workers or a larger Size`. The Agent hears it in the same Turn and
   conversation, and can retry smaller. The guard polls from the Harness's start, not only during a call. A process that
   an earlier Turn left running (a dev server, a watcher) can pass the limit while no Submission runs. For example, the
   workflow waits at a human's Gate. Then no call returns the text. The Harness keeps every kill for the Orchestrator to
   read, and a read removes nothing. The next Agent that works in that Workspace is told (ADR-0062).
5. **The kernel's group kill is the last backstop.** The Orchestrator reads `lastState.terminated.reason: OOMKilled` and
   the fault reason starts with the fixed prefix `memory limit`, not `Turn lost` (any other restart, ADR-0021) or
   "conversation lost" (a 404). The fault reaches the Machine (ADR-0016); the next Agent in that Workspace is told
   through the Briefing ([ADR-0062](0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md)), never through the
   Frame (ADR-0057). The kit's Machines pass the reason into their retry Turn as the example for authors. A kernel kill
   while no Submission runs faults no Turn, because the restarted Harness rebuilds its conversations. The operator
   publishes the container's last end on the Sandbox all the same, so before each admission into the Workspace the
   Orchestrator reads it from the Sandbox watch, and a last end `OOMKilled` that no notice told yet tells the next Agent
   (ADR-0062).

**In the Kata case the layers run in the guest**
([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)). The Harness container's
cgroup, its `memory.max` and the kernel that kills are the guest's, and the guard reads them as it does on a node. Two
facts differ there. The guest's own kernel and agent use memory of the VM, so the VM gets that memory on top of the Size
(ADR-0060), else the guest kills before the container reaches its limit, which the guard never sees. And Kata's agent
sets no `memory.oom.group` (it is 0 in the Harness container in the guest), so a kernel kill in the guest ends one
process, not the whole container: layer 3's mark picks an Agent's process, and the Harness lives. Layer 5 then does not
act: the container does not end, so the Sandbox publishes no last end `OOMKilled`, the Orchestrator faults no Turn, and
no notice tells the next Agent. The `bash` call whose process the kernel killed reads only what its shell says of it
(the shell's line `Killed` and the exit code 137, or, when that process was the call's last command,
`Command exited with code 137`, layer 1), not the guard's text, and a process that no call waits for (a dev server) ends
with no word to anyone. The `@kind` tier on Kata holds both paths at the kit Size. A hog that the guard reads is ended
by the guard: the call reads `killed: memory limit`, the Harness container does not restart, and the run goes on. A
spike that holds about half of its memory in page tables, which the guard does not read, is ended by the guest's kernel:
`memory.events` counts one `oom_kill` and no `oom_group_kill`, the killed process exits with code 137 and the call's
shell lives, the Harness container does not restart, the Sandbox has no last end, and the run goes on.

The guard kills the Agent's processes, never the Harness, so the Harness process does no work on the Agent's files whose
memory grows with what a file holds. The `read` Working tool sends an image as its bytes: it decodes, resizes and
converts none in the Harness process. A small file can hold a large image (a 300 KB PNG decodes to 400 MB), and pi's
resize and its BMP conversion decode the whole image in the process that calls them. So jr2 turns pi's resize off, and a
BMP is omitted with a text that says so
([ADR-0027](0027-the-harness-is-jr2s-own-server-flue-retires-the-wire-stays.md)).

The guard is best-effort and says so: a fast enough spike beats any poll. The lab won 35/35 on arm64 at 50 ms, 6/6 on
amd64 at 10 ms (0.8% of a core), and only half on amd64 at 50 ms; it fired at 90–96% of the limit. Layer 5 covers what
it misses.

**The planned successor is a child cgroup for the Agent's processes** (`memory.max` below the container's, its own
`oom.group`): exact, no race, the Harness always survives (lab: 3/3 on kind). It needs a writable cgroupfs, which today
only a node owner grants (containerd ≥ 2.1 `cgroup_writable` behind a RuntimeClass, not offered on managed clusters).
KEP-5474 adds `securityContext.cgroupOptions.mountMode: Writable` so the pod asks for it itself; it is alpha, targeted
at v1.38. When it is enabled by default, jr2 sets the field on the Harness container and the child cgroup replaces layer
4's polling.

## Considered options

- **Accept the group kill.** Rejected as the whole answer: every memory kill becomes a Turn fault, and the Agent never
  learns why, so a retry repeats it.
- **The Harness in its own container, with an exec server in the Sandbox Image's container running the Agent's
  processes.** A real cgroup edge, but it reverses "Working tools execute in the Harness container" (ADR-0037) for a
  problem layers 4 and the successor solve inside it.
- **Adopt the child cgroup now, used when detected.** Rejected: a path almost no cluster runs is a path nobody tests,
  and the guard must be solid on its own anyway.
- **MemoryQoS `memory.high`.** Rejected: the lab saw a stall of over 9 minutes with no kill and `kubectl exec` hung.
- **earlyoom, systemd-oomd, oomd.** Rejected: they read the host's `/proc/meminfo`, need systemd, or need PSI triggers,
  which a read-only cgroupfs refuses. The guard borrows their idea.
- **Kill only the running call's process group.** Rejected: `setsid` children escape it (lab), and a dev server left
  from an earlier call may hold the memory.
- **Raise Node's heap for the Agent's processes** (`NODE_OPTIONS`). Rejected in ADR-0060: it turns a readable V8 abort
  into a kernel kill.

## Consequences

- The guard's threshold comes from the Harness container's limit, so it needs ADR-0060's limits first; layer 1 does not
  and is fixed at once.
- The kill set includes a human's exec session open at that moment; the group kill would end it too. On the Instance
  Harness that session is the only process the guard can kill, because a Menu-only Agent has no Working tools. No notice
  follows: that pod holds no Workspace (ADR-0031, ADR-0062).
- A kernel kill (layer 5) while no Submission runs is told to the next Turn through the container's last end, which the
  watch keeps until the container ends again. So two kernel kills before the next admission are told as one, and a
  kernel kill that a later end of another kind replaces is not told. The guard fires at 90% of the limit, before the
  kernel, so this window is the guard's misses alone.
- A memory fault is named in `jr2 status` and on the feed, not `Turn lost` (a restart for any other reason) or
  "conversation lost" (a 404).
