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
    - **Fence**: the NetworkPolicies of the namespace
    - **ServiceMonitor**: when the config sets `metrics.serviceMonitor`
    - **Instance Custodian**: when an Agent is Menu-only, an Effect runs there, or a Hook needs it
    - **Repo cache**: when a Machine has a Sandbox
  - ↓ the Orchestrator asks for each Workspace · ↑ the operator composes its pods
  - **jr2-system**: one for each cluster
    - **operator**: composes the Custodian and the Sandbox of each Workspace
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
agent-sandbox makes the pod of the Sandbox. For all the parts of the cluster, see [Architecture](architecture.md).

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
   It gives a warning for an [Egress list](../reference/glossary.md#egress-list) of `["*"]`, and for each `*.` entry. It
   refuses a [guest harness](../reference/glossary.md#guest-harness) on an Agent with `workspace: "none"`, one with a
   model whose provider does not use the API Anthropic Messages, and one whose models are not all on the provider of the
   Agent's model. Then `jr2 up`, and not `jr2 check`, names each Agent with a guest harness. It also warns that while a
   Turn of such an Agent is open, Workspace code in its Sandbox can act as that Agent.
4. It makes the Assembly from the folder, and calculates its hash. See [The Assembly](#the-assembly).
5. It checks the Kubernetes version of the cluster.
6. It checks that the namespace is this Instance's. It reads the nodes, for their platforms and for the
   [Sandbox nodes](../reference/glossary.md#sandbox-node). When a Machine has a Sandbox, it reads from the API which
   nodes have Kata Containers with jr2's handler, and it reads agent-sandbox and jr2's admission policy of it,
   `jr2-sandbox-created-once`. `jr2 up` installs no Kata: [`jr2 cluster init`](../reference/cli.md#cluster-init)
   installs it, after its own question. `jr2 up` refuses a Kata that jr2 did not install and that has no handler of
   jr2's. It refuses an agent-sandbox of another owner that does not serve what jr2 writes on each Sandbox. See
   [The lifecycle controller](#the-lifecycle-controller). When a Machine has a Workspace with
   [Docker access](../reference/glossary.md#docker-access) and the cluster has no admission policy
   `jr2-sandbox-privileged`, it lists that policy. Before it uses a namespace for the first time, or installs
   agent-sandbox or the policy of Docker access, it asks you one question.
7. It applies the namespace, with the Pod Security level `restricted`. When a Workspace has a User Container or a Docker
   daemon with no split of the Size, it then checks that the cluster keeps pod-level resources. When a Machine has a
   Workspace with Docker access, it applies the policy `jr2-sandbox-privileged`, which refuses a Sandbox pod with a
   privileged container that does not run on jr2's Kata.
8. It finds the platforms of the nodes, and it decides the address of each image.
9. When a Machine has a Sandbox, it finds the [Isolation case](../reference/glossary.md#isolation-case). A short pod
   with no privilege reads each Sandbox node: whether it has KVM, the size of its `/dev/shm`, and the vsock listeners of
   the node's network. Then a trial pod on jr2's RuntimeClass runs on each node with jr2's Kata. It installs no Kata: a
   Sandbox node that has KVM and no Kata is left out, and its line names `jr2 cluster init`. It prints the Isolation
   case at each converge: a Sandbox runs on a kernel of its own, or, as a warning, each Sandbox shares the kernel of its
   node. When a Sandbox runs on a kernel of its own, it also names each live Sandbox that still uses the kernel of its
   node, because it started before Kata was there. It names each node that it leaves out, and why. In the case of the
   node's kernel, it refuses each Machine with Docker access. A node that has KVM where Kata cannot run stops the
   converge, with the node, the cause and the fix, and so does a node whose `/dev/shm` cannot hold the memory of one VM.
   It also checks `sandbox.vsock` (default `"isolated"`), runs the vsock-isolation trial when needed, and prints the
   vsock state of each Sandbox node. On a kind node, it does not hold `sandbox.vsock`: it warns, and does not refuse.
   Then it prints the Sandbox nodes, and warns when no node has room for a Size. When a Machine names a
   [Node class](../reference/glossary.md#node-class), these checks also include the nodes of that class, and the class
   has a line of its own. `jr2 up` compares a Size only with the nodes where its Sandbox can run.
10. It builds the Sandbox Images.
11. It makes the values of the Secrets, and checks each Secret that the config names but that `jr2 up` does not write.
    It writes the converged facts of the Assembly: for each Workspace, its Size, its images, its Egress list and the
    names of its secrets. The operator reads them when it composes a Workspace. For a Workspace with Docker access, two
    server-side dry runs check that the namespace permits a privileged container on jr2's RuntimeClass, and that the
    policy `jr2-sandbox-privileged` refuses one without it.
12. It applies the NetworkPolicies of the namespace: the Fence denies all traffic of each Sandbox and each
    [Command pod](../reference/glossary.md#command-pod) before the first such pod, and the operator later writes the
    policy of each pair. When a Machine has a Sandbox, it then checks the Fence. A short pod of the role of a Sandbox,
    on jr2's RuntimeClass when the Sandboxes run on Kata, dials the metadata address, the API server, the DNS of the
    cluster, and public IPv4 and IPv6 addresses over TCP and UDP. It dials from its first instant and for 5 seconds.
    Each Node class that a Machine names has a check of its own, at the same time. Where there is no Sandbox node now,
    `jr2 up` does not check, and gives a warning. When one target answers, `jr2 up` refuses to converge and names the
    CNI as the likely cause. It installs no CNI.
13. It checks each model that an Agent uses: a [check pod](../reference/glossary.md#check-pod), made as a
    [Custodian](../reference/glossary.md#custodian) is made, asks the provider for one tool call for each model, as a
    Turn calls it. Until each check passes, `jr2 up` writes nothing else that the Instance or the operator reads. The
    pod has up to 5 minutes to start, and each model has up to 6 minutes. `jr2 up` writes each model's result as it
    comes. With `--skip-provider-preflight`, no pod checks the models, and `jr2 up` writes a warning that names each
    model that it did not check. For an Agent with a guest harness, the pod finds the models that its `extraModels`
    gives, with the catalog of the Harness, and checks each one. The same pod asks each remote MCP server that an Agent
    names for its tools. `jr2 up` refuses an allowlisted tool that the server does not list, and a server that refuses
    the token. The flag skips this check too.
14. It applies the operator. When a Machine has a Sandbox, it then installs agent-sandbox, or uses the agent-sandbox of
    another owner, and applies `jr2-sandbox-created-once`. For a Repo with an ssh url, it asks where the deploy key
    comes from.
15. It applies the Secrets, the converged facts and the Orchestrator, and waits for the rollout. When the Machines need
    them, it also applies the Repo cache and the [Instance Custodian](../reference/glossary.md#instance-custodian), and
    waits for them.
16. It publishes the Assembly to the Orchestrator. When the Orchestrator already has this Assembly, it publishes
    nothing. Then, when the config sets `metrics.serviceMonitor`, it applies the ServiceMonitors.
17. It removes the images that nothing uses now.

`jr2 up` says `converged` only when each pod that it rolled out runs the image that it expected. The labels and the
records that `jr2 up` writes help it to skip work. They do not prove that the cluster is correct. The pods do.

The Machines decide some parts. When no registered Machine makes a Sandbox, `jr2 up` builds no Sandbox Image, runs no
Repo cache and does not check the Fence. When no Agent has `workspace: "none"`, no Effect runs in the Instance Effector
and no Hook needs it, there is no Instance Custodian. When the Machines stop using the Instance Custodian, `jr2 up`
removes it from the namespace. When they stop using the Repo cache, `jr2 up` removes it after the last Sandbox is gone,
because a run that still runs keeps its Sandbox. The Orchestrator keeps the Isolation case of an earlier converge when
`jr2 up` does not find the case, so a Sandbox of a run that still runs never gets a lower case. The image sweep removes
a Sandbox Image that nothing names.

## The images

Each image that a converge uses is one of these kinds:

| Image                                                 | Who owns it | What `jr2 up` does                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Kit image](../reference/glossary.md#kit-image)       | jr2         | It builds nothing. The cluster pulls `jr2-orchestrator` and `jr2-operator` at the tag of the Kit version. When the Machines need them, it also pulls the images of a Custodian (`jr2-harness`, `jr2-proxy`, `jr2-effector`), of a Sandbox (`jr2-guest`, and `jr2-sandbox` when the Instance has no `images/default`), `jr2-repo-cache`, and `jr2-dockerd` when a Machine has Docker access. |
| [Pinned image](../reference/glossary.md#pinned-image) | Upstream    | It builds nothing. The cluster pulls the image of the agent-sandbox controller by its tag and its digest. The images of kata-deploy are pulled the same way, when `jr2 cluster init` installs Kata.                                                                                                                                                                                         |
| Sandbox Image, from a `file:` URL                     | You         | It builds the folder that a [`workspace()`](../reference/authoring-surface/workspace.md) names, and the `images/default/` folder that [`jr2 init`](../reference/cli.md#init) writes.                                                                                                                                                                                                        |
| Sandbox Image, from a registry                        | You         | It builds nothing. The cluster pulls the image.                                                                                                                                                                                                                                                                                                                                             |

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
time, and the converged facts of each Assembly that nothing holds. It asks the Repo cache to remove each Repo that no
held Assembly binds and that no Custodian asked for in the last 7 days, by default. `--repo-ttl` changes the time.
`jr2 gc --dry-run` shows what it would remove, and removes nothing.

`jr2 down` deletes the namespace of the Instance. The runs, the store of the runs and the Sandboxes go with it.
`jr2 down --all` also removes the operator, jr2's admission policies, and the agent-sandbox that jr2 installed. It keeps
that agent-sandbox while the cluster has a Sandbox of another owner. [Clean up](../guides/clean-up.md) tells what it
keeps and why.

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
- `jr2 up` writes NetworkPolicies in the namespace of the Instance, and installs no CNI. When a Machine has a Sandbox,
  it refuses to converge while the CNI of the cluster does not enforce the Fence from the first packet of a pod.
- `jr2 up` installs no Kata and changes no node for Kata. [`jr2 cluster init`](../reference/cli.md#cluster-init)
  installs Kata on each node that has KVM, after it asks, and `jr2 cluster remove` removes it. `jr2 up` never changes a
  Kata. It refuses a node of jr2's Kata where Kata cannot run, and a Kata of another owner that has no handler of jr2's.
  A Sandbox node that has KVM and no Kata is left out, and the line names `jr2 cluster init`. A node with no KVM is not
  a refusal: the Sandboxes then share the kernel of the node, and `jr2 up` prints a warning at each converge.
- When a Machine has a Sandbox, `jr2 up` installs agent-sandbox and `jr2-sandbox-created-once` after the same question,
  or uses the agent-sandbox of another owner. It never changes an agent-sandbox that it did not install, and refuses one
  that does not serve what jr2 writes on each Sandbox.
- When the config sets `metrics.serviceMonitor`, `jr2 up` writes a ServiceMonitor for the Orchestrator, and one for the
  operator when it converges the operator. It refuses a cluster that has no ServiceMonitor CRD, and then it applies
  nothing. When the config does not set it, `jr2 up` deletes the ServiceMonitor of the Orchestrator that it wrote
  before.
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
- [ADR-0084](../reference/decisions/0084-a-sandboxs-only-network-leads-to-the-custodian.md): `jr2 up` writes the
  NetworkPolicies of the Fence, and checks the Fence
- [ADR-0085](../reference/decisions/0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md):
  `jr2 cluster init` installs Kata Containers, `jr2 up` finds the Isolation case, and `jr2 up` applies the admission
  policy of Docker access
