# Workspace continuity is watched; the lease asserts

Two Sandboxes were deleted by hand under a live Orchestrator (2026-07-19); `jr2 runs` and the visualizer both kept
reporting the runs as active, parked on their gates, indefinitely. The gap was structural rather than a bug: the
Orchestrator's two conversations with the cluster ran in opposite directions and on opposite triggers. The keepalive
lease (ADR-0001) was **level-triggered and write-only** — a `setInterval` per owned Sandbox, in a process-global map,
stamping `jr2.dev/keepalive` forever. The restore-reconcile probe (ADR-0012) was **edge-triggered and read-only** — one
`exists()` per entry into `running`. So the Orchestrator asserted liveness continuously and learned the truth almost
never, and the state most likely to outlive its Sandbox — a body parked on a Gate for hours — is precisely the one that
never re-enters `running` to ask again.

Worse, `exists()` asked the wrong question. A run does not depend on a Sandbox CR existing; it depends on **the pod it
attached to still being that pod**. `work` is an `emptyDir`, so an eviction or a node loss takes the clones, the
worktrees, and every unpushed commit — while the operator recreates the Pod under the same name, leaving the CR present,
the Service DNS resolving, and every path in `handles` still valid. Presence answers "yes" to a workspace whose contents
are gone. That divergence was undetectable at any point in the run's life, restore included — the exact "resume into an
inconsistent world" ADR-0012 exists to prevent.

The chaos tests (2026-09-27) found the other ways to lose a workspace. A node-pressure eviction leaves the pod object in
place, `Failed`, with the same UID — no deletion, no replacement, so neither presence nor identity changed, and the run
hung. A Harness that crash-looped under a live pod only ever refused connections, so a Turn's `wait` reconnected without
end. And a restarted Harness answered a `continue` with no memory of the conversation and no fault.

## Decision

- **The unit of reconciliation is _continuity_, not existence**: is the workspace I am keeping alive still the one the
  body attached to? Every way to lose it collapses into the one `workspace.lost` event, and the body's policy decides,
  unchanged.
- **Each pod of a pair is made one time, but for a Sandbox pod that never started.** A Workspace runs on a pair: its
  Sandbox pod and its Custodian pod
  ([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md)).
  agent-sandbox makes the Sandbox pod from the Sandbox CR's template: a Sandbox's pod is the pod whose controller owner
  is the Sandbox CR, by the CR's UID, and a pod under the Sandbox's name with another controller owner is not its pod.
  The operator makes the Custodian pod itself, as a pod that no controller makes again. When either pod is gone
  (deleted, its node lost) or terminal (`Failed` after a node-pressure eviction, `Succeeded` or `Failed` after a node
  shutdown), the Workspace is **`Lost`**, with the pod's own reason and message (for a deleted pod, the last that the
  operator saw). Neither is given a second pod, with the one exception of the next point. `/work` is an `emptyDir` of
  the Sandbox pod, so a new one could continue nothing, and it would hold a whole Size for nobody while it hid the loss.
  The Custodian pod holds the conversations, the keys that the Orchestrator trusts for the placement and the Sandbox's
  CA ([ADR-0031](0031-menu-only-agents-run-on-the-instance-harness.md),
  [ADR-0058](0058-a-harness-answers-the-orchestrator-alone.md),
  [ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)), so a new one could serve no Turn of
  the old one and no guest agent of the old Sandbox. The Workspace object stays, so `jr2 status` can say why, until
  teardown or its shutdown time. A delete of a Workspace object waits for its pods, because a retry can take the name of
  a pod that is still going away.
