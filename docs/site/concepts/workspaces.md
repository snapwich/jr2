---
title: Workspaces
description: How a Workflow gets a Sandbox with a git Worktree or a shared folder, and how long it keeps it.
---

A [Workspace](../reference/glossary.md#workspace) is a [Machine](../reference/glossary.md#machine) that runs a body
Machine in a [Sandbox](../reference/glossary.md#sandbox). The Sandbox is a pod of its own, with a folder, `/work`, that
the Agents and Effects of the body share. When the Workspace names [Repos](../reference/glossary.md#repo), `/work` holds
a clone of each Repo. The body cuts each git [Worktree](../reference/glossary.md#worktree) that it needs. A Workspace
that names no Repo has only the folder (see [A Workspace with no Repo](#a-workspace-with-no-repo)). You make a Workspace
with [`workspace()`](../reference/authoring-surface/workspace.md). The Workspace makes the Sandbox when the run enters
it, and deletes the Sandbox when the body reaches a final state.

## Why Workspaces exist

An [Agent](../reference/glossary.md#agent) that works on code runs programs, writes files and opens ports. Two Agents on
one host would share the filesystem, the ports and the processes. A Sandbox gives each unit of work its own pod, with
its own filesystem, network and processes. Its network leads only to the
[Custodian](../reference/glossary.md#custodian), which carries only the names that you permit.

The Workspace holds the life of that pod, so that your Machine does not. Your body Machine does the work: it codes,
reviews and waits for a person. The Workspace makes the Sandbox before the body starts, and removes it after the body
ends. A coder and a reviewer in one body share one Workspace: the isolation is for each unit of work, not for each
Agent.

## A Workspace and its body

This example is a [Workflow](../reference/glossary.md#workflow). A coder changes the `app` Repo, and reads the
`handbook` Repo beside it. The Machine first cuts the coder's Worktree. Then a person approves the change at a
[Gate](../reference/glossary.md#gate), and the Machine pushes the branch:

::: tabs key:provider

== Anthropic

<<< @/examples/concepts/workspaces/anthropic/docs-fix.ts

== Local

<<< @/examples/concepts/workspaces/local/docs-fix.ts

:::

::: graph @/examples/concepts/workspaces/anthropic/docs-fix.ts

:::

[Agents and Turns](agents-and-turns.md) tells how to define an Agent.

The options of `workspace()` say what the Sandbox is. [`jr2 up`](../reference/cli.md#up) reads them before a run starts.
Only a per-run [Repo Slot](../reference/glossary.md#repo-slot) reads the run input:

- `input` is the schema of the run input: what [`jr2 run`](../reference/cli.md#run) gives with `--input`. Put it on the
  `workspace()`, not on the body.
- `repos` gives the Repo Slots that the Sandbox clones. Leave it out for a Workspace with no Repo.
- `resources` is the [Size](../reference/glossary.md#size). `image` and `user` name the images of the Sandbox's
  containers. `effector` names the image of each [Command pod](../reference/glossary.md#command-pod) of the Workspace.
- `nodeClass` names the kind of node that the Sandbox needs, a [Node class](../reference/glossary.md#node-class). The
  Instance maps the name to nodes (see [Placing](#placing)).
- `secrets` names the [Held secrets](../reference/glossary.md#held-secret) that the Sandbox can use (see
  [Secrets and trust](secrets-and-trust.md)).
- `egress` is the [Egress list](../reference/glossary.md#egress-list) of the Sandbox: the names that it can reach. It
  replaces the default of the Instance (see [The network of a Sandbox](#the-network-of-a-sandbox)).
- `workGroup` is the group id that owns the files in `/work`. The default is 2000.
- `docker` gives the Sandbox [Docker access](../reference/glossary.md#docker-access): `false`, the default, `true`, or
  `{ enabled: true, resources }` (see [Docker access](#docker-access)).

The body gets the run input, plus `workspace`: the handles of the Workspace (see
[`WorkspaceHandles`](../reference/authoring-surface/type-workspacehandles.md)). `workspace.repos` gives the folder of
each Repo Slot, `/work/<slot>`. This folder is not a Worktree. Give the path of a Worktree to an Agent's
[Turn](../reference/glossary.md#turn) as its `cwd`, as the example does. Type the body's input with
[`Workspaced`](../reference/authoring-surface/type-workspaced.md), also when the run input is `z.object({})`.

The Agents with [Working tools](../reference/glossary.md#working-tools) in the body work in the Sandbox: the
[Harness](../reference/glossary.md#harness) of the Workspace's Custodian runs their Turns, and runs their programs in
the Sandbox. An Agent with `workspace: "none"` runs on the
[Instance Harness](../reference/glossary.md#instance-harness), also when its state is in a body. A `command`
[Effect](../reference/glossary.md#effect) with no secret, no `pin` and no `files` runs in the Sandbox too. A
[Script](../reference/glossary.md#script) starts its programs there, but its function runs in a
[script pod](../reference/glossary.md#script-pod), outside the Sandbox. A `push` runs in the Effector of the Workspace's
Custodian (see [Effects](effects.md)).

## Repos and Repo Slots

A Repo is a git repository. Its url names it: the host and the path. The scheme, the user and `.git` do not change which
Repo it is. `jr2.config.ts` has no list of Repos. A Machine names each Repo that it uses in a Repo Slot.

A Repo Slot is a key of the `repos` option. The key is your Machine's name for the Repo, and it is the folder of the
Repo under `/work`. Each slot is one of three kinds:

- **Bound**: the Machine gives the url, or a [Binding](../reference/glossary.md#binding) `{ url, ref }`. `ref` is the
  branch, the tag or the commit that the clone stays on, and a new branch starts from it. Without `ref`, it is the
  Repo's default branch.
- **[Open](../reference/glossary.md#open)**: the Machine gives [`open`](../reference/authoring-surface/open.md). The
  [Instance](../reference/glossary.md#instance) that registers the Machine binds the slot with
  [`customize()`](../reference/authoring-surface/customize.md) (see [Composition](composition.md)).
- **Per-run**: the Machine gives a function of the run input, `({ input }) => url`. Each run chooses its Repo.

A Machine that names no slot writes `repos: open` for the whole map. Then the composer names each slot.
`workspace.repos` keeps the slots in the order that `repos` declares them. jr2 gives no slot a special meaning. Your
Machine says where each Agent works.

The Instance keeps one cache of each Repo, in the Repo cache. A Sandbox clones each Repo over the network, from the
Repo's own `https://` url, and its Custodian sends the clone and each later fetch to the Repo cache.
[Architecture](architecture.md#the-repo-cache) tells about the Repo cache. Run
[`jr2 status`](../reference/cli.md#status) with no run id to see each Repo that the Repo cache knows, with its last
fetch.

## The folders in the Sandbox

Each Repo Slot gets a folder under `/work`. The clone of the Repo is `/work/<slot>/default/`. It stays on the base of
the Binding: a branch is attached, and a tag or a commit is detached. No work happens in `default/`. A slot that an
Agent only reads needs nothing more: the Agent reads `/work/<slot>/default`. This is the
[Project layout](../reference/glossary.md#project-layout). `/work/.jr2/` is reserved for jr2.

The Workspace only clones. Your Machine cuts each Worktree with the
[`worktree()`](../reference/authoring-surface/worktree.md) Effect, in a state of the body. You give the path, and the
branch or the commit:

- `{ path: "/work/app/fix", branch: "docs/123" }` cuts a branch Worktree. The cut finds a local branch, then
  `origin/<branch>`, tracked, after a fetch. With neither, it makes a new branch from `from` or the base of the Binding.
- `{ path: "/work/app/review", detach: sha }` cuts a detached Worktree for a reviewer. Each cut forces it to the commit
  and cleans it. Ignored files stay, so that the reviewer can run the tests and keep its tools, such as a `.venv`. A
  `.gitattributes` that an Agent wrote goes first, so it changes no byte. An ignored `AGENTS.md`, `CLAUDE.md` or skill
  goes: the reviewer's system prompt has only what the commit has. A git config, an `info/exclude` rule or an index that
  an Agent wrote does not change the files that the cut writes.

The path is exactly `/work/<slot>/<name>`. The name is one segment that is not `default` and starts with neither `.` nor
`-`. So your Machine knows the path before the cut, and the folder name does not change with the branch name.

The output of a cut is `ready`, `refused` or `unknown`. A later outcome can come, so route the last arm of `onDone` with
no guard. A bad path or a bad branch name is `refused`, and nothing changes. A cut is idempotent: the same cut again
reads the same Worktree, and its `head` is the tip of the branch.

`worktree({ expect: "new" })` refuses a branch that exists. `worktree({ expect: "existing" })` refuses a branch that
does not exist, and makes nothing.

The author chooses how many Agents work in a Workspace. Agents in one Worktree share git, as people in one checkout do.
Each coder that needs its own branch gets its own Worktree of the one clone.

Your Machine chooses the branch name. Give each run a different branch, so that two runs do not push to one branch. Make
it from a field of the run input, or from `instanceId` when the run input has no field that is different for each run.
Only a root `workspace()` gets `instanceId` from jr2. A `workspace()` that a different Machine invokes gets it only when
its parent gives it.

An Agent, a `command`, a `push`, and an `http` Effect with a file body each name their Worktree by its path: `cwd` for a
Turn, `worktree` for an Effect. A `push` has no branch in its input. jr2 reads the branch from the cut of that path. So
an Agent that moves `HEAD` does not change what is pushed.

jr2 has no Effect that removes a Worktree. To remove one, run `git worktree remove` in a `command`.
[Cut a Worktree](../guides/cut-a-worktree.md) gives the procedure.

## A nested Workspace and a Handoff

The Sandbox is the security boundary. Inside one Sandbox, each Agent can change each file and each Worktree of the
others. So a coder and a reviewer in one Workspace are a quick loop, not an independent review.

For a final review, the body invokes a nested `workspace()`. It gets a new Sandbox, with its own clone of the Repo. The
commit to review goes in as a [Handoff](../reference/glossary.md#handoff): the `ready` output of a cut in the parent,
which the Machine passes through the door of the nested Workspace. The cut there, `{ path, handoff }`, makes a branch
Worktree at that commit. Only the commit and its ancestors enter the new clone. The other files of the parent's Sandbox
stay there.

jr2 checks each field of a Handoff against the records of the run, because an Agent can write each field. A Handoff that
no cut of an enclosing Workspace of the run made is `refused`. Each round of the final review is a new nested Workspace
with a new Handoff, and the parent leaves the state that invoked the last round before it invokes the next one.
[Review in a nested Workspace](../guides/review-in-a-nested-workspace.md) gives the procedure.

## Large files and submodules

A Repo that keeps its large files with Git LFS needs nothing from your Machine or your image. The commit's
`.gitattributes` tells git which files are large. jr2's runtime has its own git-lfs, and the clone uses it. In the clone
and in each Worktree, a large file has its contents, not its pointer:

- The attach gets the large files of the base before it puts `default/` on the base. When the Repo cache cannot get one,
  the attach fails, and the run faults. The Sandbox stays, so that you can look inside it.
- A cut gets the large files of its commit before it changes git. When the Repo cache cannot get one, the cut is
  `refused`, and the reason names the file.
- Each other `git checkout` in `/work`, such as one by an Agent, asks the Repo cache for the large files that it needs.
- A `push` uploads the large files of its commits to the LFS server before it updates the branch (see
  [Push and sign a branch](../guides/push-and-sign-a-branch.md#push-large-files)).

The `.lfsconfig` file at the base of the Binding names the LFS server. Without it, the server is the one that git-lfs
gets from the Repo's url. That base comes from the facts of the Workspace, through its Custodian. The Repo cache ignores
a base that the Sandbox sends. Thus an Agent cannot send the Repo cache or the push to an LFS server of its choice.
[Architecture](architecture.md#large-files-in-the-repo-cache) tells which server gets the credential.

A large file uses the disk of `/work` more than one time. The clone keeps one copy of it in its own LFS store.
`default/` and each Worktree that holds the file keep one more copy each.

A `command` that runs on a commit does not get the large files. It has a `pin`, or an
[Effect secret](../reference/glossary.md#effect-secret) and no `files`. It runs in a Command pod, on its own clone of
that commit, and in that clone each large file is its pointer. To give it a large file, name the file in `files`: jr2
reads it from the Worktree. A Script with a `pin` gets the pointers too, and it has no `files`. A `command` in the
Sandbox, an Agent, and an `http` Effect with a file body read the Worktree too, so they get the contents.

The clone and each cut check out no submodule. The folder of a submodule stays empty. A Workspace that works in the code
of a submodule binds that Repo as a Repo Slot of its own. The example binds `handbook` beside `app` in this way.

## A Workspace with no Repo

Some work has no Repo: get data, write a report from it, edit the report, and send it. For this work, leave `repos` out.
The Sandbox then has only `/work`, and the steps of the body share it. A step is an Agent's Turn or an Effect of the
body. This is like one job of a GitHub Actions workflow, whose steps share one folder. Two Workspaces are two jobs, and
they share nothing.

::: tabs key:provider

== Anthropic

<<< @/examples/concepts/workspaces/anthropic/weekly-report.ts

== Local

<<< @/examples/concepts/workspaces/local/weekly-report.ts

:::

::: graph @/examples/concepts/workspaces/anthropic/weekly-report.ts

:::

In a Workspace with no Repo:

- Type the body's input as `Workspaced<RunInput, never>`. The handles are `{ repos: {} }`.
- An Agent's Turn that gives no `cwd` works in `/work`. The Agent's `workspace` access is the same as in each Workspace:
  `"write"` gives it `write`, `edit` and `bash`, and `"read"` gives it `bash` only.
- A `command` with no Effect secret runs in `/work`, and so do the programs of a Script. A `command` with `files` gets
  files of `/work`.
- An `http` Effect sends a file of `/work` with `file(path)`. The path is relative to `/work`.
- A `worktree()` needs a Repo Slot, and a `push` needs a branch. A `command` or a Script with a `pin` runs on a commit,
  and so does a `command` with an Effect secret and neither `files` nor `worktree: false`. Thus `jr2 up` refuses all of
  these.

jr2 deletes `/work` with the Sandbox. Send what must stay before the body ends, as the example does with `upload`. The
secret `files` that `upload` names is an entry of the `secrets` list of `jr2.config.ts`, as each Effect secret is. A
Lost Sandbox has lost all of its work, because no commit was pushed.

## The network of a Sandbox

A Sandbox has one network, its [Fence](../reference/glossary.md#fence): a NetworkPolicy that lets the Sandbox send to
its own Custodian and to nothing else. The CNI of the cluster enforces it, outside the pod, so it holds also when a
process runs as root in the Sandbox. Thus a Sandbox reaches no other Sandbox, no other Custodian, no node, no pod, no
Service and no DNS server of the cluster. No tool needs a proxy setting.

::: diagram layers What a Sandbox can reach, and through what

- **Sandbox**: one pod for each Workspace, from your Sandbox Image: the programs that an Agent runs
  - **Fence** (boundary): the Sandbox can send only to its Custodian
  - **guest agent**: jr2's one program here, copied in at the start: it runs what its Custodian asks for, and serves no
    other caller
  - **stdio MCP server**: a program of your image that gives an Agent MCP tools
- ↑ Harness → guest agent: each Working tool, and each stdio MCP server · ↓ Sandbox → proxy: each name and each
  connection of your programs
- **Custodian**: jr2's programs for one Sandbox, outside it
  - **Harness**: runs each Turn, and calls each remote MCP server through proxy
  - **proxy**: the DNS of the Sandbox, and its one way out: the Egress list decides
  - **Effector**: runs a push Effect, and reads the Sandbox only as data
- ↓ Effector → git host: a push Effect · proxy → Beyond the Custodian: each permitted name, and each call of the Harness
- **Beyond the Custodian**: what it dials
  - **git host**: a git push from the Sandbox gets 403
  - **Intercepted host**: proxy reads each request, and puts the Held secret in place of its Stand-in
  - **Tunneled host**: proxy checks the name, and carries the bytes as they are
  - **MCP servers**: the Harness calls a remote one, with its token
  - **Repo cache**: each git fetch of the Sandbox

:::

The Sandbox runs your [Sandbox Image](../reference/glossary.md#sandbox-image): its programs, such as git, your tests and
a stdio MCP server, are what an Agent runs. jr2 adds only the [guest agent](../reference/glossary.md#guest-agent), which
it copies in at the start of the pod ([The Sandbox Image](#the-sandbox-image)). The Fence lets the Sandbox send only to
its Custodian, so the two lines go through it. The programs of the Sandbox send each name and each connection to
`proxy`, which the next paragraphs explain. The Harness and the Effector send nothing into the Sandbox. The guest agent
connects out to each of them, and they send their calls on that connection. The Harness runs each Working tool there,
each stdio MCP server, each `command` that has no Command pod, and each program of a Script with no `pin`. The Effector
only reads a ref, a commit or a file.

The [MCP tools](../reference/glossary.md#mcp-tools) of an Agent come from two kinds of server. A stdio server is a
program of your image, so it runs behind the Fence, as each other program of the Agent does. A remote server is a call
of the Harness, in the Custodian. `proxy` puts in its token, and the Sandbox is not on that path. A `git fetch` goes to
the Repo cache, as [Repos and Repo Slots](#repos-and-repo-slots) tells.

The DNS server of the Sandbox is `proxy`, in its Custodian. `proxy` answers each name that the Egress list of the
Sandbox permits with the address of the Custodian, and it asks no server. It refuses each other name. Each connection to
a permitted name thus arrives at `proxy`. `proxy` reads the name from the connection, the TLS name or the `Host` header,
checks it against the list, and dials the real host itself. A connection to an address gets no answer, because no name
sent it to the Custodian.

The Egress list has two places:

- `egress` in `jr2.config.ts` is the default of the Instance.
- `egress` on a `workspace()` replaces that default for its Sandbox. It does not add to the default.

With neither, a Sandbox reaches only the hosts that its Held secrets are bound to, and jr2's own routes.

An entry of the list is `"<host>"`, `"<host>:<port>"`, or `{ host, port?, intercept: true }`. This default of an
Instance permits the npm registry, ssh to GitHub, and PyPI, which the Custodian intercepts:

<<< @/examples/concepts/workspaces/jr2.config.ts

The `docs-fix` Workflow above states its own list, `egress: ["registry.npmjs.org"]`. Its Sandbox reaches the npm
registry, and not the other hosts of the default. The rules of an entry:

- An entry with no port permits ports 443 and 80.
- `*.` at the start of a host, such as `*.example.com`, permits each name below that domain, for TLS and HTTP only, on
  each port of the entry.
- `["*"]` permits each name, for TLS and HTTP only.
- A `*.` entry or `["*"]` never carries an Intercepted host of the Sandbox or a name of jr2's, in any spelling of the
  name. It carries no `Host` header that names a port other than the port of the entry.
- `jr2 up` gives a warning for `["*"]` and for each `*.` entry. Each one is a way for data to go out.
- An address is never an entry. `jr2 up` refuses an entry that is an address.
- On one port, each host that speaks TLS or HTTP can have an entry, and at most one host that speaks neither, such as
  ssh or a database. Such an entry is an exact name, with its port. Port 80 carries HTTP only.
- `intercept: true` makes an exact name an [Intercepted host](../reference/glossary.md#intercepted-host): the Custodian
  ends its TLS, reads each request and checks its `Host` header. When the Custodian holds no secret for the host, it
  removes each credential header from the request. A client must trust the CA of the Sandbox to connect to it.

`proxy` looks up the name as it is written, with no search list of the cluster. Thus an entry for a Service of your
cluster names its full name, such as `db.tools.svc.cluster.local`: `db.tools.svc` reaches nothing.

A host that a Held secret of the Sandbox is bound to needs no entry. The Custodian permits it, and refuses a request to
it that carries no [Stand-in](../reference/glossary.md#stand-in). Thus
[Workspace code](../reference/glossary.md#workspace-code) cannot use a host of a key unless the `workspace()` lists that
key. The one exception is the model key of an Agent with a [guest harness](../reference/glossary.md#guest-harness).
While its Turn is open, a program of the Sandbox can spend that key at `model.jr2.internal`, with the token of the Turn.
Each host of the list is an Intercepted host or a [Tunneled host](../reference/glossary.md#tunneled-host).
[Secrets and trust](secrets-and-trust.md#intercepted-and-tunneled-hosts) tells the difference.

The Egress list governs Workspace code only. jr2's own calls start in the Custodian, outside the Sandbox, so they do not
cross the Fence: the Harness's calls to the model and to an MCP server, each call of the Effector, and a `push`. Their
hosts need no entry. Thus a model endpoint with no key, and a model on your network that has only an address, need no
entry. A guest harness is in the Sandbox, but its model host, `model.jr2.internal`, is a route of the Custodian, and
needs no entry either. The Custodian's own dials pass its dial guard. The guard refuses a private address and an address
of the cluster, unless the config names that target exactly, such as the URL of a model, an MCP server or an Effect.

A `git push` from the Sandbox to the host of a Repo of the Workspace gets 403 from the Custodian, with the reason: a
Machine's `push` Effect publishes a branch. A person who pushes by hand from the User Container names the remote's ssh
url, and the host's ssh port must be on the Egress list.

The Custodian refuses with a reason, and logs each refusal with the name, the port and the reason:

- A name that the list does not permit gets an answer that the name does not exist, at once. A permitted name has one
  address of one family, so a query for another record of it gets an empty answer at once.
- A connection that the list does not permit gets a TLS alert, an HTTP 403 or a line of text.
- The log has at most 20 refusal lines a second, and then one line with the count of the others.
- A packet that the Fence drops, such as a connection to an address, gets no answer and no log line of jr2's.

These limits follow from the Fence:

- A tool that dials a fixed address gets no answer.
- UDP, QUIC and ICMP do not go out. A client that tries QUIC falls back to TCP.
- On one port, at most one host can speak a protocol that sends no name, such as ssh.

## The pod

The operator composes the two pods of a Workspace, and agent-sandbox, the lifecycle controller of each Sandbox, makes
the Sandbox pod ([Architecture](architecture.md)). The Custodian pod holds jr2's programs: the Harness, the Effector and
`proxy` ([Architecture](architecture.md#the-custodian)). The Sandbox pod has the container `sandbox`, and up to two more
when the Machine needs them:

| Container                                                     | What runs in it                                                                                                                                                                              |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sandbox`                                                     | The Sandbox Image, with the guest agent as its first process. Each program of the Agents' Working tools, each `command` that has no Command pod, and each program of a Script with no `pin`. |
| The [User Container](../reference/glossary.md#user-container) | Your own image, with its own entrypoint. Only when `user` names one.                                                                                                                         |
| The Docker daemon, `dockerd`                                  | The Docker daemon, and each container that it starts. Only with Docker access.                                                                                                               |

No Harness, no Effector and no secret of jr2's is in the Sandbox pod. An open Turn of a guest harness puts its token
there, which `proxy` takes only for the Turn's models. A `command` with an Effect secret, a `pin` or `files` runs in a
Command pod of its own, behind the Fence of the Sandbox, and so do the programs of a Script with a `pin` (see
[Effects](effects.md#where-an-effect-runs)).

### The kernel of a Sandbox

Each Sandbox runs on a kernel of its own, and not on the kernel of its node. A bug in a kernel then gives code in the
Sandbox that kernel, not the node. The cluster gives the kernel through a runtime. jr2's Kata Containers is one such
runtime: each Sandbox pod is then one VM, and its containers run in that VM. `/work` is a disk of the VM, so a checkout
in it is about as fast as in a regular container. The VM costs memory on the node on top of the Size (see
[Size](#size)).

A Sandbox shares the kernel of its node only where the admin of the cluster accepted that. An example is a kind cluster
on a computer with no KVM. jr2 also proves that a Sandbox cannot connect to its node past the Fence.
[Converge](converge.md#what-a-sandbox-needs-of-its-cluster) tells what jr2 proves on each node, and what an admin can
accept.

### The Sandbox Image

The Sandbox Image is the image of the `sandbox` container. It holds the tools that an Agent's Working tools can use, and
the shell that you get with `jr2 workspace shell`. An Agent with a guest harness needs that program in the image, such
as `claude` for Claude Code (see
[Run an Agent in Claude Code](../guides/run-an-agent-in-claude-code.md#put-claude-in-the-sandbox-image)). The image is
yours. Its floor is a POSIX shell, `git` on the `PATH` and a `HOME` that the image's user can write. Each program of jr2
is static, so an image on musl, such as Alpine, is correct.
[Add tools to the Sandbox](../guides/add-tools-to-the-sandbox.md) gives the full list. jr2 adds nothing to the image.
The init container `jr2-install` copies the guest agent into the pod at `/opt/jr2`. Then the init container `preflight`
checks the floor in your image. The guest agent is the first process of the container. Thus the `ENTRYPOINT` and the
`CMD` of the image do not run. The Harness is not in the image: it is in the Custodian.

`image` names it in one of two forms:

- A `file:` URL to a docker context that your module ships, such as `import.meta.resolve("./image")`. `jr2 up` builds
  it.
- A registry ref, for an image that you build and push yourself. jr2 does not build it.

Without `image`, the Sandbox uses the Instance's `images/default`, which `jr2 init` writes. When the Instance has no
`images/default`, it uses jr2's stock Sandbox Image. [Converge](converge.md) tells how `jr2 up` builds and loads the
image.

### The User Container

The User Container is an optional container, for a program that must run without an Agent, such as an sshd. It runs its
own entrypoint, with `/work` mounted. jr2 never builds into it, probes it or sends it commands. `user` names its image,
in the same two forms as `image`. Its image states a numeric `USER` above 0: `jr2 up` refuses a built image whose `USER`
is missing, `root`, `0` or a name.

The pod has one network. jr2 listens on no port of the Sandbox pod: the guest agent connects out, and the Docker daemon
has a socket and no port. Thus the User Container and the Agent's programs share the ports of the pod.

### Docker access

Docker access gives the Sandbox a Docker daemon of its own. A Workspace needs it when its programs build images or run
containers, for example a database for the tests. The `docker` option of `workspace()` sets it:

- `false`, the default: the Sandbox has no Docker daemon.
- `true`: the Sandbox has a Docker daemon, which runs as root in the kernel of the Sandbox.
- `{ enabled: true, resources }`: the same, and the daemon gets a part of the Size.

The daemon runs in the container `dockerd`, which is privileged in the kernel of the Sandbox. Thus only a Sandbox on a
kernel of its own can have Docker access. This is also true where the admin of the cluster accepted less for other
Sandboxes. Such a Sandbox lands only on a node where jr2 proved that the privilege stays in the Sandbox, and that a
Docker daemon can work. When no [Sandbox node](../reference/glossary.md#sandbox-node) has these
[Proofs](../reference/glossary.md#proof), `jr2 up` refuses each Machine that asks for Docker access. jr2 never gives
such a Workspace less in silence, because the Workspace would then fail later for a reason that it cannot see.

Code in a container that the daemon starts can be root in the kernel of the Sandbox, and reach each file and process of
the Sandbox pod. This gives it nothing of jr2's, because jr2 keeps no Harness and no secret of its own in the Sandbox.
The token of an open Turn of a guest harness, which `proxy` takes only for the Turn's models, is in reach of Workspace
code without Docker too ([Secrets and trust](secrets-and-trust.md#the-keys-and-the-tokens)). With a User Container, it
can also reach a person's session there, so `jr2 up` warns at each converge.

The daemon listens on Docker's own socket, `/var/run/docker.sock`, so each tool finds it with no setting. The daemon
mounts `/work` at its own path, so a bind mount of a Worktree names the same files. Its containers go out through the
Fence, with the Egress list of the Sandbox. They use the memory of the `dockerd` container, which has the whole Size as
its limit unless the Machine gives the daemon a part of it. Docker access is a fact of the Machine, and a `customize()`
can change it. [Give a Workspace Docker access](../guides/give-a-workspace-docker-access.md) gives the steps and the
limits.

## Size

The Size is the most memory and cpu that the whole Sandbox can use. jr2 reserves all of it on the node. Thus a Sandbox
never gets less than its Size, and never uses more. jr2 also enforces the cpu limit.

The Size is a fact of the Machine, as its image is. It is never set for one run. jr2 finds it in this way:

1. The Machine's Size is the `resources` of its `workspace()`. Each field that `customize(machine, { resources })` gives
   replaces the same field. For example, `customize()` with memory `6Gi`, over a `workspace()` with memory `3Gi` and cpu
   `2`, gives memory `6Gi` and cpu `2`.
2. When the Machine states a Size, jr2 uses it. A field that it does not state comes from the kit default: memory `2Gi`,
   cpu `1`.
3. When the Machine states no Size, jr2 uses [`sandbox.resources`](../reference/config.md#sandbox-resources) in
   `jr2.config.ts`. A field that it does not state comes from the kit default.

A Size is `{ limits: { memory, cpu } }`, and nothing else (see [`Size`](../reference/authoring-surface/type-size.md)).
Inside the pod, a User Container gets the part that `user` gives it, or shares the rest. The Docker daemon does the same
with the part that `docker` gives it. The `sandbox` container gets the rest. `jr2 up` refuses a Size that leaves the
`sandbox` container less than 256Mi of memory. The Custodian is a different pod, and it is not a part of the Size.

When a Sandbox runs on a kernel of its own, its VM uses more memory and cpu on the node than the Size. This cost is on
top of the Size, and the `sandbox` container still gets its whole part. The scheduler and a quota of the cluster count
the Size and this cost together. `jr2 up` prints the cost beside the Size.

## Placing

A Sandbox waits until a node has room for its Size. It can also wait for room under a quota of the cluster. This wait is
the Workspace's [Placing](../reference/glossary.md#placing) state. jr2 sets no time limit on it, because jr2 cannot tell
"full now" from "never fits". When your Machine needs a limit, put an `after` on the state that holds the Workspace.

The wait shows in the [Console](../reference/glossary.md#console) and in the CLI. [`jr2 runs`](../reference/cli.md#runs)
marks a run that has a Workspace in `placing`. `jr2 status <run id>` gives the reason, in the words of the scheduler or
the quota, or of the operator when no node has the Proofs. `<run id>` is the id that `jr2 run` printed, or a prefix of
it. The body gets no event.

A Sandbox lands where an ordinary pod lands. These nodes are the Sandbox nodes of the Instance. You label no node for
them, and the set changes when nodes join or leave the cluster. Of these nodes, a Sandbox lands only on one with the
Proof of each thing that its Workspace needs. `jr2 up` and [`jr2 cluster prove`](../reference/cli.md#cluster-prove) try
each node and write the Proofs. Thus a node that joins the cluster gets no Sandbox until one of them runs again
([Converge](converge.md#trials-and-proofs)). While no node has the Proofs, the operator makes no Sandbox, and the
Workspace waits in Placing. To limit the nodes, set
[`sandbox.nodeSelector`](../reference/config.md#sandbox-nodeselector) and
[`sandbox.tolerations`](../reference/config.md#sandbox-tolerations) in `jr2.config.ts`.

A Machine that needs a different kind of node names a [Node class](../reference/glossary.md#node-class):
`workspace(body, { nodeClass: "highmem" })`. The Machine does not know the labels of your cluster, so your
`jr2.config.ts` gives the nodes, in [`sandbox.nodeClasses`](../reference/config.md#sandbox-nodeclasses). The Sandbox,
the Command pods and the script pods of that Workspace then run only on those nodes. A Node class says only where a
Sandbox runs. It gives no device, such as a GPU, and no Size. See
[Send a Workspace to other nodes](../guides/move-from-kind-to-a-shared-cluster.md#send-a-workspace-to-other-nodes).

After Placing, the pod has 120 seconds to become ready. In rare cases, the container runtime of the node cannot start a
pod, and a new pod starts. When the pod did not start in 60 seconds, because the runtime failed or a volume of the pod
was not ready, the operator makes the Sandbox again, one time, and the run continues. Nothing is lost, because nothing
ran in the first pod. `jr2 status <run id>` and `jr2 run` then name the first pod and its node, and the run keeps the
[Incident](../reference/glossary.md#incident) `sandbox-replaced`. The new pod must become ready in the same 120 seconds.
If not, the run faults, and the error names both faults.

The operator makes a Sandbox again only when the kubelet of the node is 1.36 or later. An older kubelet does not tell a
pod that cannot start from a pod whose image is still pulled. There, and for a runtime that does not answer, the run
faults after the 120 seconds.

## The life of a Workspace

A Workspace goes through these states:

1. `placing`: the Orchestrator asks for the Sandbox, and waits for a node.
2. `provisioning`: the pod starts.
3. `attaching`: the Harness clones each Repo Slot, through the guest agent, and gets the large files of its base. With
   no Repo Slot, this state has nothing to do.
4. `running`: the body runs.
5. `teardown`: the body is in a final state, and jr2 deletes the Sandbox.
6. `failing`: the body invoked [`fail`](../reference/authoring-surface/fail.md), and jr2 deletes the Sandbox. Then the
   Workspace sends the same [Failure](../reference/glossary.md#failure) up to its parent.

The output of the Workspace is the output of the body.

A final state of the body deletes the Sandbox, with each commit in it. Push the work before the body ends: with a
[`push`](../reference/authoring-surface/push.md) Effect, or by hand while the run waits. A body that must keep its
Sandbox waits in a state that is not final, such as at a Gate. The Sandbox stays while the run waits.

A Failure also deletes the Sandbox, with each commit in it. To keep the work for a person to read, wait at a Gate before
the state that fails.

When the parent leaves the state that invokes the Workspace before the body ends, for example on an `after` or on an
event, the Workspace stops. jr2 then deletes its Sandbox, with each commit in it. A restart of the
[Orchestrator](../reference/glossary.md#orchestrator) does not stop a Workspace, and keeps its Sandbox.

A parent that invokes the same Machine again from the same state gives the new Workspace the same Sandbox name. When the
parent does this in the same transition that stops the old Workspace, jr2 does not delete the Sandbox. That happens on a
retry after the parent catches a Failure or a defect, or when it enters the state again at once. The new Workspace takes
the Sandbox over, with the Worktree and each commit of the attempt before it, as a restore does.

When the parent leaves the state, and enters it again later, jr2 deletes the old Sandbox when the parent leaves. The new
Workspace waits until that delete is done. Then it gets a new Sandbox with the same name, and an empty `/work`.

When a run faults after its Sandbox was placed, the Sandbox stays, so that you can look inside it. agent-sandbox removes
it 30 minutes after the last renewal of its Lease. A defect that a parent catches with `onError` does not fault the run,
so jr2 deletes the Sandbox of the Workspace that the defect ended after that step. jr2 immediately deletes a Sandbox
that it never placed. `CANCEL` deletes the Workspaces of the run, unless you send it with `--keep` (see
[`jr2 send`](../reference/cli.md#send)).

## Lease and Continuity

Nothing in the cluster stands for a run. Thus the Orchestrator must say that it still wants each Sandbox. The
[Lease](../reference/glossary.md#lease) does this: about every 5 minutes, the Workspace moves the time at which
agent-sandbox deletes its Sandbox to 30 minutes after the renewal. It does this from the write of the Sandbox to its
teardown, `placing` included. When the Lease stops for 30 minutes, agent-sandbox removes the Sandbox, and its pod goes
with it. Thus a Sandbox that nobody wants does not stay. agent-sandbox removes it also when the Orchestrator is down.

[Continuity](../reference/glossary.md#continuity) asks a different question: is the Sandbox still the one that the body
attached to? A Sandbox has one pod for its life, and that is the pod that started. The work in `/work` is only in that
pod. When a person or the cluster deletes or evicts the pod, or its node goes, the Sandbox is Lost. The operator records
the UID of that pod, and judges the Sandbox by it. A Sandbox and its Custodian are one unit: when the Custodian pod is
gone, the Workspace is Lost too. jr2 does not make the pod again, because a new pod has none of the work: its admission
policy `jr2-sandbox-created-once` refuses a second pod for a Sandbox.

The Orchestrator watches its Sandboxes. While the body runs, when it sees a Sandbox that is Lost or gone, it sends
[`workspace.lost`](../reference/mechanism-events.md#workspace-lost) to the body, with the reason. The body decides what
to do. In the example, the body goes to its `lost` state, which invokes `fail`, and the run ends `failed`. A restart of
a container does not lose the Workspace: the pods and `/work` stay.

## Rules

- `workspace()` takes the run input in `input`. It refuses a body that declares its own `input`.
- `repos` names at least one Repo Slot, or is `open`, or is not there. jr2 refuses `repos: {}`. A slot key starts with a
  letter, because it is a folder name.
- `jr2 up` refuses a Workflow with an Open Repo Slot that nobody bound.
- A per-run url must match an entry of [`git.credentials`](../reference/config.md#git-credentials). jr2 refuses the url
  before it makes the Sandbox when no entry matches it. Thus a run cannot send the cluster's credentials to a host that
  it chooses.
- The host of a Repo is a DNS name, never an address. `jr2 up` refuses a bound url whose host is an address, and the
  attach refuses such a per-run url.
- The url of a Repo is an https, http or ssh url. `jr2 up` refuses a bound url that is a local path or a `git://` url.
- `jr2 up` refuses a Repo Slot name that starts with `.`, because `/work/.jr2/` is reserved for jr2.
- A cut of the branch that `default/` holds is `refused`, and the reason names `/work/<slot>/default`.
- An attach whose base has a large file that the Repo cache cannot get fails. The run faults, and the Sandbox stays.
  [Give the cluster git credentials](../guides/give-the-cluster-git-credentials.md#rules) gives the text of the fault.
- A cut whose large files the Repo cache cannot get, or cannot get in the time that the cut has, is `refused`. The
  reason names the files. [Cut a Worktree](../guides/cut-a-worktree.md#rules) gives the text and the form of `<list>`.
- A `command` or a Script that runs on a commit gets the pointer of each large file, not its contents. A file of `files`
  has its contents.
- A `push` whose large files the LFS server does not hold after the upload is `rejected`, and nothing is pushed.
- With no Repo Slot, `jr2 up` refuses a `worktree()`, a `push`, a Script with a `pin`, and a `command` that runs on a
  commit.
- A Size has only `limits.memory` and `limits.cpu`. jr2 refuses `requests` and each other key.
- A Sandbox reaches only the names that its Egress list permits, and the hosts of its Held secrets. The Custodian
  refuses a request to the host of a Held secret that carries no Stand-in.
- An address is never an entry of the Egress list. A connection of the Sandbox to an address gets no answer.
- A host that jr2 itself calls from the Custodian needs no entry: a model endpoint, an MCP server, and the target of an
  Effect.
- A `git push` from the Sandbox to the host of a Repo of the Workspace is refused. A `push` Effect publishes a branch.
- An entry with `*.` permits TLS and HTTP only. A protocol that sends no name needs an exact name.
- `jr2 up` refuses a Size that leaves the `sandbox` container less than 256Mi of memory, or no cpu.
- Under a Workspace with Repo Slots, a Turn states its `cwd`, and a `command`, a Script, a `push` and an `http` Effect
  with a file body state their `worktree`. A Turn that wants `/work` states `cwd: "/work"`. An Agent with
  `workspace: "none"` needs no `cwd`.
- A `push`, a `command` in a Command pod, and an `http` Effect with a file body need a Worktree that a cut of this run
  made.
- Under a Workspace with more than one Repo Slot, a `push` names its `slot`.
- Docker access is `true`, `false`, or `{ enabled: true, resources }`.
- A Sandbox lands only on a node that has each Proof that its Workspace needs.
- `jr2 up` refuses a Machine with Docker access when it has Sandbox nodes and none of them has each Proof that Docker
  access needs.

The guides and the Reference give the refusal text of each rule.

## Read next

- [Cut a Worktree](../guides/cut-a-worktree.md)
- [Review in a nested Workspace](../guides/review-in-a-nested-workspace.md)
- [Look inside a Sandbox](../guides/look-inside-a-sandbox.md)
- [Add tools to the Sandbox](../guides/add-tools-to-the-sandbox.md)
- [Size a Workspace](../guides/size-a-workspace.md)
- [Give a Workspace Docker access](../guides/give-a-workspace-docker-access.md)
- [Give the cluster git credentials](../guides/give-the-cluster-git-credentials.md)
- [Effects](effects.md), [Composition](composition.md), [Architecture](architecture.md)
- Reference: [`workspace`](../reference/authoring-surface/workspace.md),
  [`worktree`](../reference/authoring-surface/worktree.md),
  [`RepoSlot`](../reference/authoring-surface/type-reposlot.md), [`Size`](../reference/authoring-surface/type-size.md),
  [`UserContainer`](../reference/authoring-surface/type-usercontainer.md),
  [`DockerDaemon`](../reference/authoring-surface/type-dockerdaemon.md),
  [`workspace.lost`](../reference/mechanism-events.md#workspace-lost), [`sandbox`](../reference/config.md#sandbox)
- [ADR-0012](../reference/decisions/0012-workspace-wrapper-machine.md): `workspace()` wraps a body Machine and owns only
  Sandbox lifecycle
- [ADR-0075](../reference/decisions/0075-a-machine-cuts-a-worktree-and-the-workspace-only-clones.md): a Machine cuts a
  Worktree, and the Workspace only clones
- [ADR-0080](../reference/decisions/0080-a-nested-workspace-takes-a-handoff-at-its-cut.md): a nested Workspace takes a
  Handoff at its cut
- [ADR-0051](../reference/decisions/0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md): a Repo is a
  slot on the `workspace()` and a cache in the Instance
- [ADR-0053](../reference/decisions/0053-a-fetch-inside-the-sandbox-asks-the-cache-and-the-cache-asks-the-remote.md): a
  fetch inside the Sandbox, and a large file, ask the cache of the Instance
- [ADR-0060](../reference/decisions/0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md): a Workspace states
  its Size, and jr2 reserves all of it
- [ADR-0064](../reference/decisions/0064-a-workspace-waits-for-capacity.md): a Workspace waits for capacity
- [ADR-0021](../reference/decisions/0021-workspace-continuity-is-a-lease-that-answers-back.md): Workspace Continuity is
  watched, and the Lease asserts
- [ADR-0085](../reference/decisions/0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md):
  a Sandbox runs on a kernel of its own, and only such a Sandbox gets Docker
- [ADR-0089](../reference/decisions/0089-jr2-states-what-a-sandbox-requires-of-its-cluster-and-proves-it.md): jr2 states
  what a Sandbox requires of its cluster, and proves it
- [ADR-0005](../reference/decisions/0005-sandbox-pod-composition.md) and
  [ADR-0037](../reference/decisions/0037-a-sandbox-image-is-built-or-brought-jr2-adds-only-the-guest-agent.md): the pod,
  and the Sandbox Image
- [ADR-0084](../reference/decisions/0084-a-sandboxs-only-network-leads-to-the-custodian.md): a Sandbox's only network
  leads to the Custodian
