# A Workspace states its Size, and jr2 reserves all of it

A pod that asks Kubernetes for nothing is BestEffort: the scheduler packs such Sandboxes without limit, the cluster
autoscaler sees no demand, and a full cluster shows up as OOMKill and eviction instead of Pending, and an eviction takes
`/work` with it (ADR-0021). The scaling review (2026-09-27) and a lab of real workloads on the home cluster (2026-09-28:
Playwright, `tsc` + vitest on hono, `cargo build` of ripgrep; one run each) measured what a Sandbox uses. The shape
follows Agent Substrate's, because that keeps a door to Substrate open at low cost.

## Decision

- **A Workspace states one Size: a ceiling for its whole Sandbox, cpu and memory, nothing else.** The shape is Agent
  Substrate's `ActorTemplate.resources`: a Kubernetes `ResourceRequirements` of which only `limits.cpu` and
  `limits.memory` are accepted; `requests` and any other key are refused where they are read.
  `workspace(body, { resources: { limits: { memory: "3Gi", cpu: "2" } } })`.
- **The Size is a fact of the Machine**, like its Sandbox Image (ADR-0037, ADR-0049): the author knows the toolchain,
  the runner, the worker count. It is never per run. The resolution chain, most specific first:
  `customize(machine, { resources })` (the composer, whose Repo may be bigger than the author's) → the `workspace()` →
  `sandbox.resources` in `jr2.config.ts` (the Instance's default, applied **only** to a Workspace that states none —
  never an override of a stated Size, so each fact has one override path) → the kit default.
- **jr2 reserves the whole Size.** Memory request = limit and cpu request = limit: the Sandbox pod is Guaranteed. Memory
  pressure never picks a Workspace, and placement accounts the way Substrate's does. Density is paid for here and
  recovered later by suspend (the scaling review's R15), not by overcommit.
- **The VM of a Sandbox on a kernel of its own costs memory and CPU on top of the Size**
  ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)). On the node, the VM's
  own processes (the VMM, the shim and virtiofsd) run in the pod's cgroup. jr2's RuntimeClass states that cost, measured
  with a margin, as its `overhead.podFixed` (640 MiB and 250m), so the scheduler places the pod by its Size plus the
  overhead, a ResourceQuota counts both, and jr2 code adds nothing. In the guest, the guest's kernel and agent use
  memory of the VM: jr2's handler raises Kata's `overhead_memory` (448 MiB), so that the VM gets that memory on top of
  the Size and the `sandbox` container can reach its whole share. The guest's kernel keeps a part of the VM's memory
  that grows with the VM, so the fixed value holds up to a bound: measured at Sizes of 2, 8 and 12 GiB; a larger Size is
  not measured, and there the guest's OOM killer can end a process a little below its limit. The guest's memory is
  memory of the VMM in the pod's cgroup on the node, whose limit is the Size plus `overhead.podFixed`, so
  `overhead.podFixed` holds `overhead_memory` too, not only the VM's own processes; else the node kills the VMM, and the
  whole Sandbox, when the guest uses its memory. The Size stays what the Machine states; `jr2 up` prints the overhead
  beside it in its capacity lines. A Sandbox on the node's kernel has no overhead, and no Custodian has one: a Custodian
  runs on the node's own runtime
  ([ADR-0052](0052-a-sandbox-lands-where-an-ordinary-pod-lands-and-its-custodian-is-an-ordinary-pod.md)).
- **The CPU limit is enforced.** Nothing reads a CPU request (the cgroup shows `cpu.max = max`), while Node's
  `availableParallelism`, Go 1.25, Rust and cargo, the JVM, .NET and every Substrate runtime read the limit. Throttling
  is the accepted cost.