- **The operator replaces a Sandbox whose pod never started, one time for each Workspace object.** A container runtime
  can fail to start one pod for good, where a new pod starts
  ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)). The reason for one
  pod does not apply to such a pod: it never had a `/work`, no guest agent ran in it, and nothing is lost.
  - **When.** The pod has a node, the kubelet itself says that it has no sandbox for the pod (its
    `PodReadyToStartContainers` condition is there and `False`), nothing shows an earlier one, 60 s passed since the
    schedule, and the node's kubelet is 1.36 or later. The condition is also `False` while a volume of the pod is not
    ready, such as a ConfigMap that is not there, so such a pod is replaced too, with no loss. The operator records in
    the status (`sandbox.started`) that it saw a sandbox of the pod: the condition `True`, an address of the pod, or a
    container that ran. From then the pod is never replaced, and its end is `Lost`. A pod whose kubelet says nothing is
    not replaced either: its node can be away while the pod runs there.
  - **On an older kubelet there is no replacement**, and the run fails at the provision's bound. A kubelet before 1.36
    sets the condition only at the end of its pass over the pod, after the pull of the first image, so it says `False`
    of a good pod on a node that pulls a large image. A kubelet from v1.36.0-beta.0 sets it when the sandbox is there
    (kubernetes PR 134660). The operator reads the version of the pod's node (`status.nodeInfo.kubeletVersion`) with its
    right to `list` nodes. A version that it cannot read, and a node that is gone, give no replacement.
  - **What it helps.** The kubelet removes a pod only after the call to the runtime that is in flight ends: a delete
    does not end that call. So the replacement is for a start that fails fast, again and again.
    - **The attach fault of Cloud Hypervisor** fails each try fast, so the old pod goes at once, and the new pod has
      about half of the provision's bound. This is the fault that the replacement is for.
    - **A guest that never answers** ends each try at the 30 s of Kata's dial. The kubelet's second try ends about 75 s
      after the schedule, so the new pod has about 45 s.
    - **A start that hangs in the runtime** (Kata's setup of the pod's network) ends when the kubelet ends its call,
      after 4 minutes. The old pod is `Terminating` until then, no new CR is made, and the run fails at the provision's
      bound, with the operator's words.
  - **No forced delete.** A delete with no grace period takes the pod from the API server while its start still runs on
    the node, so a VM that is half made could be there beside the new pod.
  - **The 60 s** are longer than a slow start that is good (ADR-0085): the first try can end at the 30 s of Kata's dial,
    the second starts about 45 s after the schedule, and the slowest guest of the measurements answered after 14 s. The
    provision's bound of 120 s starts at the same schedule ([ADR-0064](0064-a-workspace-waits-for-capacity.md)), so the
    new pod has the other half of it at most, less the removal of the old one.
  - **How.** The operator first writes `replaced` into the status, with the UIDs of the Sandbox CR and of its pod, the
    time, and its words for the fault, which name the pod and its node. Then it deletes the pod, with its UID and its
    version as preconditions, so a pod that started after the read is kept. Then it deletes the CR, and it waits, with
    reads past its cache, until both are gone. Only then it makes the next CR as it made the first, with the keys that
    it reads again from the same Custodian pod. So a pair never has two Sandbox pods: the name, the Fence's policy of
    the pair and the Size are free before the next pod takes them. The admission policy (below) refuses a second pod
    under the old CR in the meantime. The template of the next CR does not have the policy's label, so its first pod is
    made.
  - **One time.** `replaced` stays in the status, so a second fault of this kind is not replaced, also after a restart
    of the operator: the provision fails at its bound. Before the operator writes the verdict on a Sandbox, it reads the
    object past its cache, because an old read does not show that the operator itself deletes the pod.
  - **What a person sees.** The phase stays `Pending`, never `Lost`. Its message, `jr2 status <run>` and a line of the
    run's feed say that the operator makes the Sandbox again, and name the first pod and its node. The run gets the
    Incident `sandbox-replaced` ([ADR-0087](0087-jr2-tells-what-it-does.md)). A later fault that the status shows in the
    provision names the first one too: the bound that passed, a container that cannot start, `Lost` and `Refused`. The
    Orchestrator trusts the UID of a Sandbox's pod only when `sandbox.started` is true, so the UID of a pod that the
    operator can still replace is never the pair's.
  - The Custodian pod is not replaced: it runs on the node's own runtime, where this fault was not seen.
