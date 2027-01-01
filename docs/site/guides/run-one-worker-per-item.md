---
title: Run one worker per item
description: Make a Pool that runs one worker Machine for each item that a Source gives, and run it.
---

Make a [Workflow](../reference/glossary.md#workflow) that runs one worker [Machine](../reference/glossary.md#machine)
for each item of work, with [`pool()`](../reference/authoring-surface/pool.md) and
[`source()`](../reference/authoring-surface/source.md).

In this example, the items are the open issues of a GitHub [Repo](../reference/glossary.md#repo) that have the label
`jr2`. The worker is the shipped Machine [`task`](../reference/machines.md#task). Each worker works on one issue in its
own [Sandbox](../reference/glossary.md#sandbox). Then it waits at a [Gate](../reference/glossary.md#gate) until a person
approves its work.

## The Workflow

The example uses `@jr2/machines`. Add it to the [Instance](../reference/glossary.md#instance) at the
[Kit version](../reference/glossary.md#kit-version). `<version>` is the version of `@jr2/orchestrator` in your
`package.json`:

```sh
npm install --save-exact @jr2/machines@<version>
```

Save this file as `workflows/issues.ts`. Replace `you/app` with your Repo, in the two places where it occurs.

The imports:

<<< @/examples/guides/run-one-worker-per-item/anthropic/issues.ts#imports

The model of the tab:

::: tabs key:provider

== Anthropic

<<< @/examples/guides/run-one-worker-per-item/anthropic/issues.ts#model

== Local

<<< @/examples/guides/run-one-worker-per-item/local/issues.ts#model

:::

The [Source](../reference/glossary.md#source), the worker and the [Pool](../reference/glossary.md#pool):

<<< @/examples/guides/run-one-worker-per-item/anthropic/issues.ts#pool

The file has five parts:

- **The Source.** `next` gets the open issues from the GitHub REST API. It gives the first issue that no worker has had.
  When no issue is ready, it gives `null`. The request has no token, so the Repo must be public. Without a token, GitHub
  allows 60 requests in each hour. The example reads only the first page of issues: at most 100. When the request fails
  while workers run, `next` gives `null` in place of the error, so that the failure does not stop the run.
- **The record of the Source.** The Source keeps no record of its own. `next` skips each issue in `active` and in
  `settled`. The Pool holds both, so they stay across a restart of the
  [Orchestrator](../reference/glossary.md#orchestrator). Each run of the Workflow has its own lists, so a new run can
  give an issue that is still open.
- **The worker.** `fixer` is `task` with its two [Open](../reference/glossary.md#open) parts bound: the Repo and the
  model of the coder. [Bind a shipped Machine's Open parts](bind-open-parts.md) tells more.
- **The run input.** `door` is the run input of the Pool. `cap` reads `workers` from it. A worker never gets it.
- **The Pool.** `itemId` gives the id of each item. `itemInput` makes the input of the worker from the item: the prompt
  and the branch.

Run [`jr2 up`](../reference/cli.md#up) to converge the Instance with the new Workflow:

```sh
jr2 up
```

```text
…
jr2 up — instance "my-instance" → context kind-jr2 / namespace my-instance
typecheck: tsc --noEmit (the instance's own compiler)
…
effects: workflow "issues" — what it runs outside itself (ADR-0067)
  cut: worktree — 600s, in the Sandbox
…
failures: workflow "issues" — the states that fail the run (ADR-0073)
  issues.failing: invokes fail
  task.noBranch: invokes fail
  task.notCut: invokes fail
  task.lost: invokes fail
…
seats: workflow "issues" — who may send what, per state (ADR-0015)
  task.working agent:coder: [finish]
  task.review gate: [approve, request_changes]
…
agents: coder, triager (carried by 5 workflow machine(s))
…
sandbox nodes: jr2-control-plane
…
converged — `jr2 run <workflow>` when ready
```

The first line, `…`, is the line `→ .env:`, with the keys that the CLI took from `.env`. Each `jr2` command prints it
first. The output on this page shows `…` in its place.

## Start the run

Give the label `jr2` to one open issue or more of your Repo. With no such issue, the run ends at once, as `drained`.

Start a run in one terminal. `workers` is the largest number of issues that the run works on at the same time:

```sh
jr2 run issues --input '{"workers":2}'
```

```text
…
→ context kind-jr2 / namespace my-instance
run d1d5442e-4fd8-435d-aa47-a49c1552ea52 (issues) — attached
  → active "discovering"
  → active "discovering"
  → active "saturated"
…
```

The examples on this page use the Instance `my-instance` in the kubectl context `kind-jr2`. Your run id, instance id and
`assembly` hash are different. Give each `jr2` command in the Instance folder. Give the commands in the next steps in a
second terminal. In them, `<run id>` is the run id, or a unique prefix of it, 4 characters or more.

[`jr2 run`](../reference/cli.md#run) stays attached until the run ends. The run ends when no issue is ready and no
worker runs.

## Find the Gates of the workers

Run [`jr2 status`](../reference/cli.md#status):

```sh
jr2 status <run id>
```

```text
…
→ context kind-jr2 / namespace my-instance
{"runId":"d1d5442e-4fd8-435d-aa47-a49c1552ea52","workflow":"issues",…,"gates":[{"gate":"source",…},{"gate":"issue-3.body.review",…},{"gate":"issue-2.body.review",…}]}
…
```

In the JSON that it prints, `gates` holds each open Gate of the run:

- `source`: the Gate of the `wake` event of the Source. It is open for the whole run.
- `issue-<number>.body.review`: the `review` Gate of the worker for that issue. It opens when the coder finishes, or
  when its [Turn](../reference/glossary.md#turn) fails. The id starts with the item id. `body` is the slot of the
  Machine that `task` wraps.

The `meta` of a `review` Gate gives the `branch` and the `worktree` of the worker. The name of the Sandbox of a worker
holds its item id: `ws-<first 8 characters of the run id>-<item id>-<hash>`.
[Look inside a Sandbox](look-inside-a-sandbox.md) tells how to read the work before you approve it.

## Approve the work of one worker

Push the branch before you approve. `approve` ends that worker and removes its Sandbox, and the commits that you did not
push are lost. [Look inside a Sandbox](look-inside-a-sandbox.md#push-the-branch) tells how to push.

Then send `approve` to the Gate of the worker. This example approves issue 2:

```sh
jr2 send <run id> --gate issue-2.body.review --event approve
```

```text
…
→ context kind-jr2 / namespace my-instance
delivered approve to gate "issue-2.body.review" on d1d5442e-4fd8-435d-aa47-a49c1552ea52
```

The Pool then calls `next` again, and starts a worker for the next issue.

The `review` Gate also takes `request_changes`, with `--input '{"notes":"<text>"}'`. Then the coder continues with the
notes, and the Gate opens again when it finishes. [Answer a Gate](answer-a-gate.md) gives the other ways to answer a
Gate.

## Tell the Pool about new work

While workers run and no issue is ready, the Pool waits. When you add the label to an issue, send the `wake` event to
the `source` Gate. The Pool then calls `next` at once:

```sh
jr2 send <run id> --gate source --event issues_changed
```

```text
…
→ context kind-jr2 / namespace my-instance
delivered issues_changed to gate "source" on d1d5442e-4fd8-435d-aa47-a49c1552ea52
```

Without the event, the Pool calls `next` again when a worker finishes, or after `pollEvery`. A script can send the same
event with [`POST /runs/:runId/gates/:gate/events`](../reference/http-api.md#post-runs-runid-gates-gate-events).

A [Hook](../reference/glossary.md#hook) can tell the Pool too. Give the Source a `hooks` handler for the forge's event,
for example `github` and `issues.labeled`, that gives [`reread()`](../reference/authoring-surface/reread.md), or
[`skip(reason)`](../reference/authoring-surface/skip.md) for a label that is not `jr2`. Then each delivery of the Hook
makes the Pool call `next` at once. [Pools and Sources](../concepts/pools-and-sources.md#a-hook-reaches-a-source) tells
how.

## The end of the run

When the last worker finishes and no issue is ready, the run ends. In the first terminal, `jr2 run` prints the last
state of the Pool, then the status of the run as JSON:

```text
…
  → active "discovering"
  → done "drained"
{"runId":"d1d5442e-4fd8-435d-aa47-a49c1552ea52","workflow":"issues","instanceId":"6de9ee69-1aa5-4ab6-b6a9-33984d77c5dc","startedAt":"2026-12-16T18:14:26.560Z","startedBy":{"kind":"caller","via":"token","name":"instance","onBehalfOf":"kubernetes-admin"},"status":"done","value":"drained","context":{"runInput":{"workers":2,"instanceId":"6de9ee69-1aa5-4ab6-b6a9-33984d77c5dc"},"cap":2,"active":[],"items":{"issue-2":{"branch":"jr2/issue-2"},"issue-3":{"branch":"jr2/issue-3"},"issue-1":{"branch":"jr2/issue-1"}},"failures":{},"held":[],"ready":[],"claimed":{},"again":[],"latch":false,"taken":3,"carried":[],"refused":[],"status":"drained"},"children":[],"waiting":[],"held":[],"answers":[{"gate":"issue-2.body.review","type":"approve","at":"2026-12-16T18:19:21.954Z","answeredBy":{"via":"token","name":"instance","onBehalfOf":"kubernetes-admin"}},{"gate":"source","type":"issues_changed","at":"2026-12-16T18:19:27.911Z","answeredBy":{"via":"token","name":"instance","onBehalfOf":"kubernetes-admin"}},{"gate":"issue-3.body.review","type":"approve","at":"2026-12-16T18:19:29.770Z","answeredBy":{"via":"token","name":"instance","onBehalfOf":"kubernetes-admin"}},{"gate":"issue-1.body.review","type":"approve","at":"2026-12-16T18:19:58.513Z","answeredBy":{"via":"token","name":"instance","onBehalfOf":"kubernetes-admin"}}],"assembly":"c3246d2912bc","output":{"status":"drained","items":{"issue-2":{"branch":"jr2/issue-2"},"issue-3":{"branch":"jr2/issue-3"},"issue-1":{"branch":"jr2/issue-1"}},"failures":{}},"worktrees":[{"slot":"app","path":"/work/app/task","branch":"jr2/issue-3"},{"slot":"app","path":"/work/app/task","branch":"jr2/issue-2"},{"slot":"app","path":"/work/app/task","branch":"jr2/issue-1"}],…}
```

The end of the line shows as `…`: it holds the figures of each Sandbox and the [Usage](../reference/glossary.md#usage)
of the run. In the JSON, `context.items` holds the output of each worker that finished, by item id. `context.failures`
holds the [Failure](../reference/glossary.md#failure) of each worker that failed, by item id: here, none. For this
Source, `context.status` is always `drained`, because `next` never gives `open`.
[Pools and Sources](../concepts/pools-and-sources.md#how-the-run-ends) tells what each status means.

## Read the items with a Query

A [`next`](../reference/authoring-surface/type-sourcespec.md) runs in the Orchestrator and holds no secret. When the
list of the items needs a token, or has many pages, read it with a [Query](../reference/glossary.md#query). This
Workflow writes one comment on each open pull request that nobody changed for some days. Save it as
`workflows/reminders.ts`:

<<< @/examples/guides/run-one-worker-per-item/reminders.ts

`https://tracker.example.com` is an example. Write the URL of your own service. The Workflow names the
[Effect secret](../reference/glossary.md#effect-secret) `tracker-token`: add an entry for it to the
[`secrets`](../reference/config.md#secrets) list of `jr2.config.ts`.

- **The Source has `read`, and no `next`.** The Query reads the whole set each time. Its input is the run input of the
  Pool, here `days`.
- **The items are the value of the Query**, in its order. When the value is not the list, give `items` too:
  `items: (output) => returnedOf(output)?.pulls ?? []`.
- **The Pool keeps the record.** It does not start an item that a worker has now, or that ended in this run. So the
  Query returns each open pull request, and does not ask which ones are new. A new run starts with an empty record.
- **The items reach a write with no person between.** Anybody who can open a pull request can choose its title and its
  text. So the worker takes only the number, and the text of the comment is its own. For a write that does more, filter
  the items on a field that only your team can set, or put a Gate in the worker before the first write.
  [Where a false value reaches a write](../concepts/effects.md#where-a-false-value-reaches-a-write) gives each such
  place.

The Pool reads when the run starts and each time that a worker ends. While it waits for its workers, it also reads after
`pollEvery` milliseconds, on the `wake` event, and when a Hook's handler gives `reread()`. Each read starts a
[query pod](../reference/glossary.md#query-pod), so prefer a Hook to a short `pollEvery`.

Run it:

```sh
jr2 run reminders --input '{"days":30}'
```

### When the read fails

A read fails when the Query does not return a value: its function threw, its value is wrong, its timeout passed, or jr2
lost it. A failed read starts no item, and the Pool does not take it for an empty set:

- While a worker runs, the Pool reads again when that worker ends, and at the next `pollEvery`.
- When no worker runs, the Pool ends `unread`. It does not know if work is left. So the run ends `failed`, also with
  `failures: "report"`.

`jr2 run` then prints the reason and exits with `1`:

<!-- output: not run -->

```text
…
  → failed "unread"
failed: the last read of the Source failed: <reason>
…
```

`jr2 status <run id>` shows the read with the slot `read`:

<!-- output: not run -->

```text
query: read threw, 1 run
```

The detail of the Failure is `{ status: "unread", items, failures }`, so you see what the workers did before. Correct
the cause, such as a token that expired, and start a new run. To try a read again before it fails, call
[`retry()`](../reference/authoring-surface/retry.md) in the function, as the example does.

## Rules

- `itemId` must give each item an id of its own, and the same id each time. It is the id of the worker, the key in
  `items`, and the start of the id of each Gate of the worker.
- `next` must not give an item that a worker has now. jr2 does not refuse the item when `next` gives it. A second worker
  starts in the same Sandbox and the same [Worktree](../reference/glossary.md#worktree) as the first. When the two
  workers register the same Gate or [Agent](../reference/glossary.md#agent), the run stops with the status `error`, and
  its `fault` is `registration address "<address>" is already live (two concurrent registrations share an id)`. For
  `task`, `<address>` is `gate/<run id>/<item id>.body.review` or `agent/<run id>/<item id>.body/coder`.
- `next` gets `active`, the ids of the items that workers have now, and `settled`, the ids of the finished and failed
  items. It also gets `input`, the input of the Pool. To not give a finished item again, skip each id in `settled`.
- When a worker fails, for example when the Sandbox of a `task` is lost, the Pool keeps the Failure in `failures` and
  goes on. Only the Sandbox of that worker is deleted. The other workers, and the work in their Sandboxes, stay. A
  defect in a worker is different: the run stops with the status `error`.
- When the Pool ends with one or more failures, `drained` or `deadlocked`, the run ends `failed`, with the reason
  `<n> of <m> items failed`, and `jr2 run` exits 1. The detail of the Failure is `{ status, items, failures }`. With the
  option `failures: "report"`, the run ends `done`, and the failures are in its output.
- When `next` rejects, the run stops. Its status is `error`, and its `fault` is the message of the error.
- When the last `read` of a Source failed and no worker runs, the run ends `failed`:
  `the last read of the Source failed: <reason>`.
- `pool()` refuses a `read` that is a [Script](../reference/glossary.md#script), a write, or an `http` Effect with no
  `idempotent: true`. For a Script, the text has: `a Script needs a Workspace, and a read often runs when none is open`.
- `pool()` does not carry the item type of the Source to `itemId` and `itemInput`. Write the type on their parameter, as
  in `(issue: Issue)`.
- A worker gets its item, or what `itemInput` makes of it. It never gets the run input. `cap` and `itemInput` get the
  run input as `{ input }`, typed by the `input` schema of the Pool.
- The Orchestrator refuses a run input that does not match the `input` schema of the Pool. `jr2 run` prints
  `error: invalid input for workflow "<workflow>": <reason>`.
- A `task` inside a Pool needs `branch` in its input. Without it, the worker fails with the reason
  ``task: no `branch` on the door and no Instance ID to derive one from``, and the Pool keeps the Failure in `failures`.
- Without `cap`, one worker runs at a time. Each `task` worker has its own
  [Workspace](../reference/glossary.md#workspace). Thus the run has `cap` Sandboxes or fewer at one time.
- The Pool takes the `wake` event at any time while the run is open. While it waits, it calls `next` at once. While
  `next` runs, it calls `next` once more after that call, so that the change is not lost.
- `onDrained` takes only `"final"`: the run ends.

## Read next

- [Pools and Sources](../concepts/pools-and-sources.md)
- [Composition](../concepts/composition.md)
- [Gates](../concepts/gates.md)
- [Read with a Query](read-with-a-query.md)
- Reference: [`pool()`](../reference/authoring-surface/pool.md), [`source()`](../reference/authoring-surface/source.md),
  [`PoolSpec`](../reference/authoring-surface/type-poolspec.md),
  [`SourceSpec`](../reference/authoring-surface/type-sourcespec.md),
  [`ReadSourceSpec`](../reference/authoring-surface/type-readsourcespec.md), [`task`](../reference/machines.md#task)
- [ADR-0017](../reference/decisions/0017-pool-over-a-source-port.md): the run loop is a Pool over a Source