- **Tools that read neither the limit nor affinity get hints**, from the Downward API (`limits.cpu`, divisor 1):
  `JR2_CPUS`, `OMP_NUM_THREADS` (which also makes `nproc` answer N), `PYTHON_CPU_COUNT`, `GOMAXPROCS`. `os.cpus()` still
  reports the node, and Playwright sizes its workers from it alone, so a Machine passes `--workers=$JR2_CPUS`; the Agent
  is told its CPU count by the Briefing ([ADR-0062](0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md)), never
  by the Frame.
- **jr2 splits the Size inside the Sandbox pod.** The Custodian is another pod
  ([ADR-0005](0005-sandbox-pod-composition.md)), so it takes no part of the Size. With no other container, the `sandbox`
  container's limit is the Size. The User Container takes its split if the Machine states one — `user` widens from a
  string to `{ image, resources?: { limits: { memory?, cpu? } } }` — and so does the Docker daemon of a Sandbox with
  Docker access ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)),
  `docker: { enabled, resources }` in the same shape, in whose cgroup each container that the daemon starts runs;
  `docker run --memory` and the other resource flags of Docker hold there. The `sandbox` container gets the rest as its
  own limit, so an OOM stays per container where it can. `jr2 up` refuses a split that leaves the `sandbox` container
  below its floor (256Mi) and names the line.
- **A container with no split shares the pod's budget, and that needs pod-level resources.** A User Container or a
  Docker daemon with no split has no limit of its own, and pod-level resources (KEP-2837) hold the whole-pod ceiling; a
  split that states only memory or only cpu leaves the other shared, so it counts as no split. A server with the
  PodLevelResources gate off drops them without a word (the gate is on by default from Kubernetes 1.34), so for a
  Workspace that has such a container `jr2 up` dry-runs a pod that states them, and refuses that Workspace when they are
  gone. The refusal names each such Workspace and container, and the two fixes: state a split of memory and cpu, or a
  server that has the gate. A Sandbox of one container states no pod-level resources, so it runs on each server that jr2
  takes ([ADR-0019](0019-one-converging-command-against-the-current-context.md)). On Kata a container with no split has
  the whole Size as its own limit in the guest, as the `sandbox` container has (measured on jr2's RuntimeClass:
  `memory.max` is the Size in both). So the two together can use more memory than the guest has, which no container's
  limit stops, and the guest's kernel then kills the process with the highest mark, an Agent's
  ([ADR-0061](0061-a-memory-kill-ends-the-agents-processes-not-the-sandbox.md)), while the `sandbox` container is below
  its limit. jr2 tells the Agent that kill with its cause (ADR-0061). A split keeps the other container's programs
  inside a limit of their own; an author need not give one.
- **A Command pod has its Workspace's Size**, reserved whole as a Sandbox's is, for the life of its command or of the
  pinned Script whose programs it runs
  ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)), and the RuntimeClass's
  overhead with it. It has one container, so no split applies.
- **Kit numbers.** Default Size: memory 2Gi, cpu 1. Node gives each process a V8 heap of about 55% of its container
  limit, and hono's `tsc` aborted with a heap error below about 1.1Gi, so 1Gi fails a common task. 2Gi covers `tsc` +
  vitest, `cargo build` and Playwright at 2 workers; Playwright at 4 workers and large monorepos state a Size. No
  `NODE_OPTIONS` heap raise: a V8 abort is a tool error the Agent reads, while a bigger heap turns it into a kernel
  kill.
- **`/dev/shm` is a memory-backed emptyDir in the `sandbox` container only**, `sizeLimit` = 25% of that container's
  share (minimum 64Mi). It reserves nothing extra (shm is charged inside the container's limit), and a full shm is
  ENOSPC or SIGBUS — a tool error, never an OOM (lab). The guest agent clears it at start: shm files outlive a container
  restart and stay charged to the pod, which crash-looped the restarted container in the lab. There is no `shm` field; a
  Machine that needs more raises its Size. On jr2's Kata
  ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)) the mount at
  `/dev/shm` is a tmpfs in the guest with no size of its own: Kata 4.3.1 does not apply the `sizeLimit`, so the tmpfs is
  full at about half the guest's memory, the default of a tmpfs. The `sizeLimit` does not hold there, and no container
  of the pod can set a size with no privilege. A full shm there is still ENOSPC, a tool error, at that size: measured at
  the kit Size, 1.15 GiB, more than half of the container's share. Its memory still counts in that share, so when the
  shm and the container's other memory pass the limit, the guard
  ([ADR-0061](0061-a-memory-kill-ends-the-agents-processes-not-the-sandbox.md)) ends the Agent's processes and clears
  `/dev/shm`, as on a node. A program that needs ENOSPC at a quarter of the share does not get it there.
