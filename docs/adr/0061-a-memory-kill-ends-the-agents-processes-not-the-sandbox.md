# A memory kill ends the Agent's processes, not the Sandbox

The Agent runs its programs (Playwright and its Chromium, `tsc`, `cargo`) through the `bash` Working tool. The guest
agent starts them, so they are in the one cgroup of the container of the Sandbox Image
([ADR-0005](0005-sandbox-pod-composition.md),
[ADR-0076](0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md)). On cgroup v2 the kubelet sets
`memory.oom.group`, so when those programs pass the container's limit
([ADR-0060](0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md)) the kernel kills the whole container: the
guest agent, each program that the Agent left running, and each file outside the Sandbox's volumes, such as `/tmp` and a
package that the Agent installed. The Agent did not ask for that, and it does not know why it happened. Worse, the bash
tool that pi-agent-core 0.82.1 shipped reported a command killed by a signal as success (`exitCode: code ?? 0`), so when
a program was killed the Agent saw its output stop partway and read it as a pass.

**The Agent's processes** are every process in the container of the Sandbox Image except the guest agent: the tree of
the running `bash` call, anything the Agent left running from earlier calls (a dev server, a watcher), and a human's
`kubectl exec` session.

The Harness is not one of them. It is in the Sandbox's Custodian, in another pod, so no memory kill in a Sandbox ends a
conversation.

## Decision

Layers, each a backstop for the one before:

1. **A process killed by a signal is an error.** The guest agent reads the exit of the shell that it starts for the
   `bash` Working tool: a signal death, of the command or of the shell, is exit `128 + n` for signal `n`, and never
   exit 0. The model reads pi's text for a failed command (`Command exited with code 137`), which does not name the
   signal. A Harness conformance test holds it
   ([ADR-0027](0027-the-harness-is-jr2s-own-server-flue-retires-the-wire-stays.md)).
2. **The guest agent is PID 1 in its container, and it reaps**, so killed trees leave no zombies. Not
   `shareProcessNamespace`: ADR-0005 keeps it off for good.
3. **The guest agent starts each program with `oom_score_adj=1000`**, inherited by its children: each `bash` command,
   each `command` Effect's process, each stdio MCP server, and jr2's own git. It needs no privilege. Where the kernel
   ends one process and not the container (below), it then picks an Agent's process, not the guest agent. A person's
   shell from `jr2 workspace shell` gets the same mark (ADR-0076); a raw `kubectl exec` session has none.
4. **The guest agent guards its own cgroup.** Every 10–20 ms it reads anon + shmem from `memory.stat` against
   `memory.max` (never `memory.current`, which counts reclaimable page cache). Near the limit it stops each of the
   Agent's processes (SIGSTOP), reads the status of at most 64 of them for at most 5 ms to name the 5 that hold the most
   memory, reports the kill, and then kills them all ([ADR-0087](0087-jr2-tells-what-it-does.md)). The stop and the read
   add a median of 0.4 ms for 64 processes (measured on a development host). It checks usage again, clears `/dev/shm`,
   and the running `bash` call returns `killed: memory limit (peak X of Y); use fewer workers or a larger Size`. The
   Agent hears it in the same Turn and conversation, and can retry smaller. The guard polls from the guest agent's
   start, not only during a call. A process that an earlier Turn left running (a dev server, a watcher) can pass the
   limit while no Submission runs. For example, the workflow waits at a human's Gate. Then no call returns the text. The
   guest agent reports each kill to the Harness, which keeps the kills in a list for the Orchestrator to read, and a
   read removes nothing. A report is data of the Sandbox, so the Harness takes at most 10 kills in 60 seconds from one
   guest agent: a flood of reports could only push real kills out of the list. It drops the rest, says so once in its
   log, and logs their count with the first report after those 60 seconds. The next Agent that works in that Workspace
   is told ([ADR-0062](0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md)). The same poll reads the kernel's
   own count of the processes that it killed for memory in the container (`oom_kill` in `memory.events`). A rise that no
   kill of the guard explains is a kernel kill that the guard missed and that the guest agent lived through. It is
   reported as a kill of the guard is, with the count of processes, its cause where the guard can tell it, and no peak
   (below). The names of a kill of the guard are for a person who reads the run's record: the verdict does not name
   them. The guard also keeps the most memory that it read, a peak that never goes down, and the guest agent sends it to
   the Harness as a `MemoryPeak` event: at the start of each connection, then when it passes the last one sent by 1/64
   of the limit, at most once a second (ADR-0087).
