---
title: Move from kind to a shared cluster
description: Converge an Instance into a shared cluster, with a registry, Sandbox nodes, priority classes and a quota.
---

Converge your [Instance](../reference/glossary.md#instance) into a shared Kubernetes cluster, after it runs on kind.

The [Workflows](../reference/glossary.md#workflow) of the Instance do not change. [`jr2 up`](../reference/cli.md#up)
converges into the cluster of the kubectl context, so you give it a different context. A shared cluster also needs some
facts that kind does not need. These facts are a registry for the images, the platforms of the nodes, the nodes for the
[Sandboxes](../reference/glossary.md#sandbox), and the priority classes. This `jr2.config.ts` gives all of them:

<<< @/examples/guides/move-from-kind-to-a-shared-cluster/jr2.config.ts

Add the fields to your own `jr2.config.ts`. Keep the fields that it has, such as `secrets` or `harness`. Each section
below explains one field. Set only the fields that your cluster needs.

## Before you start

- An Instance that converges on kind. See [Iterate on a Machine on kind](iterate-on-a-machine-on-kind.md).
- A kubectl context for the shared cluster. In the commands on this page, `<context>` is its name.
- An image registry that you can push to from your computer, and that the nodes can pull from. In the commands on this
  page, `<registry>` is its prefix, such as `registry.example.com/team`.
- Docker on your computer, logged in to the registry with `docker login`.

## Check the cluster

`jr2 up` checks the cluster before it applies the Instance. The cluster must have these properties:

- Kubernetes 1.30 or later. An Instance with a Workspace, or with an
  [Instance Custodian](../reference/glossary.md#instance-custodian), needs Kubernetes 1.33 or later. There the
  ServiceCIDR object states the Service range of the cluster, and the dial guard of each Custodian refuses that range.
- Pod-level resources, for a [Workspace](../reference/glossary.md#workspace) whose User Container or Docker daemon has
  no split of its [Size](../reference/glossary.md#size). That container shares the Size with the `sandbox` container,
  and the Sandbox pod states the whole Size as one pod-level limit. The `PodLevelResources` feature gate must be on in
  the API server and in the kubelets. It is on by default from Kubernetes 1.34. A Workspace that gives each such
  container a split of `memory` and `cpu`, or that has no such container, does not need it.
- KVM on the nodes, so that each Sandbox runs on a kernel of its own: metal nodes, or nodes with nested virtualization.
  [`jr2 cluster init`](../reference/cli.md#cluster-init) installs Kata on each node that has KVM, after it asks;
  `jr2 up` installs no Kata. See [Kata on the Sandbox nodes](#kata-on-the-sandbox-nodes). With no KVM on any Sandbox
  node, each Sandbox shares the kernel of its node, and `jr2 up` prints a warning at each converge.
- A CNI that enforces NetworkPolicy from the first packet of a pod, such as Cilium. The
  [Fence](../reference/glossary.md#fence) is a NetworkPolicy. `jr2 up` checks it at each converge, and refuses to
  converge while it does not hold. See [Prerequisites of the Fence](#prerequisites-of-the-fence).
- No node credential that a pod can get. At a cloud metadata address, the metadata service of a node can give the node's
  cloud credential to a pod. A Sandbox cannot dial such an address. A Sandbox reaches only its
  [Custodian](../reference/glossary.md#custodian). For Workspace code, the Custodian connects only to a name that is an
  entry of the [Egress list](../reference/glossary.md#egress-list), never to an address. Its dial guard always refuses a
  link-local address, such as `169.254.169.254`. It refuses a private address, such as Alibaba Cloud's
  `100.100.100.200`, unless an entry names the host exactly. The egress of a Custodian, of the Repo cache and of the
  other pods of the Instance, such as the [Orchestrator](../reference/glossary.md#orchestrator), is open on the network
  of the cluster. `jr2 up` does not check these. Do these checks:
  - Find the metadata address of your cloud provider. When it is not link-local, put no exact name that resolves to it
    on an Egress list.
  - Give pods no node credential. On GKE, use Workload Identity. On AWS, use IMDSv2 with a hop limit of 1. Then a pod
    gets no node credential from the metadata service, also a pod that is not behind a Fence.
- Your kubectl user can apply objects outside the namespace of the Instance. `jr2 up` applies the operator in the
  `jr2-system` namespace, with its CustomResourceDefinitions, ClusterRoles and ClusterRoleBindings, and the admission
  policy `jr2-operator-boundary` with its binding. The policy keeps the writes of the operator in the namespaces of the
  Instances. It also applies two PriorityClasses, unless you name your own. When a
  [Machine](../reference/glossary.md#machine) has a Sandbox, it also applies agent-sandbox and the admission policy
  `jr2-sandbox-created-once`, with its binding. See [agent-sandbox](#agent-sandbox).

All the Instances on a cluster share one operator. `jr2 up` does not downgrade it. See
[Converge](../concepts/converge.md#kit-version-and-forward).

### Prerequisites of the Fence

The Fence is the only network of a Sandbox and of a [Command pod](../reference/glossary.md#command-pod). It is a
NetworkPolicy that permits the pod one peer: the pod of its own Custodian, on the ports of `proxy` and on the ports
where the [guest agent](../reference/glossary.md#guest-agent) connects. It permits no other egress and no ingress. The
policy selects the Custodian by a label, never by an address. `jr2 up` writes a NetworkPolicy in the namespace of the
Instance that denies all traffic of each pod with the role of a Sandbox or of a Command pod, before the first such pod.
The operator writes the policy of each pair before it makes a pod of the pair. Nothing on a node is part of the Fence.

Thus the Fence is as good as the enforcement of NetworkPolicy by the CNI of the cluster, from the first packet of a pod.
It holds on Cilium. It does not hold on kindnet, the CNI of kind: a new pod there can connect for its first second. The
kind config file that jr2 ships turns kindnet off. Calico, the AWS VPC CNI, GKE Dataplane V2 and Azure CNI are not
tested. The AWS VPC CNI permits a new pod all traffic for a time in its `standard` mode, so an EKS cluster needs its
`strict` mode.

At each converge of an Instance with a Sandbox, `jr2 up` applies the NetworkPolicies of the namespace. Then it runs a
short check pod with the role and the RuntimeClass of a Sandbox, with no privilege. From the first instant of that pod
and for 5 seconds, a dial to the cloud metadata address, to the API server, to the DNS of the cluster, and to a public
IPv4 and a public IPv6 address, on TCP and UDP, must each get no answer. When the Fence holds, `jr2 up` prints:

```text
fence: holds — a pod of the role sandbox reached none of <n> targets (the metadata address, the API server, the cluster DNS, public IPv4 and IPv6 on TCP and UDP), from its first instant and for 5 s (ADR-0084)
```

When a target answers, `jr2 up` refuses to converge. The refusal names what the pod reached and when, and the CNI of the
cluster:

```text
refusing: the Fence does not hold: a pod of the role sandbox, with no policy but the namespace's default deny, reached <targets>. The cluster's CNI (<cni>) does not enforce the namespace's NetworkPolicies, so a Sandbox would reach the network (ADR-0084). Run jr2 on a cluster whose CNI enforces NetworkPolicy from a pod's first packet.
```

When each target answered only in the first time after the start of the pod, the second sentence says that the CNI
enforces the NetworkPolicies only some time after a pod starts. For kindnet and for the AWS VPC CNI, the last sentence
gives the fix of that CNI.

A rule for an address range does not mean the same on each CNI. On Cilium, an `ipBlock` rule matches no node and no pod
of the cluster. Thus no pod of jr2 needs such a rule: the egress of a Custodian and of the Repo cache is open on the
network, and the dial guard decides each address.

A Sandbox with [Docker access](../reference/glossary.md#docker-access) is root in its own kernel, so it can send a
packet with the address of another pod. The CNI must drop such a packet. On Cilium, no forged packet arrived. The check
of `jr2 up` cannot test this.

### Who can reach an Instance

jr2 trusts each person who can change a NetworkPolicy or the labels of a pod in the namespace of the Instance, who can
create a pod there, or who can change the CNI or a node. A pod with the label of a pair can reach the Custodian of that
pair. jr2 does not trust a person who can create pods in another namespace. Thus, on a shared cluster, do these steps
for each person who must not reach an Instance:

1. Do not give the person the right to create or change NetworkPolicies, or to change the labels of pods, in the
   namespace of the Instance.
2. Do not give the person the right to create pods, or workloads that make pods, in the namespace of the Instance. A
   Sandbox of agent-sandbox is such a workload.
3. Do not give the person the right to change the CNI of the cluster or a node.
4. Do not give the person the right to change the controller of agent-sandbox, its ServiceAccount or its rights. The
   controller can create pods in each namespace.

[ADR-0084](../reference/decisions/0084-a-sandboxs-only-network-leads-to-the-custodian.md) states whom jr2 trusts, and
why.

### Kata on the Sandbox nodes

A Sandbox runs on a kernel of its own in a Kata Containers VM. `jr2 up` installs no Kata and changes no node for Kata.
Run [`jr2 cluster init`](../reference/cli.md#cluster-init) one time against the cluster: it reads no Instance, and its
nodes are each node that is not cordoned, with or without a taint. When a node has KVM but no Kata with jr2's handler,
it installs Kata 4.3.1 on each such node, with kubectl, from the kata-deploy manifest that the CLI ships. It runs one
Job on each such node, once. Before it installs, it lists each part: in the namespace `kube-system`, the dispatcher Job
with its objects and the node Jobs; `/opt/kata`, a line and a drop-in in the configuration of containerd, files in
`/etc/modules-load.d` and the kernel modules `vhost`, `vhost_net` and `vhost_vsock` that the install loads, empty
folders `/etc/crio` and `/run/lock` on a node that has none, the empty file `/run/lock/kata-deploy.lock`, the labels and
the annotation `kata-deploy-job-dispatcher/finished-at` that kata-deploy puts on the node, jr2's RuntimeClass
`kata-jr2`, the cluster RBAC, and a Role and a RoleBinding in the namespace `default`. The install restarts containerd
on each such node. Kata's runtime makes the folders `/run/kata` and `/run/kata-containers` at the first pod on
`kata-jr2`. In `/run/kata-containers/shared/direct-volumes` it writes one folder of about 4 KiB for each block-plain
emptyDir of each pod on `kata-jr2`: two to five for each Sandbox, and one for the trial pod of each `jr2 up` and
`jr2 cluster init`. It does not remove them when the pod ends, so they stay until the node restarts. A later
`jr2 cluster init` that finds Kata asks nothing: it reads and tries each node again, puts or takes off jr2's labels of
`sandbox.vsock` (below), and says so. Each run that you do not abort also applies the admission policy
`jr2-operator-boundary` with its binding, which keeps the writes of the operator in the namespaces of the Instances. The
policy changes no node. With `operator.manage: false`, `jr2 up` refuses to converge, and writes nothing, while the
policy or its binding is not the one that the Kit of the Instance applies. So after you upgrade the Kit, the cluster's
admin runs `jr2 cluster init` of the new version again.

The question comes before `jr2 cluster init` reads the nodes, so it lists the install for each node that has no Kata.
After the question, a short pod in `jr2-system` reads each node: whether `/dev/kvm` is the KVM device, the size of
`/dev/shm`, and the vsock listeners on the network of the node. The pod has no privilege. It is on the network of the
node and reads the `/dev` of the node, read-only, and it stops after the read. On a node whose kernel has vsock, the
read of the vsock listeners makes the kernel load the module `vsock_diag`, as `ss -A vsock` does. The module stays
loaded until the node restarts. The question names it. A Pod Security level or a policy that refuses such a pod in
`jr2-system` stops the command. `jr2 cluster init` installs Kata only on the nodes that have KVM. It records each node
with no KVM in the ConfigMap `jr2-system/jr2-kata-nodes`, so that a later read does not ask again for that node.
`jr2 up` reads each Sandbox node in the same way at each converge, and installs nothing.

The Sandboxes then run only on the Sandbox nodes that have Kata, and so does the pod that checks the Fence. jr2's
RuntimeClass carries the `nodeSelector` that kata-deploy sets on each node where it installs, so the scheduler keeps a
Sandbox off a node with no Kata. `jr2 up` names each node that it leaves out, and why. A node that has KVM and no Kata
is left out, and its line names `jr2 cluster init`. A node that joins later has no Kata until the next
`jr2 cluster init`, and no Sandbox runs there until then. A new run of the provisioning of a node can write the
configuration of containerd again, and remove the line of kata-deploy. The node keeps the label of Kata. Then a Sandbox
on that node fails until the next `jr2 cluster init`. When the status of the node lists the runtime handlers of
containerd and not `kata-jr2`, `jr2 up` leaves the node out, and the next `jr2 cluster init` asks, and installs Kata on
that node again. When containerd lists no runtime handlers in the status of the node, `jr2 up` refuses the node. Then
remove the label `katacontainers.io/kata-runtime` from the node
(`kubectl label node <node> katacontainers.io/kata-runtime-`), and the next `jr2 cluster init` asks to install Kata
there again.

`jr2 up` refuses to converge in these cases, and names the node, the cause and the fix:

- A node has KVM, but Kata cannot run there.
- A node has KVM, but its `/dev/shm` cannot hold the memory of the VM of one Sandbox of the largest Size. Kata keeps the
  memory of each VM in a file in `/dev/shm`. Make `/dev/shm` larger on the node (it is a tmpfs, and `size=` is an option
  of its mount), state a smaller Size, or keep the node out of the Sandbox nodes. `jr2 up` cannot see whether `/dev/shm`
  holds all the Sandboxes that run on the node at one time.
- The cluster has a Kata of another owner, with no RuntimeClass `kata-jr2`. jr2 never changes that Kata. The refusal
  prints the `customRuntimes` values that the owner of that Kata adds to its kata-deploy release.
- A node has the label of a Kata of another owner and no KVM, or its containerd has no runtime handler `kata-jr2`. The
  owner of that Kata removes it from the node or installs it there again, or the node leaves the Sandbox nodes.
- A node has KVM, and no Sandbox node has the Kata of another owner. The owner of that Kata installs it on the node, or
  the node leaves the Sandbox nodes. While another Sandbox node has that Kata, `jr2 up` leaves the node out and names
  it.
- A node has KVM, and it has no label `katacontainers.io/kata-runtime` after the install of jr2's Kata.

At each converge in the VM case, `jr2 up` enforces `sandbox.vsock` (default `"isolated"`) and prints the vsock state of
each Sandbox node. On kind, `jr2 up` did not enforce it: a kind node is a container on the kernel of your computer, so
jr2 cannot prove or hold a value there, and `jr2 up` only warned. On this cluster, the value of your `jr2.config.ts`
takes effect, and `jr2 up` refuses a Sandbox node that does not meet it. With `"isolated"`, each Sandbox node must pass
the vsock-isolation trial: three short non-root pods in `jr2-system` prove that a guest on `kata-jr2` with no seccomp
filter cannot connect to a host vsock listener. A listener on the network of the node waits for the guest's dial. After
the dial, a control on the network of the node makes sure that the listener was still there and that it accepted
nothing. A refusal with no such control is no result, because a port with no listener also refuses the guest. A node
whose pods do not start in 3 minutes gets no result, and `jr2 up` refuses it with the reason. A Kata of another owner on
Cloud Hypervisor or Firecracker, or Linux 7.0+ with `net.vsock.child_ns_mode = local`, passes this trial. Stock QEMU on
Linux 6.x does not. Set `net.vsock.child_ns_mode = local` at each boot, with a file in `/etc/sysctl.d` or with a systemd
that ships it: the kernel takes one write of it for each boot, and a value that you set by hand goes when the node
restarts. jr2 writes no kernel setting on a node. With `operator.manage: false`, the record of `jr2 cluster init` keeps
the result of the trial until the uid or the kernel version of the node changes. After a restart that dropped the value,
run `jr2 cluster init` again. On a cluster where no node passes, set `sandbox.vsock` in `jr2.config.ts` to
`"no-listeners"` (dedicated Linux nodes with no root-network-namespace listeners) or `"warn"` (WSL2). Without Docker
access, guest seccomp blocks `socket(AF_VSOCK)` (on x86-64 a 32-bit `socketcall` bypasses it); with Docker access, a
privileged or unconfined container bypasses guest seccomp completely.

A Sandbox lands only on a node with jr2's label of the Instance's `sandbox.vsock`: `sandbox-vsock.jr2.dev/isolated`,
`sandbox-vsock.jr2.dev/no-listeners` or `sandbox-vsock.jr2.dev/warn`, with the value `true`. `jr2 up` and
`jr2 cluster init` put each label on each node of jr2's Kata that passed the trial of the runtime and what that value
asks, and take it off a node that no longer does. On kind, they put each label on a node that passed the trial of the
runtime. You do not put these labels on a node. A node that joins with Kata gets no Sandbox until the next `jr2 up`
tries it. With `operator.manage: false`, `jr2 up` writes no label: it leaves out each node with no label of the
Instance's value, and names it. When no node has it, `jr2 up` refuses, and the admin of the cluster runs
`jr2 cluster init`. The user of `jr2 up` with `operator.manage: true`, and of `jr2 cluster init`, needs `patch` on
nodes. `jr2 cluster remove` takes the labels off.

For a node that is not proven isolated, `jr2 up` prints the vsock listeners that it finds on the network of the node,
with the node and the port. A listener of a pod or a container with a network of its own is not in the list. Thus the
line says that those listeners are unknown, and it never says that a node has no listener. To find them, run
`ss -l -A vsock` in the network of each pod and container on the node. When `jr2 up` cannot read the listeners of a
node, it prints them as unknown for that node. On a kind node, the listeners of your computer and of each other
container are unknown too. Remove a listener that a Sandbox must not reach.

The VM of each Sandbox costs memory and cpu on its node, on top of its Size. The RuntimeClass states this cost as its
overhead, so the scheduler and a quota count it.

`jr2 down --all` removes no Kata. `jr2 cluster remove` removes the Kata that jr2 installed, with its RuntimeClass and
its node labels, after it asks, and restarts containerd on each such node once more. The cleanup of kata-deploy 4.3.1
leaves an empty line `imports = []` in the configuration of containerd, the empty folders `/opt/kata`, `/etc/crio` and
`/run/lock`, the empty file `/run/lock/kata-deploy.lock`, and the modules `vhost`, `vhost_net` and `vhost_vsock`, which
stay loaded until the node restarts. The empty folder `/run/kata` that Kata's runtime made also stays, and so do the
folders that it wrote in `/run/kata-containers/shared/direct-volumes`, until the node restarts. The module `vsock_diag`,
which the read of the node loads, also stays loaded until the node restarts. When the cleanup does not pass, the
RuntimeClass and the other objects of the install stay, and a later `jr2 cluster remove` runs the cleanup again.

### agent-sandbox

agent-sandbox is the lifecycle controller of each Sandbox: it makes the pod that the operator composes, and it deletes
the Sandbox when its [Lease](../reference/glossary.md#lease) lapses. When a Machine of the Instance has a Sandbox and
the cluster has no agent-sandbox, `jr2 up` installs the core release v1.0.12 from the manifest that the CLI ships, after
it asks. The release is the namespace `agent-sandbox-system` with the controller, the ClusterRole and the
ClusterRoleBinding `agent-sandbox-controller`, and the CustomResourceDefinition `sandboxes.agents.x-k8s.io`. The list of
the question says that the controller can make pods in each namespace of the cluster. jr2 installs none of the
extensions of agent-sandbox.

When the cluster has an agent-sandbox of another owner, `jr2 up` uses it as it is, and never changes it. It is another
owner's when its CustomResourceDefinition has no annotation `jr2.dev/agent-sandbox`. `jr2 up` refuses it when it does
not serve `agents.x-k8s.io/v1beta1` with each field of the spec that jr2 writes on a Sandbox. These fields are
`podTemplate`, `service`, `shutdownPolicy`, `shutdownTime`, `failedPodPolicy` and `operatingMode`. `jr2 up` cannot read
the version of the controller of another owner. At each converge, it prints that jr2 needs v1.0.12 or later. An older
controller can ignore a field that jr2 writes:

- It can make a Service for a Sandbox. Nothing on the network of the cluster reaches the address of a Sandbox, so the
  Service reaches nothing.
- It can keep a Sandbox after the end of its Lease. Then a Sandbox whose Orchestrator is gone holds its Size until a
  person deletes it. The Orchestrator still deletes each Sandbox at the end of its Workspace.

In each case, `jr2 up` applies the admission policy `jr2-sandbox-created-once` of jr2, with a binding of the same name
for the namespaces of the Instances. It refuses a second pod for a Sandbox. A second pod would start with an empty
`/work`.

`jr2 down --all` removes the policy, and the agent-sandbox that jr2 installed. It keeps that agent-sandbox while the
cluster has a Sandbox in a namespace that is not the namespace of an Instance. The removal of its
CustomResourceDefinition would delete each Sandbox of each owner at once. See [Clean up](clean-up.md).

### Docker access

A Workspace with [Docker access](../reference/glossary.md#docker-access) has a privileged container, `dockerd`, in its
Sandbox pod. It is privileged in the VM of the Sandbox, not on the node, so it needs a Sandbox node with Kata. Such an
Instance needs these parts of the cluster:

- The Pod Security level `privileged` in the namespace of the Instance. `jr2 up` sets it. Without Docker access, it sets
  the level `restricted`. Before it applies the Custodian, `jr2 up` makes a server-side dry run of a privileged pod on
  `kata-jr2` in the namespace. When something else refuses it, such as a policy of the owner of the cluster, `jr2 up`
  refuses to converge, and tells you to ask the owner of the cluster.
- The ValidatingAdmissionPolicy `jr2-sandbox-privileged` and its binding. In the namespace of each Instance, they refuse
  each pod that does not meet `restricted`, but for the `dockerd` container of a Sandbox's pod on the RuntimeClass
  `kata-jr2`. The first `jr2 up` of an Instance with Docker access lists them in its question, as cluster-wide objects.
  `jr2 up` applies them at each converge, and a second dry run must find that the policy denies such a pod. The user of
  your context needs the right to create and change ValidatingAdmissionPolicies and their bindings, or the owner of the
  cluster runs `jr2 up` once. `jr2 down --all` removes them.

When no Sandbox node has KVM, `jr2 up` refuses each Machine with Docker access.
[Give a Workspace Docker access](give-a-workspace-docker-access.md#the-cluster) tells more.

## Set the registry

On kind, `jr2 up` loads each image that it builds into the nodes with `kind load`. A shared cluster is not kind, so
`jr2 up` pushes each image to [`registry`](../reference/config.md#registry), and the nodes pull it from there. These are
the images that `jr2 up` builds: the [Sandbox Images](../reference/glossary.md#sandbox-image) (`images/default` and each
`file:` URL of an `image`), and each `file:` URL of a `user` or an `effector`. When no registered Machine makes a
Sandbox, `jr2 up` builds no image, and the Instance needs no `registry`.

The example reads `registry` from `JR2_REGISTRY`. Put this line in `.env`:

```text
JR2_REGISTRY=<registry>
```

`jr2 up` reads `.env`. A variable of the shell wins over `.env`.

When `registry` is set, `jr2 up` pushes to it on kind too. To converge into kind again, remove `JR2_REGISTRY` from
`.env`, or set it only in the shell for the shared cluster.

jr2 sets no image pull secret on its pods. The nodes must pull from the registry with no pull secret, for example with
credentials on the nodes or with anonymous pulls.

The [Kit images](../reference/glossary.md#kit-image) do not go to `registry`. The image of the Orchestrator is one of
them. The nodes pull them from `ghcr.io/snapwich`, and the controller of agent-sandbox from `registry.k8s.io`. When
`jr2 cluster init` installs Kata, the nodes also pull the images of kata-deploy from `ghcr.io/kata-containers` and
`quay.io`. When the nodes cannot reach those registries, see [Mirror the Kit images](mirror-the-kit-images.md).

`jr2 up` also checks each model that an Agent names, from a pod in the cluster. That pod uses the Kit images of a
[Custodian](../reference/glossary.md#custodian), so it needs no other image.

## Choose the platforms

`jr2 up` builds each image for the platforms of the nodes. It reads the architecture of each node on which a pod can
run, and of each Sandbox node. jr2 releases its images for `linux/amd64` and `linux/arm64` only. `jr2 up` skips a node
of a different architecture, and tells you. This output is from a cluster with one `amd64` node and one `s390x` node:

```text
platforms: linux/amd64 (from 2 schedulable node(s))
  skipping node arch s390x — the kit publishes no Kit image for it, so no pod there could run
```

When the cluster has nodes of the two architectures, `jr2 up` builds each image for both, and pushes it as one manifest
list. This needs `registry`.

Set [`platforms`](../reference/config.md#platforms) when the nodes do not give the correct set:

- A node group that scales up from zero has no node to read yet.
- A node group that needs no image, such as an amd64 GPU group beside arm64 nodes, adds a platform that you do not want.

`platforms` replaces the set that `jr2 up` reads from the nodes. It does not add to that set. The example reads it from
`JR2_PLATFORMS`, as a list with commas, such as `JR2_PLATFORMS=linux/arm64`.

When you set `platforms`, `jr2 up` does not read the nodes. Thus it also does not check the Sandbox nodes or the Size.
See [Choose the Sandbox nodes](#choose-the-sandbox-nodes).

When a platform is not the platform of your computer, Docker emulates it with QEMU. `jr2 up` stops before the build when
your computer cannot do this, and gives the command that installs QEMU.

## Choose the Sandbox nodes

By default, a Sandbox runs on each node on which an ordinary pod can run. That is a node that is not cordoned and has no
`NoSchedule` or `NoExecute` taint. When a Sandbox runs on a kernel of its own, it runs only on such a node that has
Kata. You do not add a label for jr2.

To put the Sandboxes on a node pool of their own, set [`sandbox`](../reference/config.md#sandbox).
[`sandbox.nodeSelector`](../reference/config.md#sandbox-nodeselector) gives the labels that a Sandbox node must have.
[`sandbox.tolerations`](../reference/config.md#sandbox-tolerations) gives the taints that a Sandbox tolerates. Both have
the shapes of the Kubernetes pod spec. They select the nodes of the Sandboxes and the Command pods only. The other pods
of the Instance, such as each Custodian and the Repo cache, run where an ordinary pod runs.

When you do not set `platforms` and a Workflow uses a Workspace, `jr2 up` gives the Sandbox nodes that it finds. In this
output, the cluster has one node, `jr2-control-plane`:

```text
sandbox nodes: jr2-control-plane
```

When it finds none, it gives a warning and continues. There it also does not check the Fence, and says so. It names each
node and the reason that the node is not a Sandbox node:

```text
warning: no Sandbox node right now — a Sandbox stays Pending until one appears:
  jr2-control-plane: lacks the label pool that sandbox.nodeSelector requires
  a Sandbox lands where an ordinary pod lands; to admit a tainted or labeled node, set `sandbox: { nodeSelector, tolerations }` in jr2.config.ts (raw pod-spec shapes, ADR-0052).
```

With no Sandbox node, `jr2 up` cannot find the [Isolation case](../reference/glossary.md#isolation-case). When an
earlier converge found it, the Orchestrator keeps that case, and `jr2 up` says so. For the VM case:
`isolation: no Sandbox node right now, so this converge does not find the Isolation case; the Orchestrator keeps the case of an earlier converge: a kernel of its own, on jr2's RuntimeClass kata-jr2 (ADR-0085)`.

When no Sandbox node can hold the Size of a Workspace now, `jr2 up` also gives a warning and continues. In this output,
the Workflow `hold` asks for a Size of 16Gi of memory and 64 cpus. The node has KVM, so each Sandbox runs in a VM, and
the line adds the memory and cpu of the VM. With no KVM, the line ends after the Size:

```text
warning: no Sandbox node right now has the allocatable for a Size of memory 16Gi, cpu 64, and the VM's memory 640Mi and cpu 250m on top (workflow "hold") — its Sandbox stays Pending until one does
```

The Workspace stays in [Placing](../reference/glossary.md#placing) until a Sandbox node can hold its Sandbox, for
example a node that an autoscaler adds.

Write `sandbox` in `jr2.config.ts` itself. Do not read it from `process.env`. The Orchestrator reads `jr2.config.ts`
again in the cluster, where your shell and `.env` are not available.

### Send a Workspace to other nodes

`sandbox.nodeSelector` and `sandbox.tolerations` give one set of nodes to the Instance. When one Workspace needs a
different kind of node, use a [Node class](../reference/glossary.md#node-class). The Machine names the class, and
`jr2.config.ts` maps the name to nodes. Thus a Machine from a package can ask for a kind of node, and does not know the
labels of your cluster.

1. Name the class in the Machine, as `workspace(body, { nodeClass: "highmem" })`. For a Machine that you import, use
   `customize(task, { nodeClass: "highmem" })` where you register it.
2. Map the class in [`sandbox.nodeClasses`](../reference/config.md#sandbox-nodeclasses), as the example at the start of
   this page does. A class has a `nodeSelector` and `tolerations`, in the same shapes.
3. Run `jr2 up`. It checks the nodes of each class that a Machine names, and prints them in a line of their own, such as
   `sandbox nodes (Node class "highmem"): <node>`.

A class replaces `sandbox.nodeSelector` and `sandbox.tolerations` for its Workspaces, and takes nothing from them. When
the nodes of the class have a taint, give the toleration in the class too. With `highmem: {}`, a Sandbox runs on each
node where an ordinary pod runs.

- `jr2 up` and `jr2 check` refuse a class that the config does not map. A class that no Machine names is permitted.
- When a class has no node now, `jr2 up` gives a warning and continues, and a Sandbox of that class waits in Placing.
- The Isolation case is the same for each class. When the Sandboxes of the Instance run on a kernel of their own, a node
  of a class that has no Kata gets no Sandbox. See [Kata on the Sandbox nodes](#kata-on-the-sandbox-nodes).
- A class gives no device. A Sandbox on a node with a GPU cannot use the GPU. To give a Workspace more memory or cpu,
  use its [Size](size-a-workspace.md).

## Use the priority classes of the cluster

`jr2 up` creates two PriorityClasses by default. `jr2-control` is for the Orchestrator, the operator, the Repo cache and
the Instance Custodian. `jr2-sandbox` is for each Sandbox, its Custodian and its Command pods. An ordinary pod cannot
preempt a Sandbox, and a Sandbox that waits for a node preempts no pod.

When the cluster has its own priority scheme, set [`priorityClasses`](../reference/config.md#priorityclasses) to the
names of its classes. `jr2 up` creates no class for a key that you set, and tells you which classes it uses:

```text
priority: the Instance's own — control "platform-critical", sandbox "batch-low"
```

`jr2 up` does not create a class that you name, so it must exist in the cluster. Write `priorityClasses` in
`jr2.config.ts` itself. Do not read it from `process.env`, for the same reason as `sandbox`.

::: warning

`sandbox` and `priorityClasses` apply in each cluster that the folder converges into. Thus a folder that sets them works
only in a cluster that has those classes and those labels. On kind, `jr2 up` fails, because Kubernetes creates no pod
that names a class that the cluster does not have. Also, a Sandbox waits for a node with the label `pool: agents`.

:::

## Work under a quota

jr2 writes no ResourceQuota, and it has no limit of its own on the number of Workspaces. The owner of the cluster can
put a ResourceQuota on the namespace of the Instance. Each Sandbox requests its whole Size, so the quota counts the
whole Size of each Sandbox. When the Sandbox runs on a kernel of its own, the quota also counts the overhead of its VM.
The quota also counts the [Custodian](../reference/glossary.md#custodian) pod of each Workspace. This pod requests 150m
of cpu and 768Mi of memory, and its memory limits are 2560Mi together. It has no cpu limit.

When the quota refuses the pod of a Sandbox, the Workspace waits in Placing. It does the same when no node has room. jr2
sets no time limit on this wait. `jr2 run` shows the reason, in the words of the quota. In this output, the quota
`team-quota` permits 512Mi of memory limits, and the Size asks for 1Gi:

```text
…
  → active "placing"
  placing: waits for quota — pods "ws-94af9d4b-x-0-1033891ffd2a" is forbidden: exceeded quota: team-quota, requested: limits.memory=1Gi, used: limits.memory=2Gi, limited: limits.memory=512Mi
```

For a Workspace that is not the root of the Workflow, the line adds the path of the child after `placing`.

[`jr2 runs`](../reference/cli.md#runs) marks each run that has a Workspace in Placing. To see why it waits, run
`jr2 status <run id>`. `<run id>` is the run id or a prefix of it (see [run ids](../reference/cli.md#run-ids)). To limit
the time that a Workflow waits, put `after` on the state of the Machine that holds the Workspace.

## Converge

Run `jr2 up` with the context of the shared cluster. For the first converge into a namespace, `jr2 up` asks you before
it continues. In CI, add `--yes`.

```sh
jr2 up --context <context>
```

```text
→ .env: JR2_REGISTRY, …
jr2 up — instance "my-instance" → context <context> / namespace my-instance
typecheck: tsc --noEmit (the instance's own compiler)
…
kubernetes: v1.36.1 (floor 1.30, ADR-0037)
first contact: deploy instance "my-instance" to context <context> (create namespace "my-instance")? [y/N] y
priority: the Instance's own — control "platform-critical", sandbox "batch-low"
platforms: linux/amd64 (from 1 schedulable node(s))
images: installed kit — the published v<version> Kit images orchestrator, operator, harness, proxy, effector, guest, sandbox, repo-cache, pulled from ghcr.io/snapwich
…
sandbox nodes: jr2-control-plane
sandbox image "default": building <registry>/jr2-sandbox-my-instance-default:bcc0ec9eb975-amd64
  no USER declared — the pod's uid-1000 fallback applies
  push → <registry>
…
agent-sandbox: v1.0.12 in place
…
assembly: publishing 22e0fe23c04f (no current Assembly)
assembly: 22e0fe23c04f is current — workflows: hold, ping
…
converged — `jr2 run <workflow>` when ready
```

In this output, the cluster runs Kubernetes v1.36.1 and has one node, `jr2-control-plane`, with the label
`pool: agents`, and it has the [prerequisites of the Fence](#prerequisites-of-the-fence) and
[agent-sandbox](#agent-sandbox) with its policy already. On a cluster that lacks agent-sandbox, the question also says
what `jr2 up` will install, and lines that start with `agent-sandbox:` show the install. The Workflows are `ping` and
`hold`, a Workflow with a Workspace. `<version>` is the [Kit version](../reference/glossary.md#kit-version) of the
Instance. `bcc0ec9eb975` changes when the inputs of the image change. `22e0fe23c04f` is the hash of the
[Assembly](../reference/glossary.md#assembly) of the Instance. Your version of Kubernetes, your nodes and your hashes
are different.

The other commands take the same `--context`, such as `jr2 run ping --context <context>`.

These things also change in a shared cluster:

- The pods must reach the model. A LAN address of your computer that works from kind can fail from a shared cluster. See
  [Use a local model](use-a-local-model.md) and [Use a hosted provider or a gateway](use-a-hosted-provider.md).
- The cluster needs the git credentials. See [Give the cluster git credentials](give-the-cluster-git-credentials.md).
- The cluster needs your Secrets. `jr2.config.ts` can name a Secret in the namespace of the Instance, with `valueFrom`
  in `secrets`, with `valueFrom` in `harness.env` or `sandbox.env`, or with `harness.envFrom` or `sandbox.envFrom`. A
  Secret that you made on kind is not in the shared cluster. Make each of these Secrets, and each ConfigMap that
  `harness.envFrom` or `sandbox.envFrom` names, in the namespace of the shared cluster before you converge.

## Rules

- On a cluster that is not kind, `jr2 up` refuses to build a Sandbox Image when you do not set `registry`. A kind
  cluster is a context whose name starts with `kind-`:
  ``error: context <context> is not a kind cluster and no `registry` is configured — set `registry` in jr2.config.ts (from env) so the image can be pushed (ADR-0019)``
- `jr2 up` refuses a cluster earlier than Kubernetes 1.30:
  `refusing: <context> runs Kubernetes <kubernetes version>; jr2 needs Kubernetes 1.30 or newer, where ValidatingAdmissionPolicy is stable (ADR-0037, ADR-0085). Nothing was applied.`
- `jr2 up` refuses an Instance with a Workspace or a Menu-only Agent on a cluster earlier than Kubernetes 1.33:
  `refusing: <context> runs Kubernetes <kubernetes version>; a Workspace or the Instance Custodian needs Kubernetes 1.33 or newer, where the ServiceCIDR object states the cluster's Service range, which the dial guards of each Custodian and of the Repo cache refuse (ADR-0084, ADR-0037). Run this Instance on a newer cluster, or with no workspace() and no Effect or Agent that the Instance Custodian serves. Nothing was applied.`
- `jr2 up` refuses a Workspace whose User Container or Docker daemon has no split of the Size, on a cluster that does
  not keep pod-level resources:
  `refusing: <context> (Kubernetes <kubernetes version>) drops pod-level resources (the PodLevelResources feature gate is off), and these containers have no split of the Size, so only pod-level resources hold their Workspace's budget (ADR-0060): workflow "<workflow>": <containers>. State a split for each (its resources.limits.memory and resources.limits.cpu), or use a server that has the gate (on the API server and the kubelets; on by default from Kubernetes 1.34). The namespace was created; nothing else was applied.`
  `<containers>` is `the User Container`, `the Docker daemon`, or `the User Container and the Docker daemon`. The text
  has one `workflow "<workflow>": <containers>` part for each such Workspace, with `; ` between the parts. For a child
  Machine, `(on the Machine composed as "<slot>")` comes after the name of the Workflow.
- `jr2 up` refuses the namespace of the operator, because it holds the operator's own objects:
  `error: the namespace jr2-system is the operator's, and no Instance converges there — give the Instance another name, or pass -n <namespace>`
- `jr2 up` refuses a namespace that a different Instance owns:
  `refusing: namespace "<namespace>" on <context> belongs to another instance ("<instance>")`. Give a different
  namespace with `-n`, or a different context.
- `jr2 up` refuses a cluster where the Fence does not hold, after it applies the NetworkPolicies of the namespace. See
  [Prerequisites of the Fence](#prerequisites-of-the-fence).
- A first converge into a namespace needs an answer. With no terminal and no `--yes`, `jr2 up` stops:
  `first contact: deploy instance "<name>" to context <context> (<what>)? — not a tty; pass --yes to proceed non-interactively`
- `platforms` holds `linux/amd64` and `linux/arm64` only:
  ``error: `platforms` names <platforms> — the kit releases images for linux/amd64, linux/arm64 and nothing else, so an image built for anything else could not be joined by a Kit image in the same pod. Set `platforms` in jr2.config.ts (docker platform strings, e.g. "linux/arm64") to name the set to build for.``
- When no node has a released platform, `jr2 up` refuses:
  ``error: this cluster's schedulable nodes report <architectures> — the kit releases images for linux/amd64, linux/arm64 and nothing else, so an image built for anything else could not be joined by a Kit image in the same pod. Set `platforms` in jr2.config.ts (docker platform strings, e.g. "linux/arm64") to name the set to build for.``
- When your computer cannot emulate a platform of the build, `jr2 up` stops before the build:
  `error: this host cannot build for <missing platforms>: a foreign architecture's RUN steps need qemu binfmt emulation, and none is registered (this builder targets <builder platforms>). Install it, then re-run:`,
  then `docker run --privileged --rm tonistiigi/binfmt --install <arches>`. `<missing platforms>` are the platforms that
  your builder cannot build, `<builder platforms>` are the platforms that it can build, and `<arches>` are the
  architectures of the missing platforms.
- `jr2 up` refuses a Secret that `jr2.config.ts` names and that is not in the namespace. For `valueFrom` in `secrets`:
  `error: secrets[<i>].valueFrom names Secret "<name>", which does not exist in the instance's namespace — create it first: kubectl create secret generic <name> --from-literal=<key>=... (ADR-0019, ADR-0059)`.
  For `harness.envFrom` or `sandbox.envFrom`, `<tier>` is `harness` or `sandbox`:
  `error: <tier>.envFrom references Secret "<name>", which does not exist in namespace "<namespace>" — create it first: kubectl -n <namespace> create secret generic <name> --from-literal=KEY=...`.
  A ConfigMap that `harness.envFrom` or `sandbox.envFrom` names must exist too:
  `error: <tier>.envFrom references ConfigMap "<name>", which does not exist in namespace "<namespace>" — create it first: kubectl -n <namespace> create configmap <name> --from-literal=KEY=...`.
- `priorityClasses` has the keys `control` and `sandbox` only, and each is a name that is not empty:
  `error: <file> at priorityClasses<path>: <problem> — { control?, sandbox? }, each the name of an existing PriorityClass (ADR-0060)`

## Read next

- [Converge](../concepts/converge.md)
- [Workspaces](../concepts/workspaces.md): the Size, the Sandbox nodes, and Placing.
- [ADR-0019](../reference/decisions/0019-one-converging-command-against-the-current-context.md): one command against the
  current context.
- [ADR-0001](../reference/decisions/0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md):
  agent-sandbox, and the pod that the operator composes.
- [ADR-0051](../reference/decisions/0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md): the Repo
  cache and the limit of its right on the status of a pod.
- [ADR-0045](../reference/decisions/0045-the-platform-joins-the-image-address-and-the-cluster-chooses-it.md): the
  platforms.
- [ADR-0052](../reference/decisions/0052-a-sandbox-lands-where-an-ordinary-pod-lands-and-its-custodian-is-an-ordinary-pod.md):
  the Sandbox nodes.
- [ADR-0060](../reference/decisions/0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md): the Size and the
  priority classes.
- [ADR-0064](../reference/decisions/0064-a-workspace-waits-for-capacity.md): the wait for capacity and the quota.
- [ADR-0085](../reference/decisions/0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md):
  the Sandbox nodes with KVM, Kata Containers, and Docker access.
- [Mirror the Kit images](mirror-the-kit-images.md)