- **`/work` disk is a kit-fixed ephemeral-storage request of 10Gi on the `sandbox` container, with no cap.** The request
  places the pod and ranks it last under node disk pressure; no `sizeLimit` and no limit, because passing one evicts the
  pod and loses `/work` (T12). Disk is not part of the Size: Substrate's template size is cpu and memory only.
- **Each emptyDir of a Custodian pod has a `sizeLimit`**, which holds what the volume is for, so that no volume of a
  Custodian can fill the node's disk. Past it the kubelet evicts the pod, which ends its Workspace
  ([ADR-0021](0021-workspace-continuity-is-a-lease-that-answers-back.md)). On disk: the Effector's scratch 10Gi, which
  holds a push's new bare repository, the commits that it fetches from the cache (one Repo of the cache is at most 5
  GiB), the Sandbox's bundle (at most 1 GiB) with its index, and the LFS objects that the push uploads (at most 1 GiB),
  with room for a second push ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md));
  the conversations 1Gi, which are text; and the `/tmp` of `harness` and of `effector` 1Gi each. In memory: the key
  volumes of `harness` and of the Effector 1Mi each, `proxy`'s volume of its keys and leaves 16Mi, and the empty trust
  folder of an Instance with no trust ConfigMap 1Mi. The temporary folder of the pod of a function has 1Gi, for the tree
  of the Assembly and what the function writes. No run has measured these values, and no container of a Custodian
  requests ephemeral storage, so the node reserves none of it. `/work` of a Sandbox and of a Command pod keeps no
  `sizeLimit` (above).
- **Priority.** `jr2 up` creates two cluster-scoped PriorityClasses beside the CRDs: `jr2-control` (100000,
  PreemptLowerPriority) for the Orchestrator, the operator, the Instance's cache, the Instance Custodian and the check
  pod of a converge, which are small, fixed and needed by every run; `jr2-sandbox` (1000, preemptionPolicy `Never`) for
  each Sandbox, its Custodian, each Command pod, and each script pod and query pod
  ([ADR-0090](0090-a-workflows-logic-runs-as-a-script-or-a-query-and-a-write-is-a-state.md)). The pod of a function
  never has `jr2-control`: a Script or a Query that waits for a node must not evict a pod. The Instance Custodian is one
  pod that each Hook, each Instance Effect and each Menu-only Agent of the Instance needs
  ([ADR-0031](0031-menu-only-agents-run-on-the-instance-harness.md)): in a class that preempts nobody, it would wait
  behind the Sandboxes that fill a cluster after a roll or a drain. A pod of ordinary priority cannot preempt a live
  Workspace, and a waiting Sandbox evicts nobody. A pair has one class, because the loss of either pod ends the
  Workspace (ADR-0021): a Custodian that preempts for a Sandbox that then waits would evict for nothing. Both classes
  stay far below the system classes. A cluster with its own scheme names its classes in
  `priorityClasses: { control?, sandbox? }`.
