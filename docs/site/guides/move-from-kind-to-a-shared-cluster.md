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

- Kubernetes 1.35 or later. Each Sandbox mounts the runtime of jr2 as an image volume.
- Pod-level resources. A [Workspace](../reference/glossary.md#workspace) reserves its whole
  [Size](../reference/glossary.md#size) as one pod-level limit. The `PodLevelResources` feature gate must be on in the
  API server and in the kubelets.
- A container runtime that mounts image volumes, such as containerd 2.1 or later, or CRI-O 1.31 or later. `jr2 up` does
  not check the runtime. With an older runtime, the first Sandbox fails, and its pod events give the cause.
- KVM on the nodes, so that each Sandbox runs on a kernel of its own: metal nodes, or nodes with nested virtualization.
  [`jr2 cluster init`](../reference/cli.md#cluster-init) installs Kata on each node that has KVM, after it asks;
  `jr2 up` installs no Kata. See [Kata on the Sandbox nodes](#kata-on-the-sandbox-nodes). With no KVM on any Sandbox
  node, each Sandbox shares the kernel of its node, and `jr2 up` prints a warning at each converge.
- Landlock ABI 3 or later in the kernel that runs the code of each Sandbox, when the Sandbox shares the kernel of its
  node. When the Sandbox runs on a kernel of its own, jr2 checks no Landlock in the kernel of its VM. Else the kernel of
  each Sandbox node needs it: Linux 6.2 or later, with `landlock` in its list of security modules. A distribution kernel
  can have it at an older version: the check, not the version, decides. The [Harness](../reference/glossary.md#harness)
  confines each program of an [Agent](../reference/glossary.md#agent) with it. Then the Repo cache agent on each Sandbox
  node checks it, and `jr2 up` refuses to converge while a Sandbox node has no Landlock. It names each such node. To
  keep a node out, use `sandbox.nodeSelector` or a taint (see [Choose the Sandbox nodes](#choose-the-sandbox-nodes)). A
  node that joins later and has no Landlock gets no working Sandbox: its Harness does not start.
- The three prerequisites of the [Fence](../reference/glossary.md#fence): two admission policies of jr2, Multus, and the
  DaemonSet of jr2 that loads a rule table into each node and puts the CNI plugins `bridge`, `static` and `tuning`
  there. `jr2 up` installs each one that the cluster lacks, after it asks. See
  [Prerequisites of the Fence](#prerequisites-of-the-fence).
- No node credential that a pod can get. At a cloud metadata address, the metadata service of a node can give the node's
  cloud credential to a pod. A Sandbox and the [Instance Harness](../reference/glossary.md#instance-harness) cannot dial
  such an address: the [Custodian](../reference/glossary.md#custodian) refuses each IP address that is not an entry of
  the [Egress list](../reference/glossary.md#egress-list), and its dial guard refuses a permitted name that resolves to
  a link-local address. The guard does not refuse Alibaba Cloud's `100.100.100.200`, because it is not link-local. No
  NetworkPolicy or service mesh applies to a pod behind a Fence. The other pods of the Instance, such as the
  [Orchestrator](../reference/glossary.md#orchestrator) and the
  [Instance Effector](../reference/glossary.md#instance-effector), are on the network of the cluster. `jr2 up` does not
  check these. Do these checks:
  - Find the metadata address of your cloud provider. When the dial guard does not refuse it, put no name that resolves
    to it on an Egress list.
  - Give pods no node credential. On GKE, use Workload Identity. On AWS, use IMDSv2 with a hop limit of 1. Then a pod
    gets no node credential from the metadata service, also a pod that is not behind a Fence.
- Your kubectl user can apply objects outside the namespace of the Instance. `jr2 up` applies the operator in the
  `jr2-system` namespace, with its CustomResourceDefinition, ClusterRoles and ClusterRoleBindings. It also applies two
  PriorityClasses, unless you name your own. When a [Machine](../reference/glossary.md#machine) has a Sandbox, it also
  applies agent-sandbox and two admission policies of jr2, with their bindings. See [agent-sandbox](#agent-sandbox).
- When a Machine has a Sandbox, your kubectl user can impersonate a ServiceAccount of the namespace of the Instance.
  `jr2 up` uses this right for the proof of the admission policy `jr2-repo-gate`.

All the Instances on a cluster share one operator. `jr2 up` does not downgrade it. See
[Converge](../concepts/converge.md#kit-version-and-forward).

### Prerequisites of the Fence

The Fence is the only network of a Sandbox and of the Instance Harness. It is a second pod network, apart from the
network of the cluster. `jr2 up` installs the Custodian, its uplink on each Sandbox node and its resolver. The Fence
needs three parts on the cluster, and nothing else on a node:

- Two admission policies of jr2, `jr2-fence-guard-pods` and `jr2-fence-guard-attachments`, each with a binding of the
  same name. Multus gives a pod each attachment that its annotations name, of any namespace. So the policies keep a pod
  of another namespace off the attachments of an Instance, with any Multus. See
  [The admission policies](#the-admission-policies).
- Multus, so that a Sandbox pod gets the Fence as its only network. When the cluster has no Multus, `jr2 up` applies the
  thick form v4.3.2 to `kube-system`, from the file `manifests/fence/multus-v4.3.2.yaml` of the `@jr2/cli` package. Its
  DaemonSet and its CustomResourceDefinition have the annotation `jr2.dev/multus`. When the cluster has a Multus that
  jr2 did not install, `jr2 up` uses it as it is. See [A Multus of another owner](#a-multus-of-another-owner).
- The DaemonSet `jr2-system/jr2-fence-node` on each Linux node. `jr2 up` applies it. At each start, its pod does these
  steps:
  1. It loads the rule table `inet jr2_fence` into the node, in one transaction that replaces the table. The table
     matches the bridge `jr2fence0` alone. A packet from the bridge skips the connection tracking of the node, so the
     NAT of kube-proxy does not change a dial of a Sandbox to a Service address. No packet goes between the bridge and
     the network stack of the node, or between the bridge and another interface. This step comes first, so that each
     node gets the table, also a node that the next steps refuse.
  2. It waits up to 180 s for a CNI configuration in `/etc/cni/net.d` and a file in `/opt/cni/bin`, because on a new
     node the primary CNI writes them after this pod can start.
  3. When the node has a `bridge`, it runs the file to read its version, and fails when it is older than v1.8.0 or
     prints no version. An older plugin does not do what the attachments of jr2 say. A `bridge` that is a link to a file
     in another folder fails too: the pod sees only `/opt/cni/bin`, so it cannot run the file.
  4. It copies each stock CNI plugin `bridge`, `static` and `tuning` of v1.10.0 from the operator image into
     `/opt/cni/bin`, when the node has no file or link of that name. It never replaces one: a node that has the plugins
     keeps them. It writes the name of the first CNI configuration of the node, and its type.

  Then it idles as a user that is not root, so a node that joins later gets the plugins and the table too. The pod runs
  as root on the network of the node, with no privilege escalation, no other host namespace and no token. The step that
  loads the table has the capability `NET_ADMIN`, and each other step has no capability. It mounts `/opt/cni/bin` and,
  read-only, `/etc/cni/net.d` of the node. A policy of the cluster must permit such a pod in `jr2-system`.

  `jr2 up` checks a node only when it runs. Nothing keeps a Sandbox off a node that joins later and whose pod of
  `jr2-fence-node` fails, until the next `jr2 up` refuses that node. On such a node with a `bridge` older than v1.3.0,
  each port of a Sandbox keeps VLAN 1, so a Sandbox there can reach the other pods on the bridge of that node. Put the
  stock plugins of v1.8.0 or later on a node before it joins, or run `jr2 up` after a node joins.

The first time that `jr2 up` installs one of them, it writes a list of each part that it will apply, and asks (`--yes`
answers it). The list says that the DaemonSet runs as root on the network of the node, runs the `bridge` of the node,
writes into `/opt/cni/bin` and loads the rule table with `NET_ADMIN`. It says that the policies are cluster-wide
objects, and what they refuse. For Multus, it says that the manifest has a cluster-wide CustomResourceDefinition and
ClusterRole, and a privileged DaemonSet that writes the first CNI configuration of each node, so that the cluster makes
each new pod through Multus. It also names the files that Multus writes on each node. Then a converge that finds each
part asks nothing. A later `jr2 up` of a newer Kit changes the DaemonSet and the policies to its version, and does not
ask. It asks before it changes Multus.

`jr2 down --all` removes the rule table and the bridge `jr2fence0` from each node, then the DaemonSet, the policies with
their bindings, and the Multus that jr2 installed, with its CustomResourceDefinition. That definition goes with each
NetworkAttachmentDefinition of the cluster. So when the cluster has a NetworkAttachmentDefinition that is not jr2's,
`jr2 down --all` keeps jr2's Multus and the definition, names them, and gives the commands that remove them. The plugin
files, the files of jr2's Multus on each node and the kernel module `8021q` stay on the nodes. Those in `/run` stay
until the node restarts. A bridge that a pod is still on stays too, and `jr2 down --all` names its node.

`jr2 up` does not install when that is not safe. Before it applies anything, it refuses Cilium with
`cni-exclusive: "true"`, in the ConfigMap `cilium-config` of the namespace of the Cilium DaemonSet, or in a
`CiliumNodeConfig` of a Sandbox node. Cilium then removes the configuration of Multus. Set it to `"false"`. When jr2
cannot read those objects, it says that it cannot tell, and goes on. A read of the cluster that fails stops the converge
too. Right after the namespace of the Instance, it refuses when the cluster refuses the policies: the user of your
kubectl context needs the right to create ValidatingAdmissionPolicies and their bindings.

After it applies the namespace `jr2-system` and the DaemonSet, and before it applies Multus, `jr2 up` refuses a Sandbox
node where the pod of `jr2-fence-node`:

- finds no CNI configuration in `/etc/cni/net.d`, or no file in `/opt/cni/bin`, in 180 s, or the kubelet cannot mount
  one of the two folders in that time. The container runtime of the node reads another folder. Keep the node out of the
  Sandbox nodes;
- finds a `bridge` that is older than v1.8.0, prints no version, or is a link to a file in another folder. Replace it
  with the file of a stock plugin of v1.8.0 or later, or delete it, so that jr2 writes v1.10.0;
- cannot write into `/opt/cni/bin`, for example on a node where the folder is read-only;
- cannot load the rule table: the node needs nftables with the inet family;
- has no pod, because a policy of the cluster refused it;
- is not ready in 300 s.

These refusals come after the apply, so the namespace `jr2-system` and the DaemonSet stay, with the plugins that it
wrote and the rule table on each node where it loaded. The table loads before the checks of a node, so a node that they
refuse has the table too. `jr2 down --all` removes the DaemonSet and the table.

The bridge plugin makes the bridge `jr2fence0` and its VLANs from the attachments of each Instance. Each port of a
Sandbox is in its own VLAN only, the uplink of the Custodian is in the VLANs of its Instance only, and the side of the
node is in VLAN 1 only, which no pod uses. That VLAN state keeps a Sandbox off the node and off other pods, also with no
rule table. The rule table keeps the NAT of the node from changing the frames of a Sandbox, so that each dial reaches
the Custodian, and it is a second barrier. After a restart of the node, the plugin makes the bridge again when the pods
of the node start again, and the pod of `jr2-fence-node` loads the table again: there is nothing to do.

Before it applies the Custodian, `jr2 up` checks the policies with server-side dry runs, which make nothing. After the
Custodian is ready, `jr2 up` runs a short pod on the Fence of each Sandbox node. It refuses to converge while a node
fails, and it names the node, the part and the likely causes. The pod must have the address of its slot: else Multus did
not give it the Fence. The check dials the address of the API Service: on a node with no rule table, the NAT of the node
changes that dial, the dial gets no answer, and the check fails. Then `jr2 up` replaces the pod of `jr2-fence-node` on
that node, which loads the table again. The check has no privilege on the node, so it sees what the VLANs and the table
do, not the VLANs and the table. A managed cluster that permits no second CNI plugin cannot have the Fence.

### The admission policies

`jr2 up` applies the two policies right after the namespace of the Instance, before the first pod of the Instance and
the first attachment of the Fence, at each converge. They act in each namespace:

- `jr2-fence-guard-pods` refuses a pod whose annotation `v1.multus-cni.io/default-network` or
  `k8s.v1.cni.cncf.io/networks` holds `jr2-fence-` (the start of the name of each attachment of the Fence) or a JSON
  escape `\u`, unless the pod is in the namespace of an Instance (the label `jr2.dev/instance`, which `jr2 up` sets) and
  each network in the annotation is `<the pod's namespace>/<name>` or `<the pod's namespace>/<name>@<interface>`, in a
  comma list with no space. It acts on a create, and on each change of one of the two annotations, also through
  `pods/status`. It also acts on a Binding, because the API server puts the annotations of a Binding on its pod.
- `jr2-fence-guard-attachments` refuses a NetworkAttachmentDefinition whose config holds `jr2fence0` (the bridge of the
  Fence) or a JSON escape `\u`, unless it is in the namespace of an Instance and its name starts with `jr2-fence-`.

So a pod of your own that uses Multus is not touched, unless its annotation holds `jr2-fence-` or `\u`. Before it
applies the Custodian, `jr2 up` makes three server-side dry runs, which make nothing: from `jr2-system`, a pod that
names the attachment of the Instance through each annotation, and an attachment on the bridge. jr2's policies must deny
each one, or `jr2 up` refuses to converge.

The policies judge each new request. They do not judge a pod or an attachment that was made before they were in force.
So `jr2 up` then lists the pods and the attachments of the cluster, and refuses while one exists that the policies
refuse now. It names each one. Delete each one that it names, then run `jr2 up` again.

### Who can reach an Instance

The policies keep a person who can create pods in another namespace off the Fence. They do not keep off a person who has
the power of a node, or the power to change the policies. Thus, on a shared cluster, do these steps for each person who
must not reach an Instance:

1. Enforce the Pod Security level `baseline`, or a stricter level, in each namespace where the person can create pods,
   or workloads that make pods. Without it, the person can make a pod with the network of the node, or with a capability
   that `baseline` does not permit, such as `NET_ADMIN`.
2. Do not give the person the right to create or change NetworkAttachmentDefinitions, in any namespace. An attachment
   can name each device, bridge and VLAN of a node.
3. Do not give the person the right to create `pods/binding`.
4. Do not give the person the right to create or label namespaces.
5. Do not give the person the right to change ValidatingAdmissionPolicies or their bindings.
6. Do not give the person the right to create pods, or workloads that make pods, in the namespace of the Instance. A pod
   there can name an attachment of the Instance. A Sandbox of agent-sandbox is such a workload.
7. Do not give the person the right to change the controller of agent-sandbox, its ServiceAccount or its rights. The
   controller can create pods in each namespace.

[ADR-0084](../reference/decisions/0084-a-sandboxs-only-network-leads-to-the-custodian.md) states whom jr2 trusts, and
why.

### A Multus of another owner

When the cluster has the CustomResourceDefinition of Multus (`network-attachment-definitions.k8s.cni.cncf.io`) with no
annotation `jr2.dev/multus`, and no DaemonSet with that annotation, the cluster has a Multus of another owner. `jr2 up`
uses it as it is: it reads none of its settings, installs no Multus beside it, and never changes it. The policies are
the guard, so its `namespaceIsolation` does not matter to jr2. Whether it works on a node, the check pod shows: when the
pod does not get the address of its slot, `jr2 up` names the node and says to look at the Multus pod of that node and at
the first CNI configuration of the node.

An uninstall of Multus can keep its CustomResourceDefinition. To `jr2 up`, such a cluster has a Multus of another owner.
Then the check pod, or the rollout of the Custodian, fails, and the error says that the likely cause is a Multus that
does not run. When the cluster has no Multus, delete the CustomResourceDefinition, then run `jr2 up` again: it installs
Multus. The delete also deletes each NetworkAttachmentDefinition of the cluster.

A Multus can run plugins from a folder other than `/opt/cni/bin` (its `binDir`). jr2 checks the version of `bridge` in
`/opt/cni/bin` only. Do not put an older `bridge` in such a folder.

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
`jr2 cluster init` that finds Kata asks nothing, and says so in one line.

The question comes before `jr2 cluster init` reads the nodes, so it lists the install for each node that has no Kata.
After the question, a short pod in `jr2-system` reads each node: whether `/dev/kvm` is the KVM device, the size of
`/dev/shm`, and the vsock listeners on the network of the node. The pod has no privilege. It is on the network of the
node and reads the `/dev` of the node, read-only, and it stops after the read. On a node whose kernel has vsock, the
read of the vsock listeners makes the kernel load the module `vsock_diag`, as `ss -A vsock` does. The module stays
loaded until the node restarts. The question names it. A Pod Security level or a policy that refuses such a pod in
`jr2-system` stops the command. `jr2 cluster init` installs Kata only on the nodes that have KVM. It records each node
with no KVM in the ConfigMap `jr2-system/jr2-kata-nodes`, so that a later read does not ask again for that node.
`jr2 up` reads each Sandbox node in the same way at each converge, and installs nothing.

For each Instance, `jr2 up` also lists one privileged part, also when no node has KVM: an init container of the
DaemonSet of the Repo cache. On each Sandbox node, it makes a read-only bind mount of the cache folder of the Instance,
and then it stops. The mount stays until you remove the Instance.

The Sandboxes then run only on the Sandbox nodes that have Kata, and so do the Instance Harness, the pod that checks the
models and the Custodian, because they are behind the Fence, and the check of the Fence runs on Kata. `jr2 up` names
each node that it leaves out, and why. A node that has KVM and no Kata is left out, and its line names
`jr2 cluster init`. A node that joins later has no Kata until the next `jr2 cluster init`, and no Sandbox runs there
until then. A new run of the provisioning of a node can write the configuration of containerd again, and remove the line
of kata-deploy. The node keeps the label of Kata. Then a Sandbox on that node fails until the next `jr2 cluster init`.
When the status of the node lists the runtime handlers of containerd and not `kata-jr2`, `jr2 up` leaves the node out,
and the next `jr2 cluster init` asks, and installs Kata on that node again. When containerd lists no runtime handlers in
the status of the node, `jr2 up` refuses the node. Then remove the label `katacontainers.io/kata-runtime` from the node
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

At each converge, `jr2 up` also prints the vsock listeners that it finds on the network of each Sandbox node, with the
node and the port. A program in the VM of a Sandbox can connect to each vsock listener of the kernel of its node, and
the Fence does not see it. The read sees only the listeners on the network of the node. A listener of a pod or a
container with a network of its own is not in the list. Thus the line says that those listeners are unknown, and it
never says that a node has no listener. To find them, run `ss -l -A vsock` in the network of each pod and container on
the node. When `jr2 up` cannot read the listeners of a node, it prints them as unknown for that node. On a kind node,
the listeners of your computer and of each other container are unknown too. Remove a listener that a Sandbox must not
reach.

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

agent-sandbox is the lifecycle controller of each Sandbox: it makes the pod that the Orchestrator composes, and it
deletes the Sandbox when its [Lease](../reference/glossary.md#lease) lapses. When a Machine of the Instance has a
Sandbox and the cluster has no agent-sandbox, `jr2 up` installs the core release v1.0.12 from the manifest that the CLI
ships, after it asks. The release is the namespace `agent-sandbox-system` with the controller, the ClusterRole and the
ClusterRoleBinding `agent-sandbox-controller`, and the CustomResourceDefinition `sandboxes.agents.x-k8s.io`. The list of
the question says that the controller can make pods in each namespace of the cluster. jr2 installs none of the
extensions of agent-sandbox.

When the cluster has an agent-sandbox of another owner, `jr2 up` uses it as it is, and never changes it. It is another
owner's when its CustomResourceDefinition has no annotation `jr2.dev/agent-sandbox`. `jr2 up` refuses it when it does
not serve `agents.x-k8s.io/v1beta1` with each field of the spec that jr2 writes on a Sandbox. These fields are
`podTemplate`, `service`, `shutdownPolicy` and `shutdownTime`. `jr2 up` cannot read the version of the controller of
another owner. At each converge, it prints that jr2 needs v1.0.12 or later. An older controller can ignore a field that
jr2 writes:

- It can make a Service for a Sandbox. Nothing on the network of the cluster reaches the address of a Sandbox, so the
  Service reaches nothing.
- It can keep a Sandbox after the end of its Lease. Then a Sandbox whose Orchestrator is gone holds its Size until a
  person deletes it. The Orchestrator still deletes each Sandbox at the end of its Workspace.

In each case, `jr2 up` applies two admission policies of jr2, each with a binding of the same name for the namespaces of
the Instances:

- `jr2-sandbox-created-once` refuses a second pod for a Sandbox. A second pod would start with an empty `/work`.
- `jr2-repo-gate` limits what the Repo cache may write. On each Sandbox node, the Repo cache sets the readiness gate
  `jr2.dev/repos` on each Sandbox pod that mounts a [Repo](../reference/glossary.md#repo). It sets the gate when each
  Repo of the pod is on the node, and the first fetch of each Repo since the pod was made has ended. To do this, its
  Role has `patch` on `pods/status` in the namespace of the Instance. That right covers the whole status and the labels,
  annotations and finalizers of each pod of the namespace, and the Repo cache runs git on data from remotes. So the
  policy permits the Repo cache to change only the condition `jr2.dev/repos`, only on the pod of a Sandbox, and nothing
  else of the pod.

Beside an agent-sandbox of another owner, the list of the question names the policies only. Before the Repo cache gets
its right, `jr2 up` proves `jr2-repo-gate`. A ServiceAccount of jr2's, `jr2-repo-gate-check`, with the same right, asks
for a server-side dry run of a write that sets a label on a pod of the same name. The policy must deny it. A scheduling
gate keeps that pod from each node, so it never runs, and `jr2 up` deletes it after the proof. For this, your kubectl
user needs the right to impersonate a ServiceAccount of the namespace of the Instance. When the proof fails, `jr2 up`
removes the Role of the Repo cache and stops. See [Fix a failed converge](fix-a-failed-converge.md#rules).

`jr2 down --all` removes the policies, and the agent-sandbox that jr2 installed. It keeps that agent-sandbox while the
cluster has a Sandbox in a namespace that is not the namespace of an Instance. The removal of its
CustomResourceDefinition would delete each Sandbox of each owner at once. See [Clean up](clean-up.md).

### Docker access

A Workspace with [Docker access](../reference/glossary.md#docker-access) has a privileged container, `dockerd`, in its
Sandbox pod. It is privileged in the VM of the Sandbox, not on the node, so it needs a Sandbox node with Kata. Such an
Instance needs these parts of the cluster:

- The Pod Security level `privileged` in the namespace of the Instance. The init container of the Repo cache needs this
  level too. Before it applies the Custodian, `jr2 up` makes a server-side dry run of a privileged pod on `kata-jr2` in
  the namespace. When the cluster refuses it, `jr2 up` refuses to converge, and prints the label to set.
- The ValidatingAdmissionPolicy `jr2-sandbox-privileged` and its binding. They refuse a pod with the label of a Sandbox
  pod and a privileged container that does not name the RuntimeClass `kata-jr2`, in the namespace of each Instance. The
  first `jr2 up` of an Instance with Docker access lists them in its question, as cluster-wide objects. `jr2 up` applies
  them at each converge, and a second dry run must find that the policy denies such a pod. The user of your context
  needs the right to create and change ValidatingAdmissionPolicies and their bindings, or the owner of the cluster runs
  `jr2 up` once. `jr2 down --all` removes them.

When no Sandbox node has KVM, `jr2 up` refuses each Machine with Docker access.
[Give a Workspace Docker access](give-a-workspace-docker-access.md#the-cluster) tells more.

### An optional route

One setting of a node is optional. jr2 does not need it, does not make it and does not check it. Make it at boot (a
unit, or the provisioning of the node), because a restart loses it: an `unreachable` route for the segment
(`198.19.0.0/20`, or `segment` of [`fence`](../reference/config.md#fence)). Then a connection from the node, or from a
pod on the network of the cluster, to the address of a Sandbox fails at once, not after a timeout.

## Set the registry

On kind, `jr2 up` loads each image that it builds into the nodes with `kind load`. A shared cluster is not kind, so
`jr2 up` pushes each image to [`registry`](../reference/config.md#registry), and the nodes pull it from there. These are
the [Sandbox Images](../reference/glossary.md#sandbox-image) that `jr2 up` builds: `images/default` and each `file:`
URL. When no registered Machine makes a Sandbox, `jr2 up` builds no image, and the Instance needs no `registry`.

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
the shapes of the Kubernetes pod spec. The Repo cache runs on the same nodes as the Sandboxes.

When you do not set `platforms` and a Workflow uses a Workspace, `jr2 up` gives the Sandbox nodes that it finds. In this
output, the cluster has one node, `jr2-control-plane`:

```text
sandbox nodes: jr2-control-plane
```

When it finds none, it gives a warning and continues. It names each node and the reason that the node is not a Sandbox
node:

```text
warning: no Sandbox node right now — a Sandbox stays Pending until one appears:
  jr2-control-plane: lacks the label pool that sandbox.nodeSelector requires
  a Sandbox lands where an ordinary pod lands; to admit a tainted or labeled node, set `sandbox: { nodeSelector, tolerations }` in jr2.config.ts (raw pod-spec shapes, ADR-0052).
```

The Repo cache runs only on the Sandbox nodes, so it has no pod either. `jr2 up` says so later in its output:
`repo cache: WARNING — rollout succeeded but no pod matched app=jr2-repo-cache (nothing verified)`.

With no Sandbox node, `jr2 up` cannot find the [Isolation case](../reference/glossary.md#isolation-case). When an
earlier converge found it, the Orchestrator keeps that case, and `jr2 up` says so. For the Kata case:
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

## Use the priority classes of the cluster

`jr2 up` creates two PriorityClasses by default. `jr2-control` is for the Orchestrator, the operator, the Repo cache and
the Instance Effector. `jr2-sandbox` is for the Sandboxes and the Instance Harness. An ordinary pod cannot preempt a
Sandbox, and a Sandbox that waits for a node preempts no pod.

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

<!-- output: not run -->

```text
→ .env: JR2_REGISTRY, …
jr2 up — instance "my-instance" → context <context> / namespace my-instance
typecheck: tsc --noEmit (the instance's own compiler)
…
kubernetes: v1.36.1 (floor 1.35, ADR-0037)
…
first contact: deploy instance "my-instance" to context <context> (create namespace "my-instance")? [y/N] y
platforms: linux/amd64 (from 1 schedulable node(s))
images: installed kit — the published v<version> Kit images orchestrator, operator, harness, proxy, effector, guest, sandbox, repo-cache, pulled from ghcr.io/snapwich
…
priority: the Instance's own — control "platform-critical", sandbox "batch-low"
…
sandbox nodes: jr2-control-plane
sandbox image "default": building <registry>/jr2-sandbox-my-instance-default:5e601a543032-amd64
  no USER declared — the pod's uid-1000 fallback applies
  user context: none (no USER, so the home is jr2's emptyDir)
  push → <registry>
…
agent-sandbox: v1.0.12 in place
agent-sandbox: jr2-repo-gate is in force: a server-side dry run of a write beyond the Repo gate's condition was denied (ADR-0051)
…
assembly: publishing 21da001a9626 (no current Assembly)
assembly: 21da001a9626 is current — workflows: hold, ping
…
converged — `jr2 run <workflow>` when ready
```

In this output, the cluster runs Kubernetes v1.36.1 and has one node, `jr2-control-plane`, with the label
`pool: agents`, and it has the [prerequisites of the Fence](#prerequisites-of-the-fence) and
[agent-sandbox](#agent-sandbox) with its policies already. On a cluster that lacks one, the question also says what
`jr2 up` will install, and lines that start with `fence:` or `agent-sandbox:` show the install. The Workflows are `ping`
and `hold`, a Workflow with a Workspace. `<version>` is the [Kit version](../reference/glossary.md#kit-version) of the
Instance. `5e601a543032` changes when the inputs of the image change. `21da001a9626` is the hash of the
[Assembly](../reference/glossary.md#assembly) of the Instance. Your version of Kubernetes, your nodes and your hashes
are different.

The other commands take the same `--context`, such as `jr2 run ping --context <context>`.

These things also change in a shared cluster:

- The pods must reach the model. A LAN address of your computer that works from kind can fail from a shared cluster. See
  [Use a local model](use-a-local-model.md) and [Use a hosted provider or a gateway](use-a-hosted-provider.md).
- The cluster needs the git credentials. See [Give the cluster git credentials](give-the-cluster-git-credentials.md).
- The cluster needs your Secrets. `jr2.config.ts` can name a Secret in the namespace of the Instance, with `valueFrom`
  in `secrets`, with `valueFrom` in `harness.env` or `sandbox.env`, or with `harness.envFrom` or `sandbox.envFrom`. A
  Secret that you made on kind is not in the shared cluster. Make each of these Secrets in the namespace of the shared
  cluster before you converge.

## Rules

- On a cluster that is not kind, `jr2 up` refuses to build a Sandbox Image when you do not set `registry`. A kind
  cluster is a context whose name starts with `kind-`:
  ``error: context <context> is not a kind cluster and no `registry` is configured — set `registry` in jr2.config.ts (from env) so the image can be pushed (ADR-0019)``
- `jr2 up` refuses a cluster earlier than Kubernetes 1.35:
  `refusing: <context> runs Kubernetes <kubernetes version>; jr2 needs Kubernetes 1.35 or newer (every Sandbox mounts jr2's runtime as an image volume, ADR-0037). Nothing was applied.`
- `jr2 up` refuses a cluster that does not keep pod-level resources:
  `refusing: <context> (Kubernetes <kubernetes version>) drops pod-level resources — the PodLevelResources feature gate is off, and a Workspace's Size cannot hold (ADR-0060). Enable the gate on the API server and kubelets. The namespace was created; nothing else was applied.`
- `jr2 up` refuses a namespace that a different Instance owns:
  `refusing: namespace "<namespace>" on <context> belongs to another instance ("<instance>")`. Give a different
  namespace with `-n`, or a different context.
- `jr2 up` refuses a cluster where it cannot install a prerequisite of the Fence safely. Some of these refusals come
  before it applies anything, and some after it applies the DaemonSet `jr2-fence-node`. See
  [Prerequisites of the Fence](#prerequisites-of-the-fence) and [Fix a failed converge](fix-a-failed-converge.md#rules).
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
- `priorityClasses` has the keys `control` and `sandbox` only, and each is a name that is not empty:
  `error: <file> at priorityClasses<path>: <problem> — { control?, sandbox? }, each the name of an existing PriorityClass (ADR-0060)`

## Read next

- [Converge](../concepts/converge.md)
- [Workspaces](../concepts/workspaces.md): the Size, the Sandbox nodes, and Placing.
- [ADR-0019](../reference/decisions/0019-one-converging-command-against-the-current-context.md): one command against the
  current context.
- [ADR-0001](../reference/decisions/0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md):
  agent-sandbox, and the pod that the Orchestrator composes.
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
