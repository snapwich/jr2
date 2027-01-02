---
title: Architecture
description: What runs on your computer, in the cluster and in a Sandbox, and which part does what.
---

Most parts of an [Instance](../reference/glossary.md#instance) run in one Kubernetes namespace. The
[Orchestrator](../reference/glossary.md#orchestrator) runs your [Machines](../reference/glossary.md#machine). Each
[Workspace](../reference/glossary.md#workspace) is two pods: a [Sandbox](../reference/glossary.md#sandbox), where the
[Agents](../reference/glossary.md#agent) work, and a [Custodian](../reference/glossary.md#custodian), which holds jr2's
own programs for that Sandbox. In the Custodian, a [Harness](../reference/glossary.md#harness) runs each Agent's
[Turn](../reference/glossary.md#turn), an [Effector](../reference/glossary.md#effector) runs each
[Effect](../reference/glossary.md#effect) that holds a secret, and `proxy` holds the credentials of the work and is the
only way out of the Sandbox. jr2's operator composes the two pods, and agent-sandbox runs the pod of the Sandbox. A
function of your Workflow, a [Script](../reference/glossary.md#script) or a [Query](../reference/glossary.md#query),
runs in a pod of its own. The Repo cache keeps a copy of each [Repo](../reference/glossary.md#repo). This page tells
where each part runs and what it does.

## Why the parts are separate

An Agent that works on a Repo runs code. Its [Working tools](../reference/glossary.md#working-tools) give it a shell.
With the shell, it can run each program of its image on the files in `/work`. It can also connect out of its Sandbox, to
the names that the Custodian permits. Thus jr2 puts each thing that the Agent must not touch in a different place:

- The control of a run is in the Orchestrator. An Agent cannot change its own Machine. It can only pick from its
  [Menu](../reference/glossary.md#menu), and the Orchestrator decides what each pick does.
- Each Workspace has its own Sandbox: a pod with its own filesystem, network and processes. Agents in two Workspaces
  share no files and no ports. Each Sandbox also runs on a kernel of its own, unless the admin of the cluster accepted
  less. Thus a bug in a kernel does not give the node to the code in the Sandbox.
  [Workspaces](workspaces.md#the-kernel-of-a-sandbox) tells more.
- jr2 keeps no program and no secret of its own in a Sandbox, other than the
  [guest agent](../reference/glossary.md#guest-agent). The guest agent holds no secret, and it decides nothing. Thus
  [Workspace code](../reference/glossary.md#workspace-code) can be root in the Sandbox and get no key of jr2's. While a
  Turn of a [guest harness](../reference/glossary.md#guest-harness) is open, the Sandbox holds that Turn's token, which
  `proxy` takes only for the Turn's models and replaces with the model key
  ([Secrets and trust](secrets-and-trust.md#the-keys-and-the-tokens)).
- The Harness, the Effector and `proxy` are in the Custodian, outside the Sandbox. The Harness holds no secret, only
  [Stand-ins](../reference/glossary.md#stand-in). The Effector holds the
  [Effect secrets](../reference/glossary.md#effect-secret), and `proxy` holds the
  [Held secrets](../reference/glossary.md#held-secret). [Secrets and trust](secrets-and-trust.md) tells how.
- The function of a Script or of a Query runs neither in the Orchestrator nor in the Sandbox. It is your code, and it
  reads text that an Agent or a service wrote. Thus its pod holds no secret and has no network, and only the
  Orchestrator connects to it.
- The only network of a Sandbox is its [Fence](../reference/glossary.md#fence): the Sandbox can send to its own
  Custodian and to nothing else. The Custodian carries only what the [Egress list](../reference/glossary.md#egress-list)
  permits.

## What runs where

::: diagram layers What runs where, from your computer to the world outside the cluster

- **You**: your computer, where no part of a run executes
  - jr2 CLI
  - **Console**: in a browser
  - **Assistant**: writes your Machines
- ↓ the HTTP API, through a port forward
- **the cluster**
  - **Instance**: in the namespace of the Instance
    - **Orchestrator**: runs your Machines, and keeps each run
    - **Instance Custodian**: the Instance Harness and the Instance Effector
    - **Repo cache**: one bare clone of each Repo
  - ↓ a Turn, an Effect · ↓ Custodian → Repo cache: each fetch
  - **Workspace**: one pair of pods for each Workspace, in the same namespace
    - **Custodian**: jr2's programs for one Sandbox
      - **harness**: runs the Turns of the Agents
      - **effector**: holds the Effect secrets, and runs the Effects that use them
      - **proxy**: holds the Held secrets, and decides all traffic out of the Sandbox
    - **Sandbox**: where the Agents work
      - **Fence** (boundary): the Sandbox can send only to its Custodian
      - **sandbox**: the Sandbox Image, started by the guest agent
        - **guest agent**: jr2's one program here, copied in at the start: it starts each program that the Harness asks
          for
      - **User Container**: when the Workspace names one
      - **Docker daemon**: when the Workspace has Docker access
    - **Command pod**: runs a command with an Effect secret, a pin or files, and the programs of a pinned Script
  - **pods of a function**: closed pods in the same namespace, with no secret and no network
    - **script pod**: runs the functions of the Scripts of one Workspace
    - **query pod**: runs the function of one Query
  - ↑ the operator composes each pair · ↑ agent-sandbox makes the pod of each Sandbox
  - **jr2-system**: one for each cluster
    - **operator**: composes the Custodian and the Sandbox of each Workspace, and makes the pods of a function
  - **agent-sandbox-system**: one for each cluster
    - **agent-sandbox**: makes each Sandbox pod, and removes it when its Lease lapses
- ↓ the Custodian calls the model provider · ↓ the Repo cache fetches from the git host
- **Outside**: what the work uses
  - model provider
  - git host

:::

The [Instance Custodian](../reference/glossary.md#instance-custodian) and the Repo cache exist only when a Machine of
the Instance needs them. The config can also need the Instance Custodian, for a Hook or for
[`titles`](../reference/config.md#titles). The sections below tell when. No Service routes to a Sandbox, and a Sandbox
admits no connection. Its guest agent, the first process of the `sandbox` container, connects out to the Harness and the
Effector of its own Custodian. The Fence lets the Sandbox send only to that Custodian.
[The network of a Sandbox](workspaces.md#the-network-of-a-sandbox) shows each way in and out of it.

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

The `jr2 workspace` commands do not talk to the Orchestrator. They read the Workspace objects with your kubectl
credentials, and open a shell in the `sandbox` container of a Sandbox pod, or a forward that goes through
`kubectl exec`. Thus they work when the Orchestrator is down.

## The Orchestrator

The Orchestrator is one pod for each Instance (`replicas: 1`), with the Service `jr2-orchestrator`. The Service has the
HTTP API on port 4000, and on port 9443 the listener where each Harness reads the Menus and sends the picks. On port
9464 it serves the [metrics](../reference/metrics.md) of the Instance, at `GET /metrics`, with no token. When the config
sets `traces.endpoint`, it sends the [spans](../reference/spans.md) of each run to that trace store.
[See an Instance in Grafana](../guides/see-an-instance-in-grafana.md) and
[Follow a run in a trace](../guides/follow-a-run-in-a-trace.md) tell how to read them. The Orchestrator hosts all the
[Workflows](../reference/glossary.md#workflow) of the Instance and many runs of each Workflow. It keeps the snapshot of
each run on its own volume, so a run continues after a restart. It also keeps there the conversation of each Agent,
which each Harness sends during the Turn. [Durable runs](durable-runs.md) tells how, and for how long.

The pod runs the `jr2-orchestrator` Kit image, which holds no code of yours. The Orchestrator loads your Workflows and
your config from the Assembly that `jr2 up` publishes to it, and it keeps each Assembly on its volume.
[Converge](converge.md#the-assembly) tells how.

The Orchestrator does these things:

- It runs each Machine as an [xstate](https://xstate.js.org) actor, and holds the state of each run.
- It serves the HTTP API that the CLI, the Console, the other Callers and the [Hooks](../reference/glossary.md#hook)
  call. See the [HTTP API](../reference/http-api.md).
- It sends each Turn to a Harness, and judges each pick that comes back.
- It asks for a Workspace: when a run enters a `workspace()`, it writes one Workspace object. The object names the
  Assembly, the Workspace in it, and the Repo urls of the run. It names no image, no Secret and no Size. Then the
  Orchestrator watches the status of the object until the Workspace ends.
- It asks for the pod of each Script and of each Query: it writes one Function object, connects to the pod that the
  operator makes, and sends it the Assembly. Then it makes each call that the function asks for: a program of a Script
  goes to the Sandbox, and a call of a Query goes to the Instance Effector.
- It sends each other Effect to the place where it runs. It runs a `dispatch` with no target itself: the Effect starts a
  run of a Workflow of the same Instance.

The Orchestrator makes no pod. Its Role has no right on a pod, a Secret, a Service or a NetworkPolicy, because it runs
your code, and that code must not choose what a pod mounts. It runs no model and no Working tools.

To isolate two sets of Workflows, use two Instances. Each Instance has its own namespace and its own Orchestrator.

## The Custodian

Each Workspace has its own Custodian: one pod, outside the Sandbox, that serves that one Sandbox. No Workspace code runs
in it. It has three containers, from Kit images, and each holds only what it needs:

| Container  | What it does                                                                                                                                                                                         | What it holds                                                                                                                  |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `harness`  | The Harness: runs each Turn of the Agents of the Workspace.                                                                                                                                          | Its own key, and the Stand-ins of the model keys and of the MCP servers' secrets. No secret.                                   |
| `effector` | The Effector: runs a `push` and an `http` Effect whose body is a Worktree file, and drives each Command pod.                                                                                         | Its own key, the Effect secrets of the Effects that it runs or drives, and the push credential of each Repo. No Held secret.   |
| `proxy`    | Receives all traffic of the programs in the Sandbox, answers its DNS, and calls each host for the Harness and the Sandbox. The guest agent connects to the Harness and the Effector, not to `proxy`. | The Held secrets of the Workspace, and the leaves of the Sandbox's CA, with their keys. No key of a wire and no Effect secret. |

The containers share the pod's network, and they share no volume. No container of the Custodian mounts `/work`. The
Harness and the Effector reach the Sandbox only through the guest agent, which connects out to them. A Sandbox and its
Custodian are one unit: when one of them is gone, the Workspace has no
[Continuity](../reference/glossary.md#continuity).

The Custodian's pod runs on the node's own runtime, never in a VM. The operator places the Sandbox on the node of its
Custodian when it can, and on a different node when it must. The Custodian counts on top of the
[Size](../reference/glossary.md#size) of the Workspace, not in it.

### The Harness

The Harness is jr2's own server for the Turns of Agents. It speaks to the model provider through `proxy`. It gives the
model the Agent's Working tools, its [MCP tools](../reference/glossary.md#mcp-tools) and its Menu. It runs each Working
tool in the Sandbox: it asks the guest agent to start the program, or to read or write the file. It is the MCP client of
the Agent: it calls a remote MCP server through `proxy`, and it asks the guest agent to start a stdio one in the
Sandbox. It holds no Agents of its own. Each Turn brings the Agent's definition with it.
[Agents and Turns](agents-and-turns.md) tells what happens in a Turn.

For an Agent with a [guest harness](../reference/glossary.md#guest-harness), such as Claude Code, the Harness runs no
model loop of its own. It starts the guest harness in the Sandbox through the guest agent, and drives it over the stream
of that program. It gives the guest harness the Menu and the MCP tools, and judges each pick. A guest harness is a
program of the Sandbox, not a Harness. See [Run an Agent in Claude Code](../guides/run-an-agent-in-claude-code.md).

The Harness speaks to the Orchestrator itself, with mutual TLS. It proves its own key, and the Orchestrator proves the
key of that Workspace. The Orchestrator accepts the picks of the Turns of a Workspace only from the Harness of that
Workspace. A Harness answers only the Orchestrator.

### The Instance Harness and the Instance Effector

The Instance Custodian is the Custodian that serves no Sandbox. It is one StatefulSet for each Instance,
`jr2-instance-custodian`, and `jr2 up` converges it when the Instance needs it. It has the same three containers:

- **The [Instance Harness](../reference/glossary.md#instance-harness)** runs each Turn of a Menu-only Agent
  (`workspace: "none"`). It has no Worktree and runs no program of an Agent, so its Agents can use only remote MCP
  servers. It keeps each conversation while a live run holds it. It also asks the model of
  [`titles`](../reference/config.md#titles) for the titles of runs. `jr2 up` adds it when a Machine has a Menu-only
  Agent, or when the config has `titles`.
- **The [Instance Effector](../reference/glossary.md#instance-effector)** runs each `http` Effect that reads no Worktree
  file, each `mcp` Effect, each call of a Query, and each `dispatch` that starts a run on a different Orchestrator. It
  holds the token of each MCP server that an `mcp` Effect calls, and the Caller token for that Orchestrator, as Effect
  secrets. It also serves the Hooks: it holds the secret of each Hook that checks a signature with a shared secret
  (`mac`) and checks the signature, and it sends the follow-up of a kind that posts one, such as the reply to a Slack
  click. `jr2 up` adds it when a Machine puts an Effect there or a Hook needs it.

The Instance Custodian runs no Workspace code, so it is behind no Fence. The NetworkPolicies of the namespace admit only
the Orchestrator to it. `jr2 up` keeps it off each node where no [Trial](../reference/glossary.md#trial) showed that the
Fence holds.

### The Effector

The Effector is jr2's own program. It holds the secrets that an Effect uses, so that the Orchestrator never holds them.
It reads the Sandbox only as data, through the guest agent: the value of one ref, a commit, the bytes of one file. It
writes nothing into the Sandbox. [Effects](effects.md) tells which Effect runs where.

A `command` with an Effect secret, a `pin` or `files` runs in a [Command pod](../reference/glossary.md#command-pod): a
pod of its own, which the operator makes for that one command. The Command pod holds a clone of one commit or the files
that the command names, and the secrets that the command names. It holds nothing else, and a command with no secret has
a Command pod with none. It is behind the Fence of the Workspace's Sandbox, and the Effector of that Workspace drives
it. The programs of a Script with `pin: true` run in one too, with no secret. Each other `command`, and each program of
another Script, runs in the Sandbox, beside the Agent.

The Orchestrator and each Effector speak with mutual TLS, as the Orchestrator and a Harness do.

### proxy and the Fence

`proxy` is one small static program. It is the only container of the Custodian that reads the traffic of the Sandbox:

- It is the only DNS server of the Sandbox. It answers each name that the Egress list permits with the address of the
  Custodian, and it refuses each other name.
- It receives each connection of the Sandbox, reads the name from the connection, and dials that name itself when the
  Egress list permits it. It refuses all else, with a reason.
- It holds each Held secret, and puts the value in place of the Stand-in toward the host that the secret is bound to.
- It calls the model provider and each remote MCP server for the Harness, on the loopback of the pod.
- When an Agent of the Instance has a guest harness, it serves `model.jr2.internal` to the Sandbox: the model host of
  the guest harness. There it takes only the token of a Turn that is open. It puts the model key in place of the token,
  and counts the tokens of the Turn.

The Fence is a NetworkPolicy, outside the pod. The operator writes it before it makes the pods: the Sandbox can send
only to the pod of its own Custodian, on the ports of `proxy` and the two ports where its guest agent connects. Thus the
Sandbox cannot reach another Sandbox, another Custodian, a node, the API server or a public address. The CNI of the
cluster enforces the Fence. A node where it does not hold gets no Sandbox.
[Workspaces](workspaces.md#the-network-of-a-sandbox) tells more.

## The script pod and the query pod

The function of a Script runs in a [script pod](../reference/glossary.md#script-pod), and the function of a Query runs
in a [query pod](../reference/glossary.md#query-pod). Both run the Kit image of the Orchestrator, and get the Assembly
from the Orchestrator. Neither holds a secret, a token of Kubernetes, or the config of the Instance. A pod that a
program of the Agent broke into thus holds nothing to take. But it holds the code of each Workflow of the Instance, so
do not write a secret in a Workflow.

| Pod        | Its kernel                | What it serves                                                                                | What the function can reach                                                   |
| ---------- | ------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| script pod | Its own, as a Sandbox has | The Scripts of one Workspace. A Script with `pin: true` gets one that no other function used. | The programs and the files of the Sandbox, or of the clone of a pinned Script |
| query pod  | The kernel of its node    | One Query. The pod ends with it.                                                              | The calls that the `uses` of the Query names                                  |

The NetworkPolicy `jr2-close-function-pods` permits these pods no connection out. It permits one connection in, from the
Orchestrator of the Instance. The function asks for a program or a call on that connection, and the Orchestrator
decides. The Orchestrator refuses a call that the definition of the Query does not name.

A NetworkPolicy does not see each kind of socket. So the first program of a query pod is `jr2-launch`. It puts a seccomp
filter of jr2's own on the pod, and then becomes the program that runs the function. No process of the pod can then get
a vsock socket or a new user namespace. When `jr2-launch` cannot put the filter on, it does not start the function. A
script pod has a kernel of its own and needs no such filter.

jr2 keeps one script pod ready for each selection of Sandbox nodes where a Workspace has a Script, so that a Script
starts quickly. [`functions`](../reference/config.md#functions) changes how many, and limits the query pods. A ready
script pod has used no memory of a Workspace: it counts on top of each [Size](../reference/glossary.md#size), as a
Custodian does.

## The Sandbox

The Sandbox pod runs the [Sandbox Image](../reference/glossary.md#sandbox-image) in its container `sandbox`. The first
process of that container is the guest agent, `jr2-guest`, which an init container copies into `/opt/jr2`. The guest
agent runs the programs and the file operations that its Custodian asks for, and it serves no other caller. Each program
of a Working tool, each test, git, each stdio MCP server, each `command` that has no Command pod and each program of a
Script with no `pin` is a child of the guest agent, in the `sandbox` container. Thus the Working tools reach the tools
of the image. A guest harness and the tools that it runs are children of the guest agent too. One Sandbox serves all the
Agents of its Workspace.

No program in the Sandbox is confined by jr2. A Sandbox behaves like an ordinary Linux host. Enforcement is outside it:
in the Fence, in the Custodian, and in the kernel of the Sandbox.

## The operator

The operator is jr2's Kubernetes operator. One copy serves the whole cluster: it runs in the namespace `jr2-system`, and
each Instance on the cluster shares it. By default, `jr2 up` converges it. With `operator.manage: false`, you run it
yourself. In both cases, the admission policy `jr2-operator-boundary` keeps the writes of the operator in the namespaces
of the Instances. With `operator.manage: false`, `jr2 up` applies neither this policy nor the policy of Docker access,
`jr2-sandbox-privileged`: [`jr2 cluster init`](../reference/cli.md#cluster-init) applies both. `jr2 up` refuses to
converge while a policy that the Instance needs is absent, or is not the one that the Kit of the Instance applies. The
refusal tells the cluster's admin to run `jr2 cluster init` of that Kit version. After an upgrade of the Kit, the admin
runs it again. `jr2 up` also writes no Proof then: the admin runs `jr2 cluster prove`. The operator's manifest also
needs the PriorityClass `jr2-control`, which `jr2 up` makes.

The operator places a Sandbox only on a node with each [Proof](../reference/glossary.md#proof) that its Workspace needs.
It reads the Proofs, and it writes none ([Converge](converge.md#trials-and-proofs)).

From each Workspace object, the operator makes these objects, in this order: the NetworkPolicies of the pair and the
Service of the Custodian; the ConfigMap of `proxy`; the Custodian pod; and, after the Custodian is Ready, the Sandbox
resource of agent-sandbox. It reads the image, the Size, the secrets and the Egress list of the Workspace from the
converged facts of the Assembly, which `jr2 up` writes, and never from the object. From each Command object, it makes
one Command pod. From each Function object, it makes one script pod or one query pod. It makes each pod one time: a pod
that is gone stays gone. The one exception is a Sandbox whose pod did not start in 60 seconds, because the container
runtime failed or a volume of the pod was not ready: the operator makes that Sandbox again one time. It does so only on
a node whose kubelet is 1.36 or later.

The operator watches the pods of each pair and writes their state into the status of the Workspace object: the phase,
the scheduler's words for a pod that waits, each container's restarts and last end, and whether a pod is lost. The
Orchestrator reads that status. It reads no pod.

## agent-sandbox

agent-sandbox is the lifecycle controller of each Sandbox. It is a project of the Kubernetes community
(kubernetes-sigs), not a part of jr2. One copy serves the whole cluster. It runs in the namespace
`agent-sandbox-system`, and each Instance on the cluster shares it. `jr2 up` installs its core release, v1.0.12, when a
Machine of the Instance has a Sandbox. When the cluster has an agent-sandbox of another owner, `jr2 up` uses it as it
is. [Converge](converge.md#the-lifecycle-controller) tells how.

The operator writes one Sandbox resource of agent-sandbox for each Sandbox. The resource holds the whole pod: its
containers, its Size, its place behind the Fence, its mounts and its labels. agent-sandbox makes that pod and changes
nothing in its spec. It adds only its own label, two annotations and its owner reference. It makes no Service.
agent-sandbox knows nothing about Agents, Turns or Worktrees. The Harness does that work after the pod is ready.

When the first pod of a Sandbox is gone or has ended, the operator marks the Workspace `Lost`. An admission policy of
jr2, `jr2-sandbox-created-once`, refuses a second pod for a Sandbox. A new pod would start with an empty `/work`, so it
could continue nothing. A pod that never started had no `/work`: the operator deletes its Sandbox resource, waits until
the pod is gone, and writes a new resource, one time.

Each renewal of the [Lease](../reference/glossary.md#lease) moves the time at which agent-sandbox deletes the Sandbox
resource to 30 minutes after the renewal. The pod goes with the resource, and the operator then deletes the Custodian.
Thus a Sandbox goes when its Lease lapses, for example after the Orchestrator stopped for longer than the Lease allows.
[Workspaces](workspaces.md#lease-and-continuity) tells how the Lease works.

## The Repo cache

The Repo cache keeps one bare clone of each Repo. It is one pod with a volume, `jr2-repo-cache`, in the namespace of the
Instance. `jr2 up` converges it when a Machine of the Instance has a Sandbox. No Sandbox mounts it. Its NetworkPolicy
admits only the Custodians of the Instance.

A Sandbox clones each of its Repos over the network, from the Repo's own `https://` url. The Sandbox's `proxy` sends
each fetch of a Repo of its Workspace to the Repo cache, and the Repo cache first fetches from the host of the Repo,
with the clone credential of the cluster. Thus `git fetch origin` in the Sandbox gets what the remote has now, and the
Sandbox needs no git credential. Each request carries a capability that the operator signed, which names the Repos of
that Workspace. The Repo cache serves only those Repos.

### Large files in the Repo cache

The Repo cache also keeps the Git LFS objects of each Repo, beside its bare clone. It gets only the objects that a
Sandbox asks for, never the full history. A `git checkout` in the Sandbox asks for its large files on the path of a
fetch: `proxy`, then the Repo cache. The Repo cache then gets them from the LFS server, with the clone credential, and
checks each object against its oid. A large file in the cache goes when the cache of its Repo goes.

The `.lfsconfig` file at the base of the [Binding](../reference/glossary.md#binding) names the LFS server. That base
comes from the facts of the Workspace, through its Custodian. The Repo cache ignores a base that a Sandbox sends. When
two Repo Slots bind one Repo on two bases, the first slot's base names the server for the Repo cache. A push reads
`.lfsconfig` at the Binding's base of its own slot. The Repo cache accepts only these servers:

- an `https://` or `http://` server,
- an ssh server on the host of an ssh Repo url, so that the ssh key never goes to a different host.

The token goes only to an LFS server under the path of the Repo: its scheme, its host, its port, and its path with or
without `.git`. Thus:

- The LFS server that git-lfs finds from the Repo url, `<path>.git/info/lfs`, gets the token.
- An LFS server on a different origin, or at the path of a different repository on the same origin, gets no token, also
  after a redirect. A public server works. A private server fails with the error of git-lfs.
- A URL whose path has a `.` or `..` segment, an escaped `/` or a `\` is not under the path of the Repo, because a
  server reads it as a different path. It gets no token.
- The batch answer of the LFS server gives a URL for each object. When the LFS server is under the path of the Repo, a
  URL on the origin of the Repo can get the token, after a 401, as git-lfs gives it. The URLs of a different LFS server
  get no token. A URL on a different origin, such as the object store of GitHub, gets only the headers that the batch
  answer gives.

An upload from the Sandbox gets 403. A `push` uploads its large files with the push credential, by the same rules
([Push and sign a branch](../guides/push-and-sign-a-branch.md#push-large-files)).

## Rules

- An Instance has exactly one Orchestrator, and the Orchestrator always runs in the cluster.
- A namespace holds one Instance. `jr2 up` refuses a namespace that a different Instance owns.
- By default, the CLI reaches the cluster of the current kubectl context. Kubernetes RBAC decides who can read the
  Instance token.
- The Orchestrator makes no pod. It writes a Workspace object, a Command object or a Function object, and the operator
  makes the pods.
- A Harness accepts a call only from the Orchestrator, on a connection where the Orchestrator proved its key.
- Workspace code runs only in a Sandbox and in a Command pod. It never runs in a Custodian, a script pod or a query pod.
- A script pod and a query pod hold no secret, and connect to nothing. Only the Orchestrator connects to them.
- No Harness, no Effector and no secret of jr2's is in a Sandbox. An open Turn of a guest harness puts its token there,
  which `proxy` takes only for the Turn's models. The guest agent holds no secret.
- A Sandbox reaches only its own Custodian. It reaches no other Sandbox, no other Custodian, no node and no Service of
  the cluster.
- A node where the CNI of the cluster does not enforce the Fence gets no Sandbox. `jr2 up` refuses to converge when that
  is each Sandbox node of a Workspace.
- agent-sandbox makes the pod of each Sandbox and changes nothing in its spec.
- A Sandbox has one pod for its life. A lost pod is never made again: `jr2-sandbox-created-once` refuses a second pod.
  Only a Sandbox whose pod never started is made again, one time.

## Read next

- [Open the Console](../guides/open-the-console.md)
- [Look inside a Sandbox](../guides/look-inside-a-sandbox.md)
- [Watch a run](../guides/watch-a-run.md)
- [Run a Script](../guides/run-a-script.md), [Read with a Query](../guides/read-with-a-query.md) and
  [Set the pods of Scripts and Queries](../guides/set-the-pods-of-scripts-and-queries.md)
- [Send the logs to a log store](../guides/send-the-logs-to-a-log-store.md)
- [Workspaces](workspaces.md), [Secrets and trust](secrets-and-trust.md) and [Converge](converge.md)
- The [HTTP API](../reference/http-api.md) and the [`operator`](../reference/config.md#operator) and
  [`sandbox`](../reference/config.md#sandbox) fields of `jr2.config.ts`
- [ADR-0001](../reference/decisions/0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md),
  [ADR-0005](../reference/decisions/0005-sandbox-pod-composition.md),
  [ADR-0008](../reference/decisions/0008-orchestrator-as-deployed-app.md),
  [ADR-0013](../reference/decisions/0013-the-agent-reaches-its-machine-through-a-container-it-cannot-read.md),
  [ADR-0019](../reference/decisions/0019-one-converging-command-against-the-current-context.md),
  [ADR-0021](../reference/decisions/0021-workspace-continuity-is-a-lease-that-answers-back.md),
  [ADR-0031](../reference/decisions/0031-menu-only-agents-run-on-the-instance-harness.md),
  [ADR-0051](../reference/decisions/0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md),
  [ADR-0052](../reference/decisions/0052-a-sandbox-lands-where-an-ordinary-pod-lands-and-its-custodian-is-an-ordinary-pod.md),
  [ADR-0053](../reference/decisions/0053-a-fetch-inside-the-sandbox-asks-the-cache-and-the-cache-asks-the-remote.md),
  [ADR-0058](../reference/decisions/0058-a-harness-answers-the-orchestrator-alone.md),
  [ADR-0059](../reference/decisions/0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md),
  [ADR-0063](../reference/decisions/0063-the-orchestrator-watches-the-cluster.md),
  [ADR-0068](../reference/decisions/0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md),
  [ADR-0076](../reference/decisions/0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md),
  [ADR-0084](../reference/decisions/0084-a-sandboxs-only-network-leads-to-the-custodian.md),
  [ADR-0085](../reference/decisions/0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md),
  [ADR-0089](../reference/decisions/0089-jr2-states-what-a-sandbox-requires-of-its-cluster-and-proves-it.md) and
  [ADR-0090](../reference/decisions/0090-a-workflows-logic-runs-as-a-script-or-a-query-and-a-write-is-a-state.md)
