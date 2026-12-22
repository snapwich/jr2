---
title: An Agent in a Sandbox
description: A coder Agent fixes a bug in your fork of jr2, in a Sandbox. You read the work, and approve it.
---

At the end of this page, a coder [Agent](../reference/glossary.md#agent) has fixed a bug in your fork of jr2. The Agent
works in a [Sandbox](../reference/glossary.md#sandbox): a pod of its own, with a git checkout of your fork. You go into
the Sandbox and read the work. You ask for one more change, and approve the work.

## Before you start

- Do [A model decides](a-model-decides.md) first. Your [Instance](../reference/glossary.md#instance) `my-instance` has
  the model of your tab, and `kind-jr2` is the current kubectl context.
- You need a GitHub account.
- Open two terminals in `my-instance`. The first terminal shows the run. The second terminal sends commands to it.

## Fork jr2

The Agent works on a [Repo](../reference/glossary.md#repo) of your own, so you fork jr2. Your fork holds the tutorial
fixture, `docs/site/tutorial/greet/`. It is a small Node CLI with one bug, and its test `trims the name` fails.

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
agent-sandbox: this converge installs the lifecycle controller of each Sandbox (ADR-0001):
…
setup on context kind-jr2: install agent-sandbox and its admission policies in the list above? [y/N] y
…
isolation: a kernel of its own — each Sandbox runs on jr2's RuntimeClass kata-jr2, on the Sandbox node jr2-control-plane
vsock: jr2-control-plane: unknown — a kind node is a container on the host's kernel. In the node's network namespace: none. The listeners of the host and of each other container and pod are unknown. A Sandbox there can connect to each vsock listener of the host's kernel, and the Fence does not see vsock (ADR-0085)
warning: vsock: sandbox.vsock is "isolated", and jr2 does not hold it on the kind node jr2-control-plane: kind is a cluster for development, and a kind node is a container on the host's kernel, so a Sandbox there can connect to each vsock listener of the host's kernel. On each other cluster, jr2 up refuses a Sandbox node that does not meet the value (ADR-0085)
…
sandbox image "default": building jr2-sandbox-my-instance-default:bcc0ec9eb975-amd64
  no USER declared — the pod's uid-1000 fallback applies
…
fence: applying the namespace's NetworkPolicies jr2-deny-workspace-code, jr2-deny-custodian-ingress, jr2-custodian-from-orchestrator and jr2-orchestrator
fence: holds — a pod of the role sandbox reached none of 9 targets (the metadata address, the API server, the cluster DNS, public IPv4 and IPv6 on TCP and UDP), from its first instant and for 5 s (ADR-0084)
…
agent-sandbox: applying v1.0.12 (registry.k8s.io/agent-sandbox/agent-sandbox-controller:v1.0.12@sha256:b0ee91a42129919179baf5f429979fee3ab1a3dac6855110b4648a6ff4b44103)
…
repo cache: applying jr2-repo-cache (image ghcr.io/snapwich/jr2-repo-cache:<version>)
…
repo cache: https://github.com/<you>/jr2.git reaches
…
converged — `jr2 run <workflow>` when ready
```

`task` is the first Workflow of the Instance that has a Workspace. Thus this `jr2 up` also builds the
[Sandbox Image](../reference/glossary.md#sandbox-image) from `images/default/Dockerfile`, and loads it into the kind
cluster. If you did not bind an Open part, `jr2 up` stops and prints the `customize()` line that binds it.

This `jr2 up` does these things too:

- It prints the [Isolation case](../reference/glossary.md#isolation-case) of the Instance. `jr2 cluster init` installed
  Kata Containers on the kind node in [Install](install.md), when the node has KVM, so each Sandbox runs on a kernel of
  its own. When the node has no KVM, each Sandbox uses the kernel of the node, and the line is a warning.
- On a kernel of its own, it prints a `vsock:` line for the node, and a warning that it does not hold `sandbox.vsock` on
  a kind node. `jr2 init` wrote `vsock: "isolated"` in `jr2.config.ts`, which asks that a Sandbox cannot reach the vsock
  listeners of your computer. A kind node is a container on the kernel of your computer, so jr2 cannot prove that. kind
  is a cluster for development, so `jr2 up` warns and continues. On a shared cluster, the value takes effect
  ([Move from kind to a shared cluster](../guides/move-from-kind-to-a-shared-cluster.md)).
- It installs agent-sandbox, the controller of the life of each Sandbox, with an admission policy of jr2 that refuses a
  second pod for a Sandbox. These are parts of the cluster, so `jr2 up` lists each part and asks you first. Type `y` to
  install.
- It checks the [Fence](../reference/glossary.md#fence). A short pod, made as a Sandbox is made, tries to reach the
  network. The line `fence: holds` tells that the pod reached nothing. When the pod reaches a target, `jr2 up` refuses
  to converge and names the network of the cluster.
- It applies the Repo cache of the Instance, one pod that clones your fork and answers each fetch of a Sandbox. The line
  `reaches` tells that the cache can read your fork.

## Start the run

In the first terminal, start a run of `task` with [`jr2 run`](../reference/cli.md#run). The prompt tells the Agent what
to fix and how to check the fix:

```sh
jr2 run task --input '{"prompt":"In docs/site/tutorial/greet, one test fails. Fix the bug in docs/site/tutorial/greet/src/greet.js. To check your fix, run node --test in docs/site/tutorial/greet. Do not change files outside that folder. Do not run the tests of the repo root."}'
```

```text
…
→ context kind-jr2 / namespace my-instance
run 5510700b-d8a3-41f5-b3ac-b6efc27ff954 (task) — attached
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
the Gate. Its `gate` is `body.review`, and the line ends with its `meta`. After the JSON, `jr2 status` prints who
started the run, then one line for each Worktree that the run cut, then one line for each Sandbox of the run. That line
gives the peak memory of the Sandbox and the refusals of its `proxy`, and it says `not final` while the Sandbox lives.
The last line gives the [Usage](../reference/glossary.md#usage) of the run: the tokens of the coder's model and their
cost:

```text
…"gate":"body.review",…,"meta":{"summary":"Fixed the \"trims the name\" test in docs/site/tutorial/greet: the positional name is now trimmed (`?.trim()` with the `|| \"world\"` default, so a whitespace-only name still greets the world). All 6 tests pass under `node --test` in docs/site/tutorial/greet; the one-line change to src/greet.js is committed on branch jr2/task-62631bd5-b0de-4a78-864e-19b6d7428295, and no files outside that folder were touched.","branch":"jr2/task-62631bd5-b0de-4a78-864e-19b6d7428295","worktree":"/work/target/task"}}]}
started by: token/instance on behalf of kubernetes-admin
worktree: /work/target/task (target), branch jr2/task-62631bd5-b0de-4a78-864e-19b6d7428295
workspace ws-5510700b-x-0-c121451ea475: peak 2Mi of 2Gi (sandbox container), 0 Egress list refusals, 0 DNS refusals, 0 dial guard refusals of proxy, not final
usage: 40998 in, 766 out, 0 cache read, 0 cache write, $0.0000
```

Run the command again until `gates` holds the Gate.

- `summary` is what the coder says that it did, in the words of the model. Your summary is different.
- `branch` is the branch that the coder commits on.
- `worktree` is the folder in the Sandbox that holds the branch. It is
  [the Worktree](../reference/glossary.md#worktree).

Copy `branch` and `worktree` from your output. The part after `jr2/task-`, here `62631bd5-b0de-4a78-864e-19b6d7428295`,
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
WORKSPACE     NAME                          PHASE  AGE  RUN
5510700b/x:0  ws-5510700b-x-0-c121451ea475  Ready  48s  held
```

`5510700b/x:0` is the handle of the Workspace: the first 8 characters of the run id, then the path of the Workspace in
the run. `ws-5510700b-x-0-c121451ea475` is the name of the Workspace object. The Sandbox pod has the same name, and the
name is a handle too. Your values are different. The commands below write the handle as `<workspace>`. `held` tells that
the run holds the Sandbox.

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
✔ greets the world by default (1.459066ms)
✔ greets a name (0.192554ms)
✔ shouts (0.182614ms)
✔ trims the name (0.245511ms)
✔ prints help (1.509954ms)
✔ refuses an unknown flag (0.181344ms)
ℹ tests 6
ℹ suites 0
ℹ pass 6
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 154.551834
```

Your times are different. Read the commits of the coder. The branch starts at the release tag, so the commits after the
tag are the commits of the coder:

```sh
git --no-pager log --oneline v<version>..HEAD
```

```text
3b02795 (HEAD -> jr2/task-62631bd5-b0de-4a78-864e-19b6d7428295) greet: trim the name, as the tutorial test expects
```

Each line is one commit. The commit ids and the messages come from the model. The default author of each commit is
`jr2 Agent <agent@jr2.invalid>`, the git author that jr2 gives a Sandbox. The Agent can set a different author. Then
leave the Sandbox:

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
delivered request_changes to gate "body.review" on 5510700b-d8a3-41f5-b3ac-b6efc27ff954
```

The coder continues the same conversation, with your notes as its next prompt. The Sandbox and the branch stay. Run
`jr2 status <run id>` again until `gates` holds the `review` Gate. The new `summary` tells what the coder changed.

## Approve the work

::: warning

`approve` ends the run and removes the Sandbox. `task` publishes nothing, so the commits of the coder are lost.

:::

In the second terminal, send `approve` to the `review` Gate. `approve` takes no input:

```sh
jr2 send <run id> --gate body.review --event approve
```

```text
…
→ context kind-jr2 / namespace my-instance
delivered approve to gate "body.review" on 5510700b-d8a3-41f5-b3ac-b6efc27ff954
```

In the first terminal, `jr2 run` prints the end of the run, then the final status as one line of JSON, and stops:

```text
…
  → active "teardown"
  → done "done"
{"runId":"5510700b-d8a3-41f5-b3ac-b6efc27ff954","workflow":"task",…,"output":{"branch":"jr2/task-62631bd5-b0de-4a78-864e-19b6d7428295"},"worktrees":[{"slot":"target","path":"/work/target/task","branch":"jr2/task-62631bd5-b0de-4a78-864e-19b6d7428295"}],…}
```

## Make sure that the Sandbox is gone

List the Workspaces of the run again:

```sh
jr2 workspace ls <run id>
```

```text
…
→ context kind-jr2 / namespace my-instance
WORKSPACE  NAME  PHASE  AGE  RUN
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
- You used `jr2 workspace shell` to go into the Sandbox. The shell reaches no credential: this Sandbox holds no secret
  of jr2's. The guide [Look inside a Sandbox](../guides/look-inside-a-sandbox.md) gives the same commands.
- The only network of the Sandbox leads to its [Custodian](../reference/glossary.md#custodian). The Sandbox can reach
  only the names on its [Egress list](../reference/glossary.md#egress-list). This Instance has no list, so the Sandbox
  can reach only the routes of jr2: each fetch of your fork goes to the Repo cache. The Agent's model calls start in the
  [Harness](../reference/glossary.md#harness), in the Custodian, so the model needs no entry. See
  [The network of a Sandbox](../concepts/workspaces.md#the-network-of-a-sandbox) and
  [ADR-0084](../reference/decisions/0084-a-sandboxs-only-network-leads-to-the-custodian.md).
- A `git push` from the Sandbox gets a refusal from the Custodian, with the reason. The branch stays in the Sandbox. On
  the next page, a Machine pushes the branch with an [Effect](../reference/glossary.md#effect), after you approve.

## Next

[Have your Assistant write a Machine](have-your-assistant-write-a-machine.md)
