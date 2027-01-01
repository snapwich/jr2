# agent-sandbox runs a Sandbox's pod; the operator composes it, and the Orchestrator only asks

Each Sandbox is a `Sandbox` custom resource of agent-sandbox (`agents.x-k8s.io/v1beta1`, the core release of the
kubernetes-sigs project), and agent-sandbox's controller is the lifecycle controller: it makes the one pod of a Sandbox
CR from the CR's `spec.podTemplate`, and it deletes the CR at the CR's `spec.shutdownTime`, after which the garbage
collector deletes the pod. `jr2 up` installs the controller, or uses the install of another owner as it is
([ADR-0019](0019-one-converging-command-against-the-current-context.md)). jr2 keeps three things of its own around it:
the operator, which composes each Sandbox and its Custodian from an object that the Orchestrator writes; an admission
policy that refuses a second pod for a Sandbox ([ADR-0021](0021-workspace-continuity-is-a-lease-that-answers-back.md));
and the operator's report of each pod's state to the Orchestrator
([ADR-0063](0063-the-orchestrator-watches-the-cluster.md)). It uses no warm pools for Sandboxes.

## The Orchestrator asks, and composes nothing

The Orchestrator runs the Assembly: code that the Instance's author wrote, with each package that it imports. Who can
make a pod in a namespace can mount each Secret of that namespace into it. So a process that runs such code must not be
able to make a pod, or to write the template of one.

The Orchestrator's Role holds kinds of `jr2.dev` alone, in its own namespace: `workspaces`, `commands`, and `functions`,
whose objects ask for the pods of functions (below). It holds no verb on a pod, a Secret, a Service, a NetworkPolicy or
a ConfigMap, and none on a `Sandbox` of agent-sandbox.

A **Workspace object** asks for one Sandbox and its Custodian. It states only what differs from run to run:

- `assembly`, the hash of the Assembly that the run holds, and `workspace`, the Workspace's id in that Assembly;
- the run and the Workspace's path in it, which become the labels that the `jr2 workspace` verbs select by;
- `repos`, the url of each Repo Slot that the Machine binds from the run's input
  ([ADR-0051](0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md));

- `shutdownTime`, which the Lease moves (below), and the Lease's hold mark (ADR-0021);
- `publicKey`, the Orchestrator's public key for this placement
  ([ADR-0058](0058-a-harness-answers-the-orchestrator-alone.md)), and a random value, from which the operator derives
  the value that the Sandbox's guest agent gives to each listener of its Custodian (ADR-0084).

A **Command object** asks for one Command pod
([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)). It names its Workspace
object, the command by its id in that Workspace, and a random value, by which the Effector knows the pod's guest agent.
The id is made from the route to the command's Machine and from its slot there, so two Machines of one Workspace can
each have a command at one slot name, each with its own secrets. From one Command object the operator makes one pod, one
time, with the image and the secrets that the converged ConfigMap states under that id, behind the Fence of the
Workspace's Sandbox, and it writes the pod's phase into the object's status. The Orchestrator deletes the object when it
has read the outcome of the command, or, for a pinned Script, when the Script ends.

**The facts of a Machine come from the converged ConfigMap, never from the object.** For each Assembly, `jr2 up` writes
one immutable ConfigMap, `jr2-converged-<assembly hash>`, and keeps it while the Assembly is the current one or a live
run holds it ([ADR-0069](0069-the-orchestrator-is-a-kit-image-and-an-instance-publishes-its-assembly.md)). It holds, for
each Workspace: its Size, its Sandbox Image by digest, its User Container, its Docker access, its Egress list, the name
of each Secret that it grants and that its Effects use, its bound Repos, and the parts that it lends to a Chart
([ADR-0070](0070-a-machine-lends-its-parts-to-a-chart.md)). The operator reads these by the object's two ids. So an
object cannot name an image, a Secret, a Size or a host, and a Chart gets only parts that are in the ConfigMap. A url in
`repos` must match an entry of `git.credentials`, as ADR-0051 states, and the operator refuses an object whose url
matches none.

