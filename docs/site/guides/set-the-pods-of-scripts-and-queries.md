---
title: Set the pods of Scripts and Queries
description: Set how many ready script pods an Instance holds, and how many query pods it runs at one time.
---

Set how many ready [script pods](../reference/glossary.md#script-pod) your [Instance](../reference/glossary.md#instance)
holds, and how many [query pods](../reference/glossary.md#query-pod) it runs at one time.

The function of a [Script](../reference/glossary.md#script) and of a [Query](../reference/glossary.md#query) runs in a
pod of its own. The [`functions`](../reference/config.md#functions) field of `jr2.config.ts` has the numbers. Each one
has a default, so most Instances do not need the field:

<<< @/examples/guides/set-the-pods-of-scripts-and-queries/jr2.config.ts

The file shows only the fields of this page. Keep the other fields of your `jr2.config.ts`. Then run
[`jr2 up`](../reference/cli.md#up).

## Choose the number of ready script pods

A script pod has a kernel of its own, and that takes a few seconds to start. So jr2 holds ready pods. The first Script
of a [Workspace](../reference/glossary.md#workspace) takes one, and jr2 makes a new one in its place. The Scripts with
no `pin` of one Workspace share that pod. Each pinned Script takes a pod that no other function used.

`readyScriptPods` is one number, or `{ default, nodeClasses }`:

- **One number** is for each selection of nodes that a Workspace with a Script has: the nodes of the Instance, and each
  [Node class](../reference/glossary.md#node-class) that such a Workspace names. The default is 1, and the most is 256.
- **`nodeClasses`** gives a different number for the Workspaces of a Node class, by its name in
  [`sandbox.nodeClasses`](../reference/config.md#sandbox-nodeclasses). `default` is for each other selection.
- **`0`** is permitted. Then no pod waits for work, and each first Script of a Workspace waits for a new pod. Use it for
  nodes that cost too much to hold for nobody.

A ready pod holds about 1.9 GiB of a node while it waits: 1280 MiB for its program, and the cost of its kernel. Raise
the number when many Workspaces start a Script at the same time. An Instance with no Script holds no ready pod.

## Choose the bounds of the query pods

Each Query gets a new pod, on an ordinary node, and jr2 deletes the pod when the Query ends:

- `maxQueryPods`: how many query pods exist at one time. The default is 16.
- `queryPodStartsPerSecond`: how many start in one second. The default is 2.

A Query above a bound waits, and it does not fail. The wait is not in its timeout. Raise the bounds when Queries wait
and your nodes have room. Lower them when the Queries fill the nodes. On a kind node, one query pod took about 1.5
seconds to start, and used about 1.3 seconds of a cpu and 139 MiB of memory.

These numbers have no field in the config:

| What                                                                  | The bound               |
| --------------------------------------------------------------------- | ----------------------- |
| Scripts with no `pin` of one Workspace that run at one time           | 4, in one script pod    |
| Scripts with `pin: true` of one Workspace that run at one time        | 8, each in a script pod |
| [Command pods](../reference/glossary.md#command-pod) of one Workspace | 8 at one time           |
| The answers that one Effector holds and reads                         | 512 MiB together        |

What is above a bound waits there too.

### Many reads of Gates and Pools

The look of a [Gate](../reference/glossary.md#gate) and the [Source](../reference/glossary.md#source) of a
[Pool](../reference/glossary.md#pool) can read with a Query. Then each read takes a pod, again and again while the Gate
is open or the Pool waits. Calculate how many starts they need in one second:

`starts in one second = <number of open Gates> / <every in seconds>`

For 200 open Gates with `every: "1m"`, that is 3.3 starts in one second. The default permits 2, so the reads wait. Each
look has one read at a time, so the queue does not grow without end, but each Gate reads less often. Each other Query of
the Instance waits in the same queue.

1. Make `every` longer. With `"10m"`, the same Gates need 0.33 starts in one second.
2. Let a [Hook](../reference/glossary.md#hook) tell when to read, with
   [`relook()`](../reference/authoring-surface/relook.md) or [`reread()`](../reference/authoring-surface/reread.md). See
   [Read again when something changed](answer-a-gate.md#read-again-when-something-changed).
3. Raise `queryPodStartsPerSecond` only when the reads must be fast. 3.3 starts in one second use about 4.3 cpus of your
   nodes, all the time.

## See the numbers and the waits

[`jr2 check`](../reference/cli.md#check) and `jr2 up` print the ready script pods for each selection that is in use. For
an Instance with one Script on its own nodes and one Script on the Node class `highmem`:

```sh
jr2 check
```

<!-- output: not run -->

```text
…
functions: ready script pods: 1 for the Instance's own nodes, 0 for the Node class "highmem" (each Script there waits for a new pod) (functions.readyScriptPods, ADR-0052)
…
```

`jr2 up` also prints the size of the files that each of these pods gets: the
[Assembly](../reference/glossary.md#assembly), without `images/` and `jr2.config.ts`:

<!-- output: not run -->

```text
…
functions: each script pod and each query pod gets the tree of the Assembly without images/ and jr2.config.ts: <size>, and the most is 33.6 MB (ADR-0090)
…
```

[`jr2 status`](../reference/cli.md#status) with a run id prints on stderr a line for each Script and each Query that
waits, with the reason and the time:

```sh
jr2 status <run id>
```

<!-- output: not run -->

```text
waiting: staleIssues: 8 query pods of the Instance exist, and its bound is 8 (functions.maxQueryPods) (since <time>)
query: staleIssues running, 0 runs
```

`0 runs` says that the function did not start. The other reasons of a wait for a bound are:

- `2 query pods of the Instance started in the last second, and its bound is 2 (functions.queryPodStartsPerSecond)`
- `4 Scripts of the Workspace run in its script pod, and the bound is 4`
- `8 pinned Scripts of its Workspace have a script pod, and the bound is 8`
- `the Workspace <name> has 8 Command pods, the most that live at one time`
- `the answers that the Effector holds and reads are at their bound of 512 MiB together`

For the look of a Gate, [`jr2 gates`](../reference/cli.md#gates) gives the same reason in `look.waits`. The panels
"Functions waiting" and "Pods of functions" of the dashboard jr2 Overview show the whole Instance:
[See an Instance in Grafana](see-an-instance-in-grafana.md#find-why-a-script-or-a-query-waits).

## Rules

`jr2 check` and `jr2 up` refuse:

- a field that `functions` does not have:
  `<file> at functions.<key>: not a field — functions is { readyScriptPods?, maxQueryPods?, queryPodStartsPerSecond? }, such as { maxQueryPods: 16 } (ADR-0090)`
- a number that is not whole, or is too small. `readyScriptPods` is 0 or more, and the two bounds are 1 or more:
  `<file> at functions.<key>: <value> is not a whole number of <least> or more (ADR-0090)`
- more ready pods than one selection can have:
  `<file> at functions.<key>: <value> is above 256, the most of one selection (ADR-0052)`
- a Node class that `sandbox.nodeClasses` does not have:
  `<file> at functions.readyScriptPods.nodeClasses.<class>: sandbox.nodeClasses has no Node class of this name (ADR-0052)`

`jr2 up` refuses an Assembly that is too large for the pod of a function. `<size>` and `<n>` are the same number in two
forms:
``the tree of the Assembly without images/ and jr2.config.ts is <size> (<n> bytes), and the most is 33.6 MB (33554432 bytes): each script pod and each query pod gets the whole tree (ADR-0090). Its largest parts: <parts>. Remove a dependency that no Workflow needs from `dependencies`, or keep a file out of the Assembly: move it out of the folder of the Instance, or, when the Instance is a member of a pnpm workspace and has no lockfile of its own, leave it out of the `files` list in package.json``

## Read next

- [Converge](../concepts/converge.md): what `jr2 up` makes from `jr2.config.ts`.
- [Effects](../concepts/effects.md#where-an-effect-runs): where the function of a Script and of a Query runs.
- [Run a Script](run-a-script.md) and [Read with a Query](read-with-a-query.md).
- [Move from kind to a shared cluster](move-from-kind-to-a-shared-cluster.md): the nodes of a
  [Sandbox](../reference/glossary.md#sandbox), and the Node classes.
- [ADR-0052](../reference/decisions/0052-a-sandbox-lands-where-an-ordinary-pod-lands-and-its-custodian-is-an-ordinary-pod.md):
  where a script pod and a query pod land.
- [ADR-0090](../reference/decisions/0090-a-workflows-logic-runs-as-a-script-or-a-query-and-a-write-is-a-state.md): the
  logic of a Workflow runs as a Script or a Query, and a write is a state.
