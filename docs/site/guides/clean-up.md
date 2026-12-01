---
title: Clean up
description: Remove old images and unused Repo resources with jr2 gc, and remove an Instance with jr2 down.
---

Remove the images and the [Repo](../reference/glossary.md#repo) resources that nothing uses, or remove an
[Instance](../reference/glossary.md#instance) from its cluster.

The examples on this page use the [Get started](../get-started/install.md) names: the Instance `my-instance` and the
kubectl context `kind-jr2`. Your output shows your names, sizes and counts.

## Know what removes images

You seldom need a command to remove images. [`jr2 up`](../reference/cli.md#up) removes the images that nothing uses at
the end of each converge that succeeds. [`jr2 down`](../reference/cli.md#down) removes them after it deletes the
namespace. [`jr2 gc`](../reference/cli.md#gc) does the same work when you ask for it, for example when your disk is
full.

jr2 removes only an image that it built and labeled, and only when no live root in the cluster names it. It removes the
image from your computer. On a kind cluster, it also removes it from each node. It does not remove an image from a
registry. [Converge](../concepts/converge.md#clean-up) explains the live roots.

## See what jr2 gc removes

Run `jr2 gc` with `--dry-run` first. It removes nothing, and it lists each image and each Repo resource that it would
remove:

```sh
jr2 gc --dry-run
```

```text
jr2 gc — images on kind-jr2 that no live root names (dry run: nothing is removed)
would sweep 1 image(s) (336.5 MB)
  jr2-sandbox-my-instance-default:6389bdf72d50-amd64
repos: would sweep nothing — every Repo resource is bound by a Machine or was attached within 7d
```

Here, the image is an old [Sandbox Image](../reference/glossary.md#sandbox-image) that the last `jr2 up` kept on the
kind node.

`jr2 gc` reads the cluster of the current kubectl context. It does not read an Instance folder, so you can run it from
any folder. It reads each Instance on the cluster, so it has no `-n` option. To use a different cluster, add
`--context <context>`.

## Remove the images and the Repo resources

```sh
jr2 gc
```

```text
jr2 gc — images on kind-jr2 that no live root names
swept 1 image(s) (336.5 MB)
repos: swept nothing — every Repo resource is bound by a Machine or was attached within 7d
```

In this output, `jr2 gc` removed no Repo resource. `jr2 gc` does not ask you to confirm. It removes a Repo resource when
these two conditions are true:

- No registered [Machine](../reference/glossary.md#machine) binds the Repo.
- No run attached the Repo, and nothing made it, in the last 7 days.

After jr2 removes a Repo resource, the Repo cache on each node can remove its copy of the Repo. It removes the copy when
nothing on the node uses it. `--repo-ttl` changes the time limit of the second condition. For example, `--repo-ttl 12h`
removes a Repo resource that no Machine binds and that no run attached in the last 12 hours. `--repo-ttl 0` removes each
Repo resource that no Machine binds. The last line then gives the count and the time limit:
`repos: swept 1 Repo resource(s) no Machine binds and no run attached within 0`.

## Remove an Instance from the cluster

Run `jr2 down` in the Instance folder:

```sh
jr2 down
```

<!-- output: not run -->

```text
remove instance "my-instance" from context kind-jr2 (delete namespace "my-instance")? [y/N] y
repo cache: removing the read-only view /var/lib/jr2/my-instance/view from each node
deleting namespace "my-instance" (runs, store, and Sandboxes go with it)
gave back VLAN range 2 of the Fence
swept 2 image(s) (482.3 MB)
…
removed
```

The range of VLANs and the image counts and sizes depend on your cluster. Your values can be different.

`jr2 down` asks you to confirm, unless you add `--yes`. Type `y`. Then it deletes the namespace of the Instance and
waits until the namespace is gone. These things go with the namespace:

- The [Orchestrator](../reference/glossary.md#orchestrator) and the runs, with the store of the runs.
- Each [Sandbox](../reference/glossary.md#sandbox). A commit that is not pushed is lost with its Sandbox.
- The [Instance Harness](../reference/glossary.md#instance-harness) and the conversations that it keeps.
- Each Secret in the namespace. This includes the Instance token and the Secrets that you made with `kubectl`, for
  example for [`harness.envFrom`](../reference/config.md#harness-envfrom), for a `valueFrom` in
  [`secrets`](../reference/config.md#secrets) and for the git ssh key.

When the namespace is gone, `jr2 down` gives back the range of VLANs that the [Fence](../reference/glossary.md#fence) of
the Instance used, so that another Instance can use it. Then `jr2 down` removes the images that nothing uses now. The
Instance folder does not change.

To put the Instance on the cluster again, make your Secrets again first. Then run `jr2 up`. When `jr2 up` makes a new
deploy key for git, it is a new key. Register its public key again. See
[Give the cluster git credentials](give-the-cluster-git-credentials.md).

`jr2 down` does not remove the copies of the Repos on each node. They are in `/var/lib/jr2/<namespace>/repos` on the
node, and nothing uses them. `jr2 down` removes the read-only view of that folder, which the Repo cache made for the
Sandboxes. To find the view, it runs a short pod on each node that the Sandboxes can use. On a node where the Instance
never ran, that pod leaves the empty folder `/var/lib/jr2/<namespace>`. On kind, they are in the node container, and
they go when you delete the cluster.

Only `jr2 down` removes the read-only view. You can delete the namespace of an Instance in another way, for example with
`kubectl delete namespace`. Then the view stays mounted on each node until the node restarts, and no `jr2` command can
find it. To remove it, run these commands as root on each node that keeps it:

```sh
umount /var/lib/jr2/<namespace>/view
rmdir /var/lib/jr2/<namespace>/view
```

To remove the Instance in CI, add `--yes`. To remove it from a different namespace or cluster, add `-n <namespace>` or
`--context <context>`.

## Remove the shared parts too

The operator is in the namespace `jr2-system`. All the Instances on a cluster share it, and the prerequisites of the
Fence that `jr2 up` installed: the DaemonSet `jr2-system/jr2-fence-node` and the rule table that it loaded into each
node, the bridge `jr2fence0` that the bridge plugin made on each node where a pod joined the Fence, the two admission
policies of the Fence with their bindings, and Multus when the cluster had none. They also share Kata Containers, when
`jr2 up` installed it on the nodes that have KVM. They share the admission policy `jr2-sandbox-privileged` of
[Docker access](../reference/glossary.md#docker-access) with its binding. And they share agent-sandbox, the lifecycle
controller of each Sandbox, with jr2's two admission policies of it. When you remove the last Instance, run
`jr2 down --all` in place of `jr2 down`:

```sh
jr2 down --all
```

<!-- output: not run -->

```text
remove instance "my-instance" from context kind-jr2 (delete namespace "my-instance" AND the per-cluster operator, the Fence's rule table and its bridge jr2fence0 on each node, the DaemonSet jr2-fence-node that loads the table, the Fence's admission policies jr2-fence-guard-pods and jr2-fence-guard-attachments with their bindings, and a Multus that jr2 installed with its CustomResourceDefinition, which deletes each NetworkAttachmentDefinition of the cluster; when the cluster has a NetworkAttachmentDefinition of another owner, jr2 keeps its Multus and says so; and the Kata Containers that jr2 installed, by kata-deploy's cleanup, which restarts containerd on each such node and leaves an empty imports = [] line in its config.toml, the empty folders /opt/kata and /etc/crio, /run/lock with the empty file kata-deploy.lock, the empty folder /run/kata that Kata's runtime made, /run/kata-containers/shared/direct-volumes with one folder of about 4 KiB for each block-plain emptyDir of each pod that ran on kata-jr2 (two to five for each Sandbox and one for the trial pod of each converge), which Kata's runtime keeps until the node restarts, and the loaded modules vhost, vhost_net and vhost_vsock, and vsock_diag, which jr2's read of each node loads; and the admission policy of Docker access jr2-sandbox-privileged with its binding; and the admission policies jr2-sandbox-created-once and jr2-repo-gate with their bindings, and the agent-sandbox that jr2 installed, with its CRD; while the cluster has a Sandbox of another owner, the CRD and the controller stay, with a warning; and jr2's Sandbox CRD of before agent-sandbox, sandboxes.core.jr2.dev, with its three ClusterRoles, when no object of it is left (else they stay, with a warning))? [y/N] y
repo cache: removing the read-only view /var/lib/jr2/my-instance/view from each node
deleting namespace "my-instance" (runs, store, and Sandboxes go with it)
gave back VLAN range 2 of the Fence
removing the Kata Containers that jr2 installed (kata-deploy's cleanup; containerd restarts on each node)
kata: removed. Each node keeps an empty imports = [] line in containerd's config.toml, the empty folders /opt/kata and /etc/crio, /run/lock with the empty file kata-deploy.lock, the empty folder /run/kata, /run/kata-containers/shared/direct-volumes with one folder of about 4 KiB for each block-plain emptyDir of each pod that ran on kata-jr2 (two to five for each Sandbox and one for the trial pod of each converge), which Kata's runtime keeps until the node restarts, and the modules vhost, vhost_net and vhost_vsock, and vsock_diag, which jr2's read of each node loads, until it restarts
removing the rule table "inet jr2_fence" and the bridge jr2fence0 from each node
uninstalling the DaemonSet jr2-system/jr2-fence-node; the CNI plugins bridge, static, tuning stay in /opt/cni/bin on each node
uninstalling the admission policies jr2-fence-guard-pods and jr2-fence-guard-attachments and their bindings
uninstalling Multus (kube-system), which jr2 installed, and its CustomResourceDefinition network-attachment-definitions.k8s.cni.cncf.io; the files multus-shim and passthru in /opt/cni/bin, the folders /etc/cni/multus and /var/lib/cni/multus, and in /run the folder multus with its socket and the folder k8s.cni.cncf.io stay on each node, those in /run until the node restarts
uninstalling the admission policy of Docker access jr2-sandbox-privileged and its binding
uninstalling the admission policies jr2-sandbox-created-once and jr2-repo-gate and their bindings
uninstalling agent-sandbox (agent-sandbox-system, the ClusterRole and ClusterRoleBinding agent-sandbox-controller, the CRD sandboxes.agents.x-k8s.io), which jr2 installed
uninstalling the operator (jr2-system)
swept 3 image(s) (532.7 MB)
…
removed
```

The range of VLANs and the image counts and sizes depend on your cluster. Your values can be different. A Multus that
jr2 did not install stays, and so do the files of the CNI plugins in `/opt/cni/bin` on each node: jr2 cannot tell them
from files that a different tool put there. The files that jr2's Multus wrote on each node also stay, as the line of
Multus says. Those in `/run` stay until the node restarts. The kernel module `8021q` stays loaded, because a different
user of the node can need it. A plain `jr2 down` removes none of the rule table, the bridge, the DaemonSet, the
policies, Multus and agent-sandbox. `jr2 down --all` removes the policy of Docker access and its binding in each case,
and prints the line `uninstalling the admission policy of Docker access jr2-sandbox-privileged and its binding`. When it
cannot delete one of them, it writes
`warning: jr2 could not delete the <kind> jr2-sandbox-privileged (<reason>); delete it with kubectl`.

When `jr2 up` installed Kata, `jr2 down --all` runs the cleanup of kata-deploy on each node where it installed Kata. The
cleanup removes the files in `/opt/kata`, and the entry and the drop-in of Kata in the configuration of containerd. It
also removes the files of Kata in `/etc/modules-load.d`, and the node labels and the node annotation of Kata. Then it
restarts containerd on the node once. Then `jr2 down --all` removes the RuntimeClass `kata-jr2` and the other objects of
the install. A Kata that jr2 did not install stays.

When a step of the removal of Kata fails, `jr2 down --all` writes a warning with the step, the cause and what stays.
Then it goes on with the other removals. When the cleanup of kata-deploy does not pass, the RuntimeClass `kata-jr2` and
the other objects of the install stay. Thus jr2 still knows its Kata, and a later `jr2 down --all` runs the cleanup
again. The warning starts with `warning: kata-deploy's cleanup <cause>. jr2 keeps the objects of its Kata install`.

The cleanup of kata-deploy 4.3.1 does not remove all that the install put on a node. These stay:

- An empty line `imports = []` in `/etc/containerd/config.toml`. An empty list imports nothing.
- The empty folder `/opt/kata`.
- The empty folder `/etc/crio`, when the node had none before the install.
- The empty folder `/run/lock`, when the node had none before the install, and the empty file
  `/run/lock/kata-deploy.lock` in it. On a kind node, `/run` is in memory, so these go when the node restarts.
- The empty folder `/run/kata`, and the folder `/run/kata-containers`. The runtime of Kata makes them at the first pod
  on `kata-jr2`. They are in `/run` too.
- In `/run/kata-containers/shared/direct-volumes`, one folder for each block-plain emptyDir of each pod that ran on
  `kata-jr2`: two to five for each Sandbox, and one for the trial pod of each `jr2 up`. The runtime of Kata writes the
  folder when the pod starts, and does not remove it when the pod ends. Thus the count grows for as long as the node
  runs. Each folder is about 4 KiB, so 500 folders are about 2 MiB. They go when the node restarts. Do not delete them
  by hand while Kata runs on the node: they are files of Kata.
- The kernel modules `vhost`, `vhost_net` and `vhost_vsock`. They stay loaded until the node restarts. A kind node uses
  the kernel of your computer, or of the virtual machine of Docker, so on kind they stay loaded in that kernel.
- The kernel module `vsock_diag`. The install did not load it: the read of each node by `jr2 up` loads it where the
  kernel has vsock. It stays loaded until the node restarts.

`jr2 down --all` removes jr2's two admission policies of agent-sandbox, `jr2-sandbox-created-once` and `jr2-repo-gate`,
with their bindings, in each case. When `jr2 up` installed agent-sandbox, `jr2 down --all` then removes the namespace
`agent-sandbox-system`, the ClusterRole and the ClusterRoleBinding `agent-sandbox-controller`, and the
CustomResourceDefinition `sandboxes.agents.x-k8s.io`. That definition goes with each Sandbox of each owner on the
cluster, and with its pod. So when the cluster has a Sandbox in a namespace that is not the namespace of an Instance,
`jr2 down --all` keeps jr2's agent-sandbox: the definition and the controller. Without the controller, such a Sandbox is
never deleted at its end. It writes a warning that names those Sandboxes, and gives the commands that remove
agent-sandbox when nothing uses it. It does the same when it cannot list the Sandboxes. An agent-sandbox that jr2 did
not install stays.

A cluster that an older Kit converged can still have the Sandbox kind that jr2 had before agent-sandbox. This kind is
the CustomResourceDefinition `sandboxes.core.jr2.dev`, with the ClusterRoles `jr2-sandbox-admin-role`,
`jr2-sandbox-editor-role` and `jr2-sandbox-viewer-role`. `jr2 down --all`, after it removes the operator, removes them
when no object of that kind is left. `jr2 up` does the same after the rollout of the operator. While an object is left,
each keeps them and writes a warning that names each object. The removal of the definition would delete each object at
once, with its pod. No controller ends such an object. Delete each one when nobody needs its work:

```sh
kubectl delete sandboxes.core.jr2.dev -n <namespace> <name>
```

Its pod goes with it. Then the next `jr2 up` or `jr2 down --all` removes the definition and the ClusterRoles.

The DaemonSet deletes the bridge `jr2fence0` only when no pod is on it. When a pod is still on the bridge of a node, the
bridge stays, and `jr2 down --all` writes a warning that names the node and the ports of the bridge.

The CustomResourceDefinition of Multus goes with jr2's Multus, and each NetworkAttachmentDefinition of the cluster goes
with it. So when the cluster has a NetworkAttachmentDefinition that is not jr2's, `jr2 down --all` keeps jr2's Multus
and its CustomResourceDefinition. It writes a warning that names those NetworkAttachmentDefinitions and gives the
commands that remove Multus when nothing uses them. When jr2 cannot read the DaemonSet `jr2-fence-node`, it writes a
warning and the commands that remove the rule table and the bridge on a node.

::: danger

Use `--all` only when no other Instance is on the cluster. `--all` deletes the Repo resource type and the Sandbox
resource type of the agent-sandbox that jr2 installed. Thus the Sandboxes and the Repo resources of each Instance on the
cluster go with them. The namespace `jr2-system` also holds the claim of each Instance's range of VLANs, and it goes
with the operator. Thus `jr2 down --all` refuses while another Instance on the cluster holds a range. It cannot see an
Instance that holds no range.

:::

`jr2 down --all` removes the operator and the other shared parts only while the namespace of the Instance is on the
cluster. After a plain `jr2 down`, it refuses with `not deployed here …`. To remove them then, run `jr2 up` again. Then
run `jr2 down --all`. On kind, you can delete the cluster.

`jr2 down --all` does not remove the two PriorityClasses that `jr2 up` adds, `jr2-control` and `jr2-sandbox`. To remove
them, run this command:

```sh
kubectl delete priorityclass jr2-control jr2-sandbox --ignore-not-found
```

When [`priorityClasses`](../reference/config.md#priorityclasses) names your own class for `control` or `sandbox`,
`jr2 up` does not add `jr2-control` or `jr2-sandbox` for that tier.

## Remove the kind cluster

Run `jr2 down` in each Instance folder. For the last one, add `--all`. Then delete the kind cluster:

```sh
jr2 down --all
kind delete cluster --name jr2
```

`jr2 down` removes the images of its Instance from your computer. `kind delete cluster` cannot do this, because the
images are in your docker, not in the cluster. The images that your Dockerfiles name in `FROM` stay, and so does the
build cache of docker.

## Rules

- `jr2 down` runs only in an Instance folder. In a different folder, it exits with the code 1:
  `error: not inside a jr2 instance — no jr2.config.ts found walking up from cwd`
- `jr2 down` with no kubectl context exits with the code 1: `error: no kube context — nothing to remove from`
- `jr2 down` refuses a namespace that holds no Instance, and exits with the code 1:
  `not deployed here — namespace "<namespace>" on <context> holds no jr2 instance`. Check the context and the namespace.
  `-n` and `--context` change them. `jr2 down --all` also refuses this way after a plain `jr2 down`, and the operator
  stays.
- `jr2 down` refuses a namespace that belongs to a different Instance, and exits with the code 1:
  `refusing: namespace "<namespace>" on <context> belongs to another instance ("<owner>")`
- `jr2 down --all` refuses while the namespace of another Instance is on the cluster and holds a range of VLANs of the
  Fence. It changes nothing, and exits with the code 1:
  `refusing --all: the Instances in namespace "<namespace>" still hold a VLAN range of the Fence, …`. Remove those
  Instances with `jr2 down` first, or run `jr2 down` without `--all`.
- When you do not type `y` or `yes`, `jr2 down` changes nothing, and exits with the code 1:
  `aborted — nothing was changed`
- When no terminal is attached, `jr2 down` cannot ask, so it changes nothing. It prints
  `<question> — not a tty; pass --yes to proceed non-interactively`, then `aborted — nothing was changed`. It exits with
  the code 1. Add `--yes`.
- `jr2 down` refuses when the Instance and the [jr2 CLI](../reference/glossary.md#jr2-cli) do not use the same
  [Kit version](../reference/glossary.md#kit-version). The refusal starts with
  `error: Kit version mismatch — an Instance has one (ADR-0056):`. See
  [Fix a failed converge](fix-a-failed-converge.md#rules).
- When the namespace is gone but the image sweep fails, `jr2 down` exits with the code 0. It prints:
  `image sweep failed (<error>) — the instance is still removed`. Run `jr2 gc` later.
- `jr2 gc` with no kubectl context exits with the code 1:
  ``error: no kube context — `jr2 gc` decides what is garbage by asking a cluster what it still needs``
- `jr2 gc` refuses a `--repo-ttl` that is not a number with `d`, `h` or `m`, or `0`. It exits with the code 1 before it
  reads the cluster: `error: --repo-ttl "<ttl>" is not a TTL — use <n>d, <n>h, or <n>m (or 0 for now)`
- When `jr2 gc` cannot read each live root, it removes nothing, and exits with the code 1:
  `error: the roots could not be read (<error>)`, then
  `  nothing was swept — a keep set missing one root would delete images the cluster still needs`. The error in the
  parentheses can come from kubectl, from docker or from a kind node. Fix that cause, then run `jr2 gc` again.
- When `jr2 gc` cannot read the Repo resources, it exits with the code 1:
  `error: the Repo resources could not be read (<error>)`
- On a kind node, jr2 removes a whole image. Thus it keeps a tag whose image also has a tag that a live root names. It
  prints: `kept <count> tag(s) — their image id also carries a tag a live root names: <tags>`. On your computer, jr2
  removes each tag that no live root names.
- When docker or a node refuses to remove an image, jr2 prints: `failed to remove <count> image(s): <images>`. Each
  image is `<tag> (<reason>)`, and the reason is the first line that docker or the node said. A docker
  `conflict: unable to remove repository reference … container <id> is using its referenced image` names a container
  that holds the image, also a stopped one. Find it with `docker ps -a --filter ancestor=<tag>`. Remove it if it is
  yours, then run `jr2 gc`.
- When `jr2 up` cannot remove the old images, the converge still succeeds. It prints:
  `images: sweep skipped (<error>) — the converge stands`. Run `jr2 gc` later.

## Read next

- [Converge](../concepts/converge.md)
- [ADR-0039](../reference/decisions/0039-image-garbage-collects-by-reachability.md): why jr2 removes an image when no
  live root names it.
- [ADR-0051](../reference/decisions/0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-on-the-node.md): why `jr2 gc`
  removes a Repo resource when no Machine binds it and no run attached it in the last 7 days.
- [ADR-0019](../reference/decisions/0019-one-converging-command-against-the-current-context.md): why `jr2 down` asks you
  to confirm.
- [ADR-0001](../reference/decisions/0001-agent-sandbox-runs-a-sandboxs-pod-the-orchestrator-composes-the-pod-and-judges-it.md):
  the agent-sandbox that `jr2 down --all` removes, and its admission policies.
- [ADR-0085](../reference/decisions/0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md):
  the Kata Containers that `jr2 down --all` removes, and the admission policy of Docker access.
- [`jr2 gc`](../reference/cli.md#gc), [`jr2 down`](../reference/cli.md#down)
- [Cancel a run](cancel-a-run.md)