## The operator composes the pair

The **operator** is jr2's controller of each `jr2.dev` object that the Orchestrator writes. It runs once for the
cluster, and it runs jr2's code only. From one Workspace object it makes these objects, in three steps:

1. the pair's three NetworkPolicies, one for the Sandbox, one for the pair's Command pods and one for the Custodian, and
   the Custodian's Service ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)), so that no pod of the
   pair is on the network before its policy;
2. the ConfigMap of `proxy`, then the Custodian pod: the Harness, the Effector and `proxy`, each with only the Secrets
   that the ConfigMap names for it ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md),
   ADR-0068), the Orchestrator's public key, for the Harness and for the Effector each the value of its own guest
   listener, which the operator derives from the Workspace object's random value (ADR-0084), and for the Harness the
   Sandbox's CPUs and Size, which it tells each Agent
   ([ADR-0062](0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md));
3. the `Sandbox` CR of agent-sandbox, after the Custodian pod is Ready and the operator has read the public keys of its
   Harness and Effector (ADR-0058) and the certificate of the Sandbox's CA (ADR-0059), because the template holds them.
   So the Custodian, its Service and the policies serve before the Sandbox sends its first packet.

**The operator makes each pod of a pair one time, but for a Sandbox whose pod never started.** When it makes the
Custodian pod and the Sandbox CR, it records the UID of each in the status of the Workspace object. It never makes a
second one for that object: a Custodian pod or a Sandbox CR that is gone stays gone, the status says so, and the
Workspace has no Continuity (ADR-0021). The one exception is a Sandbox whose pod the container runtime never started:
the operator replaces it one time (ADR-0021).

The template of the Sandbox CR holds:

- the containers: the container of the Sandbox Image, whose first process is the guest agent, which an init container
  copies in; the User Container and the Docker daemon ([ADR-0005](0005-sandbox-pod-composition.md)), with their probes
  (ADR-0063) and `terminationMessagePolicy: FallbackToLogsOnError`;
- the hardening at the host boundary: `automountServiceAccountToken: false`, the pod's seccomp profile `RuntimeDefault`,
  `fsGroup`, and a `securityContext` (`runAsNonRoot`, `allowPrivilegeEscalation: false`, drop `ALL`, seccomp
  `RuntimeDefault`) on each container that jr2 owns (ADR-0005), but the Docker daemon's container, which is privileged
  in the guest and states its own
  ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md));
- the pod's place behind the Fence: the labels that the Sandbox's NetworkPolicy selects, and the address of the
  Custodian's Service as its only DNS server (`dnsPolicy: None`) (ADR-0084);
- the RuntimeClass that the Proofs of its Sandbox nodes name, when they name one
  ([ADR-0089](0089-jr2-states-what-a-sandbox-requires-of-its-cluster-and-proves-it.md));
- the Size as resources and the priority class `jr2-sandbox`
  ([ADR-0060](0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md)), the placement of the Workspace, and a
  soft affinity that keeps the Sandbox and its Custodian on one node
  ([ADR-0052](0052-a-sandbox-lands-where-an-ordinary-pod-lands-and-its-custodian-is-an-ordinary-pod.md));
- the public keys that the guest agent answers (ADR-0058), the two values that the guest agent gives, one for each
  listener of the Custodian (ADR-0084), and the certificate of the Sandbox's CA (ADR-0059).

The operator gives each object labels of its own, with a random id for the pair, and it copies no label and no
annotation from the Workspace object. The Workspace object owns each of them from its creation, so the garbage collector
deletes them with it.

On the Sandbox CR the operator writes `service: false`, so agent-sandbox makes no Service: nothing on the cluster's
network but its own Custodian reaches a Sandbox (ADR-0084). It writes `shutdownPolicy: Delete` and the Workspace
object's `shutdownTime`, `failedPodPolicy: Retain`, so that a failed pod stays and is never made again (ADR-0021), and
`operatingMode: Running`. It writes each of these values explicitly, because agent-sandbox's defaults differ or can
change (it keeps a CR whose time has passed, and it keeps a Service that another controller owns under the CR's name and
then reports an error).

