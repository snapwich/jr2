---
title: Architecture
description: What runs on your computer, in the cluster and in a Sandbox, and which part does what.
---

Most parts of an [Instance](../reference/glossary.md#instance) run in one Kubernetes namespace. The
[Orchestrator](../reference/glossary.md#orchestrator) runs your [Machines](../reference/glossary.md#machine). A
[Harness](../reference/glossary.md#harness) runs each [Agent](../reference/glossary.md#agent)'s
[Turn](../reference/glossary.md#turn). The [Custodian](../reference/glossary.md#custodian) holds the credentials that
the Harnesses use, and it is the only way out of each [Sandbox](../reference/glossary.md#sandbox). An
[Effector](../reference/glossary.md#effector) runs each `http` and `push` [Effect](../reference/glossary.md#effect),
each `command` that names an [Effect secret](../reference/glossary.md#effect-secret), and each `dispatch` to a different
Orchestrator. agent-sandbox runs the pod of each Sandbox that the Orchestrator composes. It is a controller of the
Kubernetes community. jr2's operator keeps the [Repo](../reference/glossary.md#repo) resources. One copy of each serves
the whole cluster. The Repo cache keeps a copy of each Repo on each node that needs it. This page tells where each part
runs and what it does.

## Why the parts are separate

An Agent that works on a Repo runs code. Its [Working tools](../reference/glossary.md#working-tools) give it a shell.
With the shell, it can run each program of its image on the files in `/work`. It can also connect out of its Sandbox, to
the names that the Custodian permits. Thus jr2 puts each thing that the Agent must not touch in a different place:

- The control of a run is in the Orchestrator. An Agent cannot change its own Machine. It can only pick from its
  [Menu](../reference/glossary.md#menu), and the Orchestrator decides what each pick does.
- Each [Workspace](../reference/glossary.md#workspace) has its own Sandbox: a pod with its own filesystem, network and
  processes. Agents in two Workspaces share no files and no ports. Where a node has KVM, the pod of each Sandbox runs in
  a Kata Containers VM, with a kernel of its own. Thus a bug in a kernel does not give the node to the code in the
  Sandbox. The [Isolation case](../reference/glossary.md#isolation-case) of the Instance tells which.
  [Workspaces](workspaces.md) tells more.
- The only network of a Sandbox is its [Fence](../reference/glossary.md#fence). All that the Sandbox sends arrives at
  the Custodian, which is outside every Sandbox. The [Instance Harness](../reference/glossary.md#instance-harness) is
  behind a Fence too. The Custodian carries only what the [Egress list](../reference/glossary.md#egress-list) permits.
- The credentials are in places in which the Agent executes nothing: the Custodian, the Effector and the Repo cache. The
  exception is the [Sandbox Effector](../reference/glossary.md#sandbox-effector) of a Sandbox with rootful
  [Docker access](../reference/glossary.md#docker-access) ([Secrets and trust](secrets-and-trust.md#docker-access)).
  [Secrets and trust](secrets-and-trust.md) tells how.
- The Harness holds one secret value, with which it sends the picks. Each program that it starts runs confined with
  Landlock, so the code of an Agent cannot read that value. A Sandbox with rootful Docker access is the exception
  ([Secrets and trust](secrets-and-trust.md#docker-access)).

## What runs where

::: diagram layers What runs where, from your computer to the world outside the cluster

- **You**: your computer, where no part of a run executes
  - jr2 CLI
  - **Console**: in a browser
  - **Assistant**: writes your Machines
- ↓ the HTTP API, through a port forward
- **the cluster**
  - **Instance**: in the namespace of the Instance, one of each
    - **Orchestrator**: runs your Machines, and keeps each run
    - **Instance Harness**: runs the Turns of the Menu-only Agents
    - **Custodian**: holds the Held secrets, and decides all traffic out of each Sandbox
    - **Instance Effector**: runs the Effects that read no Worktree file, and checks a Hook's signature
    - **Repo cache**: one pod on each Sandbox node
  - ↓ a Turn, an Effect · ↑ Sandbox → Custodian: all traffic, through the Fence · ↓ the Repo cache gives each Repo
  - **Sandbox**: one pod for each Workspace, in the same namespace
    - **Harness**: runs the Turns of the Agents that work on a Repo
    - **Sandbox Effector**: runs the Effects that work on the Worktree
    - **User Container**: when the Workspace names one
    - **Docker daemon**: when the Workspace has Docker access
  - ↑ agent-sandbox makes the pod of each Sandbox
  - **agent-sandbox-system**: one for each cluster
    - **agent-sandbox**: makes each Sandbox pod, and removes it when its Lease lapses
  - **jr2-system**: one for each cluster
    - **operator**: keeps the Repo resources
- ↓ the Custodian calls the model provider · ↓ the Repo cache fetches from the git host
- **Outside**: what the work uses
  - model provider
  - git host

:::

The Instance Harness, the [Instance Effector](../reference/glossary.md#instance-effector), the Repo cache and the
Sandbox Effector exist only when a Machine of the Instance needs them. The sections below tell when. No Service routes
to a Sandbox or to the Instance Harness, and neither has an address on the network of the cluster. The Orchestrator
reaches each of them through the uplink of the Custodian.

A Sandbox pod can also have a [User Container](../reference/glossary.md#user-container), when its `workspace()` names
one. It runs its own image, and it mounts `/work`, with each [Worktree](../reference/glossary.md#worktree), read-write.
A Sandbox pod with Docker access also has the container `dockerd`, from the
[Kit image](../reference/glossary.md#kit-image) `jr2-dockerd`, which runs the Docker daemon and each container that it
starts. [Workspaces](workspaces.md) tells more.

## On your computer

The [jr2 CLI](../reference/glossary.md#jr2-cli) runs on your computer, in the Instance folder. The
[Assistant](../reference/glossary.md#assistant) works there too, and writes Machines and config in that folder. Nothing
of a run executes on your computer.

[`jr2 up`](../reference/cli.md#up) reads the folder and converges the cluster of the current kubectl context.
[Converge](converge.md) tells what it makes. By default, each other command that talks to the Orchestrator, such as
[`jr2 run`](../reference/cli.md#run), reads the Instance token from the cluster. Then it opens a `kubectl port-forward`
to the Orchestrator's Service, for the life of the command. The [global options](../reference/cli.md#global-options)
tell how to give a URL and a token instead. The CLI keeps no local state about the cluster.

The [Console](../reference/glossary.md#console) is a page that the Orchestrator serves. You open it in a browser,
through a port forward that you start. It draws the Machine of each live run, and marks a run that started on an older
[Assembly](../reference/glossary.md#assembly). With the credential of a [Caller](../reference/glossary.md#caller), it
shows the open [Gates](../reference/glossary.md#gate) that you can answer. With the credential of a Caller that has
`read`, it also lists the ended runs, and shows the [Conversations](../reference/glossary.md#conversation) of the Agents
in a drawer at the bottom. [Open the Console](../guides/open-the-console.md) gives the commands.

The `jr2 workspace` commands do not talk to the Orchestrator. They read the Sandbox resources of agent-sandbox with your
kubectl credentials, and open a shell in a Sandbox pod, or a forward that goes through `kubectl exec`. Thus they work
when the Orchestrator is down.

## The Orchestrator

The Orchestrator is one pod for each Instance (`replicas: 1`), with the Service `jr2-orchestrator` on port 4000. It
hosts all the [Workflows](../reference/glossary.md#workflow) of the Instance and many runs of each Workflow. It keeps
the snapshot of each run on its own volume, so a run continues after a restart. It also keeps there the conversation of
each Agent, which each Harness sends during the Turn. [Durable runs](durable-runs.md) tells how, and for how long.

The pod runs the `jr2-orchestrator` Kit image, which holds no code of yours. The Orchestrator loads your Workflows and
your config from the Assembly that `jr2 up` publishes to it, and it keeps each Assembly on its volume.
[Converge](converge.md#the-assembly) tells how.

The Orchestrator does these things:

- It runs each Machine as an [xstate](https://xstate.js.org) actor, and holds the state of each run.
- It serves the HTTP API that the CLI, the Console, the other Callers, the [Hooks](../reference/glossary.md#hook) and
  the Custodian call. See the [HTTP API](../reference/http-api.md).
- It sends each Turn to a Harness, and judges each pick that comes back.
- It composes the whole pod of a Sandbox, and writes it in a Sandbox resource when a run enters a Workspace. Then it
  watches the Sandbox resource and its pod until the Workspace ends.
- It sends each Effect to the place where it runs. It runs a `dispatch` with no target itself: the Effect starts a run
  of a Workflow of the same Instance.

The Orchestrator does no work of an Agent. It runs no model and no Working tools. That work runs in the pods that the
cluster places.

To isolate two sets of Workflows, use two Instances. Each Instance has its own namespace and its own Orchestrator.

## The Harness

The Harness is jr2's own server for the Turns of Agents. It speaks to the model provider. It gives the model the Agent's
Working tools, its [MCP tools](../reference/glossary.md#mcp-tools) and its Menu. It executes each Working tool that the
model calls, and sends each pick through the Custodian. It is the MCP client of the Agent: it calls each MCP tool on its
server, a remote one through the Custodian, or a stdio one that it starts. In both placements, each call of the Harness
to the model, to an MCP server and to the Orchestrator goes through the Fence, as the traffic of a tool does. Each
program that a Working tool starts runs confined with Landlock, and so does each stdio MCP server. The Harness holds no
Agents of its own. Each Turn brings the Agent's definition with it. [Agents and Turns](agents-and-turns.md) tells what
happens in a Turn.

The Harness has two placements:

- **In each Sandbox.** The Harness is the primary container of the Sandbox pod, named `harness`. It runs in the
  [Sandbox Image](../reference/glossary.md#sandbox-image), and jr2 mounts the Harness into the pod at `/opt/jr2`. Thus
  the Working tools of the Agent reach the tools of that image. Each Agent that works on a Repo has its Turns here: one
  Harness serves all the Agents of the Sandbox.
- **As the Instance Harness.** The Instance Harness is one StatefulSet for each Instance, `jr2-instance-harness`. Each
  Turn of a Menu-only Agent (`workspace: "none"`) runs here. Its pod has a Harness and no Worktree, and it is behind a
  Fence, as a Sandbox is, on a [Sandbox node](../reference/glossary.md#sandbox-node). Its Egress list has no entry of
  yours: it reaches the hosts of its [Held secrets](../reference/glossary.md#held-secret), the hosts that `jr2 up`
  requires an entry for, and the control routes of jr2. It holds [Stand-ins](../reference/glossary.md#stand-in) as the
  Harness of a Sandbox does. It runs no program of an Agent, so its Agents can use only remote MCP servers. It keeps
  each conversation on its volume while a run can continue it. `jr2 up` converges it when a Machine of the Instance has
  a Menu-only Agent.

A Harness answers only the Orchestrator. The Orchestrator sends a bearer token on each call, and the Harness accepts no
call without it, except its health check. No Harness has an address on the network of the cluster. The Orchestrator
reaches each Harness through the uplink of the Custodian, and the uplink accepts such a connection only from the
Orchestrator.

## The Custodian

Each Instance has one Custodian, outside every Sandbox. The Sandboxes and the Instance Harness use it. The Agent
executes no code in it. It does three things:

- It decides all traffic out of each Sandbox. The Fence brings each connection and each DNS query of a Sandbox to the
  Custodian, whatever address the Sandbox dialed. The Custodian carries a connection only to a name that the Egress list
  of that Sandbox permits, and it refuses all else, with a reason. [Workspaces](workspaces.md#the-network-of-a-sandbox)
  tells how.
- It carries six kinds of call from a Harness to the Orchestrator: the Menu reads, the picks, the polls for the answer
  to a pick, the reports that a step boundary gave its notices to the model, the batches of the conversation's entries,
  and the fetch asks. It sends the first five with the control token of the Sandbox, and the fetch asks with its fetch
  token. These six routes are all that it forwards. It refuses all other routes. The Harness sends them to a name of
  jr2's own, which the Custodian answers. The Custodian refuses a request for the first five that does not have the
  control Stand-in.
- It holds the Held secrets of each Harness, such as a model API key or the token of an MCP server. It puts the value
  into the requests that go to the hosts of each Held secret.

The Custodian has one set of rules for each Sandbox. The Orchestrator writes them when it makes the Sandbox, and the
Custodian loads them with no restart. `jr2 up` writes the rules of the Instance Harness and of the check pod of its
provider check. A Harness pod starts its work only when its rules are live. A Sandbox with no rules reaches nothing. The
Custodian runs as one pod on each Sandbox node. While the pod of a node is down, no Sandbox on that node reaches
anything, and no Turn there can call its model.

The Custodian runs Envoy, from a [Pinned image](../reference/glossary.md#pinned-image). The Fence of each Sandbox node
ends at the uplink of the Custodian on that node. The uplink gives each connection to the Custodian and each DNS query
to its resolver, and it drops all other traffic. `jr2 up` converges the Custodian, the uplink and the resolver. Each
Instance has a range of 128 VLANs on the bridge of each node, which `jr2 up` claims and `jr2 down` gives back, so the
Sandboxes of two Instances cannot reach each other. [Secrets and trust](secrets-and-trust.md) tells how the Custodian
holds a credential.

## The Effector

The Effector runs each `http`, `mcp` and `push` Effect, each `command` that names an Effect secret, and each `dispatch`
that names a target. Thus a credential that an Effect uses stays out of the Harness container. The Effector is jr2's own
program. It runs in a container in which the Agent executes nothing, except in a Sandbox with rootful Docker access
([Secrets and trust](secrets-and-trust.md#docker-access)). [Effects](effects.md) tells which Effect runs where. It has
two placements:

- **The Sandbox Effector** is a container in a Sandbox pod, named `effector`. It mounts `/work` read-only. It runs a
  `push`, an `http` Effect whose body is a Worktree file, and a `command` that names an Effect secret. Its image is the
  Sandbox Image, unless the `workspace()` names a different image.
- **The Instance Effector** is one pod for each Instance, `jr2-instance-effector`. It runs each `http` Effect that reads
  no Worktree file, each `mcp` Effect, and each `dispatch` that starts a run on a different Orchestrator. It holds the
  token of each MCP server that an `mcp` Effect calls, and the Caller token for that Orchestrator, as Effect secrets. It
  also serves the Hooks: it holds the secret of each Hook that checks a signature with a shared secret (`mac`) and
  checks the signature, and it sends the follow-up of a kind that posts one, such as the reply to a Slack click. It runs
  in the `jr2-harness` Kit image. It is on the network of the cluster, not behind a Fence: it holds the values, and it
  runs no program of an Agent.

A Sandbox Effector exists only when a Machine of the Instance puts an Effect there. The Instance Effector exists only
when a Machine puts an Effect there or a Hook needs it. A `command` that names no Effect secret does not use an
Effector. It runs in the Harness container of its Sandbox, with the same tools and access as the Agent, and confined in
the same way.

The Orchestrator signs each request that it sends to an Effector, and the Effector signs each answer. The Orchestrator
only asks, and the Effector holds the credentials.

## agent-sandbox

agent-sandbox is the lifecycle controller of each Sandbox. It is a project of the Kubernetes community
(kubernetes-sigs), not a part of jr2. One copy serves the whole cluster. It runs in the namespace
`agent-sandbox-system`, and each Instance on the cluster shares it. `jr2 up` installs its core release, v1.0.12, when a
Machine of the Instance has a Sandbox. When the cluster has an agent-sandbox of another owner, `jr2 up` uses it as it
is. [Converge](converge.md#the-lifecycle-controller) tells how.

The Orchestrator writes one Sandbox resource of agent-sandbox for each Sandbox. The resource holds the whole pod: its
containers, its [Size](../reference/glossary.md#size), its place on the Fence, its mounts and its labels. agent-sandbox
makes that pod and changes nothing in its spec. It adds only its own label, two annotations and its owner reference. It
makes no Service. agent-sandbox knows nothing about Agents, Turns or Worktrees. The Orchestrator does that work after
the pod is ready.

The Orchestrator watches each Sandbox resource and its pod, and reads each fact of the pod from the pod itself. It
records the UID of the first pod on the Sandbox resource. When that pod is gone or has ended, or a pod with a different
UID has the name, the Orchestrator marks the Sandbox `Lost`. An admission policy of jr2, `jr2-sandbox-created-once`,
refuses a second pod for a Sandbox. A new pod would start with an empty `/work`, so it could continue nothing.

Each renewal of the [Lease](../reference/glossary.md#lease) moves the time at which agent-sandbox deletes the Sandbox
resource to 30 minutes after the renewal. The pod goes with the resource. Thus agent-sandbox removes a Sandbox when its
Lease lapses, for example after the Orchestrator stopped for longer than the Lease allows.
[Workspaces](workspaces.md#lease-and-continuity) tells how the Lease works.

## The operator

The operator is jr2's Kubernetes operator. One copy serves the whole cluster: it runs in the namespace `jr2-system`, and
each Instance on the cluster shares it. By default, `jr2 up` converges it. With `operator.manage: false`, you run it
yourself.

The operator keeps one custom resource, the **Repo**. A Repo names one git repository that the Repo cache keeps. The
operator makes no pod. Its image also runs the Repo cache and the DaemonSet `jr2-fence-node`.

## The Repo cache

The Repo cache keeps one bare clone of each Repo on each node that needs it. It is a DaemonSet, `jr2-repo-cache`, in the
namespace of the Instance. It has one pod on each Sandbox node. `jr2 up` converges it when a Machine of the Instance
uses a Sandbox. When each Sandbox uses the kernel of its node, each pod also checks that this kernel has Landlock. On a
node without Landlock, the pod is not ready, and `jr2 up` names that node and refuses to converge. When a Sandbox runs
on a kernel of its own, `jr2 up` runs a short pod on jr2's RuntimeClass on each Sandbox node at each converge. That pod
reads the kernel of the VM. `jr2 up` refuses a node whose VM has Landlock below ABI 3, a seccomp mode other than 2, or a
folder that is not a block device.

The pod of a Sandbox mounts the cache of each of its Repos, read-only, at `/repos`. The source of the mount on the node
is a read-only view of the folder of the Instance. Thus code in the Sandbox cannot make it writable, also as root in a
VM. The clone in the Sandbox gets its objects from that cache. A `git fetch origin` in the Sandbox asks the Repo cache
for a fetch. Then the Repo cache fetches from the host of the Repo, with the clone credential of the cluster. Thus the
Harness container needs no git credential to fetch.

The pod of a Sandbox that mounts a Repo has a readiness gate, `jr2.dev/repos`. The Repo cache on the node of the pod
sets it when each Repo of the pod is on the node. The first fetch of each Repo since the pod was made must also have
ended. When that fetch fails, the pod starts with the older copy. Until then, the pod is not ready. The Repo cache sets
the gate through the status of the pod. An admission policy of jr2, `jr2-repo-gate`, permits it to change only that
condition, and only on the pod of a Sandbox.

### Large files in the Repo cache

The Repo cache also keeps the Git LFS objects of each Repo, beside its bare clone. It gets only the objects that a pod
asks for, never the full history. A `git checkout` in the Sandbox asks for its large files on the path of a fetch: the
Custodian, the Orchestrator, then the Repo cache. The Repo cache then gets them from the LFS server, with the clone
credential. A large file in the cache goes when the cache of its Repo goes.

The `.lfsconfig` file at the base of the [Binding](../reference/glossary.md#binding) names the LFS server. The
Orchestrator gives that base from the run's Binding. The pod sends no base, and the Orchestrator reads no base in an ask
from a pod. When two [Repo Slots](../reference/glossary.md#repo-slot) bind one Repo on two bases, the first slot's base
names the server for the Repo cache. A push reads `.lfsconfig` at the Binding's base of its own slot. The Repo cache
accepts only these servers:

- an `https://` or `http://` server,
- an ssh server on the host of an ssh Repo url, so that the ssh key never goes to a different host,
- a `file://` server for a `file://` Repo.

An ssh LFS server can speak the pure SSH protocol of Git LFS (`git-lfs-transfer`), or give the url of an http(s) LFS
server through `git-lfs-authenticate`. The Repo cache tries `git-lfs-transfer` first, as git-lfs does by default. When
the server does not speak it, the Repo cache uses `git-lfs-authenticate`.

The token goes only to the origin of the Repo: its scheme, its host and its port. Thus:

- An LFS server on the origin of the Repo gets the token.
- An LFS server on a different origin gets no token, also after a redirect. A public server works. A private server
  fails with the error of git-lfs.
- The batch answer of the LFS server gives a URL for each object. A URL on the origin of the Repo can get the token,
  after a 401, as git-lfs gives it. A URL on a different origin, such as the object store of GitHub, gets only the
  headers that the batch answer gives.

The LFS server cannot change what a file holds, because git-lfs checks each object against its oid. A `push` uploads its
large files with the push credential, by the same rules
([Push and sign a branch](../guides/push-and-sign-a-branch.md#push-large-files)).

## Rules

- An Instance has exactly one Orchestrator, and the Orchestrator always runs in the cluster.
- A namespace holds one Instance. `jr2 up` refuses a namespace that a different Instance owns.
- By default, the CLI reaches the cluster of the current kubectl context. Kubernetes RBAC decides who can read the
  Instance token.
- A Harness accepts a call only from the Orchestrator, with the bearer of its own pod. Only its health check needs no
  bearer.
- The Agent executes code only in the Harness container, and in the containers of the Docker daemon of a Workspace with
  Docker access. With rootful Docker access, it can also execute in each other container of the Sandbox pod: the User
  Container and the Sandbox Effector ([Secrets and trust](secrets-and-trust.md#docker-access)). It never executes in the
  Custodian or in the Instance Effector.
- A Sandbox reaches only the Custodian. It reaches no other Sandbox, no node, no pod and no Service of the cluster.
- In the Harness container, each program that the Harness starts runs confined. It cannot read what the Harness holds.
  With rootful Docker access, a container that it starts can.
- The kernel that runs the code of each Sandbox needs Landlock. `jr2 up` refuses to converge while that kernel has none
  on a Sandbox node.
- The Orchestrator composes the pod of each Sandbox. agent-sandbox makes the pod and changes nothing in its spec.
- The Orchestrator reads each fact of a pod from the pod itself. It judges a Sandbox `Lost` by the UID of the pod.
- A Sandbox has one pod for its life. A lost pod is never made again: `jr2-sandbox-created-once` refuses a second pod.

## Read next

- [Open the Console](../guides/open-the-console.md)
- [Look inside a Sandbox](../guides/look-inside-a-sandbox.md)
- [Watch a run](../guides/watch-a-run.md)
- [Workspaces](workspaces.md), [Secrets and trust](secrets-and-trust.md) and [Converge](converge.md)
- The [HTTP API](../reference/http-api.md) and the [`operator`](../reference/config.md#operator) and
  [`sandbox`](../reference/config.md#sandbox) fields of `jr2.config.ts`
- [ADR-0001](../reference/decisions/0001-agent-sandbox-runs-a-sandboxs-pod-the-orchestrator-composes-the-pod-and-judges-it.md),
  [ADR-0005](../reference/decisions/0005-sandbox-pod-composition.md),
  [ADR-0008](../reference/decisions/0008-orchestrator-as-deployed-app.md),
  [ADR-0013](../reference/decisions/0013-the-agent-reaches-its-machine-through-a-container-it-cannot-read.md),
  [ADR-0019](../reference/decisions/0019-one-converging-command-against-the-current-context.md),
  [ADR-0021](../reference/decisions/0021-workspace-continuity-is-a-lease-that-answers-back.md),
  [ADR-0031](../reference/decisions/0031-menu-only-agents-run-on-the-instance-harness.md),
  [ADR-0051](../reference/decisions/0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-on-the-node.md),
  [ADR-0053](../reference/decisions/0053-a-fetch-inside-the-pod-asks-the-node-cache-and-the-cache-asks-the-remote.md),
  [ADR-0058](../reference/decisions/0058-a-harness-answers-the-orchestrator-alone.md),
  [ADR-0059](../reference/decisions/0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md),
  [ADR-0063](../reference/decisions/0063-the-orchestrator-watches-the-cluster.md),
  [ADR-0068](../reference/decisions/0068-an-effector-holds-an-effects-secrets-and-signs-its-wire.md),
  [ADR-0076](../reference/decisions/0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md),
  [ADR-0077](../reference/decisions/0077-jr2-requires-landlock-in-the-kernel-that-runs-workspace-code.md),
  [ADR-0084](../reference/decisions/0084-a-sandboxs-only-network-leads-to-the-custodian.md) and
  [ADR-0085](../reference/decisions/0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)
