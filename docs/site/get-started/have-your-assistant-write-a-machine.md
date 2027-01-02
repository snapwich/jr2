---
title: Have your Assistant write a Machine
description: Ask your Assistant for a Machine, read its graph in the Console, then run it and approve the push.
---

On this page, your [Assistant](../reference/glossary.md#assistant) writes a [Machine](../reference/glossary.md#machine)
for you. You read its graph before it runs. At the end, a [Workflow](../reference/glossary.md#workflow) named `fix`
fixes the bug in the tutorial fixture. It tests the fix, waits for you, and pushes the branch to your fork.

You do not write the Machine. You read it. An Assistant writes most Machines. It reads the jr2 docs that your
[Instance](../reference/glossary.md#instance) holds. Your work is to read the graph and to decide whether the work
happens in the correct way.

## Before you start

- Do [An Agent in a Sandbox](an-agent-in-a-sandbox.md) first. This page uses its fork and its `workflows/task.ts`.
- You need an Assistant: Claude Code, Codex or Cursor.
- Keep the port forward to the [Console](../reference/glossary.md#console) from
  [Create an Instance](create-an-instance.md). If it stopped, start it again:

  ```sh
  kubectl -n my-instance port-forward svc/jr2-orchestrator 4000:4000
  ```

## Make a token for the fork

On the last page, the branch stayed in the Sandbox: a `git push` from a Sandbox gets a refusal. On this page, a `push`
[Effect](../reference/glossary.md#effect) pushes the branch, after you approve. The Effect needs a token for your fork.
On GitHub, make a fine-grained personal access token:

1. Click your profile picture, then **Settings**.
2. Click **Developer settings**, then **Personal access tokens**, then **Fine-grained tokens**.
3. Click **Generate new token**.
4. In **Repository access**, select **Only select repositories**.
5. Select `<you>/jr2`.
6. In **Permissions**, set **Contents** to **Read and write**.
7. Click **Generate token**.
8. Copy the token.

## Give the token to jr2

The Effect uses the token that the [`git.credentials`](../reference/config.md#git-credentials) entry of `jr2.config.ts`
names. The name is an entry of the [`secrets`](../reference/config.md#secrets) list. Open `jr2.config.ts`. Add `token`
to the `git.credentials` entry, and add the `GITHUB_TOKEN` entry to `secrets`. This file shows only these two fields.
Keep the other fields of your file, and the other entries of `secrets`:

<<< @/examples/shared/github-token/jr2.config.ts

Then add the token to `.env`. Replace `<token>` with the token:

```sh
echo 'GITHUB_TOKEN=<token>' >> .env
```

The command prints nothing. `.env` is in `.gitignore`, so git does not keep the token.

::: info

The [Agent](../reference/glossary.md#agent) never gets this token. The push Effect uses it, after you approve the work.
It runs in the [Effector](../reference/glossary.md#effector), a container of the
[Custodian](../reference/glossary.md#custodian) in which no code of the Agent runs. The
[Repo](../reference/glossary.md#repo) cache also uses the token to clone your fork. See
[Secrets and trust](../concepts/secrets-and-trust.md).

:::

## Open your Assistant in the Instance folder

Start your Assistant in `my-instance`. It reads `AGENTS.md` when it starts. Claude Code 2.1.277 and later reads
`AGENTS.md` too.

`jr2 init` wrote `AGENTS.md`. The `postinstall` script in `package.json` keeps the text between its two markers equal to
the docs of the [Kit version](../reference/glossary.md#kit-version) of the Instance, and `jr2 up` does too. Look at the
start of that text:

```sh
head -3 AGENTS.md
```

```text
<!-- jr2 writes the text between the jr2-docs markers. Write your own instructions after the END marker. -->
<!-- BEGIN:jr2-docs -->
jr2 is newer than your training data. Before you write a Machine or change jr2.config.ts, read the bundled docs in node_modules/@jr2/orchestrator/docs/. They are the docs of this Instance's Kit version, <version>. If node_modules/@jr2/orchestrator/package.json has another version, this text is old. Then run `npx --no jr2 agents-md` in the Instance folder, which writes the new text, and read AGENTS.md again before you go on. Start with guides/write-a-workflow.md and with reference/authoring-surface.md, the contents page of the Authoring surface. Read one page with each call of your file tool, because a file tool cuts off a long output. Before you give a change to the user, run `npx --no jr2 check` in the Instance folder. It does the typecheck and the load of each Workflow that `jr2 up` does first, with no cluster, and it gives the same refusals.
```

The block names its Kit version, so that your Assistant can see when the block is old. It also holds an index of those
docs. They are the docs of the Kit version that your `package.json` pins. Thus your Assistant reads the API that your
Instance runs, not the API that its training data holds.

## Ask for the Machine

Give your Assistant this prompt. Replace `<you>` with your GitHub user name. Replace `<version>` with the Kit version.

```text
Write a workflow named fix, in workflows/fix.ts. A coder Agent works in a Workspace on my fork, https://github.com/<you>/jr2.git, from the ref v<version>, in the Repo Slot target. It uses the model that workflows/task.ts uses. The run input is { prompt }, as for the task workflow. When the coder finishes, run node --test in docs/site/tutorial/greet in its Worktree. If the tests fail, send the output back to the coder. If they pass, a human reviews at a Gate named review, with the events request_changes (with notes) and approve. On request_changes, the coder continues with the notes. On approve, push the branch to my fork.
```

Each Assistant writes a different file, and the same Assistant can write a different file on each try. This page cannot
show your file. It shows one result that typechecks, and it tells you what to look for in the graph. Your file can
differ in its names, its comments and its text, and still be correct. [Read one result](#read-one-result) walks through
it.

## Converge the Instance

Run [`jr2 up`](../reference/cli.md#up):

```sh
jr2 up
```

`jr2 up` typechecks the Instance first. Then it loads each Workflow and walks its Machine. If your Assistant wrote a
Machine that does not compile, `jr2 up` stops before it builds anything:

```text
…
typecheck: tsc --noEmit (the instance's own compiler)
refusing: this instance does not typecheck — nothing was built and nothing was applied
  workflows/fix.ts(69,87): error TS2339: Property 'app' does not exist on type 'Record<"target", string>'.
```

The lines after it are the errors of `tsc`. Here, the Machine reads a Repo Slot, `app`, that its Workspace does not
have. Give them to your Assistant. Then run `jr2 up` again.

The block tells your Assistant to run [`jr2 check`](../reference/cli.md#check) before it gives you the file. `jr2 check`
does these two steps of `jr2 up`, with no cluster, and gives the same refusals. Thus an Assistant that cannot run
`jr2 up` finds these errors itself.

When `fix` is correct, `jr2 up` tells you what the Machine runs outside itself, and who may send each event. Your lines
can differ when your Assistant used other names. Other Workflows of the Instance add lines too:

```text
…
typecheck: tsc --noEmit (the instance's own compiler)
effects: workflow "fix" — what it runs outside itself (ADR-0067)
  cut: worktree — 600s, in the Sandbox
  tests: command ["node","--test","docs/site/tutorial/greet/test/*.test.js"] — 300s, in the Sandbox
  publish: push — 300s, in the Workspace's Effector
…
failures: workflow "fix" — the states that fail the run (ADR-0073)
  fix.notCut: invokes fail
  fix.lost: invokes fail
…
seats: workflow "fix" — who may send what, per state (ADR-0015)
  fix.working agent:coder: [finish]
  fix.review gate: [approve, request_changes]
…
git.credentials "*": pushes over ssh and https
warning: git.credentials "*": the Secret "jr2-git-ssh" does not exist in namespace my-instance — a push that needs it is refused until it exists (ADR-0051)
…
```

Read these lines as a first check:

- `effects` shows three Effects: the cut, a command and a push. A Workflow that pushes with no
  [Gate](../reference/glossary.md#gate) before the push shows the same lines. The graph shows where the push is.
- `failures` shows the two states that end the run as `failed`.
- `seats` shows that the coder can send only `finish`. Only the Gate in `review` can send `approve` and
  `request_changes`.
- The `warning` line is about git over ssh. The `jr2-git-ssh` Secret is for an ssh key, and it does not exist. Your fork
  uses `https://`, so the push does not need it. It uses the token.

If `GITHUB_TOKEN` is not set, `jr2 up` stops with this error. It can build the Sandbox Image first, but it changes
nothing of the Instance on the cluster:

```text
…
error: secrets[0] needs exactly one of value or valueFrom — GITHUB_TOKEN has neither, which is what an unset .env variable reads as: set GITHUB_TOKEN in .env, or reference a Secret with valueFrom: { secretKeyRef: { name, key } } (ADR-0059)
```

## Read the graph before you run it

This step is the most important step of the page. The Console draws a Machine as a graph, and you can read it before it
runs. Read how the work happens before you read the code that comes out of it.

Open the graph of `fix` in the Console:

```text
http://localhost:4000/workflows/fix
```

The Console shows the Machine with no run. The outer boxes are the states of the
[Workspace](../reference/glossary.md#workspace): `placing`, `provisioning`, `attaching`, `running`, `teardown`,
`failing` and `done`. jr2 makes them. The body of your Assistant's Machine is the box `▣ body`, inside `running`. Read
that box.

A box is a state. A line `⚙ <name>` in a box is what the state runs. An arrow is a transition. Its label is the event
that moves the run, and `[<name>]` is the guard that it must pass. Look for these facts:

1. **The coder works in one state.** `working` runs `⚙ coder`. The arrow `finish` is the coder's only pick. The coder
   cannot push, and it cannot approve its own work.
2. **The tests decide.** `testing` runs `⚙ tests`. The arrow `done: testing [testsPassed]` goes to `review`. The other
   `done: testing` arrow goes back to `working`. No arrow goes from `testing` to `pushing`.
3. **You decide at the Gate.** `review` runs `⚙ gate`. Its arrows are `approve` and `request_changes`. The run waits
   there until you send one of them.
4. **The push comes only after `approve`.** `pushing` runs `⚙ publish`. The only arrow into `pushing` is `approve`.
5. **Each failure has a place to go.** `agent.fault` goes from `working` to `review`. A push that fails goes back to
   `review`. The line `↺ workspace.lost` in the `▣ body` box applies to every state of the body. The graph does not show
   its target. In this file, it goes to `lost`, which invokes `fail`: the run ends `failed`.

Open **who may send what** in the pane of the graph. It shows the same seats as `jr2 up`:

```text
who may send what · 2 seats
fix.working agent:coder finish
fix.review gate approve, request_changes
```

An arrow can show `[?]` in place of a guard name. That guard is a function with no name. Read the guard in the file. You
can also ask your Assistant to give it a name.

Also look for a loop with no exit. In this result, `working` and `testing` can loop until the tests pass, and no count
stops them. If you want a limit, ask your Assistant for one. Then read the graph again.

## Run fix

Start the run in your first terminal. The prompt is the task text from the last page:

```sh
jr2 run fix --input '{"prompt":"In docs/site/tutorial/greet, one test fails. Fix the bug in docs/site/tutorial/greet/src/greet.js. To check your fix, run node --test in docs/site/tutorial/greet. Do not change files outside that folder. Do not run the tests of the repo root."}'
```

[`jr2 run`](../reference/cli.md#run) stays attached until the run ends. Your run id is different:

```text
…
→ context kind-jr2 / namespace my-instance
run 2c25b775-2be2-497c-a728-7feeacdd9595 (fix) — attached
  → active "placing"
  → active "provisioning"
  → active "attaching"
  → active "running"
…
```

Watch the run in the Console. The Console lights the state that the run is in. The run goes through `working` and
`testing`, and it can go back to `working` when the tests fail. Then it waits at `review`.

## Read the Gate

In a second terminal, read the Gate. Replace `<run id>` with the run id from the first terminal, or with its first 4
characters or more:

```sh
jr2 status <run id>
```

[`jr2 status`](../reference/cli.md#status) prints the status of the run as one line of JSON. Its `gates` list holds the
Gate of `review`. Its `gate` is `body.review`. Give that value to `--gate`. The `meta` of the Gate gives the coder's
`summary`, the `branch` and the `worktree`. After the JSON, `jr2 status` prints who started the run, then one line for
each Worktree that the run cut, then one line for each Sandbox of the run, and the last line gives the
[Usage](../reference/glossary.md#usage) of the run:

```text
…
→ context kind-jr2 / namespace my-instance
{…,"gates":[{"gate":"body.review",…,"meta":{"summary":"Fixed the failing \"trims the name\" test in docs/site/tutorial/greet: greet() now trims the positional name (`?.trim()`), so `greet([\" ada \"])` greets `ada` instead of keeping the whitespace. All 6 tests pass with `node --test` in docs/site/tutorial/greet, and the one-line fix is committed on branch jr2/fix-59239fe9-dbae-4b5d-a729-b02f45477db9.","branch":"jr2/fix-59239fe9-dbae-4b5d-a729-b02f45477db9","worktree":"/work/target/fix"}}]}
started by: token/instance on behalf of kubernetes-admin
worktree: /work/target/fix (target), branch jr2/fix-59239fe9-dbae-4b5d-a729-b02f45477db9
workspace ws-2c25b775-x-34-809978fa007f: peak 2Mi of 2Gi (sandbox container), 0 Egress list refusals, 0 DNS refusals, 0 dial guard refusals of proxy, not final
usage: 33149 in, 779 out, 0 cache read, 0 cache write, $0.0000
```

The `summary` is in the words of the model, so your summary is different.

## Approve

Send `approve` to the Gate with [`jr2 send`](../reference/cli.md#send):

```sh
jr2 send <run id> --gate body.review --event approve
```

```text
…
→ context kind-jr2 / namespace my-instance
delivered approve to gate "body.review" on 2c25b775-2be2-497c-a728-7feeacdd9595
```

The run goes to `pushing`, and the push Effect pushes the branch. Then the run ends, and jr2 removes the
[Sandbox](../reference/glossary.md#sandbox). In the first terminal, `jr2 run` prints its last line, then the final
status as one line of JSON:

```text
…
  → active "teardown"
  → done "done"
{"runId":"2c25b775-2be2-497c-a728-7feeacdd9595","workflow":"fix",…,"output":{"outcome":"pushed","branch":"jr2/fix-59239fe9-dbae-4b5d-a729-b02f45477db9","commit":"6121ab7af30145fadcc83a393c871d5ff9d92d31"},"worktrees":[{"slot":"target","path":"/work/target/fix","branch":"jr2/fix-59239fe9-dbae-4b5d-a729-b02f45477db9"}],…}
```

In that JSON, `context.output` and `output` are the output of `fix`. In this result, it is
`{"outcome":"pushed","branch":"jr2/fix-<instance id>","commit":"<commit>"}`. `<instance id>` is the seed
[Instance ID](../reference/glossary.md#instance-id) of the run. It is not the run id. `<commit>` is the commit on your
fork.

## Find the branch on your fork

List the branches of `fix` on your fork:

```sh
git ls-remote https://github.com/<you>/jr2.git 'jr2/fix-*'
```

```text
<commit>	refs/heads/jr2/fix-<instance id>
```

You can also open the branch on GitHub. The commit holds the coder's fix of `docs/site/tutorial/greet/src/greet.js`.

## Read one result

This is one `fix.ts` that does what the prompt asks, with the model of the tab:

::: tabs key:provider

== Anthropic

<<< @/examples/get-started/have-your-assistant-write-a-machine/anthropic/fix.ts

== Local

<<< @/examples/get-started/have-your-assistant-write-a-machine/local/fix.ts

:::

::: graph @/examples/get-started/have-your-assistant-write-a-machine/anthropic/fix.ts

:::

Read it in the order of the graph. Each part below links to its entry in the Reference.

**The events.** Each [`defineEvent`](../reference/authoring-surface/defineevent.md) is an event that the Machine takes.
`finish` is in a state that invokes the coder, so it is a tool on the coder's [Menu](../reference/glossary.md#menu).
`approve` and `request_changes` are in a state that invokes the Gate, so only the Gate takes them. This file sets no
`audience` on its events, so the place of each event says who sends it. The `defineEvent` field `audience` can change
that. The seats show the result.

<<< @/examples/get-started/have-your-assistant-write-a-machine/anthropic/fix.ts#events

**The Effects.** `cut`, `tests` and `publish` are actor slots, as the coder is. A state runs one when it invokes it.
[`worktree()`](../reference/authoring-surface/worktree.md) cuts a [Worktree](../reference/glossary.md#worktree) of the
[Repo Slot](../reference/glossary.md#repo-slot). [`command()`](../reference/authoring-surface/command.md) takes a list
of arguments, not a line of shell text. Its input names the Worktree. A command runs in the root of the Worktree, so
`tests` names the test files by their path from that root. [`push()`](../reference/authoring-surface/push.md) pushes the
tip of the coder's branch. Its input names the Worktree too, and jr2 reads the branch from the cut.
[`fail()`](../reference/authoring-surface/fail.md) is a Part, not an Effect. The `lost` state invokes it to end the run
`failed`, because a final state means `done`.

<<< @/examples/get-started/have-your-assistant-write-a-machine/anthropic/fix.ts#effects

**The cut.** The Workspace only clones. `cutting` is the first state, and it makes the coder's Worktree. The path is
`/work/target/fix`, and the branch has the Instance ID of the run in it. See
[Cut a Worktree](../guides/cut-a-worktree.md).

<<< @/examples/get-started/have-your-assistant-write-a-machine/anthropic/fix.ts#cutting

**The coder's state.** `working` invokes the coder. Each [Turn](../reference/glossary.md#turn) gets a prompt and the
folder to work in. `continue: true` keeps one conversation, so the coder remembers its last Turn. `finish` is the
coder's pick: the run goes to `testing`. [`agent.fault`](../reference/mechanism-events.md#agent-fault) is an event from
jr2, when it cannot get a pick from the coder.

<<< @/examples/get-started/have-your-assistant-write-a-machine/anthropic/fix.ts#working

**The tests.** Every outcome of a command is output. A failed test is output too. The `onDone` list routes on that
output. The first transition whose guard passes is the one that the run takes. The second transition has no guard, so it
catches every other outcome. See [`CommandOutput`](../reference/authoring-surface/type-commandoutput.md).

<<< @/examples/get-started/have-your-assistant-write-a-machine/anthropic/fix.ts#testing

**The Gate.** `review` invokes `gate`. jr2 makes the id of the Gate from the invoke ids. `workspace()` runs your Machine
as `body`, and the state is `review`, so the id is `body.review`. You give `--gate body.review` to `jr2 send`. See
[the id of a Gate](../concepts/gates.md#the-id). `meta` is what `jr2 status` and the Console show you at the Gate.

<<< @/examples/get-started/have-your-assistant-write-a-machine/anthropic/fix.ts#review

**The push.** `pushing` invokes `publish`. A push that fails is output too: `rejected`, `diverged` or `unknown`. Here it
goes back to `review`, and the Sandbox stays. If the run went to a final state, jr2 would remove the Sandbox and the
commits in it. See [`PushOutput`](../reference/authoring-surface/type-pushoutput.md).

<<< @/examples/get-started/have-your-assistant-write-a-machine/anthropic/fix.ts#pushing

**The Workspace.** [`workspace()`](../reference/authoring-surface/workspace.md) runs the body in a Sandbox. `input` is
the schema of the run input that `jr2 run --input` sends. `repos` binds the Repo Slot `target` to your fork, at the
release tag. A new branch starts from that tag. The body also gets `instanceId`, an id that jr2 makes for each run, so
each run gets a branch of its own.

<<< @/examples/get-started/have-your-assistant-write-a-machine/anthropic/fix.ts#workspace

## What happened

- Your Assistant wrote a Machine from the docs that your Instance holds. The `postinstall` script and `jr2 up` keep the
  index of those docs in `AGENTS.md`, so the docs match the Kit version of the Instance.
- `jr2 up` typechecked the Machine and walked it before it built anything. It showed the Effects and the seats.
- You read the graph before the run. The graph showed that the push comes only after your `approve`.
- A `command` Effect ran the tests in the Sandbox, and a `push` Effect pushed the branch. Each Effect runs in a state of
  the graph, so you can see where it runs. See [Effects](../concepts/effects.md).
- The coder and you sent different events. In this Machine, the place of each event decides who sends it. See
  [The Menu](../concepts/the-menu.md) and [Gates](../concepts/gates.md).

To change a Machine with your Assistant on kind, see
[Iterate on a Machine on kind](../guides/iterate-on-a-machine-on-kind.md). The decision about the docs in the Kit is
[ADR-0072](../reference/decisions/0072-the-docs-ship-inside-the-kit-and-an-instances-agents-md-indexes-them.md).

## Next

Read [Machines and Workflows](../concepts/machines-and-workflows.md).