- **The operator judges identity by each pod's UID, and the verdict is in the status.** The operator records the
  Custodian pod's UID when it makes that pod. When its watch first sees the Sandbox's pod, it records that pod's UID on
  the CR (the annotation `jr2.dev/pod-uid`), and then both UIDs are in the status of the Workspace object. The
  Orchestrator attaches only a pair whose status holds both, so it never attaches a pod whose UID is not recorded. A pod
  with another UID under the name, a recorded pod gone, a recorded pod with a `deletionTimestamp` (its
  `DisruptionTarget` reason `DeletionByTaintManager` or `DeletionByPodGC` is a lost node), and a recorded pod in the
  phase `Failed` or `Succeeded` each make the phase of the Workspace object `Lost`, with the pod, its reason and its
  message. The reason is the pod's own where it has one: the kubelet's `Evicted`, or the reason of its
  `DisruptionTarget` condition. Where the pod has none, the reason is the operator's word for what it saw: `PodDeleted`
  (the pod is gone), `PodReplaced` (another UID under the name), `PodTerminating` (a `deletionTimestamp`), and
  `PodFailed` or `PodSucceeded` (the phase). A pod that the kubelet evicts can end with no reason of its own: on
  Kubernetes 1.36, when each of its containers exits 0 on SIGTERM, it ends `Succeeded` with no reason and no message. So
  for a pod that ended in place with none, the operator reads the kubelet's `Evicted` Event of that pod, and the verdict
  has the Event's reason and message. The operator takes only an Event that names the pod by kind, name and UID and
  whose source or reporting controller is the kubelet: an Event of another object, or one that another component wrote,
  gives no words to the verdict. RBAC on Events is the control here, because a principal that can create an Event in the
  namespace can also write the kubelet as its source. The Event can come after the pod's phase, so the operator waits
  for it until 10 seconds after the pod's last container ended, and reads again each 2 seconds at most. With no Event in
  that time, the verdict has the phase's word, and its message says that no Event came. The `@kind` tier proves the
  eviction on the Custodian pod, whose Harness has an `emptyDir` with a size limit; a Sandbox pod has no volume and no
  limit on which the kubelet evicts, so no scenario evicts one. `Lost` is the last phase of an object: the operator
  never writes another after it. So `jr2 status` and the `jr2 workspace` verbs read the verdict from the cluster with no
  Orchestrator, and a pod lost while no Orchestrator runs has its verdict when the Orchestrator starts. agent-sandbox's
  own conditions on the CR (`Finished`, `PodTerminating`) are not the verdict. The operator's Pod watch selects by a
  label, and a pod whose label changed leaves it with a DELETED event as a deleted pod does, so before the operator
  writes `PodDeleted` for a pod that left its watch, it reads the pod by name. A pod lost while no operator runs gets
  its verdict from the operator's first list, and the admission policy (below) refuses a second Sandbox pod in the
  meantime.
- **An admission policy refuses the second pod.** agent-sandbox makes a pod again under the same name when the pod is
  gone: 0.05–0.6 s after a forced delete, and 2.8 s after a graceful one (measured 2026-11-29). jr2's
  ValidatingAdmissionPolicy `jr2-sandbox-created-once`, bound to each namespace with the label `jr2.dev/instance`,
  refuses the CREATE of a pod whose controller owner is a Sandbox of `agents.x-k8s.io` and whose labels carry
  `jr2.dev/pod-created: "true"`, with a message that names the Sandbox and the empty `/work`. The operator adds that
  label to the template's labels in the patch that records the first pod's UID on the CR. agent-sandbox copies a
  template's labels onto the live pod, with no restart, and gives each later pod the template's labels, so the API
  server refuses that pod. The Sandbox CR then shows `Ready=False` with the reason `ReconcilerError` and the policy's
  message, and agent-sandbox tries again with its own back-off; it makes no pod. A pod deleted before the patch is made
  again: with the Orchestrator as the writer of the patch, the window was 53–65 ms after the first pod by polling, and
  no run has measured it with the operator as the writer. It stays open while the operator is down then. The policy is a
  guard of cost, and the UID is the verdict: the record and the label are one patch, so a pod made again in the window
  replaces a pod whose UID was not recorded and that had no attach. The window can cost a pod start and never a wrong
  attach.
- **The watch answers; the lease asserts.** The Orchestrator watches its Workspace objects
  ([ADR-0063](0063-the-orchestrator-watches-the-cluster.md)). An object gone or `Lost` is `workspace.lost` within
  seconds, carrying the reason — or a provision fault, if the Workspace was still `placing` or `provisioning`
  ([ADR-0064](0064-a-workspace-waits-for-capacity.md)). The lease renewal is a write only — one merge patch every 5
  minutes, ±20% jitter, that moves the Workspace object's `shutdownTime` to 30 minutes after the renewal — the assertion
  that keeps the Sandbox from its end (ADR-0001). A dropped watch is unknown, never loss: fabricating loss would settle
  live runs holding real work the first time the API server hiccuped, so the loop re-lists and reconciles instead.
- **A Turn's fault waits for the verdict.** When a pod of the pair ends during a Turn, the Harness settles the Turn as
  its pod ends, so the Turn's fault reaches the Orchestrator before the operator's verdict: 0.28 to 0.38 s before it,
  when the kubelet evicted a Custodian pod on the `@kind` tier. A fault that went on at once would end the body before
  `workspace.lost` could reach it, and the teardown would delete the Workspace object before its verdict. So a fault
  that the end of the pods can give waits up to 20 seconds for the verdict: a conversation that the Harness no longer
  holds, a connection that failed, and a Submission that failed with no cause of the Harness's own. With a `Lost`
  verdict in that time, the body gets `workspace.lost` with the cause. With none, the fault goes on. The 20 seconds are
  longer than the operator's wait for the `Evicted` Event and its last read. Each other fault does not wait: an answer
  with a status from the Harness, a refused key, a Runaway, a provider limit, a Harness restart in a living pod, a
  memory kill, and each fault of a Turn on the Instance Harness. A model error that stays after its retries settles as a
  cut model stream does, so it waits the 20 seconds too.
