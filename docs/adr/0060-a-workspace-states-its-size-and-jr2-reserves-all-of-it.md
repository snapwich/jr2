# A Workspace states its Size, and jr2 reserves all of it

No jr2 pod asked Kubernetes for anything. `Sandbox.spec.resources` existed and nothing filled it; the Custodian, the
Instance Harness and the Orchestrator set nothing either. Every pod was BestEffort, so the scheduler packed Sandboxes
without limit, the cluster autoscaler saw no demand, and a full cluster showed up as OOMKill and eviction instead of
Pending — an eviction takes `/work` with it (ADR-0021). The scaling review (2026-09-27) and a lab of real workloads on
the home cluster (2026-09-28: Playwright, `tsc` + vitest on hono, `cargo build` of ripgrep; one run each) measured what
a Sandbox uses. The shape follows Agent Substrate's, because that keeps a door to Substrate open at low cost.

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
  own processes (QEMU, the shim and virtiofsd) run in the pod's cgroup. jr2's RuntimeClass states that cost, measured
  with a margin, as its `overhead.podFixed` (640 MiB and 250m), so the scheduler places the pod by its Size plus the
  overhead, a ResourceQuota counts both, and jr2 code adds nothing. In the guest, the guest's kernel and agent use
  memory of the VM: jr2's handler raises Kata's `overhead_memory` (448 MiB), so that the VM gets that memory on top of
  the Size and the Harness can reach its whole share. The guest's kernel keeps a part of the VM's memory that grows with
  the VM, so the fixed value holds up to a bound: measured at Sizes of 2, 8 and 12 GiB; a larger Size is not measured,
  and there the guest's OOM killer can end a process a little below its limit. The guest's memory is memory of QEMU in
  the pod's cgroup on the node, whose limit is the Size plus `overhead.podFixed`, so `overhead.podFixed` holds
  `overhead_memory` too, not only the VM's own processes; else the node kills QEMU, and the whole Sandbox, when the
  guest uses its memory. The Size stays what the Machine states; `jr2 up` prints the overhead beside it in its capacity
  lines. A Sandbox on the node's kernel has no overhead.
- **The CPU limit is enforced.** Nothing reads a CPU request (the cgroup shows `cpu.max = max`), while Node's
  `availableParallelism`, Go 1.25, Rust and cargo, the JVM, .NET and every Substrate runtime read the limit. Throttling
  is the accepted cost.
- **Tools that read neither the limit nor affinity get hints**, from the Downward API (`limits.cpu`, divisor 1):
  `JR2_CPUS`, `OMP_NUM_THREADS` (which also makes `nproc` answer N), `PYTHON_CPU_COUNT`, `GOMAXPROCS`. `os.cpus()` still
  reports the node, and Playwright sizes its workers from it alone, so a Machine passes `--workers=$JR2_CPUS`; the Agent
  is told its CPU count by the Briefing ([ADR-0062](0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md)), never
  by the Frame.
- **jr2 splits the Size inside the pod.** The Custodian is outside the pod
  ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)), so it takes no part of the Size. The User
  Container takes its split if the Machine states one — `user` widens from a string to
  `{ image, resources?: { limits: { memory?, cpu? } } }` (ADR-0005 foresaw the widening) — and otherwise shares the pod
  budget with no limit of its own. In the Kata case such a container has the whole Size as its own limit in the guest,
  as the Harness container has (measured on jr2's RuntimeClass: `memory.max` is the Size in both). So the two together
  can use more memory than the guest has, which no container's limit stops, and the guest's kernel then kills the
  process with the highest mark, an Agent's
  ([ADR-0061](0061-a-memory-kill-ends-the-agents-processes-not-the-harness.md), layer 3), while the Harness container is
  below its limit. jr2 tells the Agent that kill with its cause (ADR-0061). A split keeps the User Container's programs
  inside a limit of their own; an author need not give one. The Sandbox Effector, in a pod that has one
  ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-signs-its-wire.md)), has no split and no limit of its own
  and shares the pod budget the same way. In a Sandbox with Docker access the Docker daemon has a container of its own
  ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)), and each container
  that the daemon starts runs in its cgroup. It takes its split if the Machine states one,
  `docker: { access, resources }` in the shape of the User Container's, and otherwise shares the pod budget with no
  limit of its own, as a User Container with no split does, and jr2 sets no default split. With rootless Docker access
  `docker run --memory` and the other resource flags of Docker do nothing, because the rootless daemon has no cgroup
  driver in the guest; with rootful Docker access they hold. The Harness container gets the rest as its own limit, so an
  OOM stays per container where it can. Pod-level resources (KEP-2837) hold the whole-pod ceiling. A server with the
  PodLevelResources gate off drops them without a word, so `jr2 up` dry-runs a pod that states them and refuses the
  cluster when they are gone. `jr2 up` refuses a split that leaves the Harness below its floor (256Mi) and names the
  line.