- **Voluntary disruption.** A Sandbox pod, its Custodian pod, a Command pod and the Instance Custodian pod carry
  `cluster-autoscaler.kubernetes.io/safe-to-evict: "false"` and `karpenter.sh/do-not-disrupt: "true"`: moving one loses
  work (`/work`; live conversations; a command in flight; the Effects of the Effector there). A script pod that a
  Workspace took carries both too, for as long as it serves, because its loss ends a Script that is not idempotent
  `unknown` (ADR-0090). The operator adds them to a live pod of the pool when it accepts the take
  ([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md)). A
  ready script pod of the pool and a query pod carry neither: a ready pod holds no work, and jr2 runs a Query again in a
  new pod. The Orchestrator, the operator and the cache carry neither: a restarted Orchestrator re-attaches (ADR-0007),
  and the cache fetches again. No PodDisruptionBudget: `maxUnavailable: 0` blocks node upgrades without end. A drain
  ends in `workspace.lost`, and the body's policy decides (ADR-0021).
- **jr2's own pods are kit-sized, with no config key**: memory request = limit, a CPU request, no CPU limit (a
  provisioning burst needs CPU, and no Substrate move applies to them). A pod whose memory request is its limit is not
  above its request, so node memory pressure picks it after each pod that is. Orchestrator 500m / 1Gi. Operator 50m /
  128Mi: it caches the Workspace, Command and Function objects of the cluster and, by label, the pods of each pair, of
  each command and of each function, whose facts it copies into those objects
  ([ADR-0063](0063-the-orchestrator-watches-the-cluster.md)). The cache 50m, memory request 128Mi and limit 1Gi: an
  exception, since `git index-pack` spikes and its OOM costs only a refetch. The provider check pod of a converge
  (ADR-0019) has a `proxy` of 50m / 128Mi and a check container of 100m / 512Mi, for a few seconds. A query pod asks for
  100m / 512Mi. A script pod asks for 100m / 1280Mi, and on jr2's Kata the RuntimeClass adds its overhead, about 1.88
  GiB together. So each ready pod of the pool holds that much of a node.
- **The memory of the pod of a function was measured with the Kit image, and the memory of a script pod and its bound of
  4 Scripts are one choice.** The program of the pod uses about 65 MiB before a function comes, and each function adds a
  process of about 75 MiB to 85 MiB. One Script with the 32 MiB in flight that ADR-0090 permits has a peak of about 270
  MiB, and under 256 MiB the kernel killed it each time. In a script pod on a kind node, the kernel counts about 75 MiB
  of files to the pod too: one such Script had a peak of 296 MiB to 364 MiB, and two at one time 476 MiB to 507 MiB.
  Under 512 MiB, three at one time lost a function. So one script pod runs at most 4 Scripts at one time, and the next
  one waits (ADR-0090). Four Scripts that each write 32 MiB again and again had a peak of 920 MiB with no limit near,
  and lost each function under 768 MiB and one time of two under 896 MiB. Four that each keep 32 MiB and then read and
  write had a peak of 1016 MiB under 1 GiB. Under 1280 MiB no run lost a function, and the highest peak was 1013 MiB.
  The rest is for the files of the pod and for what the functions of the authors keep: a function that keeps more can
  still fill the pod. A query pod had 139 MiB while its function waited, and at most 209 MiB with 200 answers of 4 MB,
  eight at one time. The numbers hold with one setting of the allocator, which the program of the pod gives to the
  process of each function in `MALLOC_MMAP_THRESHOLD_`: with it, the memory of a large answer goes back at once. That
  process takes the variable out of its env before the function starts, so a function and what it starts do not see it.
- **The Custodian of a Sandbox asks for 150m and 1Gi**, in three containers: `harness` 100m / 768Mi; `proxy` 25m, memory
  request 128Mi and limit 1Gi; `effector` 25m, memory request 128Mi and limit 1Gi. The two limits above their requests
  are exceptions. The kernel counts the buffers of each socket of `proxy` to its container, a stream whose client stops
  reading fills them, and a kill of `proxy` cuts each connection of the Sandbox and of the Harness. The Effector imports
  a push's bundle with `git index-pack`, and its OOM costs the Effects in flight there, which the ledger settles
  (ADR-0067). A CPU request is about twice the largest mean that the container used over one minute. A container has no
  CPU limit, so the start of a Harness, which takes about 1.2 CPU-seconds, uses the node's spare CPU.
