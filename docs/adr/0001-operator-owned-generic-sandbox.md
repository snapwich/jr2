# agent-sandbox runs a Sandbox's pod; the Orchestrator composes the pod and judges it

Each Sandbox is a `Sandbox` custom resource of agent-sandbox (`agents.x-k8s.io/v1beta1`, the core release of the
kubernetes-sigs project), and agent-sandbox's controller is the lifecycle controller: it makes the one pod of a Sandbox
CR from the CR's `spec.podTemplate`, and it deletes the CR at the CR's `spec.shutdownTime`, after which the garbage
collector deletes the pod and each object that the CR owns. `jr2 up` installs the controller, or uses the install of
another owner as it is (ADR-0019). jr2 keeps three things of its own around it: an admission policy that refuses a
second pod for a Sandbox ([ADR-0021](0021-workspace-continuity-is-a-lease-that-answers-back.md)), the Orchestrator's
watch of the Pod ([ADR-0063](0063-the-orchestrator-watches-the-cluster.md)), and its `Repo` kind with the Repo
controller and the cache agent ([ADR-0051](0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-on-the-node.md)). It uses
no warm pools.

**The Orchestrator composes the whole pod.** It writes the Sandbox CR with the pod's labels, annotations and spec in
`spec.podTemplate`, and agent-sandbox makes the pod from it and changes nothing in the spec. The template holds:

- the containers: the Harness container from the Sandbox Image, the User Container, the Sandbox Effector and the Docker
  daemon ([ADR-0005](0005-sandbox-pod-composition.md)), with their exec probes (ADR-0063) and
  `terminationMessagePolicy: FallbackToLogsOnError`;
- the hardening at the host boundary: `automountServiceAccountToken: false`, the pod's seccomp profile `RuntimeDefault`,
  `fsGroup`, and a `securityContext` (`runAsNonRoot`, `allowPrivilegeEscalation: false`, drop `ALL`, seccomp
  `RuntimeDefault`) on each container that jr2 owns (ADR-0005), but the Docker daemon's container, which is privileged
  in the guest and states its own
  ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md));
- the pod's place on the Fence: the Multus annotation that makes the Sandbox's attachment the pod's default network, and
  the Fence's nameserver as its only DNS server (`dnsPolicy: None`)
  ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md));
- in the Kata case, jr2's RuntimeClass, so the pod runs on a kernel of its own and its seccomp profile holds in the
  guest (ADR-0085);
- the Size as resources and the priority class `jr2-sandbox`
  ([ADR-0060](0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md)), and the placement from `sandbox.*`
  ([ADR-0052](0052-a-sandbox-lands-where-an-ordinary-pod-lands-and-the-cache-follows-it.md));
- each Repo cache that the Sandbox needs, mounted read-only from the node, a soft node affinity toward the nodes whose
  Repo status holds those caches, which the Orchestrator reads when it writes the CR, and the readiness gate of the Repo
  cache (ADR-0051);
- the push Secret of each `git.credentials` entry that the Sandbox's pushes spend, projected into the Sandbox Effector
  alone (ADR-0051, [ADR-0068](0068-an-effector-holds-an-effects-secrets-and-signs-its-wire.md));
- the labels that the `jr2 workspace` verbs and the Pod watch select by, and the fetch asks as annotations
  ([ADR-0053](0053-a-fetch-inside-the-pod-asks-the-node-cache-and-the-cache-asks-the-remote.md)).

On the CR itself the Orchestrator writes `service: false`, so agent-sandbox makes no Service: the Orchestrator reaches
the Harness through the Custodian's uplink (ADR-0084). It writes `shutdownPolicy: Delete` and `shutdownTime`, which the
Lease moves (below). It writes each of these values explicitly, because agent-sandbox's defaults differ (it keeps a CR
whose time has passed, and it keeps a Service that another controller owns under the CR's name and then reports an
error).

agent-sandbox adds a label (`agents.x-k8s.io/sandbox-name-hash`), two annotations and its controller owner reference to
the pod. It drops a template label or annotation under its own prefixes (`agents.x-k8s.io/`,
`extensions.agents.x-k8s.io/`), and jr2 writes none. The pod has the CR's name. A later change of the template's labels
and annotations reaches the live pod; a change of the template's spec does not, so the pod stays the pod that was made
(ADR-0021). jr2's real Sandbox pod, made by agent-sandbox, was the same as the pod that jr2's own controller made,
except for those additions and the per-Sandbox token hash, on Kata and behind the Fence (2026-11-29).

