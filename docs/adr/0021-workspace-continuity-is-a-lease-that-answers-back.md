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
- **A Sandbox has one pod for its life.** agent-sandbox makes the pod from the Sandbox CR's template
  ([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-orchestrator-composes-the-pod-and-judges-it.md)). A Sandbox's
  pod is the pod whose controller owner is the Sandbox CR, by the CR's UID; a pod under the Sandbox's name with another
  controller owner is not its pod. When that pod is gone (deleted, its node lost) or terminal (`Failed` after a
  node-pressure eviction, `Succeeded` or `Failed` after a node shutdown), the Sandbox is **`Lost`**, with the pod's own
  reason and message (for a deleted pod, the last that the Orchestrator saw). It is never given a second pod: `work` is
  an `emptyDir`, so a new pod could continue nothing, and it would hold a whole Size for nobody while it hid the loss.
  The CR stays, so `jr2 status` can say why, until teardown or its shutdown time. A Sandbox delete waits for its pod,
  because a retry can take the name of a pod that is still going away.
- **The Orchestrator judges identity by the pod's UID.** When its Pod watch first sees the Sandbox's pod, it records the
  pod's UID on the CR (the annotation `jr2.dev/pod-uid`), before its attach, so it never attaches a pod whose UID it has
  not recorded. A pod with another UID under the name, the recorded pod gone, a recorded pod with a `deletionTimestamp`
  (its `DisruptionTarget` reason `DeletionByTaintManager` or `DeletionByPodGC` is a lost node), and a recorded pod in
  the phase `Failed` or `Succeeded` are each `Lost` with the pod's reason and message. The Orchestrator writes the
  verdict on the CR (the annotation `jr2.dev/lost`, with the reason and the message), so `jr2 status` and the
  `jr2 workspace` verbs read it from the cluster with no Orchestrator. agent-sandbox's own conditions on the CR
  (`Finished`, `PodTerminating`) are not the verdict. The Pod watch selects by a label, and a pod whose label changed
  leaves it with a DELETED event as a deleted pod does, so before the Orchestrator writes `PodDeleted` for a pod that
  left its watch, it reads the pod by name. Only a live Orchestrator writes the record and the verdict: a pod lost while
  no Orchestrator runs gets its verdict from the first list after the Orchestrator starts, and the admission policy
  (below) refuses a second pod in the meantime.
- **An admission policy refuses the second pod.** agent-sandbox makes a pod again under the same name when the pod is
  gone: 0.05–0.6 s after a forced delete, and 2.8 s after a graceful one (measured 2026-11-29). jr2's
  ValidatingAdmissionPolicy `jr2-sandbox-created-once`, bound to each namespace with the label `jr2.dev/instance`,
  refuses the CREATE of a pod whose controller owner is a Sandbox of `agents.x-k8s.io` and whose labels carry
  `jr2.dev/pod-created: "true"`, with a message that names the Sandbox and the empty `/work`. The Orchestrator adds that
  label to the template's labels in the patch that records the first pod's UID. agent-sandbox copies a template's labels
  onto the live pod, with no restart, and gives each later pod the template's labels, so the API server refuses that
  pod. The Sandbox CR then shows `Ready=False` with the reason `ReconcilerError` and the policy's message, and
  agent-sandbox tries again with its own back-off; it makes no pod. A pod deleted before the patch is made again: the
  window was 53–65 ms after the first pod by polling, and it stays open while the Orchestrator is down then. The policy
  is a guard of cost, and the UID is the verdict: the record and the label are one patch, so a pod made again in the
  window replaces a pod whose UID was not recorded and that had no attach. The window can cost a pod start and never a
  wrong attach.
- **The watch answers; the lease asserts.** The Orchestrator watches its Sandboxes and their pods
  ([ADR-0063](0063-the-orchestrator-watches-the-cluster.md)). A Sandbox gone or `Lost` is `workspace.lost` within
  seconds, carrying the reason — or a provision fault, if the Workspace was still `placing` or `provisioning`
  ([ADR-0064](0064-a-workspace-waits-for-capacity.md)). The lease renewal is a write only — one merge patch every 5
  minutes, ±20% jitter, that moves the CR's `shutdownTime` to 30 minutes after the renewal — the assertion that keeps
  agent-sandbox from deleting the Sandbox (ADR-0001). A dropped watch is unknown, never loss: fabricating loss would
  settle live runs holding real work the first time the API server hiccuped, so the loop re-lists and reconciles
  instead.
- **A Harness restart ends its Turns, not its Workspace and not its conversations.** When the Pod watch sees the Harness
  container's restart count pass its value at a Turn's admission, every Turn waiting on that Harness fails at once:
  `memory limit` if the last end was `OOMKilled` (ADR-0061), otherwise
  `Turn lost (Harness restarted: <reason>, exit <code>)` — unless the Turn's state is busy or its pick's answer is
  unread, which cuts the Turn and faults nothing (ADR-0031). The pod, `/work` and the conversations' directory survive,
  so the Workspace is not lost and the Agent's next Turn continues its conversation (ADR-0031); a conversation the
  rebuilt Harness cannot read gets a `conversation-new` notice (ADR-0062), and a Harness that never comes back faults
  that admission inside its bounded window, with the kubelet's reason. `wait` keeps reconnecting without a deadline —
  every real end now has a watch signal, so a timer would only be a guess at how long a slow Turn may take.
