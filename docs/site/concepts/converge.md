---
title: Converge
description: What jr2 up makes in the cluster from your Instance folder, and the Assembly that it publishes.
---

To converge is to make a cluster agree with your [Instance](../reference/glossary.md#instance) folder. One command does
it: [`jr2 up`](../reference/cli.md#up). It reads the folder, builds the images that the folder needs, and applies the
objects to the cluster of your current kubectl context. Then it publishes your
[Workflows](../reference/glossary.md#workflow) to the [Orchestrator](../reference/glossary.md#orchestrator) as an
[Assembly](../reference/glossary.md#assembly). You can run it again at any time. When nothing changed, it changes
nothing.

## Why one command

A Workflow needs many parts in the cluster: the Orchestrator, its Secret, its images, the NetworkPolicies of the
[Fence](../reference/glossary.md#fence) and the operator. Some Workflows also need a
[Sandbox Image](../reference/glossary.md#sandbox-image), agent-sandbox or the
[Instance Harness](../reference/glossary.md#instance-harness). If you put each part there by hand, you must remember the
steps and their order. When you forget a step, the cluster is not correct, and you find the problem only when a run
fails. `jr2 up` does every step, in the correct order, each time. It tells you what it does at each step.

The Instance folder holds no record of a cluster. The kubectl context is the address, and the namespace is the identity.
Thus the same folder converges into kind on your computer and into a shared cluster. Only the kubectl context changes,
and, when `jr2 up` builds an image for a cluster that is not kind, the value that
[`registry`](../reference/config.md#registry) reads from `.env`.

## Setup and usage

The diagram shows what `jr2 up` makes, and what [`jr2 run`](../reference/cli.md#run) and
[`jr2 send`](../reference/cli.md#send) use after it.

::: diagram layers What jr2 up makes, and what jr2 run and jr2 send use

- **You**: the Instance folder, on your computer
  - **jr2 up**: converges the cluster
  - **jr2 run, jr2 send**: use what jr2 up made
- ↓ jr2 up → the cluster: applies, then publishes · ↓ jr2 run, jr2 send → Orchestrator: read the token, then call
- **the cluster**: of the current kubectl context
  - **Instance**: in the namespace of the Instance
    - **Orchestrator**: loads your Workflows
      - **Assembly**: your Workflows and your config
    - **jr2-instance Secret**: holds the Instance token
    - **NetworkPolicies**: the Fence, and the policy that closes each pod of a function
    - **ServiceMonitor**: when the config sets `metrics.serviceMonitor`
    - **Instance Custodian**: when an Agent is Menu-only, an Effect runs there, a Hook needs it, or the config has
      `titles`
    - **Repo cache**: when a Machine has a Sandbox
    - **Instance manifests**: your own objects, from the folder `manifests/`
  - ↓ the Orchestrator asks for each Workspace · ↑ the operator composes its pods
  - **jr2-system**: one for each cluster
    - **operator**: composes the Custodian and the Sandbox of each Workspace, and makes the pods of a function
  - **agent-sandbox-system**: one for each cluster
    - **agent-sandbox**: makes each Sandbox pod
  - **images**: that the pods run
    - **Kit images**: jr2 up pulls them
    - **Pinned images**: kata-deploy and agent-sandbox
    - **Sandbox Images**: jr2 up builds them

:::

`jr2 up` reads the Instance folder. It applies the objects, and then it publishes the Assembly to the Orchestrator,
which loads it. `jr2 run` and `jr2 send` do not apply objects to the cluster. They read the Instance token from the
`jr2-instance` Secret. Then they open a port forward to the Orchestrator for the time of the command. The Orchestrator
starts the run. For each [Workspace](../reference/glossary.md#workspace) that the run needs, it writes a Workspace
object. The operator composes the Custodian and the [Sandbox](../reference/glossary.md#sandbox) from it, and
agent-sandbox makes the pod of the Sandbox. For a [Script](../reference/glossary.md#script) or a
[Query](../reference/glossary.md#query), the Orchestrator writes a Function object, and the operator makes its pod. For
all the parts of the cluster, see [Architecture](architecture.md).

## What jr2 up does

`jr2 up` does its steps in this order. Steps 1 to 4 change nothing in the cluster.
[`jr2 check`](../reference/cli.md#check) does steps 2 and 3 alone, with the same code and no cluster:

1. It writes the docs index of the [Kit version](../reference/glossary.md#kit-version) between the two `jr2-docs`
   markers in `AGENTS.md`. This step changes the folder, not the cluster. Thus a converge that fails still leaves the
   index correct. When the `postinstall` script of the Instance wrote the index at the install, this step changes
   nothing.
2. It typechecks the Instance with the Instance's own TypeScript compiler.
3. It loads each Workflow in `workflows/`. It reads the parts that each [Machine](../reference/glossary.md#machine)
   carries: its [Agents](../reference/glossary.md#agent), its [Repos](../reference/glossary.md#repo), its Sandbox Images
   and its [Effects](../reference/glossary.md#effect). It also checks each [Chart](../reference/glossary.md#chart) file.
   It gives a warning for an [Egress list](../reference/glossary.md#egress-list) of `["*"]`, and for each `*.` entry. It
   refuses a [guest harness](../reference/glossary.md#guest-harness) on an Agent with `workspace: "none"`, one with a
   model whose provider does not use the API Anthropic Messages, and one whose models are not all on the provider of the
   Agent's model. Then `jr2 up`, and not `jr2 check`, names each Agent with a guest harness. It also warns that while a
   Turn of such an Agent is open, Workspace code in its Sandbox can act as that Agent. Last, it reads the
   [Instance manifests](#your-own-objects).
4. It makes the Assembly from the folder, and calculates its hash. See [The Assembly](#the-assembly). When a Machine has
   a Script or a Query, it measures the part that the pod of a function gets, and refuses more than 32 MiB.
5. It checks the Kubernetes version of the cluster.
6. It checks that the namespace is this Instance's. It reads the nodes, for their platforms and for the
   [Sandbox nodes](../reference/glossary.md#sandbox-node). When a Machine has a Sandbox, it reads
   [the cluster's record](#levels-and-the-clusters-record). It also reads agent-sandbox and jr2's admission policy of
   it, `jr2-sandbox-created-once`. It refuses a Machine with [Docker access](../reference/glossary.md#docker-access)
   when the record names no RuntimeClass. It refuses an agent-sandbox of another owner that does not serve what jr2
   writes on each Sandbox. See [The lifecycle controller](#the-lifecycle-controller). It refuses an Instance manifest of
   a kind that the cluster does not have, or of the whole cluster. When a Machine has Docker access and the cluster has
   no admission policy `jr2-sandbox-privileged`, it lists that policy. Before it uses a namespace for the first time, or
   installs agent-sandbox or the policy of Docker access, it asks you one question.
7. It applies the namespace, with the Pod Security level `restricted`. When a Workspace has a User Container or a Docker
   daemon with no split of the Size, it then checks that the cluster keeps pod-level resources. Then it applies the
   Instance manifests. When a Machine has a Workspace with Docker access, it applies the policy
   `jr2-sandbox-privileged`. The policy admits the privileged container of the Docker daemon only in a pod that names a
   RuntimeClass. That pod must also be held to nodes with the [Proof](../reference/glossary.md#proof) of a kernel of its
   own there.
8. It finds the platforms of the nodes, and it decides the address of each image.
9. When a Machine has a Sandbox, it proves on each Sandbox node what a Sandbox needs of the cluster. See
   [What a Sandbox needs of its cluster](#what-a-sandbox-needs-of-its-cluster). A short pod reads each node. Then the
   [Trials](../reference/glossary.md#trial) run, and `jr2 up` writes their Proofs on the nodes. When a Machine names a
   [Node class](../reference/glossary.md#node-class), the Trials also include the nodes of that class. `jr2 up` leaves
   out each node that fails, and names it with the cause. It refuses to converge only when a Workspace has Sandbox nodes
   and none of them can serve it. When a Machine has a Query, it also proves that a
   [query pod](../reference/glossary.md#query-pod) is closed, on each node where an ordinary pod lands. It does so for
   an Instance with no Workspace too, and refuses to converge when each such node fails.
10. It builds the Sandbox Images.
11. When an Instance manifest can make a Secret, it waits up to 60 seconds for each Secret and each ConfigMap that the
    config names. It makes the values of the Secrets, and checks each Secret that the config names but that `jr2 up`
    does not write. It writes the converged facts of the Assembly: for each Workspace, its Size, its images, its Egress
    list and the names of its secrets. They also hold the image of the pods of a function. The operator reads them when
    it composes a Workspace or makes such a pod. For a Workspace with Docker access, three server-side dry runs then
    test the namespace. It must permit the pod of the Docker daemon. The policy `jr2-sandbox-privileged` must refuse the
    same pod with no RuntimeClass. It must also refuse one that is not held to the proven nodes.
12. It applies the NetworkPolicies of the namespace: the Fence denies all traffic of each Sandbox and each
    [Command pod](../reference/glossary.md#command-pod) before the first such pod, and the operator later writes the
    policy of each pair. The policy `jr2-close-function-pods` permits a
    [script pod](../reference/glossary.md#script-pod) and a query pod no connection out, and only the Orchestrator can
    connect to one. When a Machine has a Sandbox, it then tries the Fence in this namespace. It does so on one proven
    node of the Instance, and on one of each Node class that a Machine names. A short pod of the role of a Sandbox dials
    the metadata address and the API server. It also dials the DNS of the cluster and the kubelet of its node. It dials
    public IPv4 and IPv6 addresses, and a pod in the place of the Custodian of another pair. It dials from its first
    instant and for 5 seconds. When one of them answers, `jr2 up` refuses to converge. The pod must reach the one of its
    own pair. When a Machine has a Script, a pod in the place of a script pod dials too, and must reach nothing. When a
    Machine has a Query, jr2 does the same for a query pod, on one proven node. When no Machine has Docker access,
    `jr2 up` also makes sure that the namespace refuses a privileged pod on the kernel of the node. Then it prints the
    Sandbox nodes, and warns when no node has room for a Size. When the Instance has an Instance Custodian, `jr2 up`
    keeps it off each node where no Trial showed that the Fence holds. A shorter list of such nodes restarts the pod of
    the Instance Custodian, so `jr2 up` leaves a node in the list until the list must change for another reason. Then a
    node goes from the list only when a Trial of that converge shows that the Fence holds there.
13. It checks each model that an Agent uses: a [check pod](../reference/glossary.md#check-pod), made as a
    [Custodian](../reference/glossary.md#custodian) is made, asks the provider for one tool call for each model, as a
    Turn calls it. Until each check passes, `jr2 up` writes nothing else that the Instance or the operator reads. The
    pod has up to 5 minutes to start, and each model has up to 6 minutes. `jr2 up` writes each model's result as it
    comes. With `--skip-provider-preflight`, no pod checks the models, and `jr2 up` writes a warning that names each
    model that it did not check. For an Agent with a guest harness, the pod finds the models that its `extraModels`
    gives, with the catalog of the Harness, and checks each one. When the definition of an Agent has a `thinkingLevel`,
    the pod also calls its model at that level, because an endpoint can refuse one level and take the others. The same
    pod asks each remote MCP server that an Agent names for its tools. `jr2 up` refuses an allowlisted tool that the
    server does not list, and a server that refuses the token. The flag skips this check too.
14. It applies the admission policy `jr2-operator-boundary`, and tries it: the operator must be able to write only in
    the namespaces of the Instances. Then it applies the operator, and prints what proved each
    [Requirement](../reference/glossary.md#requirement). When a Machine has a Sandbox, it then installs agent-sandbox,
    or uses the agent-sandbox of another owner, and applies `jr2-sandbox-created-once`. For a Repo with an ssh url, it
    asks where the deploy key comes from.
15. It applies the Secrets, the converged facts and the Orchestrator, and waits for the rollout. When the Machines need
    them, it also applies the Repo cache and the [Instance Custodian](../reference/glossary.md#instance-custodian), and
    waits for them.
16. It publishes the Assembly to the Orchestrator. When the Orchestrator already has this Assembly, it publishes
    nothing. Then, when the config sets `metrics.serviceMonitor`, it applies the ServiceMonitors. Last, it deletes each
    object whose Instance manifest is gone.
17. It removes the images that nothing uses now.

`jr2 up` says `converged` only when each pod that it rolled out runs the image that it expected. The labels and the
records that `jr2 up` writes help it to skip work. They do not prove that the cluster is correct. The pods do.

The Machines decide some parts. When no registered Machine makes a Sandbox, `jr2 up` builds no Sandbox Image, runs no
Repo cache and runs no Trial of a Sandbox. A Query needs no Sandbox, but it needs its own Trial and the Instance
Custodian, whose Effector makes its calls. `jr2 up` still tries the Fence when the Instance has an Instance Custodian.
When no Agent has `workspace: "none"`, no Effect runs in the Instance Effector and no Hook needs it, there is no
Instance Custodian. When the Machines stop using the Instance Custodian, `jr2 up` removes it from the namespace. When
they stop using the Repo cache, `jr2 up` removes it after the last Sandbox is gone, because a run that still runs keeps
its Sandbox. The Instance keeps [script pods](../reference/config.md#functions) ready only when a Workspace has a
Script. The image sweep removes a Sandbox Image that nothing names.

## Your own objects

An Instance can need objects in its namespace that jr2 does not make, such as an `ExternalSecret`, a `SealedSecret` or
an `HTTPRoute`. Put them in the folder `manifests/` of the Instance. They are the
[Instance manifests](../reference/glossary.md#instance-manifest), and `jr2 up` applies them. Thus they are in git with
your Workflows, and they come back after [`jr2 down`](../reference/cli.md#down), which deletes the namespace with them.

- `jr2 up` reads each `*.yaml`, `*.yml` and `*.json` file directly in the folder, and no subfolder. It applies each
  object as you wrote it, and fills in no value.
- It sets the namespace. Leave `metadata.namespace` out of the file.
- It applies them before the images are built. Thus a tool such as External Secrets has time to write its Secrets. Then
  `jr2 up` waits up to 60 seconds for each Secret and each ConfigMap that the config names, and for its key. It does not
  wait when no object can make one, such as in a folder with only an `HTTPRoute`.
- When you delete a file, the next `jr2 up` deletes its object, after it publishes the Assembly. When a run or the
  config still needs a Secret of that object, `jr2 up` keeps the object and tells you. A later `jr2 up` deletes it.
- When a different tool, such as Argo CD, states a different value for the same field, `jr2 up` stops and names that
  tool.

`jr2 up` refuses a `Secret`, because its value would be in git. It also refuses an object of the whole cluster, an
object of jr2's own, and one that states a different namespace.
[Fix a failed converge](../guides/fix-a-failed-converge.md#rules) gives each refusal.

`converged` says that the objects are applied, and that each Secret that the config names exists. At the end, `jr2 up`
warns about each object whose condition `Ready` or `Synced` is `False`. It cannot see that a Secret holds an old value.

For a cluster that needs different objects, name a different folder in [`manifests`](../reference/config.md#manifests),
or write `false` for none. The field can read a variable, as each value that is different in each cluster does:
`manifests: process.env.MANIFESTS ?? "manifests"`.

## What a Sandbox needs of its cluster

A Sandbox is a boundary only when its cluster makes it one. For example, a CNI that ignores NetworkPolicies gives no
Fence, and it shows no error. Thus jr2 states what a Sandbox needs of its cluster, and tries to break it on each node
before a Sandbox lands there. The cluster's admin selects the means, such as the CNI and the runtime.

### Requirements

A Requirement is one thing that the cluster must give:

| Requirement                     | What must be true                                                                                                                                                                    | What needs it                             |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| The Fence                       | A Sandbox reaches only its own Custodian, from the first instant of its pod.                                                                                                         | Each Workspace, and an Instance Custodian |
| A kernel of its own             | A Sandbox does not run on the kernel of its node.                                                                                                                                    | Each Workspace                            |
| No reach to the node            | A Sandbox cannot connect to its node through vsock, a kind of socket between a VM and its host. The Fence does not see vsock.                                                        | Each Workspace                            |
| The limits of the pod hold      | The seccomp profile of the pod is in force, and the cluster refuses a privileged pod on the kernel of the node.                                                                      | Each Workspace                            |
| Privilege stays in the Sandbox  | The cluster admits the privileged container of the Docker daemon only in a Sandbox that is held to nodes with the kernel Proof.                                                      | Docker access                             |
| A query pod is closed           | From its first packet, a query pod opens no connection, and takes one only from the Orchestrator. By no system call does a process in it get a vsock socket or a new user namespace. | Each Query                                |
| The bound of the operator holds | The operator can write only in the namespaces of the Instances.                                                                                                                      | Each Instance                             |

Thus the Machines decide what an Instance needs. An Instance with no Workspace needs nothing of a Sandbox node.

A Script adds no Requirement. Its function runs in a script pod, on a node and a runtime that can hold the Sandbox of
its Workspace. A Query has a Requirement of its own, because a query pod runs on the kernel of its node. No
NetworkPolicy sees vsock. So jr2 puts a seccomp filter of its own on each query pod, before the function starts, and
does not depend on the seccomp profile of the node. The Trial makes each call that the filter refuses. The filter closes
the network of the pod. It does not hold hostile code, because such a pod still has the other system calls of the node's
kernel.

jr2 also tries two functions, which are not a part of the boundary. They are the file permissions that jr2 sets on
`/work`, and, for Docker access, what a Docker daemon needs to work.

The Proof of the function `work` has one of two values. `full` is sufficient for each Workspace. `group` means that the
file system of `/work` takes no default ACL, as with gVisor. Such a node can hold only a Workspace with no
[Repo Slot](../reference/glossary.md#repo-slot), because jr2 sets a default ACL on the folder of each Repo Slot. `group`
is not a lower Level, and no admin accepts it.

The report depends on the Workspaces. When one of them has no Repo Slot, a line that starts with `only for` gives the
node and the cause, and the node counts as proven. When each Workspace has a Repo Slot, the node can serve none of them,
so it is in a line that starts with `left out:`. `jr2 cluster prove` and `jr2 cluster init` do not know the Workspaces
of an Instance, so they always write the line `only for`.

### Trials and Proofs

A Trial is what jr2 does to try to break one Requirement on one node. It uses short pods, or a question to the API
server that makes nothing. A Trial judges what happens, and not how the node is configured. Thus jr2 does not need to
know your CNI or your runtime. When a Trial cannot read a fact, that is a failure too.

A Proof is the record on a node that a Trial passed there. It is for one RuntimeClass and for one version of the node's
kernel. When that version changes, the Proof does not count. The Proof of a query pod is for no RuntimeClass, because
such a pod uses the default runtime of the cluster. The bound of the operator is a fact of the cluster, so it has no
Proof on a node.

The operator places a Sandbox only on a node that has each Proof that its Workspace needs. It places a query pod only on
a node with the Proof of a query pod. The operator runs no Trial. [`jr2 up`](../reference/cli.md#up) runs the Trials at
each converge, on the Sandbox nodes of the Instance. For a Query, it runs the Trial of a query pod on each node where an
ordinary pod lands. [`jr2 cluster prove`](../reference/cli.md#cluster-prove) runs them with no Instance, and
[`jr2 cluster init`](../reference/cli.md#cluster-init) ends with them. This has three results:

- A node that joins the cluster gets no Sandbox until one of these commands tries it.
- A node that fails gets no Sandbox, and the other nodes serve. The report names the node and the cause.
- A node that loses a Proof gets no new Sandbox. A Sandbox that runs there continues, and `jr2 up` names it.
- A node with no Proof of a query pod gets no query pod, and it can still get a Sandbox.

The Trials add about 50 seconds to a converge on kind. `jr2 up` prints the result as the `requirements` lines, and
[`jr2 status`](../reference/cli.md#status) shows the last result with its time.

### Levels and the cluster's record

A [Level](../reference/glossary.md#level) is how much of a Requirement the cluster must prove. An Instance always asks
for the full Level. Two Requirements have lower Levels, which only the cluster's admin can accept. The others, such as
that a query pod is closed, have none:

| Requirement          | Lower Level    | What it gives up                                                                                                                    |
| -------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| A kernel of its own  | `node`         | A Sandbox can share the kernel of its node. A bug in that kernel can then give the node to the code in the Sandbox.                 |
| No reach to the node | `no-listeners` | A Sandbox can reach the vsock of its node. One read found no listener there, but it does not see the listeners of other containers. |
| No reach to the node | `open`         | jr2 proves nothing of the reach to the node.                                                                                        |

The admin accepts one with [`jr2 cluster accept`](../reference/cli.md#cluster-accept). It then holds for each Instance
on the cluster. `jr2.config.ts` has no field for it, and `jr2 up` never lowers a Level itself. Docker access always
needs a kernel of its own.

The cluster's record is the ConfigMap `jr2-cluster` in the namespace `jr2-system`. It names the RuntimeClasses for
Sandboxes, the preferred one first, and each lower Level that the admin accepted, with its date. With no record, a
Sandbox uses the default runtime of the cluster, and each Level is full.

The entry `no_runtime_class` in the record is the default runtime of the cluster, for a Sandbox whose pod names no
RuntimeClass. A record that names a RuntimeClass uses the default runtime only when it has this entry too. To add it,
give `--runtime-class no_runtime_class` to [`jr2 cluster init`](../reference/cli.md#cluster-init), after each
RuntimeClass that you prefer. To take it out, give the same flag to
[`jr2 cluster remove`](../reference/cli.md#cluster-remove). Docker access cannot use this entry.

`jr2 cluster init` writes the names. It installs jr2's Kata Containers on each node that has KVM, or it uses a
RuntimeClass that the cluster has. It leaves out a control-plane node with its taint, unless `-l` selects that node. The
Trials judge each runtime by its result alone, so jr2 does not require Kata Containers.

With [`operator.manage: false`](../reference/config.md#operator), `jr2 up` writes no Proof and runs no Trial for one.
The cluster's admin runs `jr2 cluster prove`, and `jr2 up` reads the Proofs. It still tries the Fence in the namespace
of the Instance.

[Secrets and trust](secrets-and-trust.md#what-jr2-trusts-in-the-cluster) tells what a Proof does not show.

## The images

Each image that a converge uses is one of these kinds:

| Image                                                 | Who owns it | What `jr2 up` does                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Kit image](../reference/glossary.md#kit-image)       | jr2         | It builds nothing. The cluster pulls `jr2-orchestrator` and `jr2-operator` at the tag of the Kit version. The pods of a function run `jr2-orchestrator` too, and the Trials run `jr2-harness`. When the Machines need them, it also pulls the images of a Custodian (`jr2-harness`, `jr2-proxy`, `jr2-effector`), of a Sandbox (`jr2-guest`, and `jr2-sandbox` when the Instance has no `images/default`), `jr2-repo-cache`, and `jr2-dockerd` when a Machine has Docker access. |
| [Pinned image](../reference/glossary.md#pinned-image) | Upstream    | It builds nothing. The cluster pulls the image of the agent-sandbox controller by its tag and its digest. The images of kata-deploy are pulled the same way, when `jr2 cluster init` installs Kata.                                                                                                                                                                                                                                                                              |
| Sandbox Image, from a `file:` URL                     | You         | It builds the folder that a [`workspace()`](../reference/authoring-surface/workspace.md) names, and the `images/default/` folder that [`jr2 init`](../reference/cli.md#init) writes.                                                                                                                                                                                                                                                                                             |
| Sandbox Image, from a registry                        | You         | It builds nothing. The cluster pulls the image.                                                                                                                                                                                                                                                                                                                                                                                                                                  |

Each Workspace has a Custodian of its own, outside its Sandbox. Its three containers are Kit images, the same for each
Workspace ([Architecture](architecture.md#the-custodian)). [Workspaces](workspaces.md#the-sandbox-image) explains what a
Sandbox Image holds.

The tag of each image that `jr2 up` builds is a hash of the inputs of that image and of its platforms. Thus a new tag
means new content, and the same tag means the same content. This rule has three results:

- When the inputs of an image do not change, `jr2 up` does not build it again. A converge with no change builds no
  image.
- When an input changes, the tag changes. A Sandbox that starts after the converge uses the new image. A Sandbox that
  runs does not, as the text below explains.
- `--force` builds each image again, even when its tag did not change.

The Kit images are at `ghcr.io/snapwich` by default. A cluster that cannot pull from there pulls from a mirror. A mirror
holds the same tags. [`kitRegistry`](../reference/config.md#kitregistry) names the mirror, and
[`jr2 kit push`](../reference/cli.md#kit-push) fills it. `jr2 up` never pushes to `kitRegistry`. `kitRegistry` also
changes where the cluster pulls the Pinned images, and `jr2 kit push` copies them to the mirror too.

`jr2 up` sends each image that it builds to the nodes in one of two ways:

- When you set `registry`, it pushes the image to that registry, and the nodes pull it.
- When you do not set `registry`, on a kind cluster it loads the image into the nodes with `kind load`. A context whose
  name starts with `kind-` is a kind cluster.

A change to a Sandbox Image changes only the Sandboxes that start after the converge. A Sandbox that runs keeps its
image, because a new pod would lose its [Worktrees](../reference/glossary.md#worktree) and the commits that you did not
push. `jr2 up` tells you how many running Workspaces keep each older image.

`jr2 up` uses Docker only to build a Sandbox Image. When no registered Machine makes a Sandbox, it builds no image, and
your computer does not need Docker for `jr2 up`.

## The Assembly

The Assembly is what the Orchestrator loads from your Instance folder: the Workflows in `workflows/`, `jr2.config.ts`,
the folders of the `file:` Sandbox Images, and the packages that they import. The image of the Orchestrator is a Kit
image, the same for each Instance. Your code is not in it. `jr2 up` makes the Assembly and publishes it to the
Orchestrator that runs.

- **No restart.** The Orchestrator loads a new Assembly in its process. A change to a Machine or to `jr2.config.ts`
  starts no pod again. Thus a port forward to the [Console](../reference/glossary.md#console) stays open.
- **The Kit packages come from the image.** `jr2 up` removes `@jr2/orchestrator` and each package that it needs, such as
  `xstate` and `zod`, from the Assembly. The Orchestrator uses its own copies. A second copy of one of these packages
  makes Machines whose [Menus](../reference/glossary.md#menu) are empty, so `jr2 up` refuses it.
- **The pod of a function gets a part of it.** The Orchestrator sends the Assembly to each script pod and each query
  pod, without the folder `images/` and `jr2.config.ts`. This part is at most 32 MiB, so keep each large file and each
  package that no Workflow needs out of the Assembly.
- **One hash for each Assembly.** The hash comes from the files and the paths of the Assembly. When the Orchestrator
  already has the Assembly with this hash, `jr2 up` does not publish it again.
- **The Orchestrator checks it again.** Before it makes an Assembly current, the Orchestrator loads each Workflow and
  does the same checks as `jr2 up`. When it refuses the Assembly, the Assembly that was current stays current.
- **A run keeps its Assembly.** A new run starts under the current Assembly. A live run keeps the Assembly that it
  started under, also after a restart. Thus a publish does not stop a run that waits at a
  [Gate](../reference/glossary.md#gate). `jr2 run`, `jr2 runs` and the Console use the current Assembly. The
  Orchestrator removes an older Assembly when no live run holds it.
- **Only `jr2 up` publishes.** The publish needs the publish token, which is in the `jr2-instance` Secret. `jr2 up`
  reads it through the kubectl context. The Instance token does not publish, and an Agent cannot publish code.

[`jr2 status`](../reference/cli.md#status), with no run id, shows the current Assembly and each Assembly that a live run
holds.

## Kit version and Forward

An Instance has one Kit version: the version of the `@jr2/orchestrator` package that the Instance pins. It is the tag of
each Kit image, the image of the Orchestrator too. `jr2 init` pins `@jr2/orchestrator` and `@jr2/cli` to one exact
version in `package.json`. The Assembly records the Kit version, and the Orchestrator refuses an Assembly for a
different Kit version. When you change the Kit version, one `jr2 up` starts the Orchestrator on its new image first, and
then it publishes the Assembly for the new version.

You install the [jr2 CLI](../reference/glossary.md#jr2-cli) two times: one time with `npm i -g`, and one time in the
Instance, from its `package.json`. In an Instance folder, the global `jr2` runs the Instance's own `@jr2/cli`, with the
same arguments. This is the [Forward](../reference/glossary.md#forward). Thus the CLI that runs is always the one that
the Instance pins. In the Instance, the version of your global `jr2` does not matter.
[`jr2 version`](../reference/cli.md#version) shows the CLI that runs, the global CLI that forwarded, the Kit version of
the Instance, and what the cluster runs.

All the Instances on a cluster share one operator. `jr2 up` upgrades an older operator. It does not downgrade an
operator that a different Instance upgraded to a later version. It does the same with the agent-sandbox that jr2
installed.

## The lifecycle controller

agent-sandbox is the lifecycle controller of each Sandbox. It makes the pod that the operator composes, and it deletes
the Sandbox when its [Lease](../reference/glossary.md#lease) lapses ([Architecture](architecture.md#agent-sandbox)).
`jr2 up` converges it when a Machine of the Instance has a Sandbox, and at no other converge.

- **No agent-sandbox on the cluster.** `jr2 up` installs the core release that the Kit pins, v1.0.12, from the manifest
  that the CLI ships. The release is the namespace `agent-sandbox-system` with the controller, its ClusterRole and its
  binding, and the cluster-wide CustomResourceDefinition `sandboxes.agents.x-k8s.io`. It installs none of the extensions
  of agent-sandbox. It lists each part, and asks before it installs. The list says that the controller can make pods in
  each namespace of the cluster.
- **An agent-sandbox of another owner.** A CustomResourceDefinition `sandboxes.agents.x-k8s.io` that has no annotation
  `jr2.dev/agent-sandbox` is the agent-sandbox of another owner. When it serves each field that jr2 writes on a Sandbox,
  `jr2 up` uses it as it is, and never changes it. Else `jr2 up` refuses. `jr2 up` cannot read the version of that
  controller. At each converge, it prints that jr2 needs v1.0.12 or later.
- **The admission policy.** In each case, `jr2 up` applies an admission policy of jr2, `jr2-sandbox-created-once`, with
  a binding to the namespaces of the Instances. It refuses a second pod for a Sandbox, which would start with an empty
  `/work`. Beside an agent-sandbox of another owner, the list of the question names the policy only.

A converge that finds each part asks nothing. A later `jr2 up` of a newer Kit changes jr2's agent-sandbox and the policy
to its version, and does not ask.

## Clean up

When each tag is a content hash, each change makes a new image. Ten changes to a Dockerfile make ten images. Thus
`jr2 up` removes the old images at the end of each converge that succeeds.

An image is garbage when no live root in the cluster names it. The roots are the image map of each Instance on the
cluster, the image of each Sandbox, and the images of the pods that run. jr2 removes only an image that has its label,
such as a Sandbox Image that `jr2 up` built or a Kit image. It removes the image from your computer and, on a kind
cluster, from the nodes. It never removes an image that does not have its label, such as a Pinned image. The output
gives the size that it removed: `swept <count> image(s) (<size>)`.

`jr2 up` and [`jr2 down`](../reference/cli.md#down) remove the images. [`jr2 gc`](../reference/cli.md#gc) does the same
work at a different time, for example when your disk is full. It also removes the Workspace objects past their shutdown
time, the Function objects that no run can use, with their pods, and the converged facts of each Assembly that nothing
holds. It asks the Repo cache to remove each Repo that no held Assembly binds and that no Custodian asked for in the
last 7 days, by default. `--repo-ttl` changes the time. `jr2 gc --dry-run` shows what it would remove, and removes
nothing.

`jr2 down` deletes the namespace of the Instance. The runs, the store of the runs and the Sandboxes go with it. It
removes nothing that Instances share. [`jr2 cluster remove`](../reference/cli.md#cluster-remove) removes that, when no
Instance is on the cluster: the cluster's record, each Proof, the operator with its resource types, jr2's admission
policies, and the agent-sandbox and the Kata Containers that jr2 installed. [Clean up](../guides/clean-up.md) tells what
it keeps and why.

## Rules

- `jr2 up` changes nothing in the cluster when the Instance does not typecheck.
- `jr2 up` changes nothing in the cluster when the Assembly holds a second copy of a Kit package, or when its Kit
  version is not the Kit version of the CLI.
- `jr2 up` changes nothing in the cluster when a registered Machine has an [Open](../reference/glossary.md#open) part
  that is not bound. Examples are a [Repo Slot](../reference/glossary.md#repo-slot) with no url and an Agent with no
  model.
- `jr2 up` refuses a cluster that runs a Kubernetes version earlier than 1.30, and an Instance with a Workspace or an
  Instance Custodian on a version earlier than 1.33. It also refuses a Workspace whose User Container or Docker daemon
  has no split of the Size, on a cluster that does not keep pod-level resources. A Sandbox with no such container runs
  on a cluster that does not keep them.
- `jr2 up` refuses a namespace that belongs to a different Instance. It asks you before it uses a namespace for the
  first time. `--yes` gives the answer for CI.
- `jr2 up` writes NetworkPolicies in the namespace of the Instance, and installs no CNI. A node where the Fence does not
  hold from the first packet of a pod gets no Sandbox.
- `jr2 up` refuses to converge when a Workspace has Sandbox nodes and none of them has each Proof that the Workspace
  needs. When there is no Sandbox node now, it gives a warning.
- `jr2 up` refuses to converge an Instance with a Query when no node where an ordinary pod lands proves that a query pod
  is closed. When there is no such node now, it gives a warning.
- `jr2 up` refuses a Script or a Query when the part of the Assembly for its pod is larger than 32 MiB.
- `jr2 up` never accepts a lower Level. Only the cluster's admin does, with `jr2 cluster accept`.
- `jr2 up` installs no runtime, and it changes nothing on a node but the Proofs of its Node object. `jr2 cluster init`
  installs Kata Containers, after it asks, and `jr2 cluster remove` removes it.
- When a Machine has a Sandbox, `jr2 up` installs agent-sandbox and `jr2-sandbox-created-once` after the same question,
  or uses the agent-sandbox of another owner. It never changes an agent-sandbox that it did not install, and refuses one
  that does not serve what jr2 writes on each Sandbox.
- When the config sets `metrics.serviceMonitor`, `jr2 up` writes a ServiceMonitor for the Orchestrator, and one for the
  operator when it converges the operator. It refuses a cluster that has no ServiceMonitor CRD, and then it applies
  nothing. When the config does not set it, `jr2 up` deletes the ServiceMonitor of the Orchestrator that it wrote
  before.
- `jr2 up` refuses a cluster that is not kind when `registry` is not set and it must build an image. When no registered
  Machine makes a Sandbox, `jr2 up` builds no image and needs no `registry`.
- Each verb that reads the Instance, other than `jr2 version` and `jr2 agents-md`, refuses when the Instance and the CLI
  do not use the same copy of `@jr2/orchestrator`.
- `jr2 up` never downgrades the operator or the agent-sandbox that it installed.
- `jr2 up` never replaces the pod of a Sandbox that runs.
- The Orchestrator refuses an Assembly that fails its checks, and the Assembly that was current stays current.
- Only the publish token publishes an Assembly.
- A converge that fails removes no image.
- `jr2 gc`, `jr2 up` and `jr2 down` remove only images that jr2 built and that no live root names.

[Fix a failed converge](../guides/fix-a-failed-converge.md) gives the refusal text of each rule, and the fix.

## Read next

- [Iterate on a Machine on kind](../guides/iterate-on-a-machine-on-kind.md)
- [Move from kind to a shared cluster](../guides/move-from-kind-to-a-shared-cluster.md)
- [Mirror the Kit images](../guides/mirror-the-kit-images.md)
- [Upgrade the Kit version](../guides/upgrade-the-kit-version.md)
- [Clean up](../guides/clean-up.md)
- [Fix a failed converge](../guides/fix-a-failed-converge.md)
- Reference: [`jr2 up`](../reference/cli.md#up), [`jr2 down`](../reference/cli.md#down),
  [`jr2 gc`](../reference/cli.md#gc), [`jr2 kit push`](../reference/cli.md#kit-push),
  [`jr2 version`](../reference/cli.md#version), [`registry`](../reference/config.md#registry),
  [`kitRegistry`](../reference/config.md#kitregistry) and [`platforms`](../reference/config.md#platforms)
- [ADR-0019](../reference/decisions/0019-one-converging-command-against-the-current-context.md): one converging command
  against the current context
- [ADR-0001](../reference/decisions/0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md):
  agent-sandbox runs the pod of each Sandbox
- [ADR-0038](../reference/decisions/0038-jr2-up-builds-every-image-it-deploys.md): `jr2 up` builds each image that the
  Instance runs
- [ADR-0039](../reference/decisions/0039-image-garbage-collects-by-reachability.md): `jr2 gc` removes the images that
  nothing reaches
- [ADR-0041](../reference/decisions/0041-a-build-the-host-already-holds-is-not-spent-again.md): a build that the
  computer already holds is not done again
- [ADR-0044](../reference/decisions/0044-kit-images-live-at-a-canonical-home-a-self-host-mirrors-it.md): the Kit images
  and their mirror
- [ADR-0045](../reference/decisions/0045-the-platform-joins-the-image-address-and-the-cluster-chooses-it.md): the
  platform is a part of the image tag
- [ADR-0046](../reference/decisions/0046-a-converge-failure-carries-its-diagnosis.md): a failed converge says why
- [ADR-0056](../reference/decisions/0056-a-global-jr2-forwards-to-the-instances-own-and-an-instance-has-one-kit-version.md):
  the Forward, and one Kit version for each Instance
- [ADR-0069](../reference/decisions/0069-the-orchestrator-is-a-kit-image-and-an-instance-publishes-its-assembly.md): the
  Orchestrator is a Kit image, and an Instance publishes its Assembly
- [ADR-0084](../reference/decisions/0084-a-sandboxs-only-network-leads-to-the-custodian.md): `jr2 up` writes the
  NetworkPolicies of the Fence, and checks the Fence
- [ADR-0085](../reference/decisions/0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md):
  a Sandbox runs on a kernel of its own, and only such a Sandbox gets Docker
- [ADR-0089](../reference/decisions/0089-jr2-states-what-a-sandbox-requires-of-its-cluster-and-proves-it.md): jr2 states
  what a Sandbox requires of its cluster, and proves it
- [ADR-0090](../reference/decisions/0090-a-workflows-logic-runs-as-a-script-or-a-query-and-a-write-is-a-state.md): the
  pods that run a Script and a Query