agent-sandbox adds a label (`agents.x-k8s.io/sandbox-name-hash`), two annotations and its controller owner reference to
the pod. It drops a template label or annotation under its own prefixes (`agents.x-k8s.io/`,
`extensions.agents.x-k8s.io/`), and jr2 writes none. The pod has the CR's name. A later change of the template's labels
and annotations reaches the live pod; a change of the template's spec does not, so the pod stays the pod that was made
(ADR-0021).

The objects name nothing of clones, Worktrees or Agents. The Harness layers those on after both pods are Ready, at the
Orchestrator's attach (ADR-0063). The Workspace object is the durable desired state: a Sandbox outlives an Orchestrator
restart, and its end at its shutdown time needs no live Orchestrator.

**The operator reports, and the Orchestrator watches only its own objects.** The operator watches the two pods and the
Sandbox CR of a pair and writes what the Orchestrator needs into the status of the Workspace object: the phase, the
Custodian's address and public keys, the Sandbox pod's name and UID, each container's restarts and last end (its reason,
exit code and message), and the conditions of scheduling (ADR-0063).

**One process of the operator is active at one time,** the holder of a Lease. A process that ends waits for the end of
each reconcile, then releases the Lease, and does nothing after that. So the next process starts its work about two
seconds later and not after the 15 seconds in which a Lease expires: without the release, the first Script or Query
after a `jr2 up` that changed the operator waited for that time. The kubelet kills a process that takes more than 10
seconds to end. It releases nothing, and its Lease expires.

**The operator's rights.** Its ClusterRole holds the kinds of `jr2.dev` that the Orchestrator writes and their status,
agent-sandbox's `Sandbox`, and pods, Services and NetworkPolicies in each Instance's namespace, and it reads the
converged ConfigMaps and the cluster's record. It holds `list` on nodes and no right to change one: when it places a
Sandbox, it reads the Proof of each node and leaves out a node whose Proof is of another node or of an older kernel
([ADR-0089](0089-jr2-states-what-a-sandbox-requires-of-its-cluster-and-proves-it.md)). It holds `list` on Events, and no
`get` and no `watch` of them: it reads the kubelet's `Evicted` Event of a pod of a pair, an Event that names the pod by
kind, name and UID and that the kubelet wrote ([ADR-0021](0021-workspace-continuity-is-a-lease-that-answers-back.md)).
It holds no `get` and no `list` on a Secret: a pod names a Secret, and the kubelet reads it. It takes the name of each
Secret from a converged ConfigMap, which the person who runs `jr2 up` wrote, and never from a Workspace object or a
Command object. The one Secret that it holds is its own signing key of the Repo cache's capabilities, which its
Deployment mounts ([ADR-0051](0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md)).

