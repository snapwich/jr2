---
title: Size a Workspace
description: Give a Workspace the memory and cpu that its Sandbox needs, and see how jr2 divides them in the pod.
---

Give a [Workspace](../reference/glossary.md#workspace) the memory and cpu that its
[Sandbox](../reference/glossary.md#sandbox) needs.

The [Size](../reference/glossary.md#size) is the most memory and cpu that the whole Sandbox can use. jr2 reserves all of
it on a node, so the Sandbox always has it. Write it in the `resources` option of `workspace()`. In this example, the
[Workflow](../reference/glossary.md#workflow) `workflows/e2e.ts` runs Playwright with 4 GiB of memory and 2 cpus:

<<< @/examples/guides/size-a-workspace/workflows/e2e.ts

The [Sandbox Image](../reference/glossary.md#sandbox-image) must have Playwright and its browsers.
[Add tools to the Sandbox](add-tools-to-the-sandbox.md) tells how.

## Choose the numbers

A Size is `{ limits: { memory, cpu } }`, and nothing else. Each value is a Kubernetes quantity: `"4Gi"` or `"512Mi"` for
memory, `"2"` or `"1500m"` for cpu.

The kit default is memory `2Gi` and cpu `1`. It is enough for `tsc` and vitest, for `cargo build`, and for Playwright
with 2 workers. State a larger Size for Playwright with more workers, or for a large monorepo.

A larger Size is not free. The Sandbox holds all of its Size while the run waits, also at a
[Gate](../reference/glossary.md#gate). When no node has room for the Size, the Workspace waits in the
[Placing](../reference/glossary.md#placing) state, with no time limit. [Workspaces](../concepts/workspaces.md#placing)
tells how to see the wait.

`jr2 up` warns when no node can hold a Size now. It does not stop, because the nodes can change. It compares a Size only
with the nodes that the Workspace can use: a Workspace with a [Node class](../reference/glossary.md#node-class) uses the
nodes of that class (see
[Move from kind to a shared cluster](move-from-kind-to-a-shared-cluster.md#send-a-workspace-to-other-nodes)). For
example, a kind node with 16 cpus cannot hold a Size of memory `8Gi` and cpu `32`:

```text
…
sandbox nodes: jr2-control-plane
warning: no Sandbox node right now has the allocatable for a Size of memory 8Gi, cpu 32, and the overhead of the RuntimeClass kata-jr2 (memory 640Mi, cpu 250m) on top (workflow "e2e") — its Sandbox stays Pending until one does
…
```

A Size can also take a node out of the Sandbox nodes. Where jr2's Kata has QEMU, which is the default on arm64, the VM
of a Sandbox keeps its memory in `/dev/shm` of the node. `jr2 up` leaves out such a node when its `/dev/shm` cannot hold
the memory of one Sandbox of the largest Size that can run there. When no node is left, `jr2 up` stops. See
[Fix a failed converge](fix-a-failed-converge.md#rules).

When a Sandbox runs on a kernel of its own, its VM costs memory and cpu on the node on top of the Size. jr2 states this
cost as the overhead of the RuntimeClass `kata-jr2`: 640 MiB of memory and 250m of cpu. Thus the scheduler and a quota
of the cluster count it with the Size. The `sandbox` container still gets its whole part of the Size: jr2 measured this
up to a Size of 12 GiB. With a larger Size, the kernel of the VM can keep more memory for itself than jr2 adds. Then a
process can be killed a little below its limit. `jr2 up` adds the overhead when it checks that a node can hold a Size,
and prints it. When the Sandboxes share the kernel of the node, there is no overhead.

## Where the Size comes from

The Size is a fact of the [Machine](../reference/glossary.md#machine). A run cannot change it. jr2 uses the first of
these that states a Size:

1. [`customize(machine, { resources })`](../reference/authoring-surface/customize.md), in the
   [Instance](../reference/glossary.md#instance) that registers the Machine.
2. `resources` on the `workspace()`.
3. [`sandbox.resources`](../reference/config.md#sandbox-resources) in `jr2.config.ts`, such as
   `sandbox: { resources: { limits: { memory: "3Gi" } } }`.
4. The kit default.

These rules apply to the order:

- `customize()` writes over the Size of the `workspace()` one field at a time. Thus
  `customize(machine, { resources: { limits: { memory: "6Gi" } } })` keeps the cpu of the Machine.
- `sandbox.resources` applies only to a Workspace that states no Size. It never changes a Size that a Machine states.
- A field that the chosen Size does not state comes from the kit default. For example, under
  `resources: { limits: { memory: "4Gi" } }`, the cpu is `1`, also when `sandbox.resources` states a cpu.

Use `customize()` to change the Size of a Machine from a package, such as `task` from
[`@jr2/machines`](../reference/machines.md). See [Bind a shipped Machine's Open parts](bind-open-parts.md).

## How jr2 divides the Size in the pod

The pod has the Size as one limit. The [Custodian](../reference/glossary.md#custodian) of the Sandbox is a pod of its
own, and it is not part of the Size: its cost, 150m of cpu and 1Gi of memory, is on top of the Size. The
[script pod](../reference/glossary.md#script-pod) of a Script is on top of the Size too: on a kernel of its own, it
takes about 1.9 GiB of a node. Its memory is 1280 MiB for each Workspace, and no Size changes it. That is room for the 4
Scripts with no `pin` that can run there at one time. jr2 keeps one such pod ready for each selection of nodes, and
[`functions.readyScriptPods`](../reference/config.md#functions) changes that number. See
[Set the pods of Scripts and Queries](set-the-pods-of-scripts-and-queries.md). Inside the Sandbox pod, jr2 divides the
Size among the containers:

| Container                                                                             | Its part                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The [User Container](../reference/glossary.md#user-container)                         | The part that `user.resources` gives. With no part, it shares the rest (see below).                                                                                                                                                  |
| The `dockerd` container, with [Docker access](../reference/glossary.md#docker-access) | The part that `docker.resources` gives. With no part, it shares the rest. Each container that Docker starts uses it.                                                                                                                 |
| The `sandbox` container                                                               | The rest, as its own limit. The [Agent](../reference/glossary.md#agent)'s processes, each `command` with no secret, no `pin` and no `files`, and each program of a [Script](../reference/glossary.md#script) with no `pin` run here. |

`jr2 up` refuses a Size that leaves the `sandbox` container less than `256Mi` of memory, or no cpu.

To give the User Container a part, write `user` as an object:
`user: { image: import.meta.resolve("./shell"), resources: { limits: { memory: "256Mi", cpu: "250m" } } }`. The part
comes out of the part of the `sandbox` container. It is not added to the Size.

A User Container with no part has no limit of its own in the pod. When the Sandbox runs on a kernel of its own, it has
the whole Size as its own limit, as the `sandbox` container has. So the two containers together can use more memory than
the Sandbox has. Then the kernel stops a process of the Agent, which is the process that it stops first, and the
`sandbox` container was not at its limit (see [When the memory is not enough](#when-the-memory-is-not-enough)). Give the
User Container a part when a program in it can use much memory.

The Docker daemon of a Workspace with Docker access follows the same rules. To give it a part, write `docker` as an
object: `docker: { enabled: true, resources: { limits: { memory: "1Gi" } } }`. The part comes out of the part of the
`sandbox` container. With no part, the containers that Docker starts can use the whole Size, as a User Container with no
part can. [Give a Workspace Docker access](give-a-workspace-docker-access.md#memory) tells more.

A container with no part shares the Size with the `sandbox` container. A part that gives only `memory`, or only `cpu`,
shares the other one. For such a Sandbox, the pod states the whole Size as pod-level resources, and the cluster must
keep them: the `PodLevelResources` feature gate must be on. It is on by default from Kubernetes 1.34. On a cluster that
does not keep them, `jr2 up` refuses the Workspace (see [Rules](#rules)). A Sandbox where each container has a part of
`memory` and of `cpu`, or that has only the `sandbox` container, does not need pod-level resources.

The Size holds only memory and cpu. jr2 also sets these, and you cannot change them:

- `/dev/shm` in the `sandbox` container is 25% of the container's memory, and not less than `64Mi`. It counts in that
  memory. To get more, state a larger Size. When the Sandbox runs on a kernel of its own, the 25% does not hold. There,
  `/dev/shm` is about half of the memory of the Sandbox's VM. A full `/dev/shm` gives the error "No space left on
  device" at that size. It still counts in the memory of the container. When the container's memory is full, jr2 stops
  the programs of the Agent, empties `/dev/shm`, and the `bash` call says why. The
  [guest agent](../reference/glossary.md#guest-agent) keeps running.
- `/work` has a disk request of `10Gi`, with no limit. The disk is not part of the Size. When the Sandbox runs on a
  kernel of its own, `/work` is a disk of its VM, which is a file on the disk of the node. A Git LFS file uses this disk
  more than one time. The clone keeps one copy in its LFS store. `default/` and each
  [Worktree](../reference/glossary.md#worktree) that holds the file keep one more copy each.

## Use the cpus

jr2 enforces the cpu limit. Many tools read the limit, such as Node's `availableParallelism()`, Go, cargo and the JVM.
For tools that do not read it, these environment variables in the `sandbox` container hold its cpu limit, rounded up to
a whole number: `JR2_CPUS`, `OMP_NUM_THREADS`, `PYTHON_CPU_COUNT` and `GOMAXPROCS`.

Node's `os.cpus()` gives the cpus of the node, not the limit. Playwright uses it to choose its number of workers. Thus
the example gives `--workers=$JR2_CPUS`. A `command` sees these variables.

## When the memory is not enough

The guest agent watches the memory of its container. Near the limit, it stops all of the Agent's processes. Then the
Agent's `bash` call returns this text, and the Agent can try again with less:

```text
killed: memory limit (peak <peak> of <limit>); use fewer workers or a larger Size
```

The guest agent also watches when no `bash` call runs. A process that a [Turn](../reference/glossary.md#turn) left
running, such as a dev server, can pass the limit while the workflow waits at a Gate. Then no `bash` call returns the
text. jr2 tells the next Agent that works in the Workspace: the next Turn, or an open Turn that jr2 asks again.

The [Harness](../reference/glossary.md#harness) is in the Custodian, not in the Sandbox. Thus no memory kill in a
Sandbox ends a conversation.

The guest agent can miss a fast increase. Then what the kernel stops depends on the kernel that the Sandbox runs on.

When the Sandbox runs on the kernel of its node, the kernel stops the whole `sandbox` container, and Kubernetes starts
it again. The Turn goes on. Each call that ran fails, and the Agent gets this notice:

```text
Notice: this machine restarted: its processes passed its memory limit of <limit>. Each process that ran on it ended. Each file outside /work and the other mounted volumes is as it was at the first start, so a package that was installed there is gone.
```

When jr2 cannot tell the cause, the notice says `restarted, and the cause is not known.` in place of the cause. When you
see the notice again and again, state a larger Size.

When the Sandbox runs on a kernel of its own, the kernel stops processes of the Agent one at a time, not the container.
The Turn does not fault. The Agent's `bash` call reads what its shell says of that process: a line with `Killed`, and
the exit code 137 (`Command exited with code 137` when it was the last command of the call, or when the kernel stopped
the call's shell too). The guest agent counts the stops of the kernel, and jr2 tells them as it tells a stop by the
guest agent. A Turn that is open hears them before a later model request. Each other conversation that was in the
Workspace hears them at its next Turn. When more than one stop comes before the same model request, one notice gives
their sum. The notice gives the number of processes and the limit, because only those processes stopped. It also gives
the cause, where the guest agent can tell it. When the `sandbox` container was at its limit:

```text
Notice: the kernel killed one process on this machine at its memory limit of <limit> during `<agent>`'s Turn. It is not known which process it was. This kill did not end the other processes, and /dev/shm was not cleared.
```

When the Sandbox had no memory left and the `sandbox` container was below its limit, for example because a User
Container or a container of Docker, with no part, used the memory:

```text
Notice: the kernel killed one process on this machine during `<agent>`'s Turn, because the machine ran out of memory. The Agents' processes used less than their memory limit of <limit>: another process on this machine, outside them, may have used that memory. It is not known which process it was. This kill did not end the other processes, and /dev/shm was not cleared.
```

When the guest agent cannot tell the cause, the notice says that the kernel killed for memory, and that it is not known
whether the Agents' processes were at their limit.

jr2 cannot say which process stopped, and it counts only the processes of the `sandbox` container. When the kernel stops
a process of a User Container, or of a container that Docker started, jr2 does not tell it. Such a container of Docker
exits with the code 137, and `docker inspect` gives `OOMKilled=true`.

## Read the memory after a run

Run [`jr2 status`](../reference/cli.md#status) with the run id. It also reads a run that ended. On stderr, it prints one
line for each [Incident](../reference/glossary.md#incident) of the run, such as a memory kill, one line for each Sandbox
of the run, and then the [Usage](../reference/glossary.md#usage) of the run. Each line names the Sandbox as the `NAME`
column of [`jr2 workspace ls`](../reference/cli.md#workspace-ls) does. The `incident:` line then gives, in `( )`, the
first Agent whose `bash` call got the text of the kill: here, `coder`. When no call got it (for example, the guest agent
stopped a process while the run waited at a Gate), the line has no `(<agent>)`. In this run, the coder ran a program of
Node.js that took memory until the guest agent stopped it:

```sh
jr2 status <run id>
```

```text
…
incident: memory-kill in ws-f8ce64a5-x-55-75e31fccd9f3 (coder): peak 1.8Gi of 2Gi; top node:MainThread 1.8Gi, bash 0Mi, bash 0Mi, timeout 0Mi
workspace ws-f8ce64a5-x-55-75e31fccd9f3: peak 1.8Gi of 2Gi (sandbox container), 0 Egress list refusals, 0 DNS refusals, 0 dial guard refusals of proxy
usage: 11406 in, 960 out, 0 cache read, 0 cache write, $0.0000
```

After a stop by the guest agent, the `incident:` line names the processes that held the most memory, largest first, at
most 5. Use these names to find the program that used the memory. For example, reduce its workers, or state a larger
Size. A name is the file name of the program. When the process gives itself a different name, that name comes after a
`:`. For example, `node:MainThread` is the main thread of Node.js, and `bash:build.sh` is the script `build.sh` that
`bash` runs. A process that holds less than 0.5 MiB shows as `0Mi`. A program sets these names itself, so a name is what
the program calls itself. `jr2 status` cuts a long name, and writes `�` in place of each control character.

A stop by the kernel names no process: the kernel does not say which process it stopped. Its line is
`incident: kernel-kill`, with the number of processes, or with the end of the `sandbox` container.

The `workspace` line gives the peak: the most memory that the guest agent read in the `sandbox` container while the
Sandbox lived. It gives it against the limit of the `sandbox` container, which is that container's part of the Size, not
the whole Size. A peak near the limit tells you to state a larger Size. The peak leaves out:

- the page cache, which the kernel can free before it stops a process;
- the User Container;
- each container that Docker starts.

The line ends with `not final` until jr2 reads the Sandbox one more time before it deletes it. A Sandbox of a run that
ends with the status `error` stays, so jr2 does not read it again, and its line stays `not final`. The JSON on stdout
holds the same facts, in `incidents` and `workspaces`, with the sizes in bytes.

## Rules

- `workspace()`, `customize()` and the config refuse a key other than `limits`, where you write it. `<where>` is
  `workspace(): resources`, `customize(): resources`, `<file> at sandbox.resources`, `workspace() user.resources`,
  `customize() user.resources`, `workspace() docker.resources` or `customize() docker.resources`:
  `<where>.requests is not accepted — jr2 reserves the whole Size, so every request equals its limit — a Size is { limits: { memory?, cpu? } } and nothing else — Agent Substrate's template size (ADR-0060)`
  and
  `<where>.<key> is not accepted — a Size is { limits: { memory?, cpu? } } and nothing else — Agent Substrate's template size (ADR-0060)`.
- They refuse a key in `limits` other than `memory` and `cpu`:
  `<where>.limits.<key> is not accepted — a Size is { limits: { memory?, cpu? } } and nothing else — Agent Substrate's template size (ADR-0060)`.
- They refuse a value that is not a quantity more than zero:
  `<where>.limits.memory: <value> is not a positive quantity (e.g. "2Gi", "512Mi")` and
  `<where>.limits.cpu: <value> is not a positive quantity (e.g. "2", "1500m")`.
- They refuse a Size, or a `limits`, that is not an object:
  `<where>: expected an object (got <value>) — a Size is { limits: { memory?, cpu? } } and nothing else — Agent Substrate's template size (ADR-0060)`
  and the same text for `<where>.limits`.
- `customize()` refuses `resources` for a Machine that has no `workspace()`:
  ``customize(): `resources` say what a SANDBOX is made of, how big it is, where it runs and which Repos it attaches, and machine "<id>" composes none — only a workspace() wrapper carries those seats, that Size, that Node class and those slots (ADR-0049, ADR-0037, ADR-0051, ADR-0052, ADR-0060).``
- `jr2 up` refuses a Size that leaves the `sandbox` container less than `256Mi` of memory. The text names each number
  and where it came from. The part `− the User Container's <memory> (its user.resources.limits.memory)` is there only
  when `user.resources` gives a memory:
  `refusing: workflow "<workflow>": the Size leaves the sandbox container <memory> memory, below its 256Mi floor: memory <size> (<source>) − the User Container's <memory> (its user.resources.limits.memory) — raise the Size's limits.memory, or shrink the User Container's split (ADR-0060)`.
  When `docker.resources` gives a memory, the text has
  `− the Docker daemon's <memory> (its docker.resources.limits.memory)` after it, and it ends
  `or shrink the Docker daemon's split`. When both give a memory, it ends
  `or shrink the split of the User Container or the Docker daemon (ADR-0060)`. The text can also name the Machine that
  states the Size, and it can end with the `customize()` line that changes the Size. For cpu, the text holds
  `the Size leaves the sandbox container no cpu:`.
- `jr2 up` refuses a Workspace whose User Container or Docker daemon has no split of the Size, on a cluster that drops
  pod-level resources:
  `refusing: <context> (Kubernetes <version>) drops pod-level resources (the PodLevelResources feature gate is off), and these containers have no split of the Size, so only pod-level resources hold their Workspace's budget (ADR-0060): workflow "<workflow>": <containers>. State a split for each (its resources.limits.memory and resources.limits.cpu), or use a server that has the gate (on the API server and the kubelets; on by default from Kubernetes 1.34). The namespace was created; nothing else was applied.`
  `<containers>` is `the User Container`, `the Docker daemon`, or `the User Container and the Docker daemon`. The text
  has one `workflow "<workflow>": <containers>` part for each such Workspace, with `; ` between the parts. For a child
  Machine, `(on the Machine composed as "<slot>")` comes after the name of the Workflow.

## Read next

- [Workspaces](../concepts/workspaces.md#size): the Size, and Placing.
- [Add tools to the Sandbox](add-tools-to-the-sandbox.md): the User Container.
- [Give a Workspace Docker access](give-a-workspace-docker-access.md): the Docker daemon.
- Reference: [`Size`](../reference/authoring-surface/type-size.md),
  [`UserContainer`](../reference/authoring-surface/type-usercontainer.md),
  [`DockerDaemon`](../reference/authoring-surface/type-dockerdaemon.md),
  [`sandbox.resources`](../reference/config.md#sandbox-resources), [`jr2 up`](../reference/cli.md#up)
- [ADR-0060](../reference/decisions/0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md): a Workspace states
  its Size, and jr2 reserves all of it.
- [ADR-0061](../reference/decisions/0061-a-memory-kill-ends-the-agents-processes-not-the-sandbox.md): a memory kill ends
  the Agent's processes, not the Sandbox.
- [ADR-0064](../reference/decisions/0064-a-workspace-waits-for-capacity.md): a Workspace waits for capacity.
- [ADR-0085](../reference/decisions/0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md):
  the overhead of the virtual machine of a Sandbox, and the part of the Docker daemon.
- [ADR-0087](../reference/decisions/0087-jr2-tells-what-it-does.md): the Incidents of a run, and the peak of each
  Sandbox.