- **Kit numbers.** Default Size: memory 2Gi, cpu 1. Node gives each process a V8 heap of about 55% of its container
  limit, and hono's `tsc` aborted with a heap error below about 1.1Gi, so 1Gi fails a common task. 2Gi covers `tsc` +
  vitest, `cargo build` and Playwright at 2 workers; Playwright at 4 workers and large monorepos state a Size. No
  `NODE_OPTIONS` heap raise: a V8 abort is a tool error the Agent reads, while a bigger heap turns it into a kernel
  kill.
- **`/dev/shm` is a memory-backed emptyDir in the Harness container only**, `sizeLimit` = 25% of the Harness share
  (minimum 64Mi). It reserves nothing extra (shm is charged inside the Harness limit), and a full shm is ENOSPC or
  SIGBUS — a tool error, never an OOM (lab). The Harness clears it at start: shm files outlive a container restart and
  stay charged to the pod, which crash-looped the restarted container in the lab. There is no `shm` field; a Machine
  that needs more raises its Size. In the Kata case
  ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)) the mount at
  `/dev/shm` is a tmpfs in the guest with no size of its own: Kata 4.3.1 does not apply the `sizeLimit`, so the tmpfs is
  full at about half the guest's memory, the default of a tmpfs. The `sizeLimit` does not hold there, and no container
  of the pod can set a size with no privilege. A full shm there is still ENOSPC, a tool error, at that size: measured at
  the kit Size, 1.15 GiB, more than half of the Harness's share. Its memory still counts in the Harness's share, so when
  the shm and the Harness's other memory pass the limit, the guard
  ([ADR-0061](0061-a-memory-kill-ends-the-agents-processes-not-the-harness.md)) ends the Agent's processes and clears
  `/dev/shm`, as on a node. A program that needs ENOSPC at a quarter of the share does not get it there.
- **`/work` disk is a kit-fixed ephemeral-storage request of 10Gi on the Harness container, with no cap.** The request
  places the pod and ranks it last under node disk pressure; no `sizeLimit` and no limit, because passing one evicts the
  pod and loses `/work` (T12). Disk is not part of the Size: Substrate's template size is cpu and memory only.
- **Priority.** `jr2 up` creates two cluster-scoped PriorityClasses beside the CRDs: `jr2-control` (100000,
  PreemptLowerPriority) for the Orchestrator, the operator and the Repo cache agent — small, fixed and needed by every
  Sandbox — and the Instance Effector ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-signs-its-wire.md)),
  small and fixed; `jr2-sandbox` (1000, preemptionPolicy `Never`) for Sandboxes and the Instance Harness — a pod of
  ordinary priority cannot preempt a live Workspace, and a waiting Sandbox evicts nobody. Both stay far below the system
  classes. A cluster with its own scheme names its classes in `priorityClasses: { control?, sandbox? }`.
- **Voluntary disruption.** A Sandbox pod and the Instance Harness pod carry
  `cluster-autoscaler.kubernetes.io/safe-to-evict: "false"` and `karpenter.sh/do-not-disrupt: "true"`: moving either
  loses work (`/work`; live conversations). The Orchestrator, the operator, the Repo cache agent and the Instance
  Effector carry neither — a restarted Orchestrator re-attaches (ADR-0007), and a stopping Effector finishes its Effects
  first. No PodDisruptionBudget: `maxUnavailable: 0` blocks node upgrades without end. A drain ends in `workspace.lost`,
  and the body's policy decides (ADR-0021).
