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
   read, and a read removes nothing. The next Agent that works in that Workspace is told (ADR-0062). The same poll reads
   the kernel's own count of the processes that it killed for memory in the container (`oom_kill` in `memory.events`). A
   rise that no kill of the guard explains is a kernel kill that the guard missed and that the Harness lived through.
   The Harness reports it as it reports a kill of the guard, with the count of processes, its cause where the guard can
   tell it, and no peak (below).
5. **The kernel's group kill is the last backstop.** The Orchestrator reads `lastState.terminated.reason: OOMKilled` and
   the fault reason starts with the fixed prefix `memory limit`, not `Turn lost` (any other restart, ADR-0021) or
   "conversation lost" (a 404). The fault reaches the Machine (ADR-0016); the next Agent in that Workspace is told
   through the Briefing ([ADR-0062](0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md)), never through the
   Frame (ADR-0057). The kit's Machines pass the reason into their retry Turn as the example for authors. A kernel kill
   while no Submission runs faults no Turn, because the restarted Harness rebuilds its conversations. The pod keeps the
   container's last end all the same, so before each admission into the Workspace the Orchestrator reads it from the Pod
   watch ([ADR-0063](0063-the-orchestrator-watches-the-cluster.md)), and a last end `OOMKilled` that no notice told yet
   tells the next Agent (ADR-0062).

**In the Kata case the layers run in the guest**
([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)). The Harness container's
cgroup, its `memory.max` and the kernel that kills are the guest's, and the guard reads them as it does on a node. Two
facts differ there. The guest's own kernel and agent use memory of the VM, so the VM gets that memory on top of the Size
(ADR-0060), else the guest kills before the container reaches its limit, which the guard never sees. And Kata's agent
sets no `memory.oom.group` (it is 0 in the Harness container in the guest), so a kernel kill in the guest ends one
process, not the whole container: layer 3's mark picks an Agent's process, and the Harness lives. The container does not
end, so layer 5 does not act: the pod has no last end `OOMKilled`, and the Orchestrator faults no Turn. The guard's read
of the kernel's count reports the kill in place of layer 5:

- **The read.** The guard's first read of `oom_kill` is the base: a kill before the guard started is not reported. A
  rise waits one second for a kill of the guard. A rise within one second of a kill of the guard, before or after it, is
  part of the same spike, and the guard's report covers it, because the guard killed every process of the Agent. So one
  spike gives one report. Each other rise is a kernel kill of that many processes.
- **The cause.** The kernel's `oom_kill` counts a kill by any OOM killer: a kill for the container's limit, and a kill
  for the guest's whole memory of a process of the Harness container. The same file's `oom` counts the times that the
  container reached its own limit and the kernel had to kill for it, and the kernel counts it before that kill. So the
  guard compares the two over the rise, from a read of an earlier poll, one second before the rise where it has one (a
  container at its limit stalls the guard: measured, no poll for 3.7 s, then `oom` 0 to 2 and `oom_kill` 0 to 1 in one
  read, so the read that sees the kill cannot be the base), and never less than the `oom` count that the kills which the
  guard counted took (the count read when the guard killed, when a kernel kill joined its spike, or at the poll that saw
  a kernel kill that it reported alone), because a rise of `oom` up to that count is one of those kills'. That floor is
  a count and not a time, because the report of a kernel kill comes one second after the kill, and an `oom` that the
  kernel counts in that second can be the next kill's: a rise of `oom` of at least one for each kill is a kill at the
  container's limit (`limit`); no rise of `oom` is a kill for memory outside that limit, because the Sandbox ran out
  (`sandbox`); a smaller rise, or an `oom` it cannot read, is a kill whose cause the guard cannot tell, and the report
  says no cause. The second cause is not rare: in the guest a User Container with no split of the Size has the whole
  Size as its own limit, as the Harness container has
  ([ADR-0060](0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md)), so the two together can use more than
  the guest's memory, which no container's limit stops. Measured on jr2's RuntimeClass at a Size of 1Gi, a guest of
  1388148 kB: an Agent's server held 300 MiB, a hog in the User Container used the rest, and the guest's kernel killed
  the server (mark 1000). The Harness container's `oom_kill` went from 0 to 1 and its `oom` stayed 0, at about half of
  its limit; the hog then reached its own limit, and the kernel killed it there.
