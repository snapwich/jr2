---
title: Secrets and trust
description: Where jr2 keeps each credential, the keys and tokens it makes, and what a caller sees without one.
---

jr2 keeps each credential of the `secrets` list, each git credential, and each key of its own out of the
[Sandbox](../reference/glossary.md#sandbox), where [Workspace code](../reference/glossary.md#workspace-code) runs. A
[Custodian](../reference/glossary.md#custodian), outside the Sandbox, holds the credentials that the work of a Workspace
uses. The [Orchestrator](../reference/glossary.md#orchestrator) holds the keys of jr2's own. A
[Command pod](../reference/glossary.md#command-pod) holds only the Effect secrets that its one command names, and none
when it names none. A [Held secret](../reference/glossary.md#held-secret) is a credential that the work of an
[Agent](../reference/glossary.md#agent) uses: `proxy`, a container of the Custodian, holds it, and the
[Harness](../reference/glossary.md#harness) holds only its [Stand-in](../reference/glossary.md#stand-in). An
[Effect secret](../reference/glossary.md#effect-secret) is a credential that an
[Effect](../reference/glossary.md#effect) uses: an [Effector](../reference/glossary.md#effector) holds it. jr2 also
makes its own tokens and keys, for each caller of the Orchestrator and of each Custodian. Without a token, a caller can
see each [Machine](../reference/glossary.md#machine) and where each live run is in it, but it cannot control a run.

## Why it exists

An Agent's [Working tools](../reference/glossary.md#working-tools) give it a shell in the Sandbox. Thus the Agent can
run each program of the image, and it can send what it reads to each host that its Sandbox can reach. If a model API key
were in its reach, the Agent could take it away. If the credential of the Orchestrator's API were in its reach, the
Agent could answer its own review [Gate](../reference/glossary.md#gate), or send a pick for a different Agent.

jr2 does not try to hide the API from the Agent. Instead, it keeps each credential out of the Sandbox. jr2 keeps no
program and no secret of its own in a Sandbox, other than the [guest agent](../reference/glossary.md#guest-agent), which
holds no secret. Thus Workspace code can be root in the Sandbox and still get no key of jr2's. While a Turn of a
[guest harness](../reference/glossary.md#guest-harness) is open, the Sandbox holds that Turn's token, which `proxy`
takes only for the Turn's models and replaces with the model key ([The keys and the tokens](#the-keys-and-the-tokens)).
[Architecture](architecture.md) tells where each part runs.

## One list, and the name decides

[`jr2.config.ts`](../reference/config.md) has one [`secrets`](../reference/config.md#secrets) list. An entry goes to
each place that names it, and to no other place:

<<< @/examples/concepts/secrets-and-trust/jr2.config.ts

- The Custodian of a Workspace holds a Held secret when its [`workspace()`](../reference/authoring-surface/workspace.md)
  lists the name under `secrets`. It also holds the key of each provider that an Agent of that Workspace uses, and the
  `secret` of each MCP server that an Agent of that Workspace names.
- The `proxy` container of the [Instance Custodian](../reference/glossary.md#instance-custodian) holds only the model
  keys of the Menu-only Agents that its Harness hosts, and the secrets of the MCP servers that they name. Its Effector
  holds Effect secrets, as the next items tell.
- An Effect claims an Effect secret when it names it with [`secret()`](../reference/authoring-surface/secret.md). An
  `mcp` Effect claims the `secret` of its server for the
  [Instance Effector](../reference/glossary.md#instance-effector).
- A [Hook](../reference/glossary.md#hook) that checks a signature with a shared secret (`mac`) claims that secret for
  the Instance Effector, as an Effect does.
- One entry can be a Held secret and an Effect secret at the same time. The placement is a fact of each place that names
  it, not of the entry.
- An entry that nothing names goes nowhere, and [`jr2 up`](../reference/cli.md#up) warns about it.

Two more fields name an entry of the list:

- [`harness.provider.secret`](../reference/config.md#harness-provider-secret) makes it a Held secret. Each Custodian
  whose Agents use the custom provider holds it. With no `hosts`, it goes only to the host of
  `harness.provider.baseUrl`.
- A `token` in [`git.credentials`](../reference/config.md#git-credentials) makes it a git token (see
  [Git credentials](#git-credentials)).

In each field of `jr2.config.ts`, a plain string that gives a secret is a name of this list. A Kubernetes Secret is
always a reference, such as `{ secretRef: { name } }`.

`jr2 up` reads the values on your computer, from your shell or `.env`. It writes each value only into the Secrets of the
containers that hold it. An entry can also name a key of a Secret that you manage, with `valueFrom`. A tool such as
External Secrets can write that Secret, for example from Vault. Put the object of that tool in the folder `manifests/`
of the Instance, and `jr2 up` applies it (see [Your own objects](converge.md#your-own-objects)). `jr2 up` does not copy
the Secret: the container that holds the value mounts that one key.

### When a value changes

A new value in a Secret that you manage reaches the pods that run, in about one minute, with no `jr2 up`:

- `proxy` and the Repo cache spend the new value at their next request.
- An Effector spends it at the next [Effect](../reference/glossary.md#effect) that starts. An Effect that runs keeps the
  value that it started with. The Effector removes the old value from each output too, not only the new one.
- A Command pod gets the value that the Secret holds when the pod starts.

These two cases are different:

- A value from `.env` changes only when you run `jr2 up` again.
- A Hook that checks a token (`token`) compares it with a digest that `jr2 up` makes. Run `jr2 up` after you change that
  token.

## Held secrets

`proxy` holds the value of each Held secret of its Workspace. The Harness, and the Sandbox for a secret that its
`workspace()` lists, hold only the Stand-in: `jr2-held-<NAME>`. A Stand-in is not a secret. It has a meaning only to
`proxy`, only from a caller that may spend that secret, and only toward a host that the secret is bound to. A Held
secret is never in a Sandbox and never in the Harness.

`proxy` decides who can spend a Held secret by where the request arrives:

- On the ports that the Sandbox reaches, `proxy` swaps only the Stand-ins of the secrets that the `workspace()` lists.
  The Stand-in of a model key that arrives there is not swapped, unless the `workspace()` lists that key. Thus code in
  `/work` cannot call the model with your key unless you allow it. jr2 records the use of each Turn, and a call that you
  did not allow cannot go around that record.
- When an Agent of the Instance has a [guest harness](../reference/glossary.md#guest-harness), `proxy` serves
  `model.jr2.internal` on those ports, to each Sandbox of the Instance. There it takes only the token of a Turn of a
  guest harness that is open, and only for the models of that Turn. It puts the model key in place of the token, and
  counts the tokens of the Turn.
- On the loopback of the Custodian pod, `proxy` serves the Harness alone. There it swaps the Stand-ins of the model keys
  and of the MCP servers' secrets of the Agents whose Turns run in that Harness. The Harness names its target by an id,
  so it cannot name a host.

No tool needs a proxy setting, and jr2 sets no `HTTPS_PROXY`. For each request from the Sandbox to a host that a Held
secret is bound to, `proxy` does these things:

1. It ends the TLS connection with a certificate from the CA of that Sandbox. Each Sandbox has a CA of its own
   ([Rules](#rules)).
2. It replaces the Stand-in with the value, in the headers that the entry names.
3. It opens its own TLS connection to the host, and verifies the certificate of the host.

`proxy` swaps a Stand-in in these forms, and in no other:

- the Stand-in alone, as the value of the header;
- a token scheme and the Stand-in, such as `Bearer <Stand-in>` or `token <Stand-in>`: the schemes `Bearer`, `Token`,
  `ApiKey`, `Bot` and `SSWS`, in any case. An entry that states [`scheme`](../reference/config.md#secrets-scheme) names
  one scheme, and then only that scheme is swapped;
- the password of a Basic credential, for a secret that rides a Basic pair, as git sends a token.

`proxy` removes each other credential header from the request. Two Held secrets can go to one host in one header, such
as the tokens of two MCP servers of one service: `proxy` chooses the value by the Stand-in that the header holds. It
refuses a request to a bound host that has no Stand-in in its headers. A host that a Held secret is bound to needs no
entry on the [Egress list](../reference/glossary.md#egress-list). `proxy` carries traffic to each other host only when
the Egress list permits that name ([Workspaces](workspaces.md#the-network-of-a-sandbox)).

These fields of an entry bind a Held secret. They do not place it:

- [`hosts`](../reference/config.md#secrets-hosts): the hosts that the value can go to. A known model key with one
  default host, such as `ANTHROPIC_API_KEY`, can leave it out. It then goes only to the host of its provider. The
  `secret` of an MCP server can leave it out too. It then goes only to the host of the server's URL, in the header
  `authorization`.
- [`headers`](../reference/config.md#secrets-headers): the headers in which `proxy` replaces the Stand-in.
- [`paths`](../reference/config.md#secrets-paths): the path prefixes that the value can go to.
- `scheme`: the one scheme that comes before the Stand-in in the header.

A `git fetch` in the Sandbox needs no credential. `proxy` sends a fetch of a Repo of its Workspace to the Repo cache,
with a capability that names the Repos of that Workspace, and the Repo cache fetches with the clone credential
([Architecture](architecture.md#the-repo-cache)).

### Intercepted and tunneled hosts

Each host that a Sandbox reaches is one of two kinds:

- An [Intercepted host](../reference/glossary.md#intercepted-host): each host that `proxy` holds a secret for that the
  `workspace()` lists; the host of each Repo of the Workspace; the names of jr2's own routes; and each entry of the
  Egress list with `intercept: true`. `proxy` ends the TLS, so it reads each request. It checks the `Host` header, and
  it puts a secret in place of its Stand-in. The client must trust the CA of the Sandbox.
- A [Tunneled host](../reference/glossary.md#tunneled-host): each other host of the Egress list. `proxy` checks the name
  and carries the bytes. The client sees the host's own certificate or host key, and `proxy` does not see what is sent.
  A Stand-in that goes to a Tunneled host arrives as it left.

Mark a host `intercept: true` when the Custodian must see what goes to it. A client that pins a certificate, or that
uses a client certificate, cannot connect to an Intercepted host.

### What a Held secret does not stop

- **Workspace code can spend a key that the `workspace()` lists.** While the Sandbox lives, a program in the Sandbox can
  send requests through `proxy` to the bound host of that key. A key that can make new keys gives Workspace code a key
  that it can take away. Use a key with no admin rights. Set narrow `paths`.
- **Workspace code can spend the model key while a Turn of a guest harness is open.** The guest harness runs in the
  Sandbox and holds the token of its Turn. Thus a program beside it can read that token and call the model with it.
  `proxy` refuses the token when the Turn ends. See
  [Run an Agent in Claude Code](../guides/run-an-agent-in-claude-code.md).
- **A response passes with no change.** If a host puts the full key in a response, the Agent reads it.
- **A Tunneled host is open for read and for write, at each host behind its address.** `proxy` does not see inside its
  TLS. A client can name a permitted host in the TLS name and a different host of the same CDN in the `Host` header, and
  some CDNs serve that host. A client can also write to a permitted host with an account of its own, such as an
  `npm publish`. `intercept: true` closes both for that host.
- **A `*.` entry is a way for data to go out.** When a Sandbox connects to a name below the domain, `proxy` looks up
  that name, so the owner of the domain sees each label of it. An exact name closes this.
- **A key that signs the request cannot be a Held secret.** A SigV4 or ADC credential signs the request, and `proxy`
  cannot put a value into a signature. Use an Effect secret for such a credential. For a model provider, use a gateway
  that holds the credential, and make the key of the gateway a Held secret.
- **A tool must trust the CA of the Sandbox.** jr2 puts the CA of the Sandbox in the system store of each container of
  the Sandbox pod, and sets the trust variables of Node.js, OpenSSL, Python, git and other tools in the `sandbox`
  container. A client that reads neither, or that pins a certificate, cannot connect to an Intercepted host. It sends
  nothing.

### The dial guard

Each connection that `proxy` or the Effector opens to the outside goes through one check, the dial guard. The guard
judges each address of a name, at the time of the dial:

- It always refuses a loopback or link-local address, the cloud metadata address included, and an address of the
  Custodian pod itself.
- It refuses a private address, such as `10.0.0.0/8` or `192.168.0.0/16`, and each pod and Service range of the cluster,
  unless the config names that target exactly: an exact name of the Egress list, or the URL of a model, an MCP server or
  an Effect.
- A `*.` entry and `["*"]` never reach such an address, because the owner of the name chooses its address.

A Sandbox reaches no address but its Custodian. Thus no Sandbox reaches the metadata service of a node. A Custodian is a
pod on the network of the cluster, so give pods no node credential: see
[Move from kind to a shared cluster](../guides/move-from-kind-to-a-shared-cluster.md#check-the-cluster).

## The env of the Sandbox and of the Harness

No program in the Sandbox is confined by jr2. A Sandbox behaves like an ordinary Linux host: each program that the guest
agent starts can do all that the user of the `sandbox` container can do. jr2 keeps what the Agent must not touch in the
Custodian, and not behind a rule in the Sandbox.

Your env has two tiers, and no value of one reaches the other:

- [`sandbox.env`](../reference/config.md#sandbox-env) and `sandbox.envFrom` are the env of the `sandbox` container of
  each Sandbox: what the Agent's tools and builds need. Workspace code can read each value.
- [`harness.env`](../reference/config.md#harness-env) and `harness.envFrom` are the env of the `harness` container of
  each Custodian, and of the [check pod](../reference/glossary.md#check-pod) of `jr2 up`: what the Harness process
  needs, such as the region of a provider. No program of the Sandbox gets them.

A program in the Sandbox starts with the env of the `sandbox` container: the `ENV` of the image, `sandbox.env`,
`sandbox.envFrom`, the trust variables, and the Stand-in of each Held secret that the `workspace()` lists, under the
name of that secret. jr2 adds to `PATH`, and adds `safe.bareRepository=explicit` for git, in `GIT_CONFIG_COUNT`,
`GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>`, after the image's own entries (see
[What the image must have](../guides/add-tools-to-the-sandbox.md#what-the-image-must-have)). jr2 removes the proxy
variables, such as `HTTPS_PROXY` and `NO_PROXY`, because each connection goes through the Fence to the Custodian, and
the Harness logs one line that names them.

The Harness reads the [project context](agents-and-turns.md#the-project-context) of an Agent (`AGENTS.md`, `CLAUDE.md`
and the skills) from the Sandbox, as data, through the guest agent. A guest harness reads its own project context in the
Sandbox.

The Harness reads each Agent's [Menu](../reference/glossary.md#menu) and sends each pick itself, to the Orchestrator, on
a connection where it proves its own key ([The keys and the tokens](#the-keys-and-the-tokens)). The Sandbox holds no
Harness key and cannot reach the Orchestrator. Thus code in `/work` cannot send a pick for an Agent, also when a
different Agent runs it. The one exception is an Agent with a guest harness, while its Turn is open
([The keys and the tokens](#the-keys-and-the-tokens)). An Agent can still try to change what a different Agent does with
the text that it writes, such as a comment in a file. The other Agent's model decides each of its own picks.

## Docker access

With [Docker access](../reference/glossary.md#docker-access), Workspace code can ask the Docker daemon of the Sandbox
for a container. The daemon runs as root in the kernel of the Sandbox. Code in a container that it starts can be root in
that kernel, and reach each file and each process of the Sandbox pod: `/work`, and the Stand-in of each secret that the
`workspace()` lists, which its code can read without Docker too.

This gives it nothing of jr2's: no Harness, no Effector, no key and no secret of jr2's is in the Sandbox pod. The token
of an open Turn of a guest harness, which `proxy` takes only for the Turn's models, is in reach without Docker too.
These hold with Docker access as without it: the value of each Held secret and of each Effect secret stays in the
Custodian. Workspace code cannot act for an Agent, except for an Agent with a guest harness while its Turn is open, as
without Docker. The Orchestrator checks each pick against the [Allowed picks](../reference/glossary.md#allowed-picks) of
its Turn, and Workspace code cannot answer a Gate. The Sandbox's own kernel keeps the node safe, and the Fence holds for
each container.

Two things change. Workspace code can reach the files and processes of the
[User Container](../reference/glossary.md#user-container), and thus the credentials of a session there, such as a
forwarded ssh agent: `jr2 up` warns at each converge for a Workspace that has both. And Workspace code can have each
right in the kernel of the Sandbox. Thus jr2 tries the reach to the node with each right too, before such a Sandbox
lands there. The admin of the cluster can accept a lower [Level](../reference/glossary.md#level) of that reach. A
container can then connect to the vsock of the node, which the Fence does not see.
[Give a Workspace Docker access](../guides/give-a-workspace-docker-access.md) tells more.

## What jr2 trusts in the cluster

`jr2 up` proves on each node what a Sandbox needs of its cluster
([Converge](converge.md#what-a-sandbox-needs-of-its-cluster)). A [Proof](../reference/glossary.md#proof) has limits:

- **It is of the time of its [Trial](../reference/glossary.md#trial).** A new kernel version of the node makes it void.
  A change of the CNI does not, so jr2 sees that change only at the next `jr2 up` or `jr2 cluster prove`.
- **It shows that a kernel boundary is there, not how strong it is.** A VM and a kernel in user space both pass. The
  admin of the cluster selects the runtime.
- **It is of the ways that jr2 tried.** For the reach to the node, jr2 tries vsock. For the Fence, jr2 does not try a
  forged source address.

jr2 trusts these parties, because each of them can make a Proof false or lower what it must show:

- Each person who can change a node, its Proofs, the CNI or the cluster's record. This is the right of a cluster's
  admin.
- The kubelet of each node, because it reports the result of each Trial there. The admission plugin `NodeRestriction`
  stops a kubelet that writes a Proof on its own node. On a cluster without the plugin, a node can give itself a Proof.

In the namespace of the Instance, jr2 also trusts each person who can make a pod, or change a NetworkPolicy or a label.
Such a person cannot make a Proof false, because the Trials for the Proofs run in other namespaces. But the person can
open the Fence of that Instance. A NetworkPolicy can permit more traffic, and a pod with the label of a pair reaches the
Custodian of that pair. No Proof shows this. `jr2 up` tries the Fence in that namespace at each converge, so it sees
only what is there at that time.

## Effect secrets

An Effector holds the value of each Effect secret that its Effects name, as a file of its own mount. The Effector of a
Workspace's Custodian holds the secrets of each `http` Effect whose body is a Worktree file, and of each `command` that
names a secret, in its `secrets` or in the text of a file, that the Workspace's body invokes. It also holds the push
credentials of the Workspace's Repos. The Instance Effector holds the secrets of each other `http` Effect, of each `mcp`
Effect and of the Hooks. The Orchestrator never holds the value, and no Workspace code runs in an Effector. The Instance
Effector also makes each call of a [Query](../reference/glossary.md#query), and holds its secret. [Effects](effects.md)
tells which Effects run in which Effector.

A `command` that names an Effect secret can run the Agent's code, such as `npm run deploy`. Thus it does not run in the
Effector. It runs in a [Command pod](../reference/glossary.md#command-pod): a pod of its own, which the Agent cannot
reach. The definition says what the program works on: a clone of one commit of the Agent's branch, the files that it
names, or an empty folder. The pod holds the Effect secrets that the command names, and no other secret: no key of
jr2's, no push credential and no other Effect secret. It is behind the Fence of the Workspace's Sandbox. A `command`
with a `pin` or `files` runs in a Command pod too, and holds no secret when it names none.

The function of a [Script](../reference/glossary.md#script) or of a Query holds no secret. It runs in a pod of its own,
with no network, that only the Orchestrator connects to
([Architecture](architecture.md#the-script-pod-and-the-query-pod)). Four facts stay true, and you write the Workflow for
them. [Run a Script](../guides/run-a-script.md) and [Read with a Query](../guides/read-with-a-query.md) tell how, and
[Effects](effects.md#where-a-false-value-reaches-a-write) names each place where a false value reaches a write:

- **A value of a Script is the word of the Sandbox.** An Agent can change the files and the programs there. With
  `pin: true`, the programs run on a clean clone of one commit, but a program of that commit is code of the Agent too.
  It can change what a later program of the same Script reads. So read each fact that you need before you start it.
- **A Query with `reads: true` can send what its function decides.** The mark is your statement, and the server can do a
  write. Give the call a token that can only read.
- **A Query sees what its tokens read.** What the function returns goes to the Machine, and a line that it logs goes to
  the feed of the run.
- **The pod of a function holds the code of each Workflow of the Instance.** Do not write a secret in a Workflow.

The Effector removes each Effect secret that it holds from what it returns, in the forms that it sent and in common
encodings. It does not find a changed form of an Effect secret, such as a hash or a part of it.

A `command` whose program runs a file of the commit gives its Effect secrets to that file. Examples are `npm publish`,
which runs the scripts of the package, `make release` and `./scripts/deploy.sh`. The Agent writes the commit. Thus the
file can write a secret in a changed form. `stdout` or `stderr` then gives it to your Machine, and to each Agent that
your Machine gives the output to. The feed of the run gives it to each Caller with `read` on the Workflow. To prevent
this, set `tail: 0` on such a `command`. Then nothing that the program wrote leaves the Custodian of the Workspace: the
output has no `stdout` and no `stderr`, and gives how the command ended and its exit code. The feed gives the same, and
no text of the program. So neither the Agent nor you can read there why the command failed. For the same reason, a
`command` with an Effect secret takes no `output` schema. A `command` whose program runs no file of the commit, such as
`terraform apply` on the files of the commit, does not give its secret to the Agent.

A person approves a commit or a file, and the Agent can change its folder after that. Two options make a credentialed
`command` use only what the person approved:

- `pin: true` runs it on a clean clone of the commit that the input names.
- The expected `sha256` of a file in `files`. When the file has a different one, jr2 starts nothing. Take the hash from
  a place apart from the Sandbox, because the Agent can change what a program of the Sandbox prints. The hash shows that
  the bytes are the approved ones. It does not show which commit they were built from.

## Git credentials

The [`git.credentials`](../reference/config.md#git-credentials) entries give the cluster its git credentials. The
Orchestrator matches a Repo to an entry, and the operator names the Secret of that entry in a pod. Neither reads a git
credential:

- Only the Repo cache reads the clone credential. The Repo cache also gets the Git LFS files with it, and sends it only
  to the origin of the Repo ([Architecture](architecture.md#large-files-in-the-repo-cache)).
- The push credential and the signing key go to the Effector of the Custodian of each Workspace that binds a Repo of the
  entry.

A Repo url that comes from the run input must match an entry of the list, or the operator refuses to make the Sandbox.
[Give the cluster git credentials](../guides/give-the-cluster-git-credentials.md) gives the fields.

A token is an entry of the `secrets` list. An ssh key and a signing key are Secrets that you manage. jr2 mounts only the
keys that it needs from each of your Secrets, and copies none of them. It writes a Secret of its own only for a token
that `jr2 up` reads from your computer.

## The keys and the tokens

jr2 makes its own tokens and keys. `jr2 up` makes the Instance token, the publish token and the signing key the first
time, and keeps them in the `jr2-instance` Secret.

| Credential         | Who holds it                                                                                    | What it lets the holder do                                                                                                           |
| ------------------ | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Instance token     | You and the CLI, through the Kubernetes API                                                     | Everything: start a run, read its full state, answer a Gate, cancel a run, and the routes that no scope opens.                       |
| Named Caller token | A [Caller](../reference/glossary.md#caller) that has no access to the cluster, such as a CI job | The scopes that `callers.tokens` gives its name, for the Workflows that each scope names.                                            |
| Publish token      | `jr2 up`, through the Kubernetes API                                                            | Publish an Assembly to the Orchestrator ([Converge](converge.md#the-assembly)).                                                      |
| Placement key      | The Orchestrator. It derives one key for each Workspace from the signing key, and stores none.  | Prove to the Harness and the Effector of that Workspace that the caller is the Orchestrator.                                         |
| Harness key        | The Harness of one Custodian. See the note below the table.                                     | Read the Menu and send the picks of the Agents whose Turns run in that Harness. The Orchestrator accepts it for that Workspace only. |
| Effector key       | The Effector of one Custodian. See the note below the table.                                    | Answer the Effects of that Workspace. The Orchestrator accepts it for that Workspace only.                                           |

- The Harness and the Effector of a Workspace's Custodian each make a key pair at their first start. A restart of the
  container keeps the key, and a new pod has a new one. For the Instance Custodian, `jr2 up` makes each key pair and
  writes each private key into a Secret that only its container mounts.
- Each wire between the Orchestrator and a Custodian is mutual TLS: each side proves its key, and no bearer token is
  sent. The operator reads the public keys of a Workspace's Custodian from its pod, and gives them to the Orchestrator.
  `jr2 up` gives the Orchestrator the public keys of the Instance Custodian in its config. The Orchestrator trusts those
  keys and no other.
- The Instance token enters no pod. The CLI reads it from the `jr2-instance` Secret over the Kubernetes API. Thus
  Kubernetes RBAC decides who holds it. The CLI is the Caller `token/instance`. It also sends the name of your
  Kubernetes user, and the run records it as the party that the Caller acts for.
- [`callers.tokens`](../reference/config.md#callers-tokens) declares each named Caller token. `jr2 up` makes its value
  one time, in a Secret of its own, `jr2-caller-<name>`. The Orchestrator holds only the SHA-256 digest of each value,
  in the `jr2-caller-digests` Secret, which it mounts. `jr2 caller token <name>` prints the value, which it reads over
  the Kubernetes API.
- `jr2 caller rotate <name>` makes a new value. The Orchestrator reads the digests again when the mount changes. The
  kubelet updates the mount in about one minute, and `jr2 caller rotate` waits for it. When it returns, the old value no
  longer works. No pod restarts.
- When `callers.tokens` no longer declares a name, the next `jr2 up` deletes its Secret, and its value stops working.
- A Harness key is the [control credential](../reference/glossary.md#control-credential) of its Harness. It cannot
  answer a Gate, and cannot speak for a different Workspace. Thus an Agent cannot approve its own work, and a Sandbox
  cannot send a pick for an Agent in a different Sandbox. A Harness key is not a Caller.
- A guest harness is the one exception to the rule that only the Harness acts as an Agent. The Harness still holds its
  key and delivers each pick. But while a Turn of a guest harness is open, Workspace code in its Sandbox can write on
  the stream of the guest harness. Thus it can deliver a pick of the Turn's Allowed picks. Give no guest harness to an
  Agent whose pick must be its own, such as a reviewer.
- The token of a Turn of a guest harness is in the Sandbox, and it is no key. The Harness makes it for one Turn, and
  gives it to the guest harness as its API key. `proxy` admits it only for the models of that Turn, puts the model key
  in its place, and refuses it when the Turn ends. The model key never goes into the Sandbox. While the Turn is open,
  Workspace code can read it and spend the model key with it.
  [Run an Agent in Claude Code](../guides/run-an-agent-in-claude-code.md#give-it-a-model-and-a-key) tells more.

[Callers and Hooks](callers-and-hooks.md) tells how jr2 knows a Caller, and what each scope opens.
[Give a Caller a scope](../guides/give-a-caller-a-scope.md) declares a named Caller token and uses it.

## Open observation, guarded control

Each route of the [HTTP API](../reference/http-api.md) is in one of these access bands:

- [**Open**](../reference/http-api.md#band-open), with no token: the [Workflows](../reference/glossary.md#workflow), the
  structure of each Machine, and the live runs of a Workflow with their states. An open route shows no context of a run,
  and an [Emit](../reference/glossary.md#emit) shows only its type.
- [**Authenticated**](../reference/http-api.md#band-authenticated): the routes of an Agent's Menu and picks. A Harness
  reaches them on the Orchestrator's listener for Harnesses, with its key, and only for the Turns of its own Workspace.
- [**A Caller with a scope**](../reference/http-api.md#band-guarded): the start of a run, the full state of a run, the
  Gates, and cancel. Each route needs one scope of a Caller (`start`, `read`, `answer`, `cancel` or `steer`) for the
  Workflow of the run. The Instance token has each scope for each Workflow. A named Caller token has the scopes that its
  entry gives it. A Harness key is not a Caller.
- [**Instance token only**](../reference/http-api.md#band-instanceonly): the routes that no scope opens, such as a
  runtime Chart and the log of a Hook (`GET /hooks/:name`).
- [**A Hook's verifier**](../reference/http-api.md#band-hook), with no bearer token: `POST /hooks/:name`. The verifier
  of the Hook checks each delivery.

Thus the Console shows the Machines and the runs without a token. When you type a Caller's token in the Console, or log
in at an issuer that the Instance declares, the Console also shows the controls that the Caller's scopes open: start,
the Gates, cancel and steer. The Console keeps the credential in the session storage of the browser tab, and forgets it
when you close the tab. [Open the Console](../guides/open-the-console.md) tells how.

"Open" means open to each caller that can reach the Service of the Orchestrator: a port forward, a pod in the cluster,
or an ingress. The names of the states and the types of the Emits are open.

The [metrics](../reference/metrics.md) are outside these bands. The Orchestrator serves them on a port of their own,
9464, with no token. A metric is a sum: it names no Caller and no text of a run. Its labels are names that an author
wrote, such as a Workflow, an Agent and a model, and fixed words of jr2. The bucket line of a histogram also names the
run that gave its last value, by its run id. Thus each caller that can reach port 9464 can read the cost of each
Workflow, the count of each kind of [Incident](../reference/glossary.md#incident), and some run ids.

When `traces.endpoint` is set, the Orchestrator sends the [spans](../reference/spans.md) of each run to that endpoint,
with no token. A span holds run ids, Instance IDs, the names of states, Agents and Gates, the id of the Pool item that
started a run, and the Usage of each run and Turn. The name of a state of a Chart is the name that its planner wrote. It
holds no text of a conversation and no name of a Caller. Each person who can read your trace store can read these spans.
Give the trace store the same trust as your log store.

The Harness writes each Agent's conversation to its container log. The log has the prompts, the model's text and
thinking, its tool calls and the answers to its picks. It does not write the results of the Working tools or of the MCP
tools. Each person who can read the pod logs of the namespace can read these conversations.

The Orchestrator also keeps each conversation, with the same cut, for `runs.retain` (30 days by default). Thus the kept
copy has the same residual as the log: an answer to a pick can carry a held value that an upstream wrote into a
`command` output, or a secret in a form that the scrub does not catch. A Caller with `read` on the Workflow can read the
kept copy with `GET /runs/:runId/conversations`.

## Rules

- A model key goes in the `secrets` list. `jr2 up` refuses a known model key in `harness.env` or `sandbox.env`, or in a
  Secret or a ConfigMap that `harness.envFrom` or `sandbox.envFrom` names.
- A Held secret goes only over `https://`. `jr2 up` refuses `harness.provider.secret` when `harness.provider.baseUrl` is
  not `https://`. A local model over plain `http://` has no key.
- A Held secret goes only to a DNS name, never to an address: the Custodian checks the certificate of the host against
  the name. `jr2 up` and `jr2 check` refuse an address in each place that gives a Held secret its host: `hosts`,
  `harness.provider.baseUrl` with a `secret`, `harness.catalog.<id>.baseUrl`, and the `url` of an MCP server with a
  `secret`. An address in any spelling is refused, such as `10.0.0.5`, `[fd00::5]:8443`, `127.1` or `localhost`. A model
  endpoint or an MCP server with no Held secret can be an address.
- `sandbox.env` and `sandbox.envFrom` put each value into the `sandbox` container, and Workspace code can read it.
  `harness.env` and `harness.envFrom` put each value into the `harness` container, beside the
  [engine](../reference/glossary.md#engine). Put a credential in the `secrets` list.
- `jr2 up` refuses a held value that also reaches the Harness or the Sandbox through `harness.env`, `harness.envFrom`,
  `sandbox.env` or `sandbox.envFrom`.
- A Held secret must name its `hosts`, unless it is a known model key with one default host, or the `secret` of an MCP
  server.
- An MCP server with a `secret` has an `https://` URL. When an entry sets `hosts`, `headers` or `paths`, they must let
  the Stand-in through to the URL of each server that names the entry.
- A name that a `workspace()` lists must be in the `secrets` list. A name that an Effect gives to `secret()` must be in
  it too.
- A Held secret needs no entry on the Egress list. `proxy` refuses a request to its host that carries no Stand-in.
- A host that jr2 itself calls from the Custodian needs no entry: a model endpoint, an MCP server, and the target of an
  Effect.
- The name of a Held secret is an env var name. It cannot start with `JR2_`, and it cannot be a name that jr2 sets, such
  as a proxy or trust variable.
- A name in `harness.env` or `sandbox.env`, or a key that `harness.envFrom` or `sandbox.envFrom` loads, cannot start
  with `JR2_`, and cannot be a name that jr2 sets.
- `jr2 up` reads the key names of each Secret and ConfigMap that `harness.envFrom` or `sandbox.envFrom` names, checks
  them, and gives each container one entry for each key. A changed value reaches the next pod. A key that you add to the
  Secret or the ConfigMap after `jr2 up` reaches no pod until the next `jr2 up`. An entry of `harness.env` or
  `sandbox.env` wins over a key of the same name, and of two sources with one key, the later source wins.
- Neither tier reads a Secret or a ConfigMap whose name starts with `jr2-`: these are jr2's. Neither tier reads a Secret
  that a [`git.credentials`](../reference/config.md#git-credentials) entry names.
- A `valueFrom` in `harness.env` or `sandbox.env` holds exactly one of `secretKeyRef`, `configMapKeyRef`, `fieldRef` and
  `resourceFieldRef`. `jr2 up` refuses a `fileKeyRef`, because each volume of the pod is jr2's.
- A key of a Secret or a ConfigMap that `harness.envFrom` loads cannot have the name of a held secret.
- The Orchestrator has no right on a Secret. The operator names a Secret in a pod, and cannot get or list one.
- `proxy` uses a changed value of a Held secret while the pods run, in about one minute. No pod restarts for it. While a
  value is bad, `proxy` refuses each request that needs it.
- A Command pod that starts just after a change can hold the new value before its Effector does, for about one minute.
  In that time, the Effector does not remove the new value from the output of that command.
- In each container of a Sandbox pod, the system store holds the public roots,
  [`harness.caBundle`](../reference/config.md#harness-cabundle) and the CA of the Sandbox. The `sandbox` container keeps
  its image's own store too, with them added. Thus a private CA goes in `harness.caBundle`.
- `proxy` makes the CA of a Sandbox at its first start. The CA can sign only for the Intercepted hosts of that Sandbox.
  When one Intercepted host is below another, for example `api.corp.example` below `corp.example`, the CA can also sign
  for the other names below the upper host. `proxy` issues one certificate for each of these hosts, then drops the key
  of the CA and never writes it. Thus the Intercepted hosts of a Sandbox do not change while it lives. A new Intercepted
  host applies to the next Sandbox. The Egress list of a Sandbox does not change while it lives either: a changed list
  applies to the Sandboxes of the next Assembly.
- The Instance Custodian has no Sandbox, so it has no CA.

## Read next

- [Give a Caller a scope](../guides/give-a-caller-a-scope.md)
- [Use a local model](../guides/use-a-local-model.md)
- [Use a hosted provider or a gateway](../guides/use-a-hosted-provider.md)
- [Give the cluster git credentials](../guides/give-the-cluster-git-credentials.md)
- [Run a command or call a URL with an Effect](../guides/run-a-command-or-call-a-url.md)
- [Run a Script](../guides/run-a-script.md) and [Read with a Query](../guides/read-with-a-query.md)
- [Give an Agent MCP tools](../guides/give-an-agent-mcp-tools.md)
- [Give a Workspace Docker access](../guides/give-a-workspace-docker-access.md)
- [Open the Console](../guides/open-the-console.md)
- [Callers and Hooks](callers-and-hooks.md), [Architecture](architecture.md) and [Effects](effects.md)
- The [`secrets`](../reference/config.md#secrets), [`git`](../reference/config.md#git) and
  [`harness`](../reference/config.md#harness) fields of `jr2.config.ts`,
  [`secret()`](../reference/authoring-surface/secret.md), and the [HTTP API](../reference/http-api.md)
- [ADR-0013](../reference/decisions/0013-the-agent-reaches-its-machine-through-a-container-it-cannot-read.md),
  [ADR-0014](../reference/decisions/0014-observation-is-open-run-state-is-not.md),
  [ADR-0023](../reference/decisions/0023-the-harness-prints-the-conversation.md),
  [ADR-0032](../reference/decisions/0032-the-console-unlocks-with-a-callers-credential.md),
  [ADR-0051](../reference/decisions/0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md),
  [ADR-0058](../reference/decisions/0058-a-harness-answers-the-orchestrator-alone.md),
  [ADR-0059](../reference/decisions/0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md),
  [ADR-0068](../reference/decisions/0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md),
  [ADR-0076](../reference/decisions/0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md),
  [ADR-0079](../reference/decisions/0079-an-agent-holds-mcp-tools-a-machine-calls-them-as-an-effect-and-the-machine-is-the-approval.md),
  [ADR-0084](../reference/decisions/0084-a-sandboxs-only-network-leads-to-the-custodian.md),
  [ADR-0085](../reference/decisions/0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)
  and [ADR-0089](../reference/decisions/0089-jr2-states-what-a-sandbox-requires-of-its-cluster-and-proves-it.md)
