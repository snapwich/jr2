# The Orchestrator watches the cluster

The Orchestrator talked to Kubernetes by starting a `kubectl` process for every call (`sandbox-kubectl.ts`). A short
process can only ask "what is the state now?", so waiting became polling: `get sandbox` every second while a Workspace
provisioned (and `get pod` every fifth time), `get sandbox` every second while a fetch ask waited (ADR-0053), and
detection of a lost Workspace only on the Lease's 5-minute renewal (ADR-0021 chose that and named the watch as the thing
to revisit "if something needs sub-minute loss detection"). The attach was a `kubectl exec` stream per Workspace through
the API server. The scaling review (2026-09-27) measured 36 concurrent `kubectl` processes and about one core of
Orchestrator CPU at 40 Workspaces starting, and `workspace.lost` arriving 4.6–4.7 minutes after an eviction or drain.
Decisions since then need pod facts at once: the scheduler's reason for a Pending pod, a lost pod's reason, and
`OOMKilled` to name a memory fault (ADR-0060, ADR-0061).

## Decision

- **One in-process client on Node's built-in `fetch`, with no new dependency.** The Orchestrator is always in-cluster
  (ADR-0019). The Deployment sets `NODE_EXTRA_CA_CERTS` to the ServiceAccount's `ca.crt` (concatenated with the ADR-0020
  bundle if the Orchestrator ever needs both). The client does plain REST for the kinds it uses, the Workspace object,
  the Command object and the object that asks for the pod of a function (ADR-0001), including server-side apply, and one
  watch loop. Its rules, each observed on a real cluster (2026-09-29):
  - The token is read from its file on every request, never cached: the kubelet replaced a 10-minute token only about 50
    seconds before it expired. A `401` re-reads the file and retries once.
  - A watch asks for bookmarks and `timeoutSeconds=240`. Built-in `fetch` aborts a response body that sends nothing for
    300 seconds (`UND_ERR_BODY_TIMEOUT`, at 300.8s), and that timeout cannot be changed without undici's dispatcher; the
    server closing first, and bookmarks about every 60 seconds, keep a healthy watch clear of it. The abort itself is a
    resume, not a failure.
  - Every bookmark's `resourceVersion` is kept, so a resume after a quiet period starts from a recent point.
  - A resume that is too old arrives as an `ERROR` event with code 410 **inside an HTTP 200**. Any `ERROR` event
    re-lists.
  - Concurrent writes are capped (8–16). 200 parallel writes each opened a TLS connection and cost about 130% CPU.