- **A Harness restart ends its Turns, not its Workspace and not its conversations.** When the watch sees the restart
  count of the Custodian's `harness` container pass its value at a Turn's admission, every Turn waiting on that Harness
  fails at once: `Turn lost (Harness restarted: <reason>, exit <code>)` — unless the Turn's state is busy or its pick's
  answer is unread, which cuts the Turn and faults nothing (ADR-0031). The Harness is not in the Sandbox, so a memory
  kill there is not a Harness restart: it ends the Agent's processes and faults no Turn
  ([ADR-0061](0061-a-memory-kill-ends-the-agents-processes-not-the-sandbox.md)). A restart of `proxy` or of the Effector
  in a living Custodian pod faults no Turn by itself: a call in flight fails as a call, and an Effect in flight follows
  the ledger's rule (ADR-0067). Both pods, `/work` and the conversations' directory survive, so the Workspace is not
  lost and the Agent's next Turn continues its conversation (ADR-0031); a conversation the rebuilt Harness cannot read
  gets a `conversation-new` notice (ADR-0062), and a Harness that never comes back faults that admission inside its
  bounded window, with the kubelet's reason. `wait` keeps reconnecting without a deadline — every real end now has a
  watch signal, so a timer would only be a guess at how long a slow Turn may take.
- **The lease is an invoked actor**, one per workspace, owning both halves: it renews, and it subscribes to the watch
  for its Workspace object. Renewal covers the object from its write to its teardown, `placing` included, so a Sandbox
  that waits for capacity is never deleted as abandoned (ADR-0064); Continuity is judged from `running`, once there is
  an attached pair. Its lifetime is the state's lifetime, which xstate already manages: it re-invokes on snapshot
  restore, so restore-reconcile stops being a special case and becomes the first tick of the normal loop; and it stops
  on every exit — body final, run stopped, run faulted.
- **The Lease marks its hold on the Workspace object.** The object's first write sets the annotation
  `jr2.dev/hold: held`, and each renewal writes it again. When the Lease stops for the body's final state, a fault, a
  cancel or a parent that leaves the Workspace's state, it sets `jr2.dev/hold: released` and renews no more. A defect
  that a parent catches ends the wrapper in error, and xstate stops no child of a Machine that ended in error, so the
  host stops them after the parent takes the error event, as for a Failure
  ([ADR-0073](0073-a-machine-fails-a-run-with-fail-and-an-uncaught-failure-ends-it-failed.md)). The Lease then stops,
  and so does each nested Workspace in that body, whose Sandbox the stop deletes
  ([ADR-0012](0012-workspace-wrapper-machine.md)). The host also deletes the Sandbox of the Workspace that the defect
  ended. A Lease that missed its stop sees at its next renewal that its Workspace is over, and sets `released` then. A
  Lease does not set `released` on a name that a live Workspace of the run holds: a parent that catches the defect can
  invoke the same Machine again, and the new Workspace gets the same Sandbox name and a Lease of its own. A step of the
  wrapper from one state to the next writes nothing: the next state has a Lease of its own. A park (`RunHost.stop`,
  [ADR-0025](0025-cancel-ends-a-run-stop-parks-it.md)) and a process shutdown write nothing, so a crash keeps the mark
  `held` and the restored run's Lease writes it again. A restore that ends a run `drifted` or `lost` without hosting it
  starts no Lease, so the Orchestrator sets `released` on each Workspace object with that run's `jr2.dev/run` label. So
  `jr2 workspace rm` tells a held Sandbox from a free one with the cluster alone
  ([ADR-0009](0009-cli-and-instance-interface.md)): the shutdown time cannot tell it, because a renewal can be late by
  more than one interval and a few missed renewals are survivable.