- **The numbers of a Sandbox's Custodian come from a measure** (2026-12-11). One kind node of 16 cpu ran the `@kind`
  tier, whose scripted model answers at once, and the `@model` tier on Qwen4 and on Haiku 5.5, with each Sandbox on
  Kata. A sampler read the cgroup of each container every 2 s: 287 Custodians of a Sandbox, and the Instance Custodian
  and the Orchestrator of 168 Instances. No container of a Custodian was killed for memory.
  - `harness`: with a limit of 1Gi, a working set of 107 MiB at rest and of 172 MiB at most. From 3m to 10m in its
    quietest minute, a mean of about 20m over the life of a Custodian, and 55m at most over one minute. A second run of
    the `@kind` tier had a limit of 512Mi: there Node takes a smaller heap, and the working set was 84 MiB at rest and
    132 MiB at most. A second measure ran one Harness process alone, with the heap of 259 MiB that Node takes at a limit
    of 512Mi. At the limit of 768Mi that the Harness has now, Node takes 432 MiB and frees memory later. There a Turn
    with 8 MiB of context had 289 MiB in the measure of the next item, and the other cases of this item are not
    measured. The conversations that the Harness holds cost 1 to 2 MiB of heap for each MiB of their text. The peak
    comes while the Harness builds one request to the model, and it grows with the context that the request carries.
    With the heap of 259 MiB it was 213 MiB of resident memory with 4 MiB of context (about 1M tokens), 245 MiB with 8
    MiB. With Compaction at a window of 200k tokens, it was below 255 MiB after 24 MiB of conversation. A model that
    states no context window has no Compaction: there the kernel killed the process at 42 MiB of conversation under a
    limit of 512Mi.
  - `harness` beside Scripts (2026-12-31): 4 Scripts with no `pin` that each run a program of 2 x 16 MiB of output again
    and again, and a Turn whose conversation has 8 MiB of text and which asks the model again at once. The number is
    `memory.peak` of the container on a kind node, the largest of all runs. With the 64 MiB that ADR-0090 lets the
    Harness hold and a limit of 512Mi, the kernel ended the Harness in each of 4 runs, and each Turn failed. The Scripts
    alone had 492 MiB, and the Turn alone 249 MiB. A lower bound did not give enough room: with 48 MiB the two together
    had 451 MiB (10 runs), and with 32 MiB 474 MiB (3 runs). With 64 MiB and a limit of 768Mi they had 591 MiB (10
    runs), the Scripts alone 483 MiB and the Turn alone 289 MiB, and the kernel ended nothing. So the limit is 768Mi.
    The bound does not count the content of a write and the `stdin` of a program, which the Harness holds until the
    guest agent takes them. So the same Turn ran beside two Scripts at the bound and two that each write 2 x 15 MiB
    again and again: 713 MiB (3 runs), which is 55 MiB below the limit. With 2 x 16 MiB of `stdin` in the place of the
    writes it was 574 MiB (3 runs). The kernel ended nothing there. No run has measured a larger conversation beside
    Scripts.
  - `proxy`: a working set of 12 MiB at most, 3m to 4m in its quietest minute and 11m at most over one minute; one
    Workspace pulled a Docker image of 176 MB through it for 0.4 CPU-seconds. A second measure ran `proxy` alone under
    load. It refuses a connection on the Sandbox's ports past 1,024, and at that number, with data on each connection
    and a client that reads it, it held 103 MiB: the request of 128Mi holds that. One stream of a model's answer (50
    events a second) costs 2m to 3m and 0.2 MiB. A stream whose client stops reading holds 7 to 10 MiB: the buffers of
    its two sockets, which the kernel grows to several MiB each, and on a connection to a host that speaks HTTP/2 the 4
    MiB window of the stream. Under a limit of 128Mi, the kernel killed `proxy` at 10 to 20 such streams. Under 1Gi it
    held 80 on each path (540 to 780 MiB), and the kernel killed it between 80 and 160. So the limit is 1Gi, and it is
    not a bound of what the 1,024 connections can hold: a Sandbox that stops reading more streams than that ends the
    `proxy` of its own Custodian, and no other ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)). The
    answers of a guest harness's model also wait in a buffer in `proxy`, which has a bound for all of them (ADR-0059).
  - `effector`: a working set of 16 MiB at most and 13m at most over one minute, with the pushes of the tier, which are
    small. `git index-pack --strict` of a pack of 570 MB, whose files do not compress and whose largest is 120 MB, ran
    to its end under a limit of 128Mi. A pack with deltas of large files is not measured, so the limit stays 1Gi.
  - Over the measure, the Custodians on the node asked a mean of 2.4 cpu with their first values (350m each) and used
    0.15 cpu.