The CR names nothing of clones, Worktrees or Agents. The Orchestrator layers those on after the pod is Ready, through
the Harness's attach (ADR-0063). The Sandbox CR is the durable desired state: a Sandbox outlives an Orchestrator
restart, and its end at its shutdown time needs no live Orchestrator (with an agent-sandbox of the pinned version or
newer, [ADR-0019](0019-one-converging-command-against-the-current-context.md)).

The **operator** is jr2's controller of Repos: the `Repo` CRD, the Repo controller and the cache agent, the one part of
jr2 that knows git as infrastructure (ADR-0051). Its image also runs the DaemonSet `jr2-fence-node` (ADR-0084).

## The Harness is the primary container; the other containers are the Orchestrator's

The Harness container runs jr2's own server, which hosts the Instance's Agents (ADR-0005, ADR-0018, ADR-0027). The User
Container, the Sandbox Effector and the Docker daemon are the other containers of the template. agent-sandbox schedules
the pod **without understanding them**, as a Deployment's controller does with a pod template. Containers cannot be
added to a live pod, so all that a Sandbox will run must be in the template when the CR is written.

One Harness **image** serves many **Agents**: the Harness resolves model, instructions and its Menu at runtime with no
rebuild, from the definition that each admission carries (ADR-0018, ADR-0049) and from the Menu that it reads through
the Custodian at each Turn (ADR-0013). So the Orchestrator gives a fixed Harness image plus **config** (env and the
prepared clones), and never builds an image for an Agent. The HTTP prompt body carries only `{message, images}`, so all
that shapes a persona is set at provision, not for each request.

## The end of a Sandbox: the Lease moves its shutdown time

agent-sandbox deletes a Sandbox CR at its `spec.shutdownTime` when its `shutdownPolicy` is `Delete`. The Kubernetes
garbage collector then deletes the pod and each object whose owner reference names the CR: the token Secret, the
Effector's key Secret, the trust ConfigMap and the Sandbox's Fence objects. This is the backstop behind the
Orchestrator's own teardown (ADR-0012) for a Sandbox whose Orchestrator is gone.

The Lease (ADR-0021) sets the time: the CR's first write sets `shutdownTime` to 30 minutes after the write, and each
renewal sets it to 30 minutes after the renewal. A run parked on a Gate for hours keeps its Sandbox, because its Lease
still renews. The Sandboxes of an Orchestrator that was killed with `kill -9` go 30 minutes after their last renewal. An
Orchestrator that restarts within that time attaches again and renews again; one that stays down for longer finds the CR
gone and delivers `workspace.lost` to the restored body. The first write is the first Lease, so a CR whose run faults
before it renews is still deleted on time. The time is set from the CR's write, so a Sandbox that waits for a node or
for quota is never deleted as abandoned (ADR-0064). A renewal changes the CR's spec and not the pod: the pod keeps its
UID and stays Ready.

The time is absolute: the Orchestrator writes it from its clock, and agent-sandbox's controller reads it with its own.
Clocks that differ by seconds (ADR-0068 measured a host whose clock steps back by up to 2.9 s) move the end by that
much, which 30 minutes absorb.

No owner reference ties a Sandbox to a run, because nothing in the cluster represents a run: the Lease asserts liveness,
and the Orchestrator learns from its watch (ADR-0021, ADR-0063).

## The controllers scale with Sandboxes, not with the cluster

The controllers are deployed once for each cluster (ADR-0008), so their cost must follow what jr2 runs, not what the
cluster runs.

- **The lifecycle controller caches only its own pods.** jr2 runs agent-sandbox's controller with
  `--cache-label-selectors=true`, so its Pod and Service caches hold only the objects with agent-sandbox's own label,
  which each pod that it makes carries; it caches the Sandbox CRs whole. The operator caches the Repos. With 20 Sandbox
  CRs made at once on one kind cluster, each with one busybox pod of `10m`/`16Mi` on runc (not a Sandbox with a Harness,
  and not on Kata), agent-sandbox had all pods Ready in 13.3–16.0 s (4 runs) and jr2's own controller in 14.8–22.6 s (3
  runs); the pod start, not the controller, set the time (2026-11-29).
