---
title: Effects
description: How a Machine runs a program, a Script or a Query, makes a call, pushes a branch or starts a run.
---

An [Effect](../reference/glossary.md#effect) is work that a [Machine](../reference/glossary.md#machine) does outside
itself. jr2 has seven kinds:

- `command` runs one program in the [Workspace](../reference/glossary.md#workspace).
- `script` runs a function of yours that starts programs in the Workspace: a [Script](../reference/glossary.md#script).
- `query` runs a function of yours that makes calls which read: a [Query](../reference/glossary.md#query).
- `http` calls a URL.
- `push` pushes the branch of a [Worktree](../reference/glossary.md#worktree).
- `dispatch` starts a run of a [Workflow](../reference/glossary.md#workflow).
- `mcp` calls a tool of an MCP server.

The Kit also gives [`worktree()`](../reference/authoring-surface/worktree.md), an Effect on the `command` machinery that
cuts a Worktree. You write an Effect as an actor slot, beside the [Agents](../reference/glossary.md#agent) of the
Machine.

## Why Effects exist

A Machine often needs a fact from the world: do the tests pass, did the call succeed, is the branch on the remote.
Without an Effect, the Machine can only ask an Agent to do the work. Then the Machine must trust what the Agent says. An
Effect gives the Machine its own result, and the Machine routes on it.

An Effect also keeps a credential away from the Agent. A `push` uses a push credential, and an `http` call uses an
[Effect secret](../reference/glossary.md#effect-secret). The Agent never reads either one: an Effector holds them,
outside the Sandbox (see [Secrets and trust](secrets-and-trust.md#effect-secrets)). jr2 also records each Effect before
it starts, so that a restart of the [Orchestrator](../reference/glossary.md#orchestrator) does not do the work two
times. A plain [xstate](https://xstate.js.org) promise has no such record.

## The three places of a Workflow's logic

A Workflow often needs more than one program or one call: build, measure, read three pages, compare. That logic has
three places. For each call, ask one question: **does it change something outside?**

| The place | What it does                                                                                   | What it cannot do                                              | When its pod is lost                                                               |
| --------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| A Script  | Starts programs in the Sandbox through `$`, reads and writes files there, and returns a value. | Hold a secret, or make a call: no `push`, no `http`, no `mcp`. | The outcome is `unknown`. jr2 runs it again only if it is idempotent.              |
| A Query   | Makes calls that read, combines the answers, and returns a value.                              | Start a program, or write.                                     | jr2 runs the whole function again.                                                 |
| A state   | Makes one write: a publish, a merge, a comment, a label, a payment.                            | Hold a decision: the Machine routes on its outcome.            | jr2 sends the write again only if it is idempotent. Else the outcome is `unknown`. |

No program of a Script gets an Effect secret or the push credential. Use a `push` for a branch, and a `command` with
`secrets` for a program that needs a token, such as `npm publish`.

The next examples are three parts of one Workflow, which reports the size of a build on a pull request. The Script
builds and measures:

<<< @/examples/concepts/effects/size-report.ts#script

The Query reads the pull request, and then the size of its base commit:

<<< @/examples/concepts/effects/size-report.ts#query

The comment changes something outside, so it is an Effect with a state of its own. It names the Effect secret
`tracker-token`, as the calls of the Query do:

<<< @/examples/concepts/effects/size-report.ts#write

The Machine puts them in order, and routes on each outcome:

<<< @/examples/concepts/effects/size-report.ts#states

**The [Sandbox Image](../reference/glossary.md#sandbox-image) supplies tools, and holds no logic of a Workflow.** Put
`pnpm`, `gh` or a compiler into the image. Put the order of the programs, the comparisons and the decisions into a
Script. Then a person reviews the logic in the workflow file, the compiler reads it, and a change builds no image. jr2
does not enforce this rule.

A call with no logic around it needs no function. For one program, use a `command`. For one call, use an `http` or an
`mcp` Effect with an `output` schema.

## An Effect is an actor slot

Put an Effect under `actors` in [`jr2Setup`](../reference/authoring-surface/jr2setup.md). Invoke it by its key from a
state. The state's `onDone` gets the output of the Effect. This example is a Workflow with a Workspace. An Agent fixes
the code in a Worktree that the Machine cuts first. It can ask for a test run with the pick `run_tests`. When the Agent
picks `finished`, the Machine pushes the branch. The push needs a credential in `jr2.config.ts`
([Push and sign a branch](../guides/push-and-sign-a-branch.md) tells how):

::: tabs key:provider

== Anthropic

<<< @/examples/concepts/effects/anthropic/test-and-push.ts

== Local

<<< @/examples/concepts/effects/local/test-and-push.ts

:::

::: graph @/examples/concepts/effects/anthropic/test-and-push.ts

:::

[Agents and Turns](agents-and-turns.md) tells how to define an Agent.

The Effect has the life of the state that invokes it. It starts when the run enters the state, and it stops when the run
leaves the state. Its input goes into the run's snapshot. A typo in `src` is a compile error.
[`customize()`](../reference/authoring-surface/customize.md) binds an [Open](../reference/glossary.md#open) part of the
Effect by its slot key (see [Composition](composition.md)).

[`jr2 up`](../reference/cli.md#up) reads each Effect slot without running it, and prints what it found. For each
Workflow, it lists each Effect with its kind, its argv or its method and host, its timeout, and where it runs. For the
example above, `jr2 up` prints these lines:

```text
effects: workflow "test-and-push" — what it runs outside itself (ADR-0067)
  cut: worktree — 600s, in the Sandbox
  tests: command ["node","--test"] — 300s, in the Sandbox
  publish: push — 300s, in the Workspace's Effector
```

The first line gives the name of the Workflow. Each next line gives the slot of one Effect.

`jr2 up` also lists each state that invokes [`fail`](../reference/authoring-surface/fail.md), because each one ends the
run `failed`:

```text
failures: workflow "test-and-push" — the states that fail the run (ADR-0073)
  test-and-push.notCut: invokes fail
  test-and-push.notPushed: invokes fail
  test-and-push.failed: invokes fail
  test-and-push.lost: invokes fail
```

## The kinds

### `command`

[`command`](../reference/authoring-surface/command.md) runs one program. Its argv is a list, and each entry is one
argument. jr2 starts `argv[0]` with no shell. An [`arg("name")`](../reference/authoring-surface/arg.md) entry is one
argument that the input of the Effect fills. Thus an Agent's text cannot become shell syntax. The Agent can change the
files that the program runs, so do not trust its result more than the Agent. When one program is not sufficient, do not
write logic in a shell string or in the image. Write a [Script](#script).

Under [Repo Slots](../reference/glossary.md#repo-slot), the input of a `command` names its Worktree: `{ worktree }`, a
Worktree that a cut made, or `/work/<slot>/default`. The default timeout is one hour. The output keeps the end of
`stdout` and the end of `stderr`: 4096 characters of each by default (the `tail` option). The full text of both goes to
the run's feed while the program runs. With `tail: 0`, the output has neither, and the feed gets no text of the program:
only its start, and how it ended. A program can write faster than jr2 reads. Then the oldest text is lost, and the feed
gives how much is lost in `dropped`: a count of bytes for a program in a Command pod, and of characters for one in the
Sandbox. With an `output` schema, the output holds a typed value that jr2 read from `stdout` as JSON (see
[An answer with a type](#an-answer-with-a-type)). With `tail: 0`, the output and the feed still have that value, or the
reason why `stdout` does not give one, which can quote a part of `stdout`.

By default the program runs in the [Sandbox](../reference/glossary.md#sandbox), beside the Agent's programs. An Agent
can change what it finds there. These options give the program a pod of its own, a
[Command pod](../reference/glossary.md#command-pod), which the Agent cannot reach:

- `secrets`: the Effect secrets of the program, as environment variables. The plain variables are in `env`.
- `pin: true`: the program runs on a clean clone of the commit that the input names, for example one that a person
  approved. It needs no secret. Use it when a result must be true for one commit, and not for the Agent's folder.
- `files`: the only files of the Workspace that the pod holds. Each one is a file of the Worktree, with its expected
  sha256, or a text that the definition holds.
- `worktree: false`, with a secret: the program starts in an empty folder.

[Where an Effect runs](#where-an-effect-runs) tells what each pod holds.

### `script`

[`script(fn, options)`](../reference/authoring-surface/script.md) runs `fn($, input)`, a function in the workflow file
or in `lib/`. `$` starts a program in the Sandbox: `` await $`npm test` ``. It is no shell: the fixed text splits at
spaces, and each value is one argument. Thus text from the Sandbox cannot add an argument or a second program. A program
that fails makes `$` throw, unless the call says `nothrow`. The `output` schema is required, and the value of the
function has its type.

The function does not run in the Sandbox. It runs in a [script pod](../reference/glossary.md#script-pod), which has no
secret and no network. Only its programs run in the Sandbox. Thus what a program prints is the word of the Sandbox: an
Agent can change it.

A **pinned** Script (`pin: true`) runs its programs on a clean clone of the commit that the input names, in a Command
pod. Use it when a write depends on the value. The default timeout is one hour.
[Run a Script](../guides/run-a-script.md) gives each option and the rules of `$`.

### `query`

[`query(fn, options)`](../reference/authoring-surface/query.md) runs `fn(calls, input)`. `uses` names the calls, each an
`http` or an `mcp` definition, and `calls.<name>(input)` makes one. The definition fixes the host, the method and the
secret. The function chooses when it calls, and with which input. A Query needs no Workspace, and it never reads a
secret.

`uses` takes only calls that read: a GET, a HEAD, an `mcp.read` or an `mcp.prompt` that you mark `idempotent: true`, and
a POST or an `mcp.call` that you mark `reads: true`. jr2 refuses an `http` with each other method. When jr2 loses the
pod of a Query, it runs the whole function again, with each decision in it. Thus also a write that is safe to repeat
alone is not permitted there. The default timeout is 10 minutes. [Read with a Query](../guides/read-with-a-query.md)
gives each rule.

### `http`

[`http`](../reference/authoring-surface/http.md) calls a URL. The definition fixes the method, the URL, the headers and
the auth. The scheme and the host of the URL are literal text. An Effect secret can be in the path of the URL, in a
header or in the auth, but never in the host.

A `request` function makes the part that changes for each run: `path` segments, `query` parameters, and a JSON or text
body. jr2 encodes each segment and each parameter. It refuses a segment that would change the path above it, such as
`..`. Thus a value from the run can choose the ticket or the page of a list, but not where the call goes. With an
`output` schema, the output holds a typed value that jr2 read from the body as JSON.

In the second example, an Agent with `workspace: "none"` writes one comment, and the Machine posts it on a ticket. This
Agent has no [Sandbox](../reference/glossary.md#sandbox). The `jira` Effect secret must be in the
[`secrets`](../reference/config.md#secrets) list of `jr2.config.ts`:

::: tabs key:provider

== Anthropic

<<< @/examples/concepts/effects/anthropic/comment.ts

== Local

<<< @/examples/concepts/effects/local/comment.ts

:::

The body can also be a file of a Worktree: `body: file(path)` (see [`file`](../reference/authoring-surface/file.md)).
The input then names the Worktree, `{ worktree }`, and a cut must have made it. A path alone does not name the target of
a credential. With the expected `sha256` of the file, jr2 sends nothing when an Agent changed the file after the
approval. The default timeout of an `http` Effect is 30 seconds.

### `push`

[`push`](../reference/authoring-surface/push.md) pushes the branch of a Worktree to the
[Binding](../reference/glossary.md#binding) of its Repo Slot. Its input names the Worktree, `{ worktree }`, and has no
branch. jr2 reads the branch from the cut of that path, so an Agent that moves `HEAD` does not change what jr2 pushes.
It uses the push credential of the `git.credentials` entry that the URL matches (see
[`git.credentials`](../reference/config.md#git-credentials)). The Effector of the Workspace's Custodian holds that
credential, and the Agent never reads it. These options change what a push publishes:

- `pin`: push the commit that the input names, such as a commit that a [Gate](../reference/glossary.md#gate) approved.
  Without `pin`, jr2 pushes the tip of the Agent's branch when the Effect starts.
- `sign`: push signed copies of the commits.
- `squash`: push one commit that holds all the changes, with the message that the input gives.
- `force`: replace what the remote branch holds.

With `pin`, the input also gives `{ sha }`. With `squash`, it also gives `{ message }`.

After a signed or a squashed push, the commits on the remote are not the Agent's own commits. Then jr2 moves the Agent's
branch to the published commits. The Agent's files, index and stash do not change. The default timeout is 5 minutes.

When the commits hold Git LFS files, the push uploads them to the LFS server before it updates the branch. When an
upload fails, the push is `rejected`, and jr2 pushes nothing
([Push and sign a branch](../guides/push-and-sign-a-branch.md#push-large-files)).

### `worktree`

[`worktree()`](../reference/authoring-surface/worktree.md) cuts a Worktree, or reads the one that a cut made at that
path. Its outcomes are `ready`, `refused` and `unknown`. The Harness runs it in the Sandbox, through the guest agent,
and it is idempotent. Each thing that an Agent's word can cause is `refused`, and nothing changes.
[Workspaces](workspaces.md) tells what a Worktree is, and [Cut a Worktree](../guides/cut-a-worktree.md) tells how to use
it.

### `dispatch`

[`dispatch`](../reference/authoring-surface/dispatch.md) starts a run of a Workflow. The new run is a run of its own: it
has its own line in [`jr2 runs`](../reference/cli.md#runs), its own Workspaces and its own `CANCEL`. Its record names
the run that started it: it is **dispatched by** that run. Use `dispatch` when a Machine waits for work, for example at
a [Gate](../reference/glossary.md#gate) that a [Hook](../reference/glossary.md#hook) answers, and each item of work
needs a run of a Workflow that you have. To use a Machine as a part of one run, invoke it in the run instead (see
[Composition](composition.md)).

- The name of the Workflow is a constant of the definition, as `jr2 run` writes it: `"triage"`, or `"<wrapper>/<name>"`
  for a named [Chart](../reference/glossary.md#chart). An Agent cannot choose it.
- The `input` of the invoke is the run input of the new run: the same JSON that `jr2 run --input` sends. The `input`
  option of the definition is a zod schema of that run input. It types the invoke, and `jr2 up` compares it with the
  input that the Workflow declares.
- By default, the Effect ends when the Orchestrator accepts the new run. With `wait: true`, the Effect ends when the new
  run ends, and its output holds the status and the output of that run. The default timeout is 30 seconds, and 10
  minutes with `wait`.
- With no `target`, the new run starts in the same Orchestrator. With
  `target: { url: "https://<host>", token: secret("<name>") }`, it starts on a different Orchestrator. `url` is the
  origin of that Orchestrator, and the secret holds the token of a [Caller](../reference/glossary.md#caller) of that
  Orchestrator with the `start` scope for the Workflow, and also `read` when `wait` is `true`.
- The new run starts under the current [Assembly](../reference/glossary.md#assembly), as a run of `jr2 run` does.

The two runs are independent. A `CANCEL` of one run does not cancel the other. When the run that dispatched ends, the
new run continues.

### `mcp`

[`mcp`](../reference/authoring-surface/mcp.md) calls an MCP server: `mcp.call(server, tool, { input })` calls a tool,
`mcp.read(server, uri)` reads a resource, and `mcp.prompt(server, name, { input })` gets a prompt. `server` is a name of
the [`mcp`](../reference/config.md#mcp) block of `jr2.config.ts`, which holds the URL and the secret of the server. Thus
the definition holds no URL and no credential, and an Agent's word can reach only the arguments, through the input.

An Agent can also hold the tools of a server as [MCP tools](../reference/glossary.md#mcp-tools), and call them in its
Turn with no approval (see [Agents and Turns](agents-and-turns.md#the-mcp-tools)). Use an `mcp` Effect when the call
needs the approval of a person, or when the Machine makes the call with no model. The Agent picks, a Gate waits for the
approval, and the Effect calls the tool. The output of the Effect is the answer to the pick. Thus the approval is in the
record of the run, and the Machine routes on it. A call and a read take an `output` schema, as an `http` Effect does.
The default timeout is the `timeout` of the server: 60 seconds when it sets none.
[Call an MCP tool from a Machine](../guides/call-an-mcp-tool-from-a-machine.md) has an example.

## Where an Effect runs

You do not choose where an Effect runs. The kind, and what the Effect names, decide it. A function of yours never runs
in the Orchestrator: it runs in a pod of its own, with no secret and no network. Each
[Effector](../reference/glossary.md#effector) is a container of a [Custodian](../reference/glossary.md#custodian) that
runs jr2's own program, and no Workspace code runs in it:

| The Effect                                                 | Where it runs                                                                         |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| A `command` with no Effect secret, no `pin` and no `files` | The Sandbox, beside the Agent's programs                                              |
| A `worktree()`                                             | The Sandbox, through the [Harness](../reference/glossary.md#harness) of its Custodian |
| A `command` with an Effect secret, a `pin` or `files`      | A [Command pod](../reference/glossary.md#command-pod)                                 |
| The function of a Script                                   | A [script pod](../reference/glossary.md#script-pod), on a kernel of its own           |
| The programs of a Script                                   | The Sandbox. With `pin: true`, a Command pod with no secret                           |
| The function of a Query                                    | A [query pod](../reference/glossary.md#query-pod), one for each Query                 |
| The calls of a Query                                       | The Instance Effector, as each `http` and each `mcp` Effect                           |
| An `http` Effect                                           | The [Instance Effector](../reference/glossary.md#instance-effector)                   |
| An `http` Effect with a Worktree file                      | The Effector of the Workspace's Custodian                                             |
| A `push`                                                   | The Effector of the Workspace's Custodian                                             |
| A `dispatch` with no `target`                              | The Orchestrator, in its own process                                                  |
| A `dispatch` with a `target`                               | The Instance Effector                                                                 |
| An `mcp` Effect                                            | The Instance Effector                                                                 |

A `command` in the Sandbox runs beside the Agent's [Working tools](../reference/glossary.md#working-tools): the Harness
asks the [guest agent](../reference/glossary.md#guest-agent) of the Sandbox to start it. It runs as the Agent's programs
run, with the tools of the [Sandbox Image](../reference/glossary.md#sandbox-image). It has the same
[Stand-ins](../reference/glossary.md#stand-in) as the Agent's shell, and no credential of its own.

A Command pod is a pod that the operator makes for one command, behind the Fence of the Workspace's Sandbox. It holds
the Effect secrets that the command names, and no other secret. The command names a secret in `secrets`, or in the text
of a file. A Command pod with no `secrets` holds no Effect secret. The program does not run in the live Worktree. The
options say what the pod holds:

| The options            | What the pod holds                                                                      |
| ---------------------- | --------------------------------------------------------------------------------------- |
| `secrets` alone        | A clone of the tip of the Worktree's branch, when the command starts                    |
| `pin: true`            | A clean clone of the commit that the input names, and the `files` in a folder beside it |
| `files`, with no `pin` | The files alone, and no commit                                                          |
| `worktree: false`      | An empty folder, and the text files of `files`                                          |

When the Worktree held changes that a clone of the branch does not have, the output has `dirty: true`. The image of each
Command pod is the Sandbox Image, or the image that the `effector` option of the `workspace()` names. No command names
an image of its own.

The function of a Script or of a Query is your code, and jr2 runs it in a pod that holds only jr2's own runtime and the
Assembly. The pod has no secret and no network: only the Orchestrator connects to it. A script pod has a kernel of its
own, as a Sandbox has, because a program of the Agent gives it text. One script pod serves the Scripts of one Workspace,
and each pinned Script gets one that no other function used. Each Query gets a query pod, which ends with it. The
function has Node and the packages of the Instance, and no other program.

The Effector reads the Sandbox only as data, through the guest agent: the value of a ref, a commit, or the bytes of one
file. It writes nothing into the Sandbox.

A `command`, a Script, a `worktree()`, a `push` and an `http` Effect with a file body need a Workspace. Invoke them from
the body of a [`workspace()`](../reference/authoring-surface/workspace.md). [Architecture](architecture.md) tells what
each Effector is, and [Secrets and trust](secrets-and-trust.md) tells how an Effector holds the Effect secrets.

## Every outcome is output

An Effect gives each outcome to `onDone`, a failure too. Route on the `outcome` field:

| Kind       | The outcomes                                                                 | The output type                                                           |
| ---------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `worktree` | `ready`, `refused`, `unknown`                                                | [`WorktreeOutput`](../reference/authoring-surface/type-worktreeoutput.md) |
| `command`  | `exited`, `timeout`, `killed`, `unknown`, `invalid`                          | [`CommandOutput`](../reference/authoring-surface/type-commandoutput.md)   |
| `script`   | `returned`, `threw`, `invalid`, `timeout`, `unknown`                         | [`ScriptOutput`](../reference/authoring-surface/type-scriptoutput.md)     |
| `query`    | `returned`, `threw`, `invalid`, `timeout`, `unknown`                         | [`QueryOutput`](../reference/authoring-surface/type-queryoutput.md)       |
| `http`     | `response`, `unreachable`, `refused`, `unknown`, `invalid`                   | [`HttpOutput`](../reference/authoring-surface/type-httpoutput.md)         |
| `push`     | `pushed`, `rejected`, `diverged`, `unknown`                                  | [`PushOutput`](../reference/authoring-surface/type-pushoutput.md)         |
| `dispatch` | `started`, `settled`, `refused`, `unreachable`, `unknown`                    | [`DispatchOutput`](../reference/authoring-surface/type-dispatchoutput.md) |
| `mcp`      | `returned`, `refused`, `unreachable`, `input-required`, `unknown`, `invalid` | [`McpCallOutput`](../reference/authoring-surface/type-mcpcalloutput.md)   |

A test that fails is `exited` with a code that is not 0. A program that the container does not have is `exited` with
code 127. An HTTP 4xx or 5xx status is a `response`. A Workflow that refuses the run input of a `dispatch` is `refused`,
with the status code and the report of the refusal. A tool of an `mcp` Effect that ran and failed is `returned` with
`isError: true`. A Script or a Query whose function throws is `threw`, with the `message` of the error. `unknown` means
that jr2 cannot tell what the Effect did. Only an Effect with an `output` schema settles `invalid`: the program, the
function or the call did its work, but the schema does not accept the answer. A Script or a Query is `invalid` too when
its `input` schema refuses the input of the state, and then nothing ran.

Each union is open: it holds a stand-in member, `LaterOutcome`, so a later release can add an outcome and your Machine
still works. Route on what you know, and give the rest a last arm with no guard. With no match, the run stays in that
state and shows no fault. So `createMachine`, `jr2 check`, `jr2 up` and the Chart door refuse an `onDone` with a guard
on its last arm. An invoke with no `onDone` is legal: the Effect settles, and the state stays.

The `onError` route of an Effect is only for a defect in the Machine or in the config. For example, the Effect is not in
a Workspace, or an `arg()` has no value, or an Open part has no binding. An outcome that means that the work did not
succeed goes to a state that invokes [`fail`](../reference/authoring-surface/fail.md). Then the run ends `failed`, with
a reason (see [How a run ends](machines-and-workflows.md#how-a-run-ends)). Do not throw to fail: a throw is a defect,
and the run ends `error`.

### Did it do its work?

Three functions read the output of an Effect of any kind. Use them in place of a guard of your own:

- [`passed(output)`](../reference/authoring-surface/passed.md) tells if the Effect did its work. Use it in the guard of
  `onDone`.
- [`faultOf(output)`](../reference/authoring-surface/faultof.md) gives the reason in words when `passed` is false: the
  exit code and the end of `stderr`, the status and the start of the body, the message of the function, or the reason of
  jr2. It gives `undefined` when `passed` is true. Give it to an Agent, or to `fail` as the reason of the run.
- [`returnedOf(output)`](../reference/authoring-surface/returnedof.md) gives the typed value of an Effect with an
  `output` schema, or `undefined`. A Script and a Query always have one, and the value is what the function returned.
  Use it in an `assign`.

| Kind       | `passed` is true for                                                  |
| ---------- | --------------------------------------------------------------------- |
| `command`  | `exited` with code 0                                                  |
| `script`   | `returned`                                                            |
| `query`    | `returned`                                                            |
| `http`     | `response` with a status of 200 to 299                                |
| `mcp`      | `returned`, when the tool did not say that it failed                  |
| `push`     | `pushed`, also when there was nothing new to push                     |
| `dispatch` | `started`. With `wait: true`, `settled` when the new run ended `done` |
| `worktree` | `ready`                                                               |

`passed` is false for each other outcome, and for `invalid`.

### An answer with a type

A program that prints JSON, or an API that gives JSON, answers with text. Without a schema, the Machine must parse that
text in an `assign`, and text that is not JSON ends the run `error`. Give the Effect an `output` schema instead, a zod
schema. A `command`, an `http` Effect, `mcp.call` and `mcp.read` take one. A Script and a Query must have one, and it
checks the value that the function returned.

For the other kinds, jr2 parses the answer as JSON and checks it with the schema, before the Machine gets the output:

- A good answer has `value`, with the type of the schema, in place of the text. `returnedOf` reads it.
- An answer that is not JSON, or that the schema does not accept, is `invalid`, with a `reason`. An answer above its
  bound, 1 MiB by default, is `invalid` too: a Machine never decides on a part of an answer. `invalid` says that the
  work was done, so do not route it as a call that did not go out.
- An answer that says that the work failed keeps its text: an exit code that is not 0, a status outside 200 to 299, or a
  tool with `isError: true`. The schema does not read it.

A `command` with an Effect secret takes no `output` schema, because the value can hold the secret in a form that jr2
does not find and remove.

## At most once

jr2 writes a record of each Effect before the Effect starts, and saves it with the run's snapshot. When the Effect ends,
jr2 records its output. After an Orchestrator restart, jr2 reads the record:

- An Effect that ended gives its output. jr2 does not run it again.
- An Effect that did not start, starts.
- An Effect that started follows the rule of its kind.

| Kind                         | After a restart, when the Effect started                                                                                                                                      |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A `command` in the Sandbox   | jr2 attaches to it again. When the Harness does not know it, the outcome is `unknown`. It never runs again.                                                                   |
| A `command` in a Command pod | jr2 follows it. When the Effector lost it, the outcome is `unknown`. jr2 runs it again only if it is `idempotent`.                                                            |
| A Script                     | The function goes on in its pod, and jr2 attaches to it again. When the pod is lost, the outcome is `unknown`. jr2 runs it again only if it is `idempotent`.                  |
| A Query                      | The function goes on in its pod, and jr2 attaches to it again. When the pod is lost, jr2 runs the whole function again, at most 3 times in all, because each call only reads. |
| A `worktree()`               | jr2 attaches to it again. When the Harness does not know it, jr2 sends it again: a cut is idempotent.                                                                         |
| A `push`                     | jr2 follows it. When the Effector lost it, jr2 pushes the same commit again, and no other commit. With no commit recorded, the outcome is `unknown`.                          |
| An `http` Effect             | jr2 follows it. When no Effector holds it, jr2 sends it again only if it is `idempotent` or `reads`. Else the outcome is `unknown`.                                           |
| An `mcp` Effect              | As an `http` Effect. jr2 does not read the `idempotentHint` of a tool: only your `idempotent` or `reads` mark counts.                                                         |
| A `dispatch`                 | jr2 sends the start again, with the same key. The Orchestrator answers with the run that the key started, and it starts no second run.                                        |

A command starts at most one time, because a program can publish or pay. jr2 cannot know what a lost program did. A
`push` is different: it runs against a commit that jr2 records, and a second push of the same commit changes nothing.

To try again, write it in the Machine: a route from the outcome back into the state. When it is safe to do the work two
times, say so in the definition:

- `idempotent: true` on an `http` or an `mcp` Effect: a second call is safe. The call has its own idempotency key, or it
  only reads.
- `idempotent: true` on a `command`: a second start is safe. jr2 takes it only for a command in a Command pod whose
  bytes are fixed, with `pin: true`, `worktree: false`, or `files` that each have a `sha256`. The tip of a branch moves,
  and an Agent can change the files of the Sandbox, so a second start there can run a different program.
- `idempotent: true` on a Script: a second run of the whole function is safe, each of its programs too. jr2 takes your
  word for it, also in the Sandbox, and runs the function at most 3 times in all.
- `reads: true` on an `http` POST or an `mcp.call`: the call changes nothing, such as a search. The mark includes
  `idempotent`. It is your statement. jr2 cannot check what a server does with a call.

### Why a write is a state

Give each call that changes something outside jr2 a state of its own: a comment, a payment, a publish. Then jr2 records
the write before it starts, and does it at most one time. The graph shows where the run is, and which writes it did.
When the outcome is `unknown`, the Machine can ask a person, and no other write goes with the lost one. A program that
makes three writes in one `command` has one outcome for all three. For the same reason, a Query takes only calls that
change nothing.

Thus `reads: true` is not a way to make a write shorter. Write it only when the call changes nothing. The function of a
Query chooses the body of a POST with `reads: true`, so give that call a token that can only read.

The rule holds also for a write that is safe to repeat, such as a label that is there already. jr2 can run a whole Query
or an idempotent Script again, and the second run can decide something else. A write in it would then go out for a
decision that no longer holds.

### Where a false value reaches a write

jr2 keeps the credential of a write away from the Sandbox. It cannot know if a value that you give to the write is true.
A program of the Sandbox, or a person who writes text into an issue, can make a value false. These are the places where
such a value reaches a write:

| The place                                                                             | What to use                                                                                     |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| A guard on the value of a Script, in front of a write                                 | A pinned Script, or a pinned `command`, on the commit that the write uses                       |
| The commit of a `pin`                                                                 | The commit that a person approved: the input of the run, or a reply at a Gate                   |
| The `sha256` of a file                                                                | A hash from a place apart from the Sandbox, such as the input of the run or a reply at a Gate   |
| The input of a Query                                                                  | A value of the Machine, and an `input` schema that accepts only what you expect                 |
| The arguments of a write                                                              | A value of the Machine, a value that an `http` state read, or a Gate that shows them            |
| The `until` of a [look](gates.md), when the service shows text that anybody can write | A field that only the service sets, or an answer of a person at the Gate                        |
| The items of a [Source](pools-and-sources.md)                                         | A filter on a field that only your team can set, or a Gate in the worker before the first write |

## When the state exits

When the run leaves the state, the Effect stops:

- jr2 kills the process group of a `command` in the Sandbox.
- jr2 ends the function of a Script or a Query, and each program that the Script started.
- The Effector stops a `command` in a Command pod: the guest agent of the pod sends `SIGTERM` to the command's process
  group, waits 5 seconds, then sends `SIGKILL`.
- An `http` Effect, an `mcp` Effect, a call of a Query and a `push` have no stop. jr2 stops waiting for the output, but
  the Effector can still finish the work.
- A `dispatch` with `wait` stops its wait. The run that it started continues.

jr2 records the stop, and the Machine gets no output. When the Orchestrator ends before a program is stopped, the next
one stops it when it restores the run. There is no "finally" in a Machine: cleanup is a state. Put an Effect that must
not stop in a state of its own. The only exit of that state is its `onDone`. That state handles the events of the states
above it.

## From a pick to an Effect

An Agent can start an Effect with a pick. The pick moves the run into a state that invokes the Effect. Three names help
you write that state. Each one is optional.

- [`fromPick(def, fill)`](../reference/authoring-surface/frompick.md) is the `input` of the state. The params of the
  pick go into the Effect's input, by name. `fill` gives only the keys that the Machine adds. In `comment.ts`, the Agent
  gives `body`, and the Machine gives `ticket`. Thus the Agent cannot post on a different ticket. TypeScript checks the
  sum against the input type of the Effect.
- [`paramsOf(event, def)`](../reference/authoring-surface/paramsof.md) reads the same params in a plain `input` mapper.
  Use it when the Machine changes a param before the Effect gets it.
- [`answer(fn)`](../reference/authoring-surface/answer.md) sets what the Agent reads when jr2 answers its pick. In
  `test-and-push.ts`, the Agent reads one line, or the end of the test output. Without `answer`, it reads the
  `CommandOutput` of the command, as JSON. [The Menu](the-menu.md) tells more about `answer`.

While the Effect runs below the Agent's state, the Agent's pick is [outstanding](../reference/glossary.md#outstanding).
The state is not at [Rest](../reference/glossary.md#rest) until the Effect ends. [The Menu](the-menu.md) tells how a
pick waits for its answer.

## Rules

- An Effect is a key of `actors`. `createMachine` refuses an Effect that you write directly in an `invoke`.
- The last arm of an Effect's `onDone` has no guard. `createMachine` refuses one that has:
  `machine "<id>": state "<state>" (Effect "<slot>") has an onDone with no unguarded last arm — … (ADR-0075)`.
- A `command`, a Script, a `worktree()`, a `push` and an `http` Effect with a file body run only inside a `workspace()`.
- A `command` with a `pin`, or with a secret and neither `files` nor `worktree: false`, runs on a commit. Thus its
  Workspace has a Repo Slot.
- A pinned Script needs a Workspace with a Repo Slot.
- A Script holds no secret and makes no call. `script()` refuses `uses` and `secrets`.
- Each entry of `uses` of a Query is a call that reads: an `http` Effect with GET or HEAD, `mcp.read` or `mcp.prompt`,
  marked `idempotent: true`, and an `http` Effect with POST or `mcp.call`, marked `reads: true`. `query()` refuses each
  other one.
- A Script and a Query are written at the top of the workflow file or in `lib/`. The pod of the function finds them by
  their key in `actors`, so jr2 refuses one that has no key.
- An `arg()` fills an argument, or the path and the `sha256` of a file. It never fills an environment variable, stdin or
  the name of the program.
- A `command` with an `output` schema names no Effect secret.
- A `command` is `idempotent` only in a Command pod with fixed bytes.
- `reads: true` is for an `http` Effect with POST and for `mcp.call`.
- Under a Workspace with more than one Repo Slot, a `push` names its `slot`.
- The host of an `http` URL is literal. An Effect secret never goes in the host, the query or the fragment of a URL.
- Each Effect secret that an Effect names is in the `secrets` list of `jr2.config.ts`, with a value of 8 characters or
  more. `jr2 up` refuses a name that is not in the list, and a value that is shorter.
- A `push` with `sign` needs a `sign` field on its `git.credentials` entry. A `squash` without `sign` needs a `sign` or
  a `committer` field there.
- Each param of a pick that enters an Effect's state has a reader: the Effect's input, `fill`, a guard or an `assign`.
  `createMachine` refuses a param that nothing reads, and a `fill` key that is also a param.
- A packaged Machine can leave an `http` URL, a `command` argv, one Effect secret name, the `target` of a `dispatch`, or
  the server and the tool of an `mcp` Effect Open. The composer binds it one time with `customize()`. `jr2 up` refuses
  an Open part that nobody bound.
- A `dispatch` with no `target` names a Workflow that the Assembly has. `jr2 up` refuses a name that it does not have,
  and an `input` schema that the input of that Workflow does not take.
- The `url` of a `dispatch` target is an origin only: a scheme, a host and a port, with no path, no query and no user.
- An `mcp` Effect names a remote server that the `mcp` block declares. `jr2 up` refuses a server that the block does not
  declare, and a stdio server.

The guides give the refusal text of each rule.

## Read next

- [Run a command or call a URL with an Effect](../guides/run-a-command-or-call-a-url.md)
- [Run a Script](../guides/run-a-script.md)
- [Read with a Query](../guides/read-with-a-query.md)
- [Set the pods of Scripts and Queries](../guides/set-the-pods-of-scripts-and-queries.md)
- [Push and sign a branch](../guides/push-and-sign-a-branch.md)
- [Start a run from a run](../guides/start-a-run-from-a-run.md)
- [Call an MCP tool from a Machine](../guides/call-an-mcp-tool-from-a-machine.md)
- [Workspaces](workspaces.md), [The Menu](the-menu.md), [Secrets and trust](secrets-and-trust.md)
- Reference: [`command`](../reference/authoring-surface/command.md),
  [`script`](../reference/authoring-surface/script.md), [`query`](../reference/authoring-surface/query.md),
  [`http`](../reference/authoring-surface/http.md), [`push`](../reference/authoring-surface/push.md),
  [`dispatch`](../reference/authoring-surface/dispatch.md), [`mcp`](../reference/authoring-surface/mcp.md),
  [`fromPick`](../reference/authoring-surface/frompick.md), [`answer`](../reference/authoring-surface/answer.md)
- [ADR-0067](../reference/decisions/0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md):
  an Effect is an actor slot, and runs at most once unless marked idempotent
- [ADR-0068](../reference/decisions/0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md): an
  Effector holds an Effect's secrets and proves its key on its wire
- [ADR-0071](../reference/decisions/0071-a-run-starts-a-run-through-a-dispatch-effect.md): a run starts a run through a
  `dispatch` Effect
- [ADR-0079](../reference/decisions/0079-an-agent-holds-mcp-tools-a-machine-calls-them-as-an-effect-and-the-machine-is-the-approval.md):
  a Machine calls an MCP server as an Effect, and the Machine is the approval
- [ADR-0090](../reference/decisions/0090-a-workflows-logic-runs-as-a-script-or-a-query-and-a-write-is-a-state.md): the
  logic of a Workflow runs as a Script or a Query, and a write is a state