5. **The kernel's group kill is the last backstop, and it is a notice, not a fault.** Where the kernel ends the whole
   container, the guest agent ends with it, the kubelet starts the container again, and the new guest agent dials its
   Custodian ([ADR-0058](0058-a-harness-answers-the-orchestrator-alone.md)). The Harness sees that the guest agent
   started again. It fails each call that ran with a text that says that the machine restarted
   ([ADR-0062](0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md)): each process there ended, each file outside
   `/work` and the other mounted volumes is as it was at the first start, and a package that the Agent installed is
   gone. The Turn goes on. The Orchestrator reads the container's last end from the status of the Workspace object
   ([ADR-0063](0063-the-orchestrator-watches-the-cluster.md)). A last end `OOMKilled` that no notice told yet is a
   notice with the same text and its cause, to the open Turn at its next step boundary and to the next Agent in that
   Workspace (ADR-0062), never through the Frame
   ([ADR-0057](0057-a-turn-is-its-frame-its-dials-and-whether-it-continues.md)). A kernel kill while no Submission runs
   is told the same way, before the next admission into the Workspace.

**A guest harness lives through a kill of the guard, unless it holds the memory.** A guest harness
([ADR-0086](0086-a-guest-harness-runs-in-the-sandbox-and-the-harness-drives-it-over-the-guest-agents-stream.md)) is a
process of the Agent, and its engine is in it. So the guard spares the own process of each guest harness, and kills each
of its descendants and each other process of the Agents. The guest harness's shell call reads exit 137, as a `bash` call
does (layer 1), and the guest harness hears the notice of the kill at the next step boundary, as for a kernel kill
(below). The guard spares it unless the usage stays at or above the line after the others are killed: then the guest
harness itself holds the memory, and the kernel would kill next (on the node's kernel, the whole container). So the
guard kills it too. Before it decides, the guard waits for the memory of the killed processes to be free: it reads every
poll until the usage falls below the line, until each killed process is gone, or for at most 300 ms. A read right after
the kill can still count a process that has not ended, and would end the guest harness for nothing. With no other
process to kill, the guard clears `/dev/shm`, reads again, and kills the guest harness if the usage is still at or above
the line. One report tells the kill. When a guest harness ends (a kill of the guard, a kernel kill, or a crash), the
Harness resumes its session once in the same Turn, with the text that the machine restarted (layer 5). A second end in
one Turn fails the Submission as an infra fault ([ADR-0016](0016-agent-turn-mechanics-are-internal.md)).

**Which kernel kills, and what it ends, follows the kernel that the Sandbox runs on**
([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)):

- **A kernel of its own, on Kata.** The container's cgroup, its `memory.max` and the kernel that kills are the guest's.
  Kata's agent sets no `memory.oom.group` (it is 0 in the guest), so a kernel kill in the guest ends one process, not
  the whole container: layer 3's mark picks an Agent's process, the guest agent lives, and each other process and file
  stays. Layer 5 does not act. The guard's read of the kernel's count reports the kill (below). The guest's own kernel
  and agent use memory of the VM, so the VM gets that memory on top of the Size (ADR-0060), else the guest kills before
  the container reaches its limit, which the guard never sees.
- **The node's kernel**, where the cluster's admin accepted the Level `node`
  ([ADR-0089](0089-jr2-states-what-a-sandbox-requires-of-its-cluster-and-proves-it.md)). The kubelet sets
  `memory.oom.group`, so a kernel kill ends the whole container, and layer 5 tells it. On a node whose owner set the
  kubelet's `singleProcessOOMKill: true`, the kernel ends one process there too, and the guard's read of the count
  reports it. On a node whose kubelet runs on cgroup v1, the guard reads the usage and the limit from the files of
  cgroup v1, and the kernel's count from `memory.oom_control`, which gives no cause. No run has measured a kernel kill
  on such a node.

**The guard's read of the kernel's count**, where the kernel ends one process:

- **The read.** The guard's first read of `oom_kill` is the base: a kill before the guard started is not reported. A
  rise waits one second for a kill of the guard. A rise within one second of a kill of the guard, before or after it, is
  part of the same spike, and the guard's report covers it, because the guard killed every process of the Agent. So one
  spike gives one report. Each other rise is a kernel kill of that many processes.
- **The cause.** The kernel's `oom_kill` counts a kill by any OOM killer: a kill for the container's limit, and a kill
  for the guest's whole memory of a process of this container. The same file's `oom` counts the times that the container
  reached its own limit and the kernel had to kill for it, and the kernel counts it before that kill. So the guard
  compares the two over the rise, from a read of an earlier poll, one second before the rise where it has one (a
  container at its limit stalls the guard: measured, no poll for 3.7 s, then `oom` 0 to 2 and `oom_kill` 0 to 1 in one
  read, so the read that sees the kill cannot be the base), and never less than the `oom` count that the kills which the
  guard counted took (the count read when the guard killed, when a kernel kill joined its spike, or at the poll that saw
  a kernel kill that it reported alone), because a rise of `oom` up to that count is one of those kills'. That floor is
  a count and not a time, because the report of a kernel kill comes one second after the kill, and an `oom` that the
  kernel counts in that second can be the next kill's: a rise of `oom` of at least one for each kill is a kill at the
  container's limit (`limit`); no rise of `oom` is a kill for memory outside that limit, because the Sandbox ran out
  (`sandbox`); a smaller rise, or an `oom` it cannot read, is a kill whose cause the guard cannot tell, and the report
  says no cause. The second cause is not rare: in the guest a User Container with no split of the Size has the whole
  Size as its own limit, as the container of the Sandbox Image has (ADR-0060), so the two together can use more than the
  guest's memory, which no container's limit stops. Measured on jr2's RuntimeClass with Cloud Hypervisor at a Size of
  1Gi, a guest of 1454584 kB: an Agent's server held 500 MiB, which left the guest 804444 kB, a hog in the User
  Container used the rest, and the guest's kernel killed the server (mark 1000). The `oom_kill` of the server's
  container went from 0 to 1 and its `oom` stayed 0, at about half of its limit; the hog then reached its own limit, and
  the kernel killed it there.
- **The report.** A kernel kill is reported on the two paths of a kill of the guard (ADR-0062): an event on the stream
  of each conversation whose Submission runs, and an entry in the Harness's list for the Workspace, under one id. It has
  the count of processes, the container's limit, the cause where the guard could tell it, and no peak, because the guard
  did not act. The notice says the cause in words that are true for it: at the limit of the Agents' processes, or the
  Sandbox out of memory while they were below their limit, so that a process outside them may have used it; with no
  cause it says that jr2 cannot tell. No `bash` call returns a verdict for it, so no conversation is in its `told`. The
  `bash` call whose process the kernel killed reads what its shell says of it (the shell's line `Killed` and the exit
  code 137, or, when that process was the call's last command, `Command exited with code 137`, layer 1). The open Turn
  hears the notice at its next step boundary, and the next Agent in the Workspace at its next Turn (ADR-0062). Kernel
  kills that reach one admission or one step boundary are told as one notice with the sum of their counts. A correct
  Agent that reads the notice does not assume that a process it started still runs: it checks. The `@model` claim
  `kernel-noticed` measures that
  ([ADR-0066](0066-a-model-tier-runs-a-real-model-and-a-change-to-what-it-reads-runs-the-tier.md)). The report comes
  about one second after the kill, so an open Turn can make one more model request before it hears it.
- **What jr2 can name, and what it cannot.** A kill of the guard names its top processes for a person, on the run's
  record (ADR-0087). A kernel kill names none. For it, jr2 names the count of processes, the limit, the cause where it
  can tell it, the time, and the Turn whose Submission ran. It cannot name the process: the count does not say which
  one, and a process that no call waits for (a dev server) is told only as a count. It names the container of the
  Sandbox Image alone. In the guest the cgroup namespace of each container has its root at that container's own cgroup,
  so the guest agent cannot read the count of the User Container (ADR-0005), and the kubelet reports nothing of a kill
  that does not end a container. A kernel kill in the User Container is not reported: when no process of the Agent's
  mark is left, a hog there ends at that container's own limit, and the guard's counts do not move (measured as above).
  Nor can jr2 name which container used the memory of a kill for the Sandbox's memory. Each Working tool, each `command`
  Effect with no secret and each stdio MCP server runs in the container of the Sandbox Image (ADR-0076), so the count
  covers each process of the Agent. A container that Workspace code starts through the Sandbox's Docker daemon
  (ADR-0085) is not such a process: it runs in the daemon's container, and a kernel kill there is not reported, as in a
  User Container. Measured on jr2's RuntimeClass at a Size of 3 GiB with no split for the daemon: a container that
  Docker started reached the daemon container's limit, the kernel killed its process there, the counts of the Agent's
  container did not move, and the Agent read the exit 137 of its `docker run` (`docker inspect` gives `OOMKilled=true`).
  When an Agent's process held 1.4 GiB at the same time, the guest ran out of memory first, the kernel killed the
  Agent's process, and the kill was reported with the cause `sandbox`.
- **A kill of the guest agent itself** ends the container, as on the node's kernel. On Kata the kubelet reports that end
  as `Error`, exit 137, not `OOMKilled` (measured on jr2's RuntimeClass with a container whose main process passed its
  limit). So the text of layer 5 reaches the calls that ran, and the notice names no cause.

These kernel facts were measured with jr2's Harness in the guest, in the place where the guest agent now is. The `@kind`
tier holds both paths on Kata at the kit Size. A hog that the guard reads is ended by the guard: the call reads
`killed: memory limit`, the container does not restart, the Harness keeps the kill once, and the run goes on. A spike
that holds about half of its memory in page tables, which the guard does not read, is ended by the guest's kernel:
`memory.events` counts `oom_kill` and no `oom_group_kill`, the container does not restart, the Sandbox has no last end,
the Harness keeps kernel kills of as many processes as the kernel counted, at the container's limit, the open Turn's
next model request holds their notice, and the run goes on. A third Rule holds the second cause, by the method measured
above: the kill of the Agent's server has the cause `sandbox`, and the notice reaches the next model request.

**The Harness does no work whose memory grows with what a Sandbox sends.** Its memory is its own container's, in the
Custodian, and is no part of the Size. Each answer of the guest agent has a bound (ADR-0076). The `read` Working tool
sends an image as its bytes: the Harness decodes, resizes and converts none. A small file can hold a large image (a 300
KB PNG decodes to 400 MB), and pi's resize and its BMP conversion decode the whole image in the process that calls them.
So jr2 turns pi's resize off, a BMP is omitted with a text that says so, and an image at or above pi's bound for a
resized image is an error of the call (ADR-0027).

The guard is best-effort and says so: a fast enough spike beats any poll. The lab won 35/35 on arm64 at 50 ms, 6/6 on
amd64 at 10 ms (0.8% of a core), and only half on amd64 at 50 ms; it fired at 90–96% of the limit. Layer 5 covers what
it misses where the kernel kills the container, and the guard's read of the kernel's count where the kernel kills one
process.

**The planned successor is a child cgroup for the Agent's processes** (`memory.max` below the container's, its own
`oom.group`): exact, no race, the guest agent always survives (lab: 3/3 on kind). It needs a writable cgroupfs, which
today only a node owner grants (containerd ≥ 2.1 `cgroup_writable` behind a RuntimeClass, not offered on managed
clusters). KEP-5474 adds `securityContext.cgroupOptions.mountMode: Writable` so the pod asks for it itself; it is alpha,
targeted at v1.38. When it is enabled by default, jr2 sets the field on the container of the Sandbox Image and the child
cgroup replaces layer 4's polling.

## Considered options

- **Accept the group kill.** Rejected as the whole answer: every memory kill then ends each process and each installed
  package of the Sandbox, and the Agent meets it again at its retry.
- **A fault of the open Turn when the kernel ends the container.** It was the rule while the Harness was in that
  container, because the conversation ended with it. Rejected: the Harness lives, so the Agent can read what happened
  and go on in the same Turn.
- **Adopt the child cgroup now, used when detected.** Rejected: a path almost no cluster runs is a path nobody tests,
  and the guard must be solid on its own anyway.
- **MemoryQoS `memory.high`.** Rejected: the lab saw a stall of over 9 minutes with no kill and `kubectl exec` hung.
- **earlyoom, systemd-oomd, oomd.** Rejected: they read the host's `/proc/meminfo`, need systemd, or need PSI triggers,
  which a read-only cgroupfs refuses. The guard borrows their idea.
- **Kill only the running call's process group.** Rejected: `setsid` children escape it (lab), and a dev server left
  from an earlier call may hold the memory.
- **Act on a kernel kill of one process as on a kill of the guard**: kill every process of the Agent, clear `/dev/shm`,
  and give the running `bash` calls the guard's text. Rejected: it ends processes that the kernel spared, after the
  spike is over. The notice says what happened instead.
- **Name the killed process from the guest kernel's log**, which names the process and its cgroup. Rejected: a container
  cannot read it (measured on jr2's RuntimeClass: `dmesg` fails with `Operation not permitted`, and the container has no
  `/dev/kmsg`), and a right to read it would show each container the kernel's log of the whole guest.
- **Read the User Container's count through an exec into it.** Rejected: jr2 never commands or probes the User Container
  (ADR-0005).
- **Raise Node's heap for the Agent's processes** (`NODE_OPTIONS`). Rejected in ADR-0060: it turns a readable V8 abort
  into a kernel kill.

## Consequences

- The guard's threshold comes from the limit of the container of the Sandbox Image, so it needs ADR-0060's limits.
- The kill set includes a human's exec session open at that moment; the group kill would end it too.
- The Instance Custodian has no Sandbox, so it has no guard and no notice
  ([ADR-0031](0031-menu-only-agents-run-on-the-instance-harness.md)).
- **On the node's kernel, a fast spike costs the Sandbox all but its volumes.** The guard catches growth over some
  polls. The notice says what was lost, and the Agent installs a package again. This is one cost of the Level `node`
  (ADR-0089).
- A kernel kill of the container (layer 5) is read from the container's last end, which the status keeps until the
  container ends again. So two such kills before the next step boundary or admission are told as one, and a kernel kill
  that a later end of another kind replaces is told with no cause.
- A memory kill is an Incident on the run's record, and `jr2 status` names it (ADR-0087). It is on the feed too. It
  faults no Turn.