- **The lease is an invoked actor**, one per workspace, owning both halves: it renews, and it subscribes to the watch
  for its Sandbox. Renewal covers the Sandbox from its write to its teardown, `placing` included, so a Sandbox that
  waits for capacity is never deleted as abandoned (ADR-0064); Continuity is judged from `running`, once there is an
  attached pod. Its lifetime is the state's lifetime, which xstate already manages: it re-invokes on snapshot restore,
  so restore-reconcile stops being a special case and becomes the first tick of the normal loop; and it stops on every
  exit — body final, run stopped, run faulted.
- **The Lease marks its hold on the CR.** The CR's first write sets the annotation `jr2.dev/hold: held`, and each
  renewal writes it again. When the Lease stops for the body's final state, a fault, a cancel or a parent that leaves
  the Workspace's state, it sets `jr2.dev/hold: released` and renews no more. A defect that a parent catches ends the
  wrapper in error, and xstate stops no child of a Machine that ended in error, so the host stops them after the parent
  takes the error event, as for a Failure
  ([ADR-0073](0073-a-machine-fails-a-run-with-fail-and-an-uncaught-failure-ends-it-failed.md)). The Lease then stops,
  and so does each nested Workspace in that body, whose Sandbox the stop deletes
  ([ADR-0012](0012-workspace-wrapper-machine.md)). The host also deletes the Sandbox of the Workspace that the defect
  ended. A Lease that missed its stop sees at its next renewal that its Workspace is over, and sets `released` then. A
  Lease does not set `released` on a name that a live Workspace of the run holds: a parent that catches the defect can
  invoke the same Machine again, and the new Workspace gets the same Sandbox name and a Lease of its own. A step of the
  wrapper from one state to the next writes nothing: the next state has a Lease of its own. A park (`RunHost.stop`,
  [ADR-0025](0025-cancel-ends-a-run-stop-parks-it.md)) and a process shutdown write nothing, so a crash keeps the mark
  `held` and the restored run's Lease writes it again. A restore that ends a run `drifted` or `lost` without hosting it
  starts no Lease, so the Orchestrator sets `released` on each CR with that run's `jr2.dev/run` label. So
  `jr2 workspace rm` tells a held Sandbox from a free one with the cluster alone
  ([ADR-0009](0009-cli-and-instance-interface.md)): the shutdown time cannot tell it, because a renewal can be late by
  more than one interval and a few missed renewals are survivable.

That last point deletes machinery rather than adding it. Three mechanisms with three different owners and lifetimes —
the process-global heartbeat map, the one-shot probe, and `release(runId)` (which label-queried the cluster to stop
timers the in-process map had lost track of, wired into `RunHost`'s error channel) — collapse into one actor. A faulted
run now stops its lease because it stops its actors; the abandoned pod stays inspectable until agent-sandbox deletes its
Sandbox at the shutdown time that the last renewal set. A cancelled run's Workspaces are destroyed by the cancel unless
it says `keep` (ADR-0025). The behavior `release()` was written to produce is emergent.

## Considered options

- **The renewal answers back** (the first form of this decision): `kubectl annotate --overwrite -o json` returned the
  patched object, so asserting and learning cost one round trip. Replaced: detection then ran only at the lease interval
  (an eviction or drain surfaced 4.6–4.7 minutes late in the chaos tests), and it rode a `kubectl` process the
  Orchestrator no longer starts (ADR-0063).
- **Keep the probe, just run it on a timer.** Simplest diff: the probe is already a `fromCallback` with teardown, so it
  is a `.then` → `setInterval`. Rejected because it leaves the heartbeat map, `release()`, and the write/read split all
  standing, and doubles the API traffic against the same object — the debt, untouched, plus a timer.
- **The controller recreates a lost pod, and the Orchestrator compares the UID alone** (this ADR's first form).
  Rejected: a pod that ends in place keeps its UID, so eviction was missed; and the recreated pod was empty, held a
  Size, and served nothing.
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
- A run that faults after its Sandbox was placed stops its lease; agent-sandbox deletes the CR 30 minutes after the last
  renewal. A Sandbox that was never placed is deleted at once (ADR-0064).
- A Menu-only Agent's Turn on the Instance Harness is outside the watch: its StatefulSet recreates the pod, the new
  process rebuilds the conversation from its volume, and the cut Submission settles `failed` with the typed
  `harness_restarted` error ([ADR-0031](0031-menu-only-agents-run-on-the-instance-harness.md)) — the Agent actor reads
  that as "Turn lost", the same fault the watch gives a Sandbox. An Instance Harness that crash-loops without end still
  leaves such a Turn waiting.
- The lease is per-workspace, not per-run: a workflow with concurrent workspaces gets one actor each, and each is lost
  independently. This falls out of invoking it beside the body rather than owning it at the host.
- `SandboxPort` has no optional method: `renew` is a write, `continuity` is a subscription to the watch, and
  `memoryFault` (ADR-0061) answers undefined from a backend that cannot see the container. The `jr2.dev/run` label
  survives for the `jr2 workspace` verbs and as the watch's selector, no longer load-bearing for lease bookkeeping.
