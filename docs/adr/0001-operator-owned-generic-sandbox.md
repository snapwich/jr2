# Sandboxes are provisioned by a Kubernetes operator via a generic CRD

A `Sandbox` custom resource describes infrastructure only — a primary container, a generic list of additional sidecar
container specs, volumes, resources, secrets, idle timeout — and a custom operator reconciles it into one Pod — created
once, never recreated: a pod that is gone or terminal makes the Sandbox `Lost` (ADR-0021) — and no Service: the
Orchestrator reaches the Harness through the Custodian's uplink
([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)). The CR names the pod's place on the Fence
(`spec.network`: the attachment and the nameserver), and the operator makes that attachment the pod's default network
and that nameserver its only DNS server. The pod is hardened at the host boundary:
`automountServiceAccountToken: false`, and a `securityContext` (`runAsNonRoot`, `allowPrivilegeEscalation: false`, drop
`ALL`, seccomp `RuntimeDefault`) on each container that jr2 owns ([ADR-0005](0005-sandbox-pod-composition.md)), but the
Docker daemon's container, which is privileged in the guest
([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)). In the Kata case the CR
names jr2's RuntimeClass (`spec.runtimeClassName`), and the operator puts it on the pod, so the pod runs on a kernel of
its own and its seccomp profile holds in the guest (ADR-0085). The CRD names the Repos a Sandbox needs by identity —
enough for the operator to place the pod and mount each node cache read-only (ADR-0051) — and knows nothing about
clones, worktrees, or Agents; those are layered on by the Orchestrator after the Sandbox reaches `Ready`. The operator
also publishes what the Orchestrator needs to know about the pod onto the Sandbox's status — `podUID`, a scheduling
condition with the scheduler's message, the Harness container's restarts and last terminated reason, the restarts and
last terminated reason of the Sandbox Effector's container and of the Docker daemon's container (the `sidecars` entries
named `effector` and `dockerd`), the uid of each container — because the Orchestrator watches Sandboxes and never reads
a Pod ([ADR-0063](0063-the-orchestrator-watches-the-cluster.md)).

We chose the operator over the Orchestrator calling the Kubernetes API directly because the custom resource _is_ the
durable desired state: Sandboxes survive an Orchestrator restart, and garbage collection / readiness / retries live in
one reconciler instead of being threaded through the Machine. We kept the CRD generic (rather than coding/worktree-aware
with an init-container clone) so the operator stays workflow-agnostic — matching jr2's thesis that the framework is a
grab-bag of composable pieces, with git/worktree being just one piece a coding Machine bolts on. The operator is
git-aware to exactly the extent of the `Repo` CRD and the cache agent that keeps a bare checkout per node (ADR-0051),
and of `gitCredentials`, the push Secrets a Sandbox names, which it projects into the Sandbox Effector (the `sidecars`
entry named `effector`) alone (ADR-0051, ADR-0068): a fetch is infrastructure, shared by every Sandbox on the node; a
worktree is a Machine's. The cost is an extra runtime step (worktree setup as its own state that can fail independently)
and an operator to build and maintain.

## The Harness is the primary container; sidecars are opaque fragments

The CR's `spec.image` is the **Harness** — jr2's own server hosting the instance's Agents (ADR-0005/0018/0027).
Everything else in the pod rides `spec.sidecars`: plain Kubernetes `Container` fragments (image, ports, env,
volumeMounts) the operator schedules **without understanding them** — exactly as a Deployment's pod template carries
arbitrary containers without the controller knowing their roles. That is how the User Container (ADR-0005) and the
Sandbox Effector (ADR-0068) land in the pod with zero operator awareness: `kubeSandbox` compiles them into the sidecar
list when it builds the CR. The Custodian is not in the pod (ADR-0084). Containers cannot be added to a live pod (native
containers, that is), so everything a Sandbox will run must be in the spec at spin-up.

One Harness **image** serves many **Agents** — the Harness resolves model, instructions, and its Menu at runtime without
a rebuild, reading the definition each admission carries (ADR-0018, ADR-0049) and reading the Menu through the Custodian
per turn (ADR-0013). So the Orchestrator injects a fixed Harness image plus **config** (env + the prepared clones),
never a per-Agent image build. The HTTP prompt body itself carries only `{message, images}`, so anything persona-shaping
is set at provision time, not per request.

## Idle GC: a renewed lease, not a TTL