- **The Orchestrator watches its own kinds**, the Workspace objects, the Command objects and the objects that ask for
  the pod of a function, of the Instance's namespace
  ([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md)), and
  reads no pod. The namespace is the Instance's identity (ADR-0019), and `jr2 up` refuses one that another Instance
  owns. The operator makes the two pods of a pair, so it watches them already, and it writes each fact that the
  Orchestrator needs into the status of the Workspace object. Observed for a watch of one kind of custom resource with
  this client: event latency p50 11ms, p95 92ms, max 186ms; 0 events lost across a 200-object burst and a CRD run; about
  75 MiB and 3% CPU for the watcher. No run has measured the delay that the operator's copy adds. Each fact of the
  status, and what the operator copies it from:
  - **Scheduled**, with the scheduler's words for a Pending pod (Placing): the `PodScheduled` condition of each pod of
    the pair. While no node has the Proofs that the Sandbox needs, no Sandbox is made (ADR-0089), and the status holds
    the operator's own words in `unproven`: the Requirement that no node proves, or the proven node that `jr2 up` left
    out, and what helps. For a pod that was made before the Proofs went away, the operator adds such words to the
    scheduler's ([ADR-0052](0052-a-sandbox-lands-where-an-ordinary-pod-lands-and-its-custodian-is-an-ordinary-pod.md)).
  - **A quota's refusal** of a pod create: for the Sandbox pod, the `Ready=False` condition of agent-sandbox's CR,
    reason `ReconcilerError`, whose message holds the API server's words (`exceeded quota: …`), because no pod exists
    ([ADR-0064](0064-a-workspace-waits-for-capacity.md)); for the Custodian pod, the API server's answer to the
    operator's own create. A refusal by the created-once policy shows on the CR's condition too; it is not a wait, and
    the UID verdict judges it ([ADR-0021](0021-workspace-continuity-is-a-lease-that-answers-back.md)).
  - **The phase**: `Ready` when both pods with the recorded UIDs are Ready (below).
  - **Each pod's UID and its loss** (`Lost`, with the pod's reason and message): the pod's `metadata.uid`,
    `deletionTimestamp`, `DisruptionTarget` condition, phase, `status.reason` and `status.message`, and its DELETED
    event (ADR-0021).
  - **The node** of each pod: its `spec.nodeName`.
  - **The Custodian's address and public keys**: the Custodian pod's Service and what the Custodian's containers publish
    ([ADR-0058](0058-a-harness-answers-the-orchestrator-alone.md)).
  - **Whether the kubelet has the Sandbox pod's sandbox** from the container runtime: the pod's
    `PodReadyToStartContainers` condition, restated as `ReadyToStartContainers`. It is `False` while the kubelet waits
    on a volume of the pod and while the runtime fails to make the sandbox (on jr2's Kata, a guest that did not start,
    ADR-0085). On a kubelet before 1.36 it is also `False` until the pull of the first image ends, so there it does not
    mean that no sandbox exists, and the operator never replaces a Sandbox (ADR-0021). The pod's status does not tell
    these apart; only the pod's events (`FailedMount`, `FailedCreatePodSandBox`) do, and the operator does not read
    these events. `started` stays true from the first time that the operator saw a sandbox of the pod: from then the
    pod's UID is the pair's.
  - **A replacement of the Sandbox** (`replaced`): the operator made the Sandbox again one time, because its first pod
    never started, with that pod's UID, the time, and the operator's words for the fault, which name the pod and its
    node (ADR-0021).
  - **Each container's restarts and last end** (its reason, exit code and message), for each container of the two pods
    by its name ([ADR-0005](0005-sandbox-pod-composition.md)), and what each container waits on with the kubelet's
    reason and message: the pod's `containerStatuses` and `initContainerStatuses`.
  - **A memory kill**: the last end `OOMKilled` of a container on the node's kernel. On Kata the kubelet reports a kill
    of a container's main process in the guest as `Error`, exit 137, and a kill of another process not at all; the
    guard's read in the guest is the source there
    ([ADR-0061](0061-a-memory-kill-ends-the-agents-processes-not-the-sandbox.md)).

  The status of a Command object holds its pod's phase, its scheduling words and its last end, copied the same way. The
  status of a Function object, which asks for the pod of a function, holds the same, the pod's address (ADR-0058), the
  Levels of its node, and the UID of the Workspace object whose take the operator accepted (ADR-0001).

  The Orchestrator's Role has `create`, `get`, `list`, `watch`, `patch` and `delete` on those kinds in its own
  namespace, and no right on a pod, on `pods/exec`, on `pods/log` or on a Secret (ADR-0001).

- **The watch drives everything that polled.**
  - Placing and provisioning wait on watch events: an Unschedulable pod or a quota refusal is a wait with its reason
    (ADR-0064), and a Sandbox pod that the kubelet has no sandbox for when the provision's bound runs out is named as
    that, with the possible causes and the pod whose events name which, never as an image that failed its check. While
    the operator makes such a Sandbox again (ADR-0021), the provision waits on, in the same bound, and tells the
    operator's words. A container of a Custodian that crash-loops is seen as it happens, and named: its termination
    message falls back to its last log lines (`terminationMessagePolicy: FallbackToLogsOnError`), so the fault that ends
    the provision carries the program's own last words, and each program says them plainly at startup. No reason is
    invented for what a log line already says.
  - **Readiness proves the program, not a port.** Each container of a Custodian has an exec probe that asks the program
    itself from inside the container, so the probe needs no rule of the Custodian's policy
    ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)): the Effector's `/healthz`, the health listener
    of `proxy`, and the Harness's `GET /keys`. In the Custodian of a Sandbox, the Harness's `/healthz` says 503 until
    the guest agent connects. The operator makes the Sandbox only when its Custodian pod is Ready, and the Harness then
    waits for that connection as long as the Sandbox waits for a node
    ([ADR-0064](0064-a-workspace-waits-for-capacity.md)). So `/keys`, which serves before the guest agent connects, is
    the listener that proves the Harness. The probe's program is a small static binary that each Kit image of a
    Custodian holds. It is not the container's own runtime: a `node` process for each probe of each Harness costs more
    than the check is worth. jr2 listens on no port of a Sandbox pod, and no HTTP or TCP probe of the kubelet reaches a
    pod behind the Fence. So the `sandbox` container's probe is an exec probe that asks the guest agent whether it holds
    its connections to its Custodian
    ([ADR-0076](0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md)), and the Docker daemon's
    asks the daemon (ADR-0085). The User Container has no probe of jr2's (ADR-0005). Each exec probe is a process that
    the runtime starts in the container, at about ten times the CPU of an HTTP probe, so a startup probe asks every
    second until the program first answers and the readiness probe asks every 10 s after that.
  - Continuity: a gone Workspace object, or a pod of the pair that ADR-0021 judges `Lost`, is `workspace.lost` within
    seconds, and a Harness restart ends the Turns waiting on it (ADR-0021). A dropped watch is unknown, never loss; the
    loop re-lists and reconciles.
  - Each command that runs in a Command pod (one with a secret, a `pin` or `files`) and each pinned Script wait for that
    pod on the watch of its Command object
    ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)). A Script and a Query wait
    for the pod of their function on the watch of the object that asks for it
    ([ADR-0090](0090-a-workflows-logic-runs-as-a-script-or-a-query-and-a-write-is-a-state.md)).
  - Restore (ADR-0012): the first list after start is the reconcile.