That last point deletes machinery rather than adding it. Three mechanisms with three different owners and lifetimes —
the process-global heartbeat map, the one-shot probe, and `release(runId)` (which label-queried the cluster to stop
timers the in-process map had lost track of, wired into `RunHost`'s error channel) — collapse into one actor. A faulted
run now stops its lease because it stops its actors; the abandoned pair stays inspectable until its end at the shutdown
time that the last renewal set (ADR-0001). A cancelled run's Workspaces are destroyed by the cancel unless it says
`keep` (ADR-0025). The behavior `release()` was written to produce is emergent.

## Considered options

- **The renewal answers back**: `kubectl annotate --overwrite -o json` returns the patched object, so asserting and
  learning cost one round trip. Rejected: detection then runs only at the lease interval (an eviction or drain surfaced
  4.6–4.7 minutes late in the chaos tests), and it rides a `kubectl` process that the Orchestrator does not start
  (ADR-0063).
- **The Orchestrator writes the verdict.** Rejected: only the operator reads a pod (ADR-0001), and a verdict that waits
  for a live Orchestrator leaves `jr2 status` with no answer while it is down.
- **A new Custodian pod for a living Sandbox.** Rejected: the conversations, the keys that the Orchestrator trusts and
  the Sandbox's CA went with the old one, so the new one could continue no Turn, and the guest agent of the Sandbox
  would refuse it.
- **Keep the probe, just run it on a timer.** Simplest diff: the probe is already a `fromCallback` with teardown, so it
  is a `.then` → `setInterval`. Rejected because it leaves the heartbeat map, `release()`, and the write/read split all
  standing, and doubles the API traffic against the same object — the debt, untouched, plus a timer.
- **A replacement by the pod alone, under the same Sandbox CR.** The operator would take the label off the template and
  the recorded UID off the CR, and agent-sandbox would make the pod again at once. Rejected: the CR's UID would no
  longer tell the two pods apart, and the policy would admit any pod of that CR until the operator marks it again.
- **The controller recreates a lost pod, and the UID alone is compared.** Rejected: a pod that ends in place keeps its
  UID, so eviction was missed; and the recreated pod was empty, held a Size, and served nothing.
- **The UID verdict with no policy.** Rejected: agent-sandbox makes a second pod at once, which pulls its images and
  holds a whole Size for nobody until the teardown.
- **A policy that reads agent-sandbox's status** (a binding whose parameters are the namespace's Sandbox CRs, refusing a
  pod whose owner already has `status.selector`, which agent-sandbox writes in the reconcile that makes the first pod
  and never clears). It has no window and needs no write of jr2's. Rejected: "never clears" is agent-sandbox's code, not
  its API, so an upgrade can change it with no notice; and the policy runs one check for each Sandbox of the namespace
  at each pod create of a Sandbox. The window of the label costs at most a pod start (above).
- **A deadline on `wait`.** Rejected: any number either ends a slow Turn or leaves a dead Harness hanging for that long;
  the Harness's restart count is the exact signal.
- **Treat a Harness restart as a lost Workspace.** Rejected: `/work` survives, and a human or the next Turn can use it.
- **A deletion tombstone** so a client can tell "reaped" from "never existed". Unnecessary once continuity is the
  question: both answers are `{present: false}`, and the body's policy is the same either way.

## Consequences

- Detection latency for a lost workspace is the watch's: milliseconds (ADR-0063). The lease interval (5m, well inside
  the 30 minutes that each renewal adds) now bounds only how long an orphan waits to be deleted.
- A run that faults after its Sandbox was placed stops its lease; the pair goes 30 minutes after the last renewal
  (ADR-0001). A Sandbox that was never placed is deleted at once (ADR-0064).
- A Menu-only Agent's Turn on the Instance Harness is outside the watch: the Instance Custodian's StatefulSet recreates
  the pod, the new process rebuilds the conversation from its volume, and the cut Submission settles `failed` with the
  typed `harness_restarted` error ([ADR-0031](0031-menu-only-agents-run-on-the-instance-harness.md)) — the Agent actor
  reads that as "Turn lost", the same fault the watch gives a Sandbox. An Instance Harness that crash-loops without end
  still leaves such a Turn waiting.
- The lease is per-workspace, not per-run: a workflow with concurrent workspaces gets one actor each, and each is lost
  independently. This falls out of invoking it beside the body rather than owning it at the host.
- `SandboxPort` has no optional method: `renew` is a write, and `continuity` is a subscription to the watch. The
  `jr2.dev/run` label is for the `jr2 workspace` verbs and is the watch's selector.
- A Workspace now has two pods whose loss ends it, so a drain or a loss of either node ends it. The Sandbox prefers its
  Custodian's node
  ([ADR-0052](0052-a-sandbox-lands-where-an-ordinary-pod-lands-and-its-custodian-is-an-ordinary-pod.md)), which makes
  that one node for most pairs.
