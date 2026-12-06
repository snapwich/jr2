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

A Workflow needs many parts in the cluster: the Orchestrator, its Secret, its images, the
[Custodian](../reference/glossary.md#custodian) and the operator. Some Workflows also need a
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
    - **Instance Harness**: when an Agent is Menu-only
    - **Custodian**: with its uplink and its resolver
    - **Instance Effector**: when an Effect runs there, or a Hook needs it
    - **Repo cache**: when a Machine has a Sandbox
  - ↓ the Orchestrator asks for each Sandbox · ↑ agent-sandbox makes its pod
  - **agent-sandbox-system**: one for each cluster
    - **agent-sandbox**: makes each Sandbox pod
  - **jr2-system**: one for each cluster
    - **operator**: keeps the Repo resources
  - **images**: that the pods run
    - **Kit images**: jr2 up pulls them
    - **Pinned images**: the Envoy of the Custodian, kata-deploy and agent-sandbox
    - **Sandbox Images**: jr2 up builds them

:::

`jr2 up` reads the Instance folder. It applies the objects, and then it publishes the Assembly to the Orchestrator,
which loads it. `jr2 run` and `jr2 send` do not apply objects to the cluster. They read the Instance token from the
`jr2-instance` Secret. Then they open a port forward to the Orchestrator for the time of the command. The Orchestrator
starts the run. It composes the pod of each [Sandbox](../reference/glossary.md#sandbox) that the run needs, and
agent-sandbox makes the pod. For all the parts of the cluster, see [Architecture](architecture.md).

## What jr2 up does

`jr2 up` does its steps in this order. Steps 1 to 4 change nothing in the cluster.
[`jr2 check`](../reference/cli.md#check) does steps 2 and 3 alone, with the same code and no cluster:

1. It writes the docs index of the [Kit version](../reference/glossary.md#kit-version) between the two `jr2-docs`
   markers in `AGENTS.md`. This step changes the folder, not the cluster. Thus a converge that fails still leaves the
   index correct.
2. It typechecks the Instance with the Instance's own TypeScript compiler.
3. It loads each Workflow in `workflows/`. It reads the parts that each [Machine](../reference/glossary.md#machine)
   carries: its [Agents](../reference/glossary.md#agent), its [Repos](../reference/glossary.md#repo), its Sandbox Images
   and its [Effects](../reference/glossary.md#effect). It also checks each [Chart](../reference/glossary.md#chart) file.
   It gives a warning for an [Egress list](../reference/glossary.md#egress-list) of `["*"]`, and for each `*.` entry.
4. It makes the Assembly from the folder, and calculates its hash. See [The Assembly](#the-assembly).
5. It checks the Kubernetes version of the cluster.
6. It checks that the namespace is this Instance's. Before it uses a namespace for the first time, it asks you.
7. When a Machine has a Sandbox or a Menu-only Agent, it reads the three prerequisites of the
   [Fence](../reference/glossary.md#fence) from the cluster: jr2's two admission policies, which keep a pod of another
   namespace off the Instance's attachments; Multus; and the DaemonSet `jr2-system/jr2-fence-node`, which puts the stock
   CNI plugins `bridge`, `static` and `tuning` on each node and loads the Fence's rule table there. When one is missing,
   it writes a list of each part that it will install, and asks in the question of step 6. A Multus that jr2 did not
   install is used as it is: jr2 reads none of its settings and never changes it. Before it applies anything, it refuses
   Cilium with `cni-exclusive: "true"`, and a read that fails. This is the same on each cluster, kind or not. When a
   Machine has a Sandbox, it also reads from the API which [Sandbox nodes](../reference/glossary.md#sandbox-node) have
   Kata Containers with jr2's handler. `jr2 up` installs no Kata: [`jr2 cluster init`](../reference/cli.md#cluster-init)
   installs it, after its own question. `jr2 up` refuses a Kata that jr2 did not install and that has no handler of
   jr2's, and prints the values that the owner of that Kata adds. When a Machine has a Sandbox and the Instance does not
   have the read-only view of its Repo cache yet, it lists the privileged init container of the Repo cache that makes
   the view on each Sandbox node (see [The Repo cache](architecture.md#the-repo-cache)). When a Machine has a Sandbox,
   it also reads agent-sandbox and jr2's two admission policies of it from the cluster. When one is missing, it lists
   each part in the same question. It refuses an agent-sandbox of another owner that does not serve what jr2 writes on
   each Sandbox. See [The lifecycle controller](#the-lifecycle-controller). When a Machine has a
   [Workspace](../reference/glossary.md#workspace) with [Docker access](../reference/glossary.md#docker-access) and the
   cluster has no admission policy `jr2-sandbox-privileged`, it lists that policy in the same question too. The list and
   the question name the parts in this order: the Fence, Kata, the read-only view, agent-sandbox with its two policies,
   and the policy of Docker access.
8. It applies the namespace. When a Machine has a Sandbox or a Menu-only Agent, it then applies the Fence's two
   admission policies, before any pod of the Instance. When a Machine has a Workspace with Docker access, it also
   applies the policy `jr2-sandbox-privileged`, which refuses a Sandbox pod with a privileged container that does not
   run on jr2's Kata. Then it checks that the cluster keeps pod-level resources.
9. It finds the platforms of the nodes, and it decides the address of each image.
10. When a Machine has a Sandbox or a Menu-only Agent, it installs what step 7 found missing, with kubectl. First the
    namespace `jr2-system` and the DaemonSet `jr2-system/jr2-fence-node`. Its pod runs as root on the node's network. At
    each start, it loads the rule table `inet jr2_fence` into the node, with the capability `NET_ADMIN`, and then checks
    that the node's CNI folders are the default ones and that the node's `bridge` plugin is v1.8.0 or later, and copies
    each plugin onto a node that has no file of that name. `jr2 up` waits for it on each Sandbox node. A node that the
    pod refuses stops the converge here: the namespace `jr2-system` and the DaemonSet stay, with the plugins that it
    wrote and the table on each node where it loaded, and `jr2 down --all` removes them. Then Multus, when the cluster
    has none. When each part was there, it prints one line. When a Machine has a Sandbox, it then finds the
    [Isolation case](../reference/glossary.md#isolation-case). A short pod with no privilege reads each Sandbox node:
    whether it has KVM, the size of its `/dev/shm`, and the vsock listeners of the node's network. Then `jr2 up` runs a
    short pod on jr2's RuntimeClass on each node with jr2's Kata. It installs no Kata: a Sandbox node that has KVM and
    no Kata is left out, and its line names `jr2 cluster init`, which installs Kata there. A node of jr2's Kata whose
    containerd lost its line of Kata gets Kata again from the next `jr2 cluster init`. It records each node with no KVM,
    so that a later converge does not ask again for it. It prints the Isolation case at each converge: a Sandbox runs on
    a kernel of its own, or, as a warning, each Sandbox shares the kernel of its node. When a Sandbox runs on a kernel
    of its own, it also names each live Sandbox that still uses the kernel of its node, because it started before Kata
    was there. It names each node that it leaves out, and why. When each node with jr2's Kata is cordoned or has a taint
    that the Sandboxes do not tolerate, the case is the node's kernel, and the warning names each such node and why. The
    Kata case comes back at the next `jr2 up` after such a node is a Sandbox node again. In the case of the node's
    kernel, it refuses each Machine with Docker access. A node that has KVM where Kata cannot run stops the converge,
    with the node, the cause and the fix, and so does a node whose `/dev/shm` cannot hold the memory of one VM. It also
    prints the vsock listeners that it finds on the network of a Sandbox node, because a Sandbox on a kernel of its own
    can reach them, and says that the listeners in the network of each pod and container on that node are unknown. When
    it cannot read the listeners of a node, it prints them as unknown for that node.
11. It builds the Sandbox Images.
12. It makes the values of the Secrets, and checks each Secret that the config names but that `jr2 up` does not write.
    Then it reads Multus from the cluster, and checks the Fence's admission policies with server-side dry runs, which
    make nothing: a pod of another namespace that names the Instance's attachment, and an attachment on the Fence's
    bridge outside an Instance's namespace, must each be denied. It lists the pods and the attachments of the cluster,
    and refuses while one exists that the policies refuse now: one that was made while they were absent. For a Workspace
    with Docker access, two more dry runs check that the namespace permits a privileged container on jr2's RuntimeClass,
    and that the policy `jr2-sandbox-privileged` refuses one without it. Then it applies the Custodian, its uplink on
    each Sandbox node and its resolver. When the Custodian is ready, a short pod on each Sandbox node checks the Fence:
    the pod gets the address of its slot (so the Multus of the node works), the Custodian answers it and refuses its
    dial to the address of the API Service at once, and only the Custodian answers its dial to the kubelet's port on the
    node. When a Sandbox runs on a kernel of its own, the pod runs on jr2's RuntimeClass, as a Sandbox does, and also
    reports its kernel, its Landlock, its seccomp mode and the file system of its folders. The pod has no privilege, so
    it sees what the bridge and the table do, not its VLANs. While a Sandbox node fails, the converge fails, and the
    error names the node, the part and the likely causes.
13. It checks each model that an Agent uses: one pod on a Sandbox node, behind the Fence as each
    [Harness](../reference/glossary.md#harness) pod is, asks the provider through the Custodian for one tool call for
    each model. Until each check passes, `jr2 up` writes nothing else that the Instance or the operator reads. The pod
    has up to 5 minutes to start, and each model has up to 6 minutes. `jr2 up` writes each model's result as it comes.
    With `--skip-provider-preflight`, no pod checks the models, and `jr2 up` writes a warning that names each model that
    it did not check. The same pod asks each remote MCP server that an Agent names for its tools, through the Custodian.
    `jr2 up` refuses an allowlisted tool that the server does not list, and a server that refuses the token. The flag
    skips this check too.
14. It applies the operator. When a Machine has a Sandbox, it then installs agent-sandbox, or uses the agent-sandbox of
    another owner, and applies jr2's two admission policies of it. For a Repo with an ssh url, it asks where the deploy
    key comes from.
15. When a Machine has a Sandbox, it proves the admission policy `jr2-repo-gate` with a server-side dry run, before the
    Repo cache gets its right on the status of a pod. Then it applies the Secrets and the Orchestrator, and waits for
    the rollout. When the Machines need them, it also waits for the Repo cache, the Instance Harness and the
    [Instance Effector](../reference/glossary.md#instance-effector). When each Sandbox uses the kernel of its node, the
    Repo cache agent on each Sandbox node checks that this kernel has Landlock, which jr2 needs. While a Sandbox node
    has no Landlock, the converge fails. The error names each such node, the reason, and the fix: keep the node out with
    `sandbox.nodeSelector` or a taint, or enable Landlock in its kernel. Then run `jr2 up` again.
16. It publishes the Assembly to the Orchestrator. When the Orchestrator already has this Assembly, it publishes
    nothing.
17. It removes the images that nothing uses now.

`jr2 up` also refuses to converge while a host that jr2 uses with no secret has no entry on the Egress list, such as a
model endpoint with no key or an MCP server with no token. A secret in the path of a url does not count, because the
[Effector](../reference/glossary.md#effector) holds it, not the Custodian. The error prints the entry to add. A host
that no entry can name, such as `localhost` or an IPv6 address, is refused with the reason.

`jr2 up` says `converged` only when each pod that it rolled out runs the image that it expected. The labels and the
records that `jr2 up` writes help it to skip work. They do not prove that the cluster is correct. The pods do.

The Machines decide some parts. When no registered Machine makes a Sandbox, `jr2 up` builds no Sandbox Image and runs no
Repo cache. When no Agent has `workspace: "none"`, there is no Instance Harness. The Instance Harness is behind a Fence,
as a Sandbox is, so `jr2 up` checks no node for the Fence only when the Instance has neither. When the Machines stop
using the Instance Harness, `jr2 up` removes it from the namespace. When they stop using the Repo cache, `jr2 up`
removes it after the last Sandbox is gone, because a run that still runs keeps its Sandbox. The Custodian follows a
similar rule: when the Instance has no Harness pod, `jr2 up` removes the Custodian only after the last Sandbox and the
Instance Harness pod are gone. The Instance keeps its range of VLANs until `jr2 down`. The Orchestrator keeps the
Isolation case of an earlier converge when `jr2 up` does not find the case, so a Sandbox of a run that still runs never
gets a lower case. The image sweep removes a Sandbox Image that nothing names.

## The images

Each image that a converge uses is one of these kinds:

| Image                                                 | Who owns it | What `jr2 up` does                                                                                                                                                                   |
| ----------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Kit image](../reference/glossary.md#kit-image)       | jr2         | It builds nothing. The cluster pulls `jr2-orchestrator`, `jr2-harness` and `jr2-operator` at the tag of the Kit version, and `jr2-dockerd` when a Machine has Docker access.         |
| [Pinned image](../reference/glossary.md#pinned-image) | Upstream    | It builds nothing. The cluster pulls the Envoy image of the Custodian, the images of kata-deploy and the image of the agent-sandbox controller, each by its tag and its digest.      |
| Sandbox Image, from a `file:` URL                     | You         | It builds the folder that a [`workspace()`](../reference/authoring-surface/workspace.md) names, and the `images/default/` folder that [`jr2 init`](../reference/cli.md#init) writes. |
| Sandbox Image, from a registry                        | You         | It builds nothing. The cluster pulls the image.                                                                                                                                      |

The Custodian is one part of the Instance, outside every Sandbox. Each Harness of the Instance uses it
([Architecture](architecture.md#the-custodian)). [Workspaces](workspaces.md#the-sandbox-image) explains what a Sandbox
Image holds.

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

agent-sandbox is the lifecycle controller of each Sandbox. It makes the pod that the Orchestrator composes, and it
deletes the Sandbox when its [Lease](../reference/glossary.md#lease) lapses
([Architecture](architecture.md#agent-sandbox)). `jr2 up` converges it when a Machine of the Instance has a Sandbox, and
at no other converge.

- **No agent-sandbox on the cluster.** `jr2 up` installs the core release that the Kit pins, v1.0.12, from the manifest
  that the CLI ships. The release is the namespace `agent-sandbox-system` with the controller, its ClusterRole and its
  binding, and the cluster-wide CustomResourceDefinition `sandboxes.agents.x-k8s.io`. It installs none of the extensions
  of agent-sandbox. It lists each part, and asks before it installs. The list says that the controller can make pods in
  each namespace of the cluster.
- **An agent-sandbox of another owner.** A CustomResourceDefinition `sandboxes.agents.x-k8s.io` that has no annotation
  `jr2.dev/agent-sandbox` is the agent-sandbox of another owner. When it serves each field that jr2 writes on a Sandbox,
  `jr2 up` uses it as it is, and never changes it. Else `jr2 up` refuses. `jr2 up` cannot read the version of that
  controller. At each converge, it prints that jr2 needs v1.0.12 or later.
- **The admission policies.** In each case, `jr2 up` applies two admission policies of jr2, each with a binding to the
  namespaces of the Instances. `jr2-sandbox-created-once` refuses a second pod for a Sandbox, which would start with an
  empty `/work`. `jr2-repo-gate` permits the Repo cache to change only the condition of its readiness gate, and only on
  the pod of a Sandbox. Beside an agent-sandbox of another owner, the list of the question names the policies only.
  `jr2 up` proves `jr2-repo-gate` before the Repo cache gets its right. A ServiceAccount of jr2's, with the same right
  and no pod that runs, asks for a server-side dry run of a write that the policy must deny. The proof is one line of
  the output.

A converge that finds each part asks nothing. A later `jr2 up` of a newer Kit changes jr2's agent-sandbox and the
policies to its version, and does not ask.

## Clean up

When each tag is a content hash, each change makes a new image. Ten changes to a Dockerfile make ten images. Thus
`jr2 up` removes the old images at the end of each converge that succeeds.

An image is garbage when no live root in the cluster names it. The roots are the image map of each Instance on the
cluster, the image of each Sandbox, and the images of the pods that run. jr2 removes only an image that it built and
labeled. It removes the image from your computer and, on a kind cluster, from the nodes. It never removes an image that
it did not build, such as a Pinned image. The output gives the size that it removed: `swept <count> image(s) (<size>)`.

`jr2 up` and [`jr2 down`](../reference/cli.md#down) remove the images. [`jr2 gc`](../reference/cli.md#gc) does the same
work at a different time, for example when your disk is full. It also removes each Repo resource that no Machine binds
and that no run used in the last 7 days, by default. `--repo-ttl` changes the time. `jr2 gc --dry-run` shows what it
would remove, and removes nothing.

`jr2 down` deletes the namespace of the Instance. The runs, the store of the runs and the Sandboxes go with it.
`jr2 down --all` also removes the operator, jr2's admission policies of agent-sandbox, and the agent-sandbox that jr2
installed. It keeps that agent-sandbox while the cluster has a Sandbox of another owner.
[Clean up](../guides/clean-up.md) tells what it keeps and why.

## Rules

- `jr2 up` changes nothing in the cluster when the Instance does not typecheck.
- `jr2 up` changes nothing in the cluster when the Assembly holds a second copy of a Kit package, or when its Kit
  version is not the Kit version of the CLI.
- `jr2 up` changes nothing in the cluster when a registered Machine has an [Open](../reference/glossary.md#open) part
  that is not bound. Examples are a [Repo Slot](../reference/glossary.md#repo-slot) with no url and an Agent with no
  model.
- `jr2 up` refuses a cluster that runs a Kubernetes version earlier than 1.35. It also refuses a cluster that does not
  keep pod-level resources.
- `jr2 up` refuses a namespace that belongs to a different Instance. It asks you before it uses a namespace for the
  first time. `--yes` gives the answer for CI.
- When a Machine has a Sandbox or a Menu-only Agent, `jr2 up` installs each prerequisite of the Fence that the cluster
  does not have, on any cluster. It lists each part and asks you before it installs for the first time. A later converge
  of a newer Kit changes the DaemonSet `jr2-fence-node` and the admission policies with no question, and asks before it
  changes the Multus that it installed. It refuses when it cannot install safely: before it applies anything, for what
  it reads in the API; after it applies the DaemonSet, for what the pod finds on a node; before the Custodian, when the
  admission policies do not deny the dry runs, or while the cluster has a pod or an attachment that they refuse now. It
  never changes a Multus that it did not install, and never replaces a plugin file on a node.
- `jr2 up` installs no Kata and changes no node for Kata. [`jr2 cluster init`](../reference/cli.md#cluster-init)
  installs Kata on each node that has KVM, after it asks, and `jr2 cluster remove` removes it. `jr2 up` never changes a
  Kata. It refuses a node of jr2's Kata where Kata cannot run, and a Kata of another owner that has no handler of jr2's.
  A Sandbox node that has KVM and no Kata is left out, and the line names `jr2 cluster init`. A node with no KVM is not
  a refusal: the Sandboxes then share the kernel of the node, and `jr2 up` prints a warning at each converge.
- When a Machine has a Sandbox, `jr2 up` installs agent-sandbox and its two admission policies after the same question,
  or uses the agent-sandbox of another owner. It never changes an agent-sandbox that it did not install, and refuses one
  that does not serve what jr2 writes on each Sandbox. It refuses to converge while `jr2-repo-gate` does not deny its
  dry run.
- `jr2 up` refuses a cluster that is not kind when `registry` is not set and it must build an image. When no registered
  Machine makes a Sandbox, `jr2 up` builds no image and needs no `registry`.
- Each verb that reads the Instance, other than `jr2 version`, refuses when the Instance and the CLI do not use the same
  copy of `@jr2/orchestrator`.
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
- [ADR-0084](../reference/decisions/0084-a-sandboxs-only-network-leads-to-the-custodian.md): `jr2 up` installs the
  Custodian, its uplink and its resolver, installs the prerequisites of the Fence, and checks the Fence
- [ADR-0085](../reference/decisions/0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md):
  `jr2 cluster init` installs Kata Containers, `jr2 up` finds the Isolation case, and `jr2 up` applies the admission
  policy of Docker access