- **The Instance Custodian asks for 350m and 1280Mi**: `harness` 250m / 1Gi, and `proxy` and `effector` 50m each, with a
  memory request of 128Mi and a limit of 1Gi, as in the Custodian of a Sandbox. Its load grows with the runs of the
  Instance, not with one Workspace: its Harness holds the conversation of each Menu-only Agent of each live run, and
  frees every conversation that no live run holds (ADR-0031); its `proxy` carries the model's answers to all of them;
  its Effector does each Instance Effect. The measure above saw it with a few runs at once only: a working set of 135
  MiB at most and 43m at most over one minute for `harness`. Alone, a Harness that held 160 conversations of 440 KB each
  had 338 MiB of resident memory, and a `proxy` that carried 16 streams of a model's answer used 55m, and 138m with 64.
  No run has measured an Instance Custodian, the Orchestrator or the cache under the load of many runs, so these stay
  first values. With a few runs at once, an Orchestrator had a working set of 318 MiB at most and used 74m at most over
  one minute; with 16 Queries that each had two answers of 16 MiB in flight, its peak was 865 MiB of its 1 GiB (ADR-0068
  bounds what it reads at one time); the cache held 21 MiB of its own and 95 MiB with the files that it read; the
  operator, on the node that held up to 12 Workspaces at once, had a working set of 40 MiB at most and used a mean of
  15m.

## Considered options

- **Sizes as named classes in `jr2.config.ts`, which the Machine names** (`workspace(body, { class: "browser" })`, the
  config maps the class to resources). Rejected: it breaks packaging. Two packages each name `browser` and mean
  different sizes, and the consumer must supply numbers only the package's author knew. A Node class (ADR-0052) is
  placement only — node labels are the cluster's facts; a memory need is the Machine's.
- **Raw `ResourceRequirements`, all of it.** Rejected: the author could set a request below the limit, leave out the
  memory limit, or reach fields Substrate refuses, and a Machine would depend on something the move drops.
- **A jr2 shape** (`{ memory, memoryLimit?, cpu }`). Rejected for the same reason in the other direction: one more
  translation at the move, for no gain the Substrate subset does not give.
- **Burstable: reserve the working peak, allow bursts to the limit.** About twice the density. Rejected: with no
  suspend, several Workspaces bursting at once is node pressure, and pressure evicts a whole pod with its `/work`.
- **Reserve CPU, never throttle.** Chosen first, then reversed: no mechanism tells a tool its CPU request (the lab tried
  affinity, CPU Manager, LXCFS, gVisor, Kata and `LD_PRELOAD` shims; all but affinity need a limit, and affinity misses
  `os.cpus()` and lets pods pin the same cores), while every container-aware runtime reads the limit.
- **The Instance Custodian's numbers for the Custodian of each Sandbox** (350m and 1280Mi). These were the first values,
  from a Harness that held each conversation of an Instance. Rejected: the measure found a Custodian of a Sandbox far
  below them, and a node places pods by their requests, so the difference kept Sandboxes Pending on a node whose CPU was
  idle.