**A policy holds the operator's writes to the namespaces of the Instances.** RBAC cannot name those namespaces, which
come and go, so the ClusterRole lets the operator write in each namespace. The ValidatingAdmissionPolicy
`jr2-operator-boundary`, with its binding, `failurePolicy: Fail` and the action `Deny`, refuses a create, an update or a
delete by the operator's ServiceAccount of a namespaced object of a kind that its ClusterRole can write, or of a
subresource of one, in a namespace that does not have the label `jr2.dev/instance` with a value that is not empty: a
label with an empty value names no Instance. The Trial of this bound asks the API server as the operator's
ServiceAccount, with server-side dry runs. So the user of `jr2 up`, of `jr2 cluster init` and of `jr2 cluster prove`
needs `impersonate` on the ServiceAccount `jr2-controller-manager` of `jr2-system`, but with `operator.manage: false`,
where `jr2 up` only reads the policy (ADR-0019). Its own namespace has no such label, so the operator writes no pod
there either. A cluster-scoped request is not matched, and neither is its leader election (Leases and Events in its own
namespace), so a policy that fails to load cannot stop the election. The operator's Role in its own namespace gives
Leases and Events alone, and no right on its ConfigMaps: jr2's record of the nodes and the public half of the capability
key are there. When `jr2 up` converges the operator, it applies the policy first, and it stops when the cluster refuses
the policy; `jr2 cluster remove` removes it after the operator. `jr2 cluster init` applies it too. With
`operator.manage: false`, the cluster's admin runs the operator, and `jr2 up` writes no policy: it reads the policy and
its binding before its first write, and refuses to converge while one is absent or is not the one that its Kit applies.
It compares each field that decides what they deny (the match conditions, the match constraints, the validations, the
failure policy, and the binding's policy name, actions and match resources), with the defaults of the API server filled
in. So a policy of an older Kit, which can leave out a kind that a newer operator writes, is refused, and the cluster's
admin runs `jr2 cluster init` again after each upgrade of the Kit. An object of a newer Kit, which `jr2 cluster init`
does not downgrade, must only name the operator's ServiceAccount, fail closed and deny. An operator with no policy
writes pods in each namespace, `kube-system` too, so the policy is not optional in either mode. The ServiceAccount's
name is fixed, `jr2-system/jr2-controller-manager`, as the packaged manifest names it.

## The operator makes the pods of a function too

The function of a Script runs in a **script pod**, and the function of a Query in a **query pod**
([ADR-0090](0090-a-workflows-logic-runs-as-a-script-or-a-query-and-a-write-is-a-state.md)). Each one is a pod of jr2's
and no Sandbox: agent-sandbox does not run it, and it has no Custodian. The reason of the first section holds here too,
so the Orchestrator only asks, with a **Function object**, and the operator makes each of these pods. The object names
no image, no Secret, no volume and no node. It holds the Orchestrator's public key for that one pod and a random value,
by which the Orchestrator knows the pod (ADR-0058). For a script pod it also names a Workspace, by the two ids of a
Workspace object, and the operator takes the selection of that Workspace from the converged ConfigMap
([ADR-0052](0052-a-sandbox-lands-where-an-ordinary-pod-lands-and-its-custodian-is-an-ordinary-pod.md)). The operator
gives the pod its one form ([ADR-0005](0005-sandbox-pod-composition.md)) and its RuntimeClass or none
([ADR-0089](0089-jr2-states-what-a-sandbox-requires-of-its-cluster-and-proves-it.md)), and it copies the pod's address
into the object's status. From one such object the operator makes one pod, one time, with no restart of its container,
and it copies the address of that pod alone. A retry of a Query or of a pinned Script is a new object with a new name.
The operator dials no such pod. The NetworkPolicy that closes these pods is there before each one (ADR-0084): no egress,
and ingress from the Orchestrator alone.

**An Instance keeps a pool of ready script pods.** It holds ready pods for each selection that a Workspace with a Script
has, of a fixed size for each in the config, and it is empty for an Instance in which no Workflow has a Script
(ADR-0052). That jr2 keeps no warm Sandbox is a rule for a Sandbox, which lives for a long time. A Script can be shorter
than the start of a kernel. The pool holds only pods that ran no function and hold no Assembly, so a ready pod is the
same for each Workspace of its selection, and a pod never goes back to the pool. Each ready pod has an object of its
own, which the Orchestrator writes with a name, a public key and a random value as for each other pod of a function,
before the pod exists. In place of a Workspace, that object names its selection by the hash of the Assembly and the name
of the selection, and the operator reads the selection from the converged ConfigMap, never from the object. The operator
writes the Levels of the pod's node into the object's status, and for a Workspace with Docker access the Orchestrator
takes only a pod whose status has a kernel of its own (ADR-0052). The Orchestrator takes a ready pod with one write to
that object, which names the Workspace object by its name and its UID, and the unit that the pod serves: the Scripts
with no `pin`, or one pinned Script by the id of its Effect. A transition rule of the kind makes the API server refuse
each later change or removal of these fields, of the public key and of the value. The Orchestrator never gives a pinned
Script an object that it did not take for that Script: after a restart, a pod that served the Scripts with no `pin` of
the same Workspace must not give the verdict of a pinned one. It sends nothing to the pod before that write, and nothing
before the operator accepted the take (below). An object that names a Workspace is never ready again, also after a
restart of the Orchestrator: without that, a function that the output of one Sandbox subverted could serve a second run.
The Orchestrator deletes the object of each pod of a function, and the operator then deletes the pod. It sends a delete
that the API server does not take again until the object is gone, because the pod can still be live, and the object of a
pinned Script counts in the bound of its Workspace (below) while it exists. An Orchestrator that starts deletes the
objects of runs that are not live, and the object of each Query and of each pinned Script that does not run any more, as
its row says, and does so again each hour. `jr2 gc` deletes an object that no run can use, and each ready script pod of
an Orchestrator that does not answer: such a pod ran no function, and with no Orchestrator it has no other end. The
Workspace object owns the object of a script pod that it took, so the garbage collector deletes that object with the
Workspace object, also when no Orchestrator lives. The pod of a Query has an `activeDeadlineSeconds` of its timeout and
a margin, for the same case. A query pod has no pool.

**The operator accepts each take, and the Orchestrator waits for that.** The operator watches no node, and it reads the
Proofs of the node of a ready pod again each 30 seconds. So the Levels in the status of a ready pod can be 30 seconds
old, and the Orchestrator does not know which lower Levels the cluster's admin accepted. After the take the operator
compares the pod's selection, and the Proofs that its node has now, with what the Sandbox of that Workspace needs. When
they agree, it writes the UID of the Workspace object into the status, and only then does the Orchestrator dial the pod.
When they do not agree, it deletes the pod and refuses the object. Nothing went to that pod, so this is no lost run of
the function: the Orchestrator deletes the object and asks for a new pod for that Workspace. The operator judges a pod
that it made for a Workspace in the same way, and there it waits while the node has no known Proof, such as while
`jr2 cluster prove` writes them again. A query pod has no take, and it waits in the same way: the operator writes the
Levels of its node into the status, and the Orchestrator dials the pod only when they have the Proof that a query pod is
closed (ADR-0089). The scheduler reads a label that can be older than the last start of the node. A Proof that the node
loses after that does not count, as after a take that the operator accepted.

**One Workspace object has at most 9 live script pods:** 1 for its Scripts with no `pin`, which share it, and 8 for its
pinned Scripts, because the operator makes at most 8 Command pods for one Workspace at one time, and each pinned Script
needs one. The Orchestrator holds the bound, before the take. A pinned Script above it waits, in the order of the asks,
and `jr2 status` shows the reason; that wait is not in its timeout (ADR-0090). Without a bound, one Workspace that
starts many pinned Scripts at one time could fill the Sandbox nodes with kernels. A pinned Script has its script pod
before jr2 asks for its Command pod, so two of them never hold one pod each and wait for the other. The operator bounds
the ready pods of the pool alone.

**The operator holds the one bound on the Command pods of a Workspace.** The pods of its commands and of its pinned
Scripts count together in those 8. A Command object above the bound waits, its status says why, and it gets its pod when
one ends. The Effector has no bound of its own, so nothing that can still get a pod is refused. That wait is in the
timeout of the command or of the Script, as each wait for a Command pod is (ADR-0068).

## The Custodian's images are the kit's; the Sandbox's are the author's

The three containers of a Custodian are Kit images, the same for each Workspace. One Harness **image** serves many
**Agents**: the Harness resolves model, instructions and its Menu at runtime with no rebuild, from the definition that
each admission carries ([ADR-0018](0018-instance-agents-are-definitions-jr2-assembles-the-harness.md),
[ADR-0049](0049-a-machine-carries-its-parts-and-composes-by-invoke.md)) and from the Menu that it reads from the
Orchestrator at each Turn (ADR-0013). So the operator gives fixed images plus config, and nothing builds an image for an
Agent.

The Sandbox Image and the User Container's image are the author's
([ADR-0037](0037-a-sandbox-image-is-built-or-brought-jr2-adds-only-the-guest-agent.md)). agent-sandbox schedules the pod
**without understanding its containers**, as a Deployment's controller does with a pod template. Containers cannot be
added to a live pod, so all that a Sandbox will run must be in the template when the CR is written.

## The end of a Sandbox: the Lease moves its shutdown time

The Orchestrator writes `shutdownTime` on the Workspace object, and the operator copies it to the Sandbox CR.
agent-sandbox deletes the CR at that time, because its `shutdownPolicy` is `Delete`. The operator deletes a Workspace
object whose recorded Sandbox CR is gone and whose time has passed, and the garbage collector then deletes each object
that the Workspace object owns: the Custodian pod, its Service, the ConfigMap of `proxy` and the pair's NetworkPolicies.
This is the backstop, for a Sandbox whose Orchestrator is gone, behind the Orchestrator's own teardown
([ADR-0012](0012-workspace-wrapper-machine.md)). That teardown and `jr2 workspace rm`
([ADR-0009](0009-cli-and-instance-interface.md)) delete the Workspace object itself, so both pods go at once, and the
other objects of the pair go after them (ADR-0084).

The Lease (ADR-0021) sets the time: the object's first write sets `shutdownTime` to 30 minutes after the write, and each
renewal sets it to 30 minutes after the renewal. A run parked on a Gate for hours keeps its Sandbox, because its Lease
still renews. The Sandboxes of an Orchestrator that was killed with `kill -9` go 30 minutes after their last renewal. An
Orchestrator that restarts within that time attaches again and renews again; one that stays down for longer finds the
object gone and delivers `workspace.lost` to the restored body. The first write is the first Lease, so an object whose
run faults before it renews is still deleted on time. The time is set from the object's write, so a Sandbox that waits
for a node or for quota is never deleted as abandoned ([ADR-0064](0064-a-workspace-waits-for-capacity.md)). A renewal
changes the object's spec and the CR's, and not a pod: each pod keeps its UID and stays Ready.

The time is absolute: the Orchestrator writes it from its clock, and agent-sandbox's controller reads it with its own.
Clocks that differ by seconds (a measured WSL2 host steps its clock back by up to 2.9 s) move the end by that much,
which 30 minutes absorb.

No owner reference ties a Workspace object to a run, because nothing in the cluster represents a run: the Lease asserts
liveness, and the Orchestrator learns from its watch (ADR-0021, ADR-0063).

## The controllers scale with Sandboxes, not with the cluster

The controllers are deployed once for each cluster ([ADR-0008](0008-orchestrator-as-deployed-app.md)), so their cost
must follow what jr2 runs, not what the cluster runs.

- **The lifecycle controller caches only its own pods.** jr2 runs agent-sandbox's controller with
  `--cache-label-selectors=true`, so its Pod and Service caches hold only the objects with agent-sandbox's own label,
  which each pod that it makes carries; it caches the Sandbox CRs whole. With 20 Sandbox CRs made at once on one kind
  cluster, each with one busybox pod of `10m`/`16Mi` on runc (not a Sandbox of jr2, and not on Kata), agent-sandbox had
  all pods Ready in 13.3–16.0 s (4 runs); the pod start, not the controller, set the time (2026-11-29).
- **The operator caches only jr2's pods.** Its Service and NetworkPolicy caches select by jr2's own label of a pair, and
  its Pod cache by the role of the pod, because the pod of a function is of no pair. It caches the `jr2.dev` objects
  that the Orchestrator writes and the converged ConfigMaps whole.

## Known limitations

These are accepted gaps, recorded so that they are not forgotten.

- **A Sandbox waits for its Custodian.** The template of the Sandbox CR holds the Custodian's public keys, so the
  operator writes the CR only after the Custodian pod serves. The start of a Sandbox includes the start of its
  Custodian.
- **A Custodian can outlive its Sandbox while the operator is down.** agent-sandbox deletes the Sandbox CR at its time
  with no help. The Custodian pod, which holds the Workspace's secrets, stays until the operator runs again and deletes
  the Workspace object.
- **The other containers are plain containers, not native sidecars.** The User Container and the Docker daemon are
  ordinary `containers`, not Kubernetes ≥1.29 native sidecars (`initContainers` with `restartPolicy: Always`). Nothing
  orders their start or their end against the container of the Sandbox Image. Revisit if order becomes load-bearing.
- **Consumers must gate on the Workspace object's status.** Only the phase that the operator writes, from the Ready of
  the two pods with the recorded UIDs (ADR-0063), means "serving". agent-sandbox's own `Ready` condition on the CR knows
  nothing of the Custodian.
- **agent-sandbox's controller can create pods in each namespace.** Its ClusterRole has `pods`, `services` and
  `persistentvolumeclaims` (all verbs) in each namespace, and no Secrets, so who can create a Sandbox CR in a namespace
  can make each pod that the namespace admits there. No policy of jr2 holds it to the Instances' namespaces: another
  owner's Sandboxes can be on the cluster, in namespaces that jr2 does not know. The operator's ClusterRole can create a
  Sandbox CR, and `jr2-operator-boundary` holds that right, and each other write of the operator, to the namespaces of
  the Instances. These two are the parts that cross Instances, and neither runs an author's code. The Orchestrator's
  Role holds neither right.
- **A Sandbox does not suspend.** A run parked on a Gate holds two pods for hours. agent-sandbox can delete a pod and
  make a new one later, but `/work` is an emptyDir, so the new pod continues nothing (ADR-0021). The problem is the one
  that Agent Substrate exists for, and upstream Kubernetes has no production checkpoint and restore to build it on.

## Considered options

- **The Orchestrator composes the pod**: it writes the Sandbox CR with the whole pod template, and the Secrets and the
  ConfigMaps of the Sandbox. Rejected: a Role that creates Sandbox CRs can make each pod that the namespace admits, and
  so can mount each Secret of the namespace into one. The Orchestrator is the process that runs the author's code and
  its imports.
- **An admission policy that judges the template that the Orchestrator writes.** Rejected: the policy must state each
  field that a pod of each Workspace can hold, from facts that are in the Assembly. That is the composer written two
  times, and each difference between the two is a Sandbox that is refused or a field that nothing judges. A policy also
  makes nothing: the Custodian, the pair's labels and the order of the pair stay the Orchestrator's to make.
- **agent-sandbox's templates and claims**, where the Orchestrator writes a claim against a template that `jr2 up`
  wrote. Rejected: a claim makes one pod. A Sandbox needs a Custodian, a Service and a NetworkPolicy that are made in
  order, with keys that go from one to the next, and a claim cannot carry what differs from run to run: a Repo's url,
  the Orchestrator's key.
- **jr2's own controller makes the Sandbox's pod, with no agent-sandbox.** Rejected: one pod for an object, and its end
  at a time, is code that a project of the Kubernetes community maintains for the same purpose. The operator composes,
  and agent-sandbox runs.
- **A pod with no object above it.** Rejected: the Workspace object is the durable desired state that outlives an
  Orchestrator restart, and a pod with no controller has no end at a time when its Orchestrator is gone.
- **A Sandbox resource that knows clones and Worktrees**, with an init container that clones. Rejected: it fixes the
  Repos when the pod is made, which rules out the late attach (ADR-0063), and it puts a Machine's work in the
  infrastructure, which stays workflow-agnostic: git and Worktrees are one piece that a coding Machine adds.
- **agent-sandbox's warm pools.** Not installed: a warm pod is a pod that jr2 did not compose for its Workspace, and it
  holds a Size for nobody (ADR-0060). jr2 installs the core release only.
- **A Service for each Sandbox**, which agent-sandbox makes with `service: true`. Rejected: nothing on the cluster's
  network but its own Custodian reaches a Sandbox (ADR-0084).