The operator reaps **abandoned** Sandboxes — ones whose Orchestrator is gone — as the backstop behind the Orchestrator's
own teardown (ADR-0012). "Abandoned" is defined by a lease: each live workspace renews a keepalive annotation
(`jr2.dev/keepalive: <timestamp>`) on its CR, and the operator deletes a Sandbox only once `spec.idleTimeout` (default
`30m`) has elapsed since **max(creation, last keepalive)**. A run parked on a Gate for hours keeps its Sandbox — its
lease is still renewing — while a `kill -9`'d Orchestrator's Sandboxes reap one idle-timeout later. An Orchestrator that
restarts within the timeout re-attaches and resumes renewing; one that stays down longer finds the CR gone and delivers
`workspace.lost` to the restored body. Creation counts as the initial lease, so a CR whose run faults before it ever
renews is still reaped on schedule. The lease is renewed from the CR's write, so a Sandbox that waits for a node or for
quota is never taken for abandoned (ADR-0064).

There are no ownerReferences in this scheme — nothing in the cluster represents a run, so liveness has to be asserted,
not referenced. The lease only asserts; the Orchestrator learns from its watch of the Sandboxes (ADR-0021, ADR-0063).

## The operator scales with Sandboxes, not with the cluster

The operator is deployed once per cluster (ADR-0008), so its cost must follow what jr2 runs, not what the cluster runs.
The scaling review (R7, 2026-09-30) found it fine at 40 Sandboxes and predicted the breaks at hundreds, or on a busy
cluster; these are the rules.

- **The operator caches only what it labels.** controller-runtime keeps an in-memory copy of every object a controller
  watches; the Pod informer takes the selector `app.kubernetes.io/managed-by=jr2-operator`, which every object the
  operator creates carries, so memory and watch traffic are O(Sandboxes) whatever cluster the operator lands in.
  Sandboxes and Repos are jr2's own kinds and are cached whole. The one read that must not trust the cache — the
  confirmation before a pod is declared lost (ADR-0021) — goes past it through the API reader.
- **Reconciles run in parallel, at fixed numbers.** controller-runtime never reconciles one Sandbox twice at once and a
  reconcile holds no shared state, so the Sandbox controller runs 16 workers, the Repo controller 4, and the client's
  rate limit is 100 QPS with a burst of 200, so a burst of CRs is placed in a fraction of a second instead of one API
  round trip at a time. Kit values, not config: nobody has a reading to tune them by, and the API server's own priority
  and fairness still governs.
- **A Repo event wakes only the Sandboxes it changes.** A Sandbox reads only its own node's entry of each Repo it names
  (ADR-0051, ADR-0053), so the Repo watch diffs `status.nodes` and enqueues the Sandboxes naming the Repo whose
  `status.node` changed; a spec change wakes them all. Without this a cache agent's per-fetch status write woke every
  Sandbox naming the Repo on every node, S×N per interval and S² on a burst of asks.
- **The token Secret is owned from birth.** The Orchestrator writes the CR first, then the Secret with the CR as its
  owner, so no path — an ownerRef patch that fails, an Orchestrator that dies between the two writes — leaves a token
  behind on the cluster. The pod is created the moment the CR is seen and may reach its mount before the Secret lands;
  kubelet retries the mount, and the Secret arrives one API round trip after the CR, well before the scheduler and
  kubelet get there.

Not taken (R15): a parked Workspace releasing its pod. A run parked on a Gate for hours holds a pod for hours; that is
the problem Agent Substrate exists for, and upstream Kubernetes has no production checkpoint/restore to build it on. The
one constraint kept: the Sandbox CRD stays close to `agent-sandbox`'s shape, so a backend swap stays possible.

## Known limitations

These are accepted gaps in the current operator, recorded so they aren't silently forgotten. Each is a deliberate
deferral.

- **Sidecars are plain containers, not native sidecars.** They are scheduled as ordinary `containers`, not Kubernetes
  ≥1.29 native sidecars (`initContainers` with `restartPolicy: Always`). There is no start-ordering or
  termination-ordering guarantee between the Harness and its sidecars — the Harness may begin serving before the Sandbox
  Effector is up, or outlive it during shutdown. Start-up is covered without ordering: the Sandbox Effector's readiness
  probe holds the pod's Ready, which holds the Sandbox's, so no Effect is sent before it serves
  ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-signs-its-wire.md)). Revisit if ordering becomes
  load-bearing.
- **`reconcileStatus` writes status only when it changed.** Every status write is a watch event at the Orchestrator
  (ADR-0063), so an unconditional `Status().Update` per reconcile would wake it for nothing.
- **Consumers must gate on `phase: Ready`.** Only `phase: Ready` (backed by a readiness probe) means "serving". The
  `Terminating` phase is best-effort — there is no finalizer, so a fast delete may GC the Pod before the phase is
  observed.
