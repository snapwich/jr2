---
title: Look inside a Sandbox
description: Open a shell in the Sandbox of a run, and read the branch that its Agent works on.
---

Open a shell in the [Sandbox](../reference/glossary.md#sandbox) of a run, and read the branch that its
[Agent](../reference/glossary.md#agent) works on.

A [Workspace](../reference/glossary.md#workspace) of the run makes the Sandbox, and deletes it when the body of the
Workspace gets to its final state or fails. The [Rules](#rules) give the cases in which the Sandbox stays. The Sandbox
is a pod. Its `sandbox` container runs the [Sandbox Image](../reference/glossary.md#sandbox-image), and its first
process is the [guest agent](../reference/glossary.md#guest-agent), `jr2-guest`. The
[Harness](../reference/glossary.md#harness) is not in the Sandbox. It is in the
[Custodian](../reference/glossary.md#custodian) of the Sandbox, and it runs the Agent's
[Working tools](../reference/glossary.md#working-tools) in the `sandbox` container through the guest agent.
`jr2 workspace shell` gives you a shell in the same container. An Agent that has only the
[Menu](../reference/glossary.md#menu) has no Sandbox. To read what an Agent said and did, see
[Read a conversation](read-a-conversation.md).

In the commands on this page, replace `<run id>` with the run id, or its first 4 characters or more.
[`jr2 run`](../reference/cli.md#run) prints it in the line `run <run id> (<workflow>) — attached`.
[`jr2 runs`](../reference/cli.md#runs) prints the `runId` of each live run.

Give each `jr2` command in the [Instance](../reference/glossary.md#instance) folder. The `jr2 workspace` commands read
the Workspace objects from the cluster with your kubectl credentials. They do not use the
[Orchestrator](../reference/glossary.md#orchestrator), so they also work when the Orchestrator is down.

## Find the Sandbox

Run [`jr2 workspace ls`](../reference/cli.md#workspace-ls) with the run id. Without a run id, it lists each Workspace of
the Instance:

```sh
jr2 workspace ls <run id>
```

```text
…
→ context <context> / namespace <namespace>
WORKSPACE     NAME                          PHASE  AGE  RUN
f7556455/x:0  ws-f7556455-x-0-c4f1f9c578bc  Ready  23s  held
```

- `WORKSPACE` is the handle of the Workspace: the first 8 characters of the run id, then the path of the Workspace in
  the run. In the commands below, write it in place of `<workspace>`. You can also give the name of the Workspace, or
  the first characters of the run id, then `/` and the path.
- `NAME` is the name of the Workspace object, here `ws-f7556455-x-0-c4f1f9c578bc`. Your name is different. The Sandbox
  pod has the same name.
- A run that has two Workspaces at the same time has two rows.
- `PHASE` is the phase that the operator writes on the Workspace object. It is `Pending` until the Sandbox and its
  Custodian are ready, then `Ready`. It is `Lost`, with the reason, when the Sandbox or its Custodian is gone: a Sandbox
  and its Custodian are one unit, and a `Lost` Workspace does not get a new pod. It is `Refused`, with the message, when
  the operator refuses the Workspace. The phase is on the object, so `jr2 workspace ls` shows it also when the
  Orchestrator is down. A delete removes the object at once, so you seldom see the phase `Terminating`.
- `RUN` tells if a run holds the Sandbox. `held`: a run holds it, or an Orchestrator that stopped held it. `released`:
  its run does not hold it now. `idle`: nothing renewed its [Lease](../reference/glossary.md#lease) for 30 minutes, and
  agent-sandbox deletes it. `unknown`: the Sandbox has no mark.
- When the run has no Sandbox now, the table has only its header.
- `--json` prints the list as one JSON object.
- [`jr2 status <run id>`](../reference/cli.md#status) prints each [Worktree](../reference/glossary.md#worktree) that the
  run cut, with its path and its branch, in `worktrees` and in one `worktree:` line for each cut. Give this command on
  your computer, not in the Sandbox.
- When a [Workflow](../reference/glossary.md#workflow) puts `branch` and `worktree` in the `meta` of a
  [Gate](../reference/glossary.md#gate), as the `review` Gate of [`task`](../reference/machines.md#task) does,
  `jr2 status <run id>` prints them in `gates` too.

## Open a shell

Run [`jr2 workspace shell`](../reference/cli.md#workspace-shell) with the handle:

```sh
jr2 workspace shell <workspace>
```

`jr2 completion bash|zsh|fish` completes the handles; see [`jr2 completion`](../reference/cli.md#completion).

The shell runs as an Agent's program runs. The guest agent starts it in `/work`, with the env of the `sandbox`
container, as it gives that env to an Agent's program. Thus it has the same files, the same limits and the same
[Stand-ins](../reference/glossary.md#stand-in) as an Agent's `bash`. No key of jr2's is in the Sandbox, so the shell
cannot read one. The token of an open Turn of a [guest harness](../reference/glossary.md#guest-harness), which `proxy`
takes only for the Turn's models, is in reach of the shell and of an Agent's `bash` alike
([Secrets and trust](../concepts/secrets-and-trust.md#the-keys-and-the-tokens)). It can see and stop a process that an
Agent started, such as a dev server. The shell is the program of `SHELL` in the env of the image, when it is an absolute
path to a program. Else it is `sh`.

To run one command and not a shell, give it after `--`:

```sh
jr2 workspace shell <workspace> -- git -C /work status
```

A command after `--` has no terminal. Ctrl-C stops `jr2`, and the command gets the end of its input but no signal. Thus
a command that does not stop at the end of its input, such as a dev server, can continue to run.

When the Sandbox runs on a kernel of its own, the shell is in its VM. `uname -r` then gives the kernel of the VM, not
the kernel of the node, and `/work` is a disk of the VM. The commands are the same in each case.

When the Workspace has a [User Container](../reference/glossary.md#user-container), add `--user` to open a shell in it.
[Add tools to the Sandbox](add-tools-to-the-sandbox.md#run-a-service-beside-the-agent) tells how to reach a service in
it.

## Find the Worktree

Each [Repo Slot](../reference/glossary.md#repo-slot) of the Workspace has a folder in `/work`. In it, `default` is a
clone of the Repo, and each [Worktree](../reference/glossary.md#worktree) that the Machine cut is beside it. To show the
folders of the Repo Slots, use this command:

```sh
ls /work
```

Replace `<Repo Slot>` with the name of a slot, such as `target`:

```sh
git -C /work/<Repo Slot>/default worktree list
```

For the slot `target` of a run of `task`, the output is:

```text
/work/target/default  7f258f6 (detached HEAD)
/work/target/task     7f258f6 [jr2/task-c42ce414-8ba7-4c19-b9ad-ba7622023d8b]
```

The first line is the clone, on the base of the Repo Slot. Here the base is a tag, so the clone is detached. On a
branch, the line shows the branch. The second line is the Worktree that `task` cut. Your commits and your instance id
are different.

- In the commands below, `<branch>` is the name of the branch, and `<worktree>` is the name of the folder of its
  Worktree. Your Machine chooses each one. The name of the folder does not come from the branch. `task` names the folder
  `task`.
- A detached Worktree, such as the Worktree of a reviewer, shows `(detached HEAD)` in place of a branch.
- The attach makes the folders and the clones after the Sandbox is `Ready`. Until then, `/work` has no folder for the
  Repo Slot. The Machine cuts each Worktree in a state of its body. See [Cut a Worktree](cut-a-worktree.md).

## Read the branch

Go into the Worktree:

```sh
cd /work/<Repo Slot>/<worktree>
```

Show the files that the Agent changed and did not commit:

```sh
git status
```

Show the commits of the branch, newest first. The history of its base comes after them:

```sh
git log --oneline
```

Show the changes in the last commit:

```sh
git show --stat HEAD
```

You can also give one command, with no shell:

```sh
jr2 workspace shell <workspace> -- git -C /work/<Repo Slot>/<worktree> log --oneline
```

## Push the branch

`git push origin` does not work in the Sandbox. `origin` fetches through the
[Repo cache](../concepts/architecture.md#the-repo-cache) of the Instance. All that the Sandbox sends goes to its
[Custodian](../reference/glossary.md#custodian), and the Custodian refuses a `git push` to the Repo with HTTP 403. It
also refuses a Git LFS upload. See [Workspaces](../concepts/workspaces.md#the-network-of-a-sandbox).

To keep the commits after the Sandbox goes, the [Machine](../reference/glossary.md#machine) pushes the branch with a
`push` [Effect](../reference/glossary.md#effect). The Effect runs in the Custodian, with a credential that the Sandbox
does not hold. See [Push and sign a branch](push-and-sign-a-branch.md).

To push by hand, use the [User Container](../reference/glossary.md#user-container), with a forwarded ssh agent, and name
the ssh url of the remote. The ssh port of that host must be on the [Egress list](../reference/glossary.md#egress-list)
of the Workspace. Replace `<ssh url>` with the ssh url of the Repo and `<branch>` with the name of the branch:

```sh
git push <ssh url> <branch>
```

::: warning

The Agent works in the same files as your shell, so it sees each change that you make there. When the Sandbox goes, a
commit that nothing pushed goes with it.

:::

## Remove a Sandbox that no run holds

A Sandbox that a cancel with `--keep` or a fault left stays until agent-sandbox deletes it, 30 minutes after the last
renewal of its Lease. To delete it before then, run [`jr2 workspace rm`](../reference/cli.md#workspace-rm):

```sh
jr2 workspace rm <workspace>
```

```text
→ context <context> / namespace <namespace>
removed Workspace 4fed0b50/x:16 (ws-4fed0b50-x-16-70285a90bcd3)
```

`jr2 workspace rm` removes only a Sandbox that `jr2 workspace ls` shows as `released` or `idle`. To remove the Sandbox
of a live run, cancel the run. See [Cancel a run](cancel-a-run.md).

## Rules

- The Workspace deletes its Sandbox when its body gets to its final state. When the body of each Workspace of the run
  has got to its final state, no Sandbox has the label of the run.
- A run that a Machine fails deletes its Sandboxes, as a final state does. See
  [Fail the run](write-a-workflow.md#fail-the-run). To keep the work, wait at a [Gate](../reference/glossary.md#gate)
  before the state that fails.
- A Workspace that its parent stops after Placing, for example with an `after` on the state that holds it, deletes its
  Sandbox, with each commit in it. When the parent invokes the same Machine again in the same transition, the new
  Workspace takes the Sandbox over. See [The life of a Workspace](../concepts/workspaces.md#the-life-of-a-workspace).
- [`jr2 send`](../reference/cli.md#send) `<run id> --event CANCEL` deletes the Sandboxes of the run. To keep them, add
  `--keep`. See [Cancel a run](cancel-a-run.md).
- A run that faults keeps its Sandboxes, except a run that ended the Orchestrator process at two boots in a row. After a
  fault, and after a CANCEL with `--keep`, nothing renews the Lease of its Workspace. agent-sandbox deletes the Sandbox
  30 minutes after the last renewal.
- A Workspace in [Placing](../reference/glossary.md#placing) deletes its Sandbox at once, also after a fault and after a
  CANCEL with `--keep`. Its Sandbox has no node yet, so it has nothing to look inside.
- The `jr2 workspace` commands need your kubectl credentials to list the Workspace objects. Without them, the command
  says: `cannot list the Workspace objects in namespace <namespace>: <message>`
- With no kube context, the `jr2 workspace` commands say:
  ``no kube context — `kind create cluster` (or point kubectl at one), then `jr2 up` ``
- A handle that names no Workspace is an error. The command exits with `1`:
  ``no Workspace "<handle>" — `jr2 workspace ls` lists them``
- A handle that names more than one Workspace is an error. The command lists each Workspace that it names, and exits
  with `1`: `"<handle>" names <n> Workspaces — give more of the run id:`
- `jr2 workspace rm` refuses the Sandbox of a live run, and exits with `1`. There is no option to force it:
  ``Workspace <handle> (<sandbox>) is not removed: run <run id> holds it — cancel the run first (`jr2 send <run id> --event CANCEL`)``
- `jr2 workspace rm` refuses a Sandbox with no hold mark (`RUN` is `unknown`), and exits with `1`:
  ``Workspace <handle> (<sandbox>) is not removed: it has no hold mark, so it may be held by run <run id> — cancel the run first (`jr2 send <run id> --event CANCEL`)``
- `jr2 workspace rm` refuses a Sandbox that a run started to hold again after `jr2 workspace rm` read it:
  ``Workspace <handle> (<sandbox>) is not removed: it changed after it was read, so a run may hold it again — run `jr2 workspace ls` and try again``
- `jr2 workspace shell --user` refuses a Workspace with no User Container, and exits with `1`:
  ``Workspace <handle> has no User Container: its workspace() names no `user` image``
- The Custodian refuses a `git push` from the Sandbox to a Repo of the Workspace with HTTP 403, and this text:
  `jr2 custodian: a push from the Sandbox is refused: a Machine's push() publishes a branch (ADR-0067)`
- The Custodian refuses a Git LFS upload from the Sandbox:
  `jr2 custodian: the cache serves Git LFS downloads only: a Machine's push() uploads (ADR-0053)`
- A refusal of the guest agent starts with `jr2-guest shell: `.
- `jr2 workspace shell` with no command needs `sh` on the `PATH` of the Sandbox Image, when `SHELL` names no program.
  When it has none, the command says: `jr2-guest shell: sh: not found on PATH`
- `jr2 workspace shell` says this when the Sandbox is not `Ready` and the shell exits with a code that is not 0:
  `Workspace <handle> is <phase>, not Ready`
- `jr2 workspace shell --user` with no command needs `sh` in the image of the User Container. When it has none, the
  command says: `the User Container's image has no sh: give it a shell, or name a command after --`
- `jr2 workspace shell --user -- <command>` says this when the User Container cannot run the command (exit `126` or
  `127`): `the User Container could not run <command> (exit <code>)`

## Read next

- [Workspaces](../concepts/workspaces.md)
- [Cut a Worktree](cut-a-worktree.md)
- [ADR-0004](../reference/decisions/0004-worktree-provisioning-model.md): the clone and the Worktree.
- [ADR-0005](../reference/decisions/0005-sandbox-pod-composition.md): the containers of a Sandbox.
- [ADR-0012](../reference/decisions/0012-workspace-wrapper-machine.md): when a Workspace deletes its Sandbox.
- [ADR-0021](../reference/decisions/0021-workspace-continuity-is-a-lease-that-answers-back.md): the Lease, and when a
  run holds its Sandbox.
- [ADR-0076](../reference/decisions/0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md): why
  no key of jr2's is in the Sandbox.
- [Watch a run](watch-a-run.md)
