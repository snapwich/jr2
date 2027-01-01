---
title: Clean up
description: Remove old images and the objects that nothing holds with jr2 gc, and remove an Instance with jr2 down.
---

Remove the images and the objects that nothing holds, or remove an [Instance](../reference/glossary.md#instance) from
its cluster.

The examples on this page use the [Get started](../get-started/install.md) names: the Instance `my-instance` and the
kubectl context `kind-jr2`. Your output shows your names, sizes and counts.

## Know what removes images

You seldom need a command to remove images. [`jr2 up`](../reference/cli.md#up) removes the images that nothing uses at
the end of each converge that succeeds. [`jr2 down`](../reference/cli.md#down) removes them after it deletes the
namespace. [`jr2 gc`](../reference/cli.md#gc) does the same work when you ask for it, for example when your disk is
full.

jr2 removes only an image that has its label, such as a Sandbox Image that `jr2 up` built or a Kit image, and only when
no live root in the cluster names it. It removes the image from your computer. On a kind cluster, it also removes it
from each node. It does not remove an image from a registry. [Converge](../concepts/converge.md#clean-up) explains the
live roots.

## See what jr2 gc removes

Run `jr2 gc` with `--dry-run` first. It removes nothing. It gives one line for each Instance on the cluster, with each
object that it would remove, and then each image that it would remove. It finds the images as `jr2 gc` finds them after
it removes those objects. Thus `jr2 gc` then removes the same images, if nothing on the cluster changes between the two
commands:

```sh
jr2 gc --dry-run
```

```text
jr2 gc — on kind-jr2, what no live thing holds (dry run: nothing is removed)
my-instance: would remove 1 converged ConfigMap(s) of Assemblies that nothing holds
  configmap jr2-converged-c8b02f5be286
would sweep 2 image(s) (780.7 MB)
  jr2-sandbox-my-instance-default:bcc0ec9eb975-amd64
  ghcr.io/snapwich/jr2-orchestrator:0.9.1
kept 2 tag(s) — their image id also carries a tag a live root names: ghcr.io/snapwich/jr2-operator:0.9.1, ghcr.io/snapwich/jr2-repo-cache:0.9.1
```

Here, `jr2 gc` would remove the converged facts of an old [Assembly](../reference/glossary.md#assembly). Only these
facts name the old [Sandbox Image](../reference/glossary.md#sandbox-image), so the dry run also gives that image. The
other image is the image of the Orchestrator of the Kit version before an upgrade. The `kept` line gives each tag that
jr2 keeps, because a different tag of the same image is in use.

`jr2 gc` reads the cluster of the current kubectl context. It does not read an Instance folder, so you can run it from
any folder. It reads each Instance on the cluster, so it has no `-n` option. To use a different cluster, add
`--context <context>`.

## Remove the objects and the images

```sh
jr2 gc
```

```text
jr2 gc — on kind-jr2, what no live thing holds
my-instance: removed 1 converged ConfigMap(s) of Assemblies that nothing holds
swept 2 image(s) (780.7 MB)
kept 2 tag(s) — their image id also carries a tag a live root names: ghcr.io/snapwich/jr2-operator:0.9.1, ghcr.io/snapwich/jr2-repo-cache:0.9.1
```

`jr2 gc` does not ask you to confirm. In the namespace of each Instance, it removes these objects:

- Each Workspace object whose shutdown time is in the past.
- Each Command object whose Workspace object is gone, released or past its shutdown time.
- Each Function object that no run can use, with its pod: a [script pod](../reference/glossary.md#script-pod) or a
  [query pod](../reference/glossary.md#query-pod). A script pod that a Workspace uses goes when the object of that
  Workspace is gone, released or past its shutdown time. A ready script pod and a query pod go when nothing holds their
  Assembly. When the Orchestrator does not answer, `jr2 gc` removes each ready script pod, because it ran no Script, and
  keeps the query pods, and says why. An Orchestrator that runs again makes new ready script pods.
- The converged facts (a ConfigMap) of each [Assembly](../reference/glossary.md#assembly) that nothing holds: not the
  current Assembly, not one that a live run holds, not one that a Workspace object that stays names, and not one that
  `jr2 up` made in the last hour. When the [Orchestrator](../reference/glossary.md#orchestrator) does not answer,
  `jr2 gc` keeps each of them, and says why.
- Each [Repo](../reference/glossary.md#repo) of the Repo cache that no held Assembly binds and that no
  [Custodian](../reference/glossary.md#custodian) asked for in the last 7 days.

The line of an Instance gives the count of each kind of object. A dry run also gives each object on a line of its own:
`workspace <name>`, `command <name>`, `function <name>`, `configmap <name>` or `repo <identity> (<url>)`.

`--repo-ttl` changes the time limit of the Repo cache. For example, `--repo-ttl 12h` removes a Repo that no held
Assembly binds and that no Custodian asked for in the last 12 hours. `--repo-ttl 0` removes each Repo that no held
Assembly binds. The line of the Instance then says, for example:
`my-instance: removed 1 cached Repo(s) that nothing holds and no Custodian asked for within 0`.

## Remove an Instance from the cluster

Run `jr2 down` in the Instance folder:

```sh
jr2 down
```

```text
…
remove instance "my-instance" from context kind-jr2 (delete namespace "my-instance")? [y/N] y
deleting namespace "my-instance" (runs, store, and Sandboxes go with it)
swept 12 image(s) (983.2 MB)
…
removed
```

The image counts and sizes depend on your cluster. Your values can be different.

`jr2 down` asks you to confirm, unless you add `--yes`. Type `y`. Then it deletes the namespace of the Instance and
waits until the namespace is gone. These things go with the namespace:

- The [Orchestrator](../reference/glossary.md#orchestrator) and the runs, with the store of the runs.
- Each [Sandbox](../reference/glossary.md#sandbox) and its [Custodian](../reference/glossary.md#custodian). A commit
  that is not pushed is lost with its Sandbox.
- The [Instance Custodian](../reference/glossary.md#instance-custodian) and the conversations that it keeps.
- The Repo cache and its copies of the Repos.
- Each Secret in the namespace. This includes the Instance token and the Secrets that you made with `kubectl`, for
  example for [`harness.envFrom`](../reference/config.md#harness-envfrom) or
  [`sandbox.envFrom`](../reference/config.md#sandbox-envfrom), for a `valueFrom` in
  [`secrets`](../reference/config.md#secrets) and for the git ssh key.

When the namespace is gone, `jr2 down` removes the images that nothing uses now. The Instance folder does not change.

To put the Instance on the cluster again, make your Secrets again first. Then run `jr2 up`. When `jr2 up` makes a new
deploy key for git, it is a new key. Register its public key again. See
[Give the cluster git credentials](give-the-cluster-git-credentials.md).

To remove the Instance in CI, add `--yes`. To remove it from a different namespace or cluster, add `-n <namespace>` or
`--context <context>`.

## Remove the shared parts too

The operator is in the namespace `jr2-system`. All the Instances on a cluster share it, with its admission policy
`jr2-operator-boundary` and its binding. They share the admission policy `jr2-sandbox-privileged` of
[Docker access](../reference/glossary.md#docker-access) with its binding. And they share agent-sandbox, the lifecycle
controller of each Sandbox, with jr2's admission policy `jr2-sandbox-created-once`. When you remove the last Instance,
run `jr2 down --all` in place of `jr2 down`:

```sh
jr2 down --all
```

<!-- output: not run -->

```text
…
remove instance "my-instance" from context kind-jr2 (delete namespace "my-instance" AND the per-cluster operator with its CRDs workspaces.jr2.dev, commands.jr2.dev and functions.jr2.dev, which deletes each Workspace, Command and Function object of the cluster; the admission policy of Docker access jr2-sandbox-privileged with its binding; and the admission policy jr2-sandbox-created-once with its binding, and the agent-sandbox that jr2 installed, with its CRD; while the cluster has a Sandbox of another owner, the CRD and the controller stay, with a warning; and the admission policy of the operator jr2-operator-boundary with its binding. The Kata Containers that jr2 cluster init installed stay: jr2 cluster remove removes them. The namespace jr2-system goes with the operator. Before all of that, jr2 deletes the cluster's record (the names of its RuntimeClasses and each lower Level that its admin accepted), and then each Proof on each node, so each node needs its Trials again (ADR-0089))? [y/N] y
deleting the cluster's record (jr2-system/jr2-cluster)
taking each Proof off each node
deleting namespace "my-instance" (runs, store, and Sandboxes go with it)
uninstalling the admission policy of Docker access jr2-sandbox-privileged and its binding
uninstalling the admission policies jr2-sandbox-created-once and their bindings
uninstalling agent-sandbox (agent-sandbox-system, the ClusterRole and ClusterRoleBinding agent-sandbox-controller, the CRD sandboxes.agents.x-k8s.io), which jr2 installed
uninstalling the operator (jr2-system)
uninstalling the admission policy of the operator jr2-operator-boundary and its binding
swept 7 image(s) (967.5 MB)
removed
```

The image counts and sizes depend on your cluster. Your values can be different. A plain `jr2 down` removes none of the
operator, the policies and agent-sandbox. `jr2 down --all` removes the policy of Docker access and its binding in each
case. When it cannot delete one of them, it writes
`warning: jr2 could not delete the <kind> jr2-sandbox-privileged (<reason>); delete it with kubectl`.

`jr2 down --all` first deletes the cluster's record: the names of its RuntimeClasses, and each lower
[Level](../reference/glossary.md#level) that its admin accepted. Then it takes each
[Proof](../reference/glossary.md#proof) off each node, which needs the right to `patch` nodes. When it cannot write a
node, it exits with the code 1 and removes nothing else:
`The cluster's record is deleted, a node can still have a Proof, and nothing else was removed. Fix the cause, then run jr2 down --all again (ADR-0089).`
When the namespace `jr2-system` is gone, `jr2 down --all` takes the Proof of a query pod off each node again, because a
jr2 command that ran at the same time can write it back. When it cannot do that, it exits with the code 1, and the
warning gives the command that takes the Proof off:
`warning: jr2 could not make sure that the Proof of a query pod is off each node: <reason>`. Then run
`kubectl label nodes --all query.proof.jr2.dev.node-restriction.kubernetes.io/query_pod-`. Before the next Instance with
a Sandbox or a [Query](../reference/glossary.md#query), run [`jr2 cluster init`](../reference/cli.md#cluster-init)
again, and accept each lower Level again.

`jr2 down --all` removes no Kata Containers. Kata belongs to the cluster, not to an Instance: `jr2 cluster init`
installed it. To remove it, run [`jr2 cluster remove`](../reference/cli.md#cluster-remove) after the last Instance is
gone. It asks first, and then runs the cleanup of kata-deploy on each node where jr2 installed Kata. The cleanup removes
the files in `/opt/kata`, and the entry and the drop-in of Kata in the configuration of containerd. It also removes the
files of Kata in `/etc/modules-load.d`, and the node labels and the node annotation of Kata. Then it restarts containerd
on the node once. Then `jr2 cluster remove` removes the RuntimeClass `kata-jr2` and the other objects of the install,
the Proofs of `kata-jr2`, and its name in the cluster's record. A Kata that jr2 did not install stays.

To take a RuntimeClass that jr2 did not install, or the entry `no_runtime_class`, out of the cluster's record, with its
Proofs on each node, name it. This removes no runtime:

```sh
jr2 cluster remove --runtime-class <name>
```

When a step of the removal of Kata fails, `jr2 cluster remove` writes a warning with the step, the cause and what stays.
When the cleanup of kata-deploy does not pass, the RuntimeClass `kata-jr2` and the other objects of the install stay.
Thus jr2 still knows its Kata, and a later `jr2 cluster remove` runs the cleanup again. The warning starts with
`warning: kata-deploy's cleanup <cause>. jr2 keeps the objects of its Kata install`.

When `jr2 cluster remove` cannot take the Proofs off a node that lost Kata, it writes
`warning: jr2 could not make sure that each Proof of kata-jr2 is off <nodes>`, and exits with the code 1. Run the same
command again. It takes the Proofs off each node that it selects, also off a cordoned one. When `-l` selects no node
with Kata then, it says `so jr2 removes no Kata`, and exits with the code 1.

The cleanup of kata-deploy 4.3.1 does not remove all that the install put on a node. These stay:

- An empty line `imports = []` in `/etc/containerd/config.toml`. An empty list imports nothing.
- The empty folder `/opt/kata`.
- The empty folder `/etc/crio`, when the node had none before the install.
- The empty folder `/run/lock`, when the node had none before the install, and the empty file
  `/run/lock/kata-deploy.lock` in it. On a kind node, `/run` is in memory, so these go when the node restarts.
- The folders `/run/kata` and `/run/kata-containers`. The runtime of Kata makes them at the first pod on `kata-jr2`.
  They are in `/run` too. With QEMU, `/run/kata` is empty. With Cloud Hypervisor, it keeps at most one folder of about
  12 KiB for each pod that ran, until the node restarts.
- In `/run/kata-containers/shared/direct-volumes`, one folder for each block-plain emptyDir of each pod that ran on
  `kata-jr2`: one to three for each Sandbox, and one for each pod of a [Trial](../reference/glossary.md#trial). The
  runtime of Kata writes the folder when the pod starts, and does not remove it when the pod ends. Thus the count grows
  for as long as the node runs. Each folder is about 4 KiB, so 500 folders are about 2 MiB. They go when the node
  restarts. Do not delete them by hand while Kata runs on the node: they are files of Kata.
- The kernel modules `vhost`, `vhost_net` and `vhost_vsock`. They stay loaded until the node restarts. A kind node uses
  the kernel of your computer, or of the virtual machine of Docker, so on kind they stay loaded in that kernel.
- The kernel module `vsock_diag`. The install did not load it: the read of each node by `jr2 up`, `jr2 cluster init` or
  `jr2 cluster prove` loads it where the kernel has vsock. It stays loaded until the node restarts.

`jr2 down --all` removes jr2's admission policy of agent-sandbox, `jr2-sandbox-created-once`, with its binding, in each
case. When `jr2 up` installed agent-sandbox, `jr2 down --all` then removes the namespace `agent-sandbox-system`, the
ClusterRole and the ClusterRoleBinding `agent-sandbox-controller`, and the CustomResourceDefinition
`sandboxes.agents.x-k8s.io`. That definition goes with each Sandbox of each owner on the cluster, and with its pod. So
when the cluster has a Sandbox in a namespace that is not the namespace of an Instance, `jr2 down --all` keeps jr2's
agent-sandbox: the definition and the controller. Without the controller, such a Sandbox is never deleted at its end. It
writes a warning that names those Sandboxes, and gives the commands that remove agent-sandbox when nothing uses it. It
does the same when it cannot list the Sandboxes. An agent-sandbox that jr2 did not install stays.

`--all` deletes the Workspace, Command and Function resource types, the Sandbox resource type of the agent-sandbox that
jr2 installed, and the admission policies that each Instance needs. So `jr2 down --all` refuses while another namespace
of the cluster has an Instance, and changes nothing. It names each namespace and its Instance:

```text
refusing: jr2 down --all removes the operator, its CRDs and jr2's admission policies, which each jr2 Instance on kind-jr2 needs, and another Instance is there: namespace "other" (instance "other"). Remove each of them first with jr2 down in its folder, then run jr2 down --all again. To remove this Instance alone, run jr2 down with no --all. Nothing was changed.
```

No flag overrides the refusal. Remove each other Instance with `jr2 down` in its folder first. When your kubectl user
cannot list the namespaces of the cluster, `jr2 down --all` refuses too, because it cannot see the other Instances.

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
- When `jr2 gc` cannot list the Instances, it removes no object, and exits with the code 1:
  `error: the Instances could not be read (<error>)`. It still removes the images that no live root names.
- When `jr2 gc` cannot sweep one Instance, it goes on to the next one, and exits with the code 1:
  `error: <namespace>: not swept (<error>)`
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
- [ADR-0051](../reference/decisions/0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md): why the Repo
  cache keeps a Repo that a held Assembly binds or that a Custodian asked for in the last 7 days.
- [ADR-0019](../reference/decisions/0019-one-converging-command-against-the-current-context.md): why `jr2 down` asks you
  to confirm.
- [ADR-0001](../reference/decisions/0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md):
  the agent-sandbox that `jr2 down --all` removes, and its admission policies.
- [ADR-0085](../reference/decisions/0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md):
  the Kata Containers that `jr2 cluster remove` removes and `jr2 down --all` keeps, and the admission policy of Docker
  access.
- [ADR-0089](../reference/decisions/0089-jr2-states-what-a-sandbox-requires-of-its-cluster-and-proves-it.md): the Proofs
  and the cluster's record, which `jr2 down --all` removes.
- [`jr2 gc`](../reference/cli.md#gc), [`jr2 down`](../reference/cli.md#down),
  [`jr2 cluster remove`](../reference/cli.md#cluster-remove)
- [Cancel a run](cancel-a-run.md)