- **A lower bound on the outputs that the Harness holds, and a limit of 512Mi.** Rejected: no bound that permits the
  largest program (32 MiB, ADR-0090) kept the Harness 64 MiB below that limit beside a large conversation, and a lower
  bound makes the Scripts of a Workspace wait for each other longer: with 48 MiB the 4 Scripts alone took 35 s at the
  median of 3 runs, and with 64 MiB 22 s.
- **Small socket buffers and HTTP/2 windows in `proxy`, so that a limit of 128Mi holds more stalled streams.** With
  buffers of 64 KiB to a client and 192 KiB to a host, and a window of 512 KiB for each HTTP/2 stream, a stalled stream
  held 0.5 to 0.7 MiB. Rejected: the buffer to a host is the TCP window. With 20 ms added to the round trip, a tunnel
  fell from 150 to 9 MiB/s and one HTTP/2 stream from 125 to 24 MiB/s. The kernel still killed `proxy`, at 160 to 240
  stalled streams.
- **An `shm` field, or a `/work` disk field, on the Size.** Deferred: Substrate has neither. A jr2 field beside the Size
  can come when a real Machine needs one.
- **`/dev/shm` without a `sizeLimit`, or the container's 64Mi default.** Rejected: unbounded, a full shm OOM-kills the
  container and poisons its restart; 64Mi crashed Chromium renderers when Playwright's `--disable-dev-shm-usage` was
  off.

## Consequences

- An OOM in the `sandbox` container kills no Harness: the Harness is in the Custodian. What it kills there, and what the
  Agent is told, is [ADR-0061](0061-a-memory-kill-ends-the-agents-processes-not-the-sandbox.md)'s.
- A Workspace costs its Size and its Custodian: 150m and 1Gi of requests beside each Sandbox with the kit numbers. That
  is the price of a Harness, a `proxy` and an Effector that no Workspace code shares a pod with
  ([ADR-0005](0005-sandbox-pod-composition.md)).
- A Workspace parked on a Gate holds its whole Size and its Custodian. That is the density problem R15 exists for.
- On a move to Substrate, a Workspace with a User Container split needs a microVM pool: Substrate accepts per-container
  limits on microVM runtimes only, and gVisor refuses them.
- `jr2 up` warns — never refuses — when none of the current Sandbox nodes that a Workspace can land on could hold its
  Size, with the overhead of its RuntimeClass (the ADR-0052 stance: the node set moves).
- The kit-sized pods of an Instance ask for 900m before any Sandbox (the Orchestrator, the Instance Custodian and the
  cache), and the operator asks the cluster for 50m once. An Instance with a Script adds its ready script pods, 1 for
  each selection by default
  ([ADR-0052](0052-a-sandbox-lands-where-an-ordinary-pod-lands-and-its-custodian-is-an-ordinary-pod.md)), each with the
  overhead of its RuntimeClass. Each Sandbox adds its Size, its Custodian's 150m and, on jr2's Kata, the RuntimeClass's
  250m overhead. So the `@kind` tier on a 4-vCPU hosted runner runs one worker, not the profile's four
  (`just e2e-kind 1` in the release job, ADR-0055): a node of the runner allocates 4 cpu, its system pods ask about 1,
  and one scenario with one Workspace of the tier's Size asks 1.8 cpu (the 900m, and 900m for the Workspace). One worker
  on one node is still too little: the tier's scenario of two Pool workers' nested Workspaces asks 3.3 cpu (four
  Workspaces of a 200m Size, 600m each, and the 900m). So the runner's kind cluster has two nodes that both take pods
  (`e2e/clusters/kind-runner.yaml`): each node is a container on the runner and reports its 4 cpu, so the cluster places
  8 cpu of requests on 4 real ones. The requests are the kit's and are not lowered for a runner.