- **jr2's own pods are kit-sized, with no config key**: memory request = limit, a CPU request, no CPU limit (a
  provisioning burst needs CPU, and no Substrate move applies to them). Orchestrator 500m / 1Gi. Instance Harness 250m /
  1Gi (it frees every conversation no live run holds — ADR-0031). Operator 50m / 128Mi: it caches the Repos of the
  cluster and no pod, because agent-sandbox makes each Sandbox's pod (ADR-0001); measured on kind at a peak of 22 MiB
  and 6 s of CPU over the whole `@kind` tier, 123 scenarios with four Instances at a time (2026-11-30). Instance
  Effector 50m / 128Mi. Repo cache agent 50m, memory request 128Mi and limit 1Gi — the one exception, since
  `git index-pack` spikes and its OOM costs only a refetch. The Custodian pod on each Sandbox node
  ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)): Envoy 50m / 1536Mi, the control process 50m /
  384Mi, and the uplink, which runs once at the pod's start, 50m / 32Mi. Each pod holds each slot of its Instance, so
  the sizes are for a full range: 128 slots of 30 entries each, 5 of them Intercepted. Measured on kind as each
  container's peak memory: Envoy 652 MiB and the control process 260 MiB when a pod starts with each slot or takes them
  live, and Envoy 1,222 MiB and the control process 293 MiB when each slot's rules change at once (the old rules drain
  for 60 s beside the new ones). An OOM of either container cuts each connection of the Harness pods on its node.
  Measured idle: 98 MiB and 6 millicores for the pod with no live slot, and 144 MiB and 7 millicores with 20. Each of
  the two pods that probe the Fence on a Sandbox node at a converge (ADR-0084): 50m / 96Mi, for a few seconds; one
  Node.js process, measured at a peak of 47 MiB.

## Considered options

- **Sizes as named classes in `jr2.config.ts`, which the Machine names** (`workspace(body, { class: "browser" })`, the
  config maps the class to resources). Rejected: it breaks packaging. Two packages each name `browser` and mean
  different sizes, and the consumer must supply numbers only the package's author knew. ADR-0052's named class stays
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
- **An `shm` field, or a `/work` disk field, on the Size.** Deferred: Substrate has neither. A jr2 field beside the Size
  can come when a real Machine needs one.
- **`/dev/shm` without a `sizeLimit`, or the container's 64Mi default.** Rejected: unbounded, a full shm OOM-kills the
  container and poisons its restart; 64Mi crashed Chromium renderers when Playwright's `--disable-dev-shm-usage` was
  off.

## Consequences

- ADR-0005 is rewritten in place: containers now carry limits from the Size, the User Container may take a split, and
  `/dev/shm` joins the Harness container's mounts.
- ADR-0052 gains `sandbox.resources` beside `nodeSelector` and `tolerations`; its reserved named class stays placement
  only, so its `node:` name stays.
- On the node's kernel, an OOM in the Harness container still kills the Harness with the Agent's processes (cgroup v2
  group kill). In a Kata guest no group kill is set, so the kernel can end one process
  ([ADR-0061](0061-a-memory-kill-ends-the-agents-processes-not-the-harness.md)). Containing it is ADR-0061.
- A Workspace parked on a Gate holds its whole Size. That is the density problem R15 exists for.
- On a move to Substrate, a Workspace with a User Container split needs a microVM pool: Substrate accepts per-container
  limits on microVM runtimes only, and gVisor refuses them.
- `jr2 up` warns — never refuses — when no current Sandbox node could hold a Workspace's Size, with the RuntimeClass
  overhead in the Kata case (the ADR-0052 stance: the node set moves).
- GLOSSARY.md gains **Size**.
- The kit-sized control pods ask a node for 850m a scenario before any Sandbox, the Custodian pod asks each Sandbox node
  for 100m more, and Multus asks each node for 100m. On Kata each Sandbox pod also asks the RuntimeClass's 250m
  overhead, so the `@kind` tier on a 4-vCPU hosted runner runs one worker, not the profile's four (`just e2e-kind 1` in
  the release job, ADR-0055). v0.4.0's release run measured four workers on the node's kernel: they left every Sandbox
  Pending on `Insufficient cpu`. The requests are the kit's and are not lowered for a runner.