- **The Repo controller runs 4 workers**, and the operator's client has a rate limit of 100 QPS with a burst of 200. Kit
  values, not config: nobody has a reading to tune them by, and the API server's own priority and fairness still
  governs.
- **The token Secret is owned from birth.** The Orchestrator writes the CR first, then the Secret with the CR as its
  owner, so no path (an ownerRef patch that fails, an Orchestrator that dies between the two writes) leaves a token on
  the cluster. agent-sandbox makes the pod as soon as it sees the CR, and the pod can reach its mount before the Secret
  is there; the kubelet retries the mount, and the Secret arrives one API round trip after the CR, well before the
  scheduler and the kubelet get there.

## Known limitations

These are accepted gaps, recorded so that they are not forgotten.

- **The other containers are plain containers, not native sidecars.** They are ordinary `containers`, not Kubernetes
  ≥1.29 native sidecars (`initContainers` with `restartPolicy: Always`). Nothing orders the start or the end of the
  Harness and the containers beside it: the Harness can serve before the Sandbox Effector is up, or live after it during
  shutdown. The start is covered with no order: the Sandbox Effector's readiness probe holds the pod's Ready, so no
  Effect is sent before it serves (ADR-0068). Revisit if order becomes load-bearing.
- **Consumers must gate on the pod's Ready.** Only the Ready of the pod with the recorded UID, which includes the Repo
  readiness gate when the pod mounts a Repo, on the Fence (ADR-0063), means "serving". agent-sandbox's own `Ready`
  condition on the CR also needs the pod's IP; a pod on the Fence has its slot's address as its IP.
- **agent-sandbox's controller can create pods in each namespace.** Its ClusterRole has `pods`, `services` and
  `persistentvolumeclaims` (all verbs) in each namespace, and no Secrets. So who can create a Sandbox CR in a namespace
  can make each pod that the namespace admits there; the Orchestrator gets that through `create` on Sandbox CRs, as each
  Role that makes pods does. jr2's policies judge the pod, not its maker (ADR-0084).
- **The CR's status publishes the pod's IP.** On the Fence that is the Sandbox's slot address, which only the
  Custodian's uplink reaches, and which the slot Secret and the CR's template already hold. Nothing of jr2 reads it.
- **A Sandbox does not suspend.** A run parked on a Gate holds a pod for hours. agent-sandbox can delete a pod and make
  a new one later, but `/work` is an emptyDir, so the new pod continues nothing (ADR-0021). The problem is the one that
  Agent Substrate exists for, and upstream Kubernetes has no production checkpoint and restore to build it on.

## Considered options

- **jr2's own Sandbox kind and controller.** A `core.jr2.dev` `Sandbox` CRD with a generic list of containers, which
  jr2's operator reconciled into one pod, with a status half that published the pod's facts (`phase`, `podUID`, a
  scheduling condition, the Harness's restarts and last end) and an idle reap from a keepalive annotation. Rejected: it
  adds no security, because the pod is the same pod and jr2's policies and the Fence judge the pod, not its maker; and
  it is code that jr2 maintains, a CRD, a reconciler and its tests, that a project of the Kubernetes community maintains
  for the same purpose.
- **The Orchestrator creates the pod with no custom resource.** Rejected: the CR is the durable desired state that
  outlives an Orchestrator restart, and a pod with no controller has no end at a time when its Orchestrator is gone.
- **A Sandbox resource that knows clones and Worktrees**, with an init container that clones. Rejected: it fixes the
  Repos when the pod is made, which rules out the late attach (ADR-0063), and it puts a Machine's work in the
  infrastructure, which stays workflow-agnostic: git and Worktrees are one piece that a coding Machine adds.
- **agent-sandbox's extensions** (templates, claims and warm pools). Not installed: a warm pod is a pod that jr2 did not
  compose for its Workspace, and it holds a Size for nobody (ADR-0060). jr2 installs the core release only.
- **A Service for each Sandbox**, which agent-sandbox makes with `service: true`. Rejected: nothing on the cluster's
  network reaches a Sandbox (ADR-0084).