- **The Lease stays a write.** It is still the assertion that keeps a Sandbox from its end (ADR-0001): one merge patch
  of the Workspace object's `shutdownTime` per Workspace every 5 minutes, ±20% jitter so Leases never renew in lockstep
  after a restart. It no longer carries detection.
- **The attach is a Harness call, not an exec.** The Harness runs the attach through the guest agent — the ACL stamp, a
  clone of each Repo from the Instance's cache, the remotes
  ([ADR-0053](0053-a-fetch-inside-the-sandbox-asks-the-cache-and-the-cache-asks-the-remote.md)) — on
  `POST /attach { slots }`, signed like every Harness call (ADR-0058). No stream per Workspace crosses the API server,
  and **`pods/exec` leaves the Orchestrator's RBAC**. It also binds work late: a pod already running receives its Repos,
  the shape standby Sandboxes and Agent Substrate need. Each step of the attach but the clone and the checkout has 30 s:
  from the second attach on, its git reads a clone's config that the Agent writes, and one line there (an `include` of a
  FIFO) would hold git, and so the attach and each later attach of the Workspace, with no end. A step past its time
  fails the attach with its command. The clone and the checkout take the time of the Repo's size.

## Considered options

- **`@kubernetes/client-node`.** Informers built in, but a large dependency tree and generated models for every kind jr2
  never touches, around kubeconfig handling in-cluster code does not need. A contained swap if jr2 ever needs exec or
  many more kinds: every call stays behind the Sandbox port.
- **`node:https` with its own agent.** Trust scoped to this client alone, but transport code built-in `fetch` makes
  unnecessary; the Orchestrator sets `NODE_EXTRA_CA_CERTS` for nothing else.
- **Keep `kubectl`, add `kubectl get -w`.** Fixes detection, not the process per write, and adds a long-lived child per
  watch.
- **The Orchestrator watches the pods itself.** Rejected: RBAC cannot select by label, so its Role would read each pod
  of its namespace, and the operator watches the two pods of a pair already, to make them (ADR-0001). One reader of pods
  writes one status, which `jr2 status` and a person with `kubectl` read too.
- **Read only agent-sandbox's status.** Rejected: it has no pod UID, no restart count and no last end, and it knows
  nothing of the Custodian, so it cannot judge Continuity or name a Harness restart.
- **A jr2 WebSocket API.** Nothing to add: a Kubernetes watch is already a pushed stream of events.
- **Keep the attach as exec through the new client.** The exec protocol is the hardest part of any Kubernetes client, it
  keeps one stream per Workspace through the API server, and it keeps `pods/exec`.
- **Attach from an init container.** Declarative, but it fixes the Repos at pod creation, which rules out late binding,
  and it must wait on a cache that exists only after scheduling.

## Consequences

- ADR-0021: the watch answers, the Lease only asserts.
- The Harness has a route that is not about a conversation: the attach is jr2's own work, which the guest agent does in
  the Sandbox at the Harness's call.
- The CLI keeps `kubectl` on the user's machine (`jr2 up`, the `jr2 workspace` verbs, ADR-0009); only the Orchestrator
  stops using it.
- Tests fake the client with a small HTTP server instead of a `kubectl` stub.
