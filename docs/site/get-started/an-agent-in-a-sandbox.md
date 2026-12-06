---
title: An Agent in a Sandbox
description: A coder Agent fixes a bug in your fork of jr2, in a Sandbox. You push its branch, and approve.
---

At the end of this page, a coder [Agent](../reference/glossary.md#agent) has fixed a bug in your fork of jr2. The Agent
works in a [Sandbox](../reference/glossary.md#sandbox): a pod of its own, with a git checkout of your fork. You go into
the Sandbox and read the work. You ask for one more change, push the branch by hand, and approve the work.

## Before you start

- Do [A model decides](a-model-decides.md) first. Your [Instance](../reference/glossary.md#instance) `my-instance` has
  the model of your tab, and `kind-jr2` is the current kubectl context.
- You need a GitHub account.
- Open two terminals in `my-instance`. The first terminal shows the run. The second terminal sends commands to it.

## Fork jr2

The Agent works on a [Repo](../reference/glossary.md#repo) that you can push to, so you fork jr2. Your fork holds the
tutorial fixture, `docs/site/tutorial/greet/`. It is a small Node CLI with one bug, and its test `trims the name` fails.

1. Open `https://github.com/snapwich/jr2`.
2. Click **Fork**.
3. Clear **Copy the main branch only**, so that the fork gets the release tags.
4. Click **Create fork**.

Make sure that the fork has the release tag of your Kit. `<you>` is your GitHub user name. `<version>` is the
[Kit version](../reference/glossary.md#kit-version): the version of `@jr2/orchestrator` in `package.json`, such as
`0.4.1`.

1. Open `https://github.com/<you>/jr2/tags`.
2. Find the tag `v<version>`, such as `v0.4.1`.

If the page shows no tags, delete the fork. Fork again with **Copy the main branch only** cleared.

## Make a token for the fork

The Agent cannot push. You push its branch by hand, so you need a token for your fork. On GitHub, make a fine-grained
personal access token:

1. Click your profile picture, then **Settings**.
2. Click **Developer settings**, then **Personal access tokens**, then **Fine-grained tokens**.
3. Click **Generate new token**.
4. In **Repository access**, select **Only select repositories**.
5. Select `<you>/jr2`.
6. In **Permissions**, set **Contents** to **Read and write**.
7. Click **Generate token**.
8. Copy the token.

Keep the token in a safe place. You use it on this page and on the next page.

## Install @jr2/machines

The Kit ships [Machines](../reference/glossary.md#machine) in the package `@jr2/machines`. Install it at the Kit
version:

```sh
npm install --save-exact @jr2/machines@<version>
```

```text

added 1 package, and audited 15 packages in 266ms

3 packages are looking for funding
  run `npm fund` for details

found 0 vulnerabilities
```

Your numbers can be different.

## Write the Workflow

The shipped Machine [`task`](../reference/machines.md#task) gives one prompt to a coder Agent in a
[Workspace](../reference/glossary.md#workspace). Then the run waits at a [Gate](../reference/glossary.md#gate) named
`review`, until you approve the work. `task` puts the `review` Gate in its body, so the id of the Gate is `body.review`.

`task` cannot know your Repo, and it cannot pay for your model. Thus it leaves two parts
[Open](../reference/glossary.md#open): its [Repo Slots](../reference/glossary.md#repo-slot) and the model of its coder.
You bind the two with [`customize()`](../reference/authoring-surface/customize.md).

Make the file `workflows/task.ts`. Replace `<you>` and `<version>` in it:

::: tabs key:provider

== Anthropic

<<< @/examples/get-started/an-agent-in-a-sandbox/anthropic/task.ts

== Local

<<< @/examples/get-started/an-agent-in-a-sandbox/local/task.ts

:::

::: graph @/examples/get-started/an-agent-in-a-sandbox/anthropic/task.ts

:::

- `target` is the name of the Repo Slot. The coder works in the first Repo Slot.
- `ref` is the release tag. The branch of the Agent starts from it, so each reader of a release starts from the same
  fixture.
- The file name gives the [Workflow](../reference/glossary.md#workflow) its name: `task`.

## Let the Sandbox reach GitHub

A Sandbox reaches only the names that its [Egress list](../reference/glossary.md#egress-list) permits. You push the
branch from the Sandbox, so the Sandbox must reach `github.com`.

::: tabs key:provider

== Anthropic

Open `jr2.config.ts`. Add this entry to the object that `defineConfig()` gets: `egress: ["github.com"],`. Keep the other
lines.

The model key is a [Held secret](../reference/glossary.md#held-secret), so the Sandbox reaches the Anthropic API with no
entry.

== Local

Open `jr2.config.ts`. Add `"github.com"` to the `egress` entry that [Connect a model](connect-a-model.md) added:
`egress: ["github.com", "<address>:8000"],`. Keep the other lines.

The endpoint has no key, so it keeps its entry. The coder calls the model from the Sandbox.

:::

## Converge the Instance

[`jr2 up`](../reference/cli.md#up) converges the Instance with the new Workflow:

```sh
jr2 up
```

```text
…
seats: workflow "task" — who may send what, per state (ADR-0015)
  task.working agent:coder: [finish]
  task.review gate: [approve, request_changes]
…
sandbox image "default": building jr2-sandbox-my-instance-default:5e601a543032-amd64
  no USER declared — the pod's uid-1000 fallback applies
  user context: none (no USER, so the home is jr2's emptyDir)
  kind load → cluster "jr2"
…
agent-sandbox: applying v1.0.12 (registry.k8s.io/agent-sandbox/agent-sandbox-controller:v1.0.12@sha256:b0ee91a42129919179baf5f429979fee3ab1a3dac6855110b4648a6ff4b44103)
agent-sandbox: applying the admission policies jr2-sandbox-created-once and jr2-repo-gate, each with its binding
agent-sandbox: jr2-repo-gate is in force: a server-side dry run of a write beyond the Repo gate's condition was denied (ADR-0051)
…
repos: 1 bound Repo(s) — the Orchestrator creates their Repo resources at boot and at each publish (ADR-0069); the cache agent clones on first need (`jr2 status` reports sync state)
converged — `jr2 run <workflow>` when ready
```

`task` is the first Workflow of the Instance that has a Workspace. Thus this `jr2 up` also builds the
[Sandbox Image](../reference/glossary.md#sandbox-image) from `images/default/Dockerfile`, and loads it into the kind
cluster. If you did not bind an Open part, `jr2 up` stops and prints the `customize()` line that binds it.

This `jr2 up` installs no Kata Containers: `jr2 cluster init` installed them on the kind node in [Install](install.md),
when the node has KVM, so that each Sandbox runs on a kernel of its own. This `jr2 up` adds a privileged init container
to the Repo cache, which makes a read-only view of the cache on the node for the Sandboxes. It also installs
agent-sandbox, the controller that makes the pod of each Sandbox, and two admission policies of jr2 beside it: one
refuses a second pod for a Sandbox, and one limits what the Repo cache can change on a pod. It lists each part that it
installs in this order, and asks you first. Type `y` to install. Each `jr2 up` prints the
[Isolation case](../reference/glossary.md#isolation-case) of the Instance. When the node has no KVM, each Sandbox uses
the kernel of the node, and the line is a warning. When the node has KVM and no Kata, the line names `jr2 cluster init`.

## Start the run

In the first terminal, start a run of `task` with [`jr2 run`](../reference/cli.md#run). The prompt tells the Agent what
to fix and how to check the fix:

```sh
jr2 run task --input '{"prompt":"In docs/site/tutorial/greet, one test fails. Fix the bug in docs/site/tutorial/greet/src/greet.js. To check your fix, run node --test in docs/site/tutorial/greet. Do not change files outside that folder. Do not run the tests of the repo root."}'
```

```text
…
→ context kind-jr2 / namespace my-instance
run ffbe7d18-f772-4197-8c66-61e380d11ee4 (task) — attached
  → active "placing"
  → active "provisioning"
  → active "attaching"
  → active "running"
…
```

The line `run <run id> (task) — attached` gives the run id. Your run id is different. As on the last page, the first
line of the output, `→ .env:`, shows as `…`. Keep this terminal open. The run does not end until you approve the work.

## Wait for the review Gate

The Sandbox starts, and the coder works. When the coder finishes, the run waits at the `review` Gate. In the second
terminal, read the status of the run with [`jr2 status`](../reference/cli.md#status). `<run id>` is the run id, or its
first 4 characters or more:

```sh
jr2 status <run id>
```

The status is one line of JSON. While the coder works, `gates` is `[]`. When the run waits at `review`, `gates` holds
the Gate. Its `gate` is `body.review`, and the line ends with its `meta`. After the JSON, `jr2 status` prints one line
for each Worktree that the run cut:

```text
…"gate":"body.review",…,"meta":{"summary":"Fixed the \"trims the name\" test failure in docs/site/tutorial/greet/src/greet.js. The bug was that the `greet` function didn't trim whitespace from the name argument. Added `.trim()` to the name extraction line so that names like `\" ada \"` are trimmed to `\"ada\"` before being used in the greeting. All 6 tests now pass.","branch":"jr2/task-b6316ef4-306f-4de1-bd29-dfecaacfb035","worktree":"/work/target/task"}}]}
started by: token/instance on behalf of kubernetes-admin
worktree: /work/target/task (target), branch jr2/task-b6316ef4-306f-4de1-bd29-dfecaacfb035
```

Run the command again until `gates` holds the Gate.

- `summary` is what the coder says that it did, in the words of the model. Your summary is different.
- `branch` is the branch that the coder commits on.
- `worktree` is the folder in the Sandbox that holds the branch. It is
  [the Worktree](../reference/glossary.md#worktree).

Copy `branch` and `worktree` from your output. The part after `jr2/task-`, here `b6316ef4-306f-4de1-bd29-dfecaacfb035`,
is the [Instance ID](../reference/glossary.md#instance-id) of the run. `jr2 status` prints it as `instanceId`. It is not
the run id. Do not make the branch name from the run id. With the Instance token, the drawer of the
[Console](../reference/glossary.md#console) shows the same `meta`.

If `meta` has a `reason` and no `summary`, the [Turn](../reference/glossary.md#turn) of the coder failed. Send
`request_changes`, as in [Ask for a change](#ask-for-a-change), and the coder tries again.

## Find the Sandbox

List the Workspaces of the run with [`jr2 workspace ls`](../reference/cli.md#workspace-ls):

```sh
jr2 workspace ls <run id>
```

```text
…
→ context kind-jr2 / namespace my-instance
WORKSPACE     SANDBOX                       WORKFLOW  PHASE  AGE  RUN
ffbe7d18/x:0  ws-ffbe7d18-x-0-3a8153be2282  task      Ready  35s  held
```

`ffbe7d18/x:0` is the handle of the Workspace: the first 8 characters of the run id, then the path of the Workspace in
the run. `ws-ffbe7d18-x-0-3a8153be2282` is the name of the Sandbox. The name of the Sandbox is a handle too. Your values
are different. The commands below write the handle as `<workspace>`. `held` tells that the run holds the Sandbox.

## Look inside the Sandbox

Open a shell in the Sandbox with [`jr2 workspace shell`](../reference/cli.md#workspace-shell). The shell runs as the
Agent's tools run: in the same container, with the same files and the same limits:

```sh
jr2 workspace shell <workspace>
```

In the Sandbox, go to the fixture in the Worktree. Then run its tests. `<worktree>` is the `worktree` that you copied:

```sh
cd <worktree>/docs/site/tutorial/greet
node --test
```

```text
✔ greets the world by default (1.215153ms)
✔ greets a name (0.11777ms)
✔ shouts (0.139029ms)
✔ trims the name (0.10784ms)
✔ prints help (0.823748ms)
✔ refuses an unknown flag (0.209368ms)
ℹ tests 6
ℹ suites 0
ℹ pass 6
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 59.18135
```

Your times are different. Read the commits of the coder. The branch starts at the release tag, so the commits after the
tag are the commits of the coder:

```sh
git --no-pager log --oneline v<version>..HEAD
```

```text
b9663a3 (HEAD -> jr2/task-b6316ef4-306f-4de1-bd29-dfecaacfb035) fix: trim the name in greet so leading/trailing whitespace is stripped
```

Each line is one commit. The commit ids and the messages come from the model. The author of each commit is
`jr2 Agent <agent@jr2.invalid>`, the default git author that jr2 gives a Sandbox. Then leave the Sandbox:

```sh
exit
```

## Ask for a change

In the second terminal, send `request_changes` to the `review` Gate with [`jr2 send`](../reference/cli.md#send).
`--gate` takes the `gate` value from `jr2 status`. Put your notes in the input:

```sh
jr2 send <run id> --gate body.review --event request_changes --input '{"notes":"Also add a test that trims the name when you pass --shout."}'
```

```text
…
→ context kind-jr2 / namespace my-instance
delivered request_changes to gate "body.review" on ffbe7d18-f772-4197-8c66-61e380d11ee4
```

The coder continues the same conversation, with your notes as its next prompt. The Sandbox and the branch stay. Run
`jr2 status <run id>` again until `gates` holds the `review` Gate. The new `summary` tells what the coder changed.

## Push the branch

`task` does not push, and the Agent has no credential to push with. While the run waits at `review`, you push the branch
from the Sandbox. Open a shell in the Sandbox again:

```sh
jr2 workspace shell <workspace>
```

In the Sandbox, go to the Worktree. Then push the branch. `<branch>` is the `branch` that you copied:

```sh
cd <worktree>
git push origin <branch>
```

`git push` asks for a user name and a password. Give `<you>` as the user name. Give the token as the password.

```text
Username for 'https://github.com': <you>
Password for 'https://<you>@github.com':
…
To https://github.com/<you>/jr2.git
 * [new branch]      jr2/task-b6316ef4-306f-4de1-bd29-dfecaacfb035 -> jr2/task-b6316ef4-306f-4de1-bd29-dfecaacfb035
```

`origin` fetches through the Repo cache of the node, and pushes to your fork. The push goes out through the
[Custodian](../reference/glossary.md#custodian), because the Egress list permits `github.com`. Open your fork on GitHub
to see the branch. Then leave the Sandbox:

```sh
exit
```

## Approve the work

::: warning

`approve` ends the run and removes the Sandbox. A commit that you did not push is lost.

:::

In the second terminal, send `approve` to the `review` Gate. `approve` takes no input:

```sh
jr2 send <run id> --gate body.review --event approve
```

```text
…
→ context kind-jr2 / namespace my-instance
delivered approve to gate "body.review" on ffbe7d18-f772-4197-8c66-61e380d11ee4
```

In the first terminal, `jr2 run` prints the end of the run, then the final status as one line of JSON, and stops:

```text
…
  → active "teardown"
  → done "done"
{"runId":"ffbe7d18-f772-4197-8c66-61e380d11ee4","workflow":"task",…,"output":{"branch":"jr2/task-b6316ef4-306f-4de1-bd29-dfecaacfb035"},"worktrees":[{"slot":"target","path":"/work/target/task","branch":"jr2/task-b6316ef4-306f-4de1-bd29-dfecaacfb035"}]}
```

## Make sure that the Sandbox is gone

List the Workspaces of the run again:

```sh
jr2 workspace ls <run id>
```

```text
…
→ context kind-jr2 / namespace my-instance
WORKSPACE  SANDBOX  WORKFLOW  PHASE  AGE  RUN
```

The list has no row, because the run removed its Sandbox.

## What happened

- `task` is a Machine in a Workspace. The run made a Sandbox for the Workspace and cloned your fork into it. It cut the
  branch from the release tag, in the Worktree `/work/target/task`. See [Workspaces](../concepts/workspaces.md).
- `task` left its Repo Slots and the model of its coder Open. `customize()` bound them where you registered the
  Workflow, and `jr2 up` refuses a Workflow with an Open part. See [Composition](../concepts/composition.md) and
  [ADR-0054](../reference/decisions/0054-the-kit-ships-machines-and-a-shipped-machine-leaves-its-parts-open.md).
- The `review` Gate kept the Sandbox while the run waited. `request_changes` sent the coder back to the same
  conversation. `approve` ended the run, and the end of the Workspace removed the Sandbox. See
  [Gates](../concepts/gates.md) and [ADR-0012](../reference/decisions/0012-workspace-wrapper-machine.md).
- You used `jr2 workspace shell` to go into the Sandbox. The shell runs as the Agent runs, so it cannot read the
  credential of the Agent. The guide [Look inside a Sandbox](../guides/look-inside-a-sandbox.md) gives the same
  commands.
- The Sandbox could reach only `github.com`, the model and the routes of jr2. The Custodian refuses each other name. See
  [The network of a Sandbox](../concepts/workspaces.md#the-network-of-a-sandbox) and
  [ADR-0084](../reference/decisions/0084-a-sandboxs-only-network-leads-to-the-custodian.md).
- You pushed by hand, because `task` does not push. On the next page, a Machine pushes the branch with an
  [Effect](../reference/glossary.md#effect).

## Next

[Have your Assistant write a Machine](have-your-assistant-write-a-machine.md)