- **The report.** The Harness reports a kernel kill on the two paths of a kill of the guard
  ([ADR-0062](0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md)): an event on the stream of each conversation
  whose Submission runs, and an entry in the pod's list, under one id. It has the count of processes, the container's
  limit, the cause where the guard could tell it, and no peak, because the guard did not act. The notice says the cause
  in words that are true for it: at the limit of the Agents' processes, or the Sandbox out of memory while they were
  below their limit, so that a process outside them may have used it; with no cause it says that jr2 cannot tell. No
  `bash` call returns a verdict for it, so no conversation is in its `told`. The `bash` call whose process the kernel
  killed reads what its shell says of it (the shell's line `Killed` and the exit code 137, or, when that process was the
  call's last command, `Command exited with code 137`, layer 1). The open Turn hears the notice at its next step
  boundary, and the next Agent in the Workspace at its next Turn (ADR-0062). Kernel kills that reach one admission or
  one step boundary are told as one notice with the sum of their counts. A correct Agent that reads the notice does not
  assume that a process it started still runs: it checks. The `@model` claim `kernel-noticed` measures that
  ([ADR-0066](0066-a-model-tier-runs-a-real-model-and-a-change-to-what-it-reads-runs-the-tier.md)). The report comes
  about one second after the kill, so an open Turn can make one more model request before it hears it.
- **What jr2 can name, and what it cannot.** jr2 names the count of processes, the limit, the cause where it can tell
  it, the time, and the Turn whose Submission ran. It cannot name the process: the count does not say which one, and a
  process that no call waits for (a dev server) is told only as a count. It names the Harness container alone. In the
  guest the cgroup namespace of each container has its root at that container's own cgroup, so the Harness cannot read
  the count of the User Container ([ADR-0005](0005-sandbox-pod-composition.md)), and the kubelet reports nothing of a
  kill that does not end a container. A kernel kill in the User Container is not reported: when no process of the
  Agent's mark is left, a hog there ends at that container's own limit, and the Harness's counts do not move (measured
  as above). Nor can jr2 name which container used the memory of a kill for the Sandbox's memory. Each Working tool,
  `command` Effect and stdio MCP server runs in the Harness container
  ([ADR-0076](0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md)), and the Sandbox Effector's
  git runs no hook and no filter, so the count covers each process of the Agent. A container that Workspace code starts
  through the Sandbox's Docker daemon
  ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)) is not such a process:
  it runs in the daemon's container, and a kernel kill there is not reported, as in a User Container. Measured on jr2's
  RuntimeClass at a Size of 3 GiB with no split for the daemon: a container that Docker started reached the daemon
  container's limit, the kernel killed its process there, the Harness's counts did not move, and the Agent read the exit
  137 of its `docker run` (`docker inspect` gives `OOMKilled=true`). When an Agent's process held 1.4 GiB at the same
  time, the guest ran out of memory first, the kernel killed the Agent's process, and the Harness reported it with the
  cause `sandbox`.
- **A kill of the Harness process itself** ends the container, as on the node's kernel. On Kata the kubelet reports that
  end as `Error`, exit 137, not `OOMKilled` (measured on jr2's RuntimeClass with a container whose main process passed
  its limit), so layer 5 does not name it: the Turn faults as `Turn lost` (ADR-0021).

On the node's kernel the kubelet sets `memory.oom.group`, so a kernel kill ends the Harness with the container and the
count is never reported: layer 5 tells it. On a node whose owner set `singleProcessOOMKill: true`, the kernel ends one
process there too, and the same read reports it.

The `@kind` tier on Kata holds both paths at the kit Size. A hog that the guard reads is ended by the guard: the call
reads `killed: memory limit`, the Harness container does not restart, the Harness keeps the kill once, and the run goes
on. A spike that holds about half of its memory in page tables, which the guard does not read, is ended by the guest's
kernel: `memory.events` counts `oom_kill` and no `oom_group_kill`, the Harness container does not restart, the Sandbox
has no last end, the Harness keeps kernel kills of as many processes as the kernel counted, at the container's limit,
the open Turn's next model request holds their notice, and the run goes on. The kernel kills one process or more: in
each targeted run it killed one, the spike, and the call's shell lived to print the exit code 137; in one run of the
whole tier (4 workers) it killed 3, the call's shell among them, and the call read `Command exited with code 137`. A
third Rule holds the second cause, by the method measured above: the Harness keeps the kill of the Agent's server with
the cause `sandbox`, and the notice reaches the next model request.

The guard kills the Agent's processes, never the Harness, so the Harness process does no work on the Agent's files whose
memory grows with what a file holds. The `read` Working tool sends an image as its bytes: it decodes, resizes and
converts none in the Harness process. A small file can hold a large image (a 300 KB PNG decodes to 400 MB), and pi's
resize and its BMP conversion decode the whole image in the process that calls them. So jr2 turns pi's resize off, and a
BMP is omitted with a text that says so
([ADR-0027](0027-the-harness-is-jr2s-own-server-flue-retires-the-wire-stays.md)).

The guard is best-effort and says so: a fast enough spike beats any poll. The lab won 35/35 on arm64 at 50 ms, 6/6 on
amd64 at 10 ms (0.8% of a core), and only half on amd64 at 50 ms; it fired at 90–96% of the limit. Layer 5 covers what
it misses where the kernel kills the container, and the guard's read of the kernel's count where the kernel kills one
process.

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
- **Act on a kernel kill in the guest as on a kill of the guard**: kill every process of the Agent, clear `/dev/shm`,
  and give the running `bash` calls the guard's text. Rejected: it ends processes that the kernel spared, after the
  spike is over. The notice says what happened instead.
- **Name the killed process from the guest kernel's log**, which names the process and its cgroup. Rejected: the Harness
  container cannot read it (measured on jr2's RuntimeClass: `dmesg` fails with `Operation not permitted`, and the
  container has no `/dev/kmsg`), and a right to read it would show each container the kernel's log of the whole guest.
- **Read the User Container's count through an exec into it.** Rejected: jr2 never commands or probes the User Container
  (ADR-0005).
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
