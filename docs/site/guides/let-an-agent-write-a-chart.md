---
title: Let an Agent write a Chart
description: Write a Chart wrapper whose planner Agent writes a Chart, runs it, and corrects it.
---

Write a [Chart wrapper](../reference/glossary.md#chart-wrapper) whose planner [Agent](../reference/glossary.md#agent)
writes a [Chart](../reference/glossary.md#chart) and runs it.

This example is `workflows/plan.ts`. The planner reads the task, and it picks `run_chart` with a Chart. The Chart runs
in the [Open body](../reference/glossary.md#open-body) `body`. It can use the Agent `writer` and the
[Gate](../reference/glossary.md#gate), and it can add its own Agents with the model of the tab. When the door refuses
the Chart, the planner gets the report as the answer to its pick, and it can pick again:

<<< @/examples/guides/let-an-agent-write-a-chart/anthropic/plan.ts#imports

The model of the tab:

::: tabs key:provider

== Anthropic

<<< @/examples/guides/let-an-agent-write-a-chart/anthropic/plan.ts#model

== Local

<<< @/examples/guides/let-an-agent-write-a-chart/local/plan.ts#model

:::

The Open body and the pick:

<<< @/examples/guides/let-an-agent-write-a-chart/anthropic/plan.ts#body

<<< @/examples/guides/let-an-agent-write-a-chart/anthropic/plan.ts#pick

The Machine:

<<< @/examples/guides/let-an-agent-write-a-chart/anthropic/plan.ts#machine

## Read the example

- [`openBody(declaration)`](../reference/authoring-surface/openbody.md) is the slot that the Chart binds. Its
  declaration lends the Agent `writer` and the Gate, lets a Chart add Agents with `model` and no Sandbox, and sets the
  ceilings. [Charts](../concepts/charts.md#the-open-body) tells what each part does.
- The pick `run_chart` has one parameter, `chart`: the text of a Chart, a TOML document. Its schema is
  [`chartSchemaFor(declaration)`](../reference/authoring-surface/chartschemafor.md): a string, with the Chart briefing
  of this Open body as its description. The briefing gives the rules for how to write a Chart in TOML, with the names
  that this Open body lends. The model reads it in the parameters of its tool. Each text that the planner sends goes to
  the door, and the door checks it.
- The state `running` is below the state of the planner. Thus the pick is
  [outstanding](../reference/glossary.md#outstanding) while the Chart runs, and the Turn of the planner stays open.
- [`fromPick`](../reference/authoring-surface/frompick.md) gives the Chart of the pick to the Open body, and adds
  `task`. The Chart reads it as `{{input.task}}`.
- The Open body ends with an [`OpenBodyOutput`](../reference/authoring-surface/type-openbodyoutput.md). `done` goes to
  the final state. `refused` and `ceiling` go back to `ready`, where jr2 answers the pick with the output. The planner
  reads the report, and it can pick `run_chart` again.

## Run it

Run [`jr2 up`](../reference/cli.md#up). The planner and `writer` are Menu-only Agents, so `jr2 up` converges the
[Instance Custodian](../reference/glossary.md#instance-custodian), and their Turns run on its
[Instance Harness](../reference/glossary.md#instance-harness). The Instance Custodian also holds the key of each model
in `allows.models`, because a Chart can add an Agent with that model. Then start a run:

```sh
jr2 run plan --input '{"task":"Write the release notes for the greet CLI, and ask a person to approve them."}'
```

Open the run in the [Console](../reference/glossary.md#console). After the planner picks `run_chart`, the Console draws
the Chart inside `running`. The Chart of each run is different, because the planner writes it.

When the door refuses a Chart, the answer to the pick holds the report. The conversation of the planner shows each
answer. [`jr2 logs`](../reference/cli.md#logs) prints it. Replace `<run id>` with the run id, or its first 4 characters
or more:

```sh
jr2 logs <run id> planner | grep -F '[run_chart answer]'
```

[Read a conversation](read-a-conversation.md) tells more. The log of the Instance Harness has the same lines, for each
run of a Menu-only Agent:
`kubectl -n <namespace> logs statefulset/jr2-instance-custodian -c harness | grep -F '[<run id>/'`, with the full run
id.

For example, in one run with the model of each tab, the first Chart of the planner gave a prompt to the Gate. The door
refused it:

```text
[planner] [<run id>/root/planner] [run_chart answer] Delivered "run_chart" to the workflow (delivery ede62e99-7596-41fe-bda3-c6dcc194517f). The workflow took it and is back in the state that asked for this turn. Its answer: the output of `body`: {"outcome":"refused","report":["states.approve.invoke.input.prompt: a Gate's input takes gate and meta only; `gate` is the kit's Gate, which waits for an outside answer (a human, a webhook), not an Agent's Turn"]}. Your turn is not over. Allowed now: `mcp__jr2__run_chart`.
```

The planner writes a different Chart in each run. Thus your report can be different, and the door can accept the first
Chart. Your delivery id is different. After a refusal, the planner can pick `run_chart` again with a corrected Chart.

When the Chart gets to its Gate, the run waits. `jr2 status <run id>` gives the id of the Gate, such as
`0.plan.planning.running.approve`, and the events that it takes. [Answer a Gate](answer-a-gate.md) tells how to answer
it. Then the Chart ends, and the run ends with the status `done`.

## Rules

- [`openBody()`](../reference/authoring-surface/openbody.md) refuses a declaration that is not correct, with one line
  for each problem. The refusal starts with `openBody: `, then each problem, separated by `; `. For example:
  - `lends.<kind>: an Open body lends agents, effects, machines, gates, guards, actions, delays, gate and fail only`
  - `allows.workspace: "<value>" is not a Workspace access (write, read, none)`
  - `ceilings.<ceiling>: missing; an Open body states every ceiling`
  - `ceilings.<ceiling>: <value> is not a positive integer`
  - `ceilings.wallClock: <value> is not a positive duration (like "90s", "10m", "2h")`
  - `ceilings.size: <value> is more than 1048576 bytes (1 MiB)`
- `createMachine` refuses a lent name that the Machine does not have. The refusal starts with
  `machine "<id>": Open body "<slot>": `, then each problem:
  - `lends.<kind>: "<name>" is no actor slot of this Machine; its actors: <slots>`
  - `lends.<kind>: "<name>" is not an Agent slot (agent(...))`, or `is not an Effect slot`, or `is not a Machine`, or
    `is not a Gate slot (gate({ … }))`
  - `lends.<kind>: "<name>" is no <guard, action or delay> of this Machine; its <kind>: <names>`
  - `lends.<kind>: "<name>" is the Open body itself`
- The door first reads the text. It refuses the Chart with one line when the text is not a TOML document:
  - `(chart): a Chart is a TOML document, given as a string; got <kind>`, where `<kind>` is, for example, `an object`
  - `(chart): the text is <bytes> bytes; this Open body's ceiling is <size>`. The door counts the bytes of the text
    before it parses it.
  - `(chart): the text is not TOML, line <line> column <column>: <message>: <source line>`
- TOML has values that a Chart does not have. The door refuses each one, and gives its path:
  - `<path>: a TOML date is not a Chart value; write it as a string, in quotes`
  - `<path>: <value> is not a Chart value; a Chart number is finite (not inf or nan)`
- The door refuses a Chart, and gives one line for each problem. Each line starts with the path in the Chart: the keys
  of its TOML tables, joined by `.`, such as `states.approve.invoke.input.prompt`. A number in a path counts the entries
  of an array of tables, from `0`. For example:
  - `<path>: "<name>" is not a lent actor or an Agent of this Chart; lent: <names>; kit: <gate, fail or none>; minted: <names>`
  - `<path>: "<name>" is not a lent guard; lent guards: <names> (and jr2.sentBy with params { id }, jr2.failure and jr2.ready)`
  - `<path>.type: "<name>" is not a generic or a lent action; generic: set, append, increment, clear; lent: <names>`
  - ``<path>: <reference> is supplied by nothing: it is not in the initial `context`, and no `set`, `append` or `increment` writes it``,
    then what a write supplies
  - `<path>: "<reference>" is not a reference: it starts at context, event or input (a reference is a path, never an expression)`
  - ``<path>.output: a state has no `output`; write the Chart's `output` at its root, beside `states`: it is resolved from `context` when the Chart reaches a final state``
  - ``<path>: the lent cut "<slot>" does not state `expect`, so a Chart cannot use it; <fix>``
  - ``<path>: the lent cut "<slot>" states `expect: "existing"` beside the lent force push "<slot>", and together they can force-push any existing branch; <fix>``.
    These two rules also apply to a cut at a [Handoff](../reference/glossary.md#handoff). The cut applies the `expect`
    of the slot to the `branch` that a Chart gives.
  - `<path>.handoff: a cut's Handoff is a reference, such as "{{context.handoff}}"`
  - ``<path>: a cut at a Handoff takes no `from` ``
  - ``<path>.cwd: "<cwd>" is a Repo Slot's folder, not a Worktree; `cwd` is a Worktree that a cut made, "/work/<slot>/<name>", or "/work/<slot>/default" to read, or "/work"``
  - ``<path>: <agent> works under a Workspace with Repo Slots, and a Turn there says where: `cwd` is a Worktree, or "/work"``
  - `agents: this body allows no model, so a Chart under it mints no Agent; its Agents are the lent ones: <names>`
  - `states: the Chart has <n> transitions; at most 2000`, and the same for `actions` and `invokes`
  - `<path>.path: "<path>" writes at index <index>; a path that a generic action writes indexes a list at most at 10000`
- A report has at most 50 lines. When the door finds more problems, the last line is
  `(chart): <n> more lines are not shown; a report shows at most 50: correct these faults, then send the Chart again`. A
  line longer than 1000 characters ends with `(the line is cut at 1000 characters)`, and a list of names that is too
  long ends with `and <n> more`.
- The door then compiles the Chart as the Open body does. A line of this last check starts with `(chart):`, as a line of
  the read of the text does. It names a state by its [xstate](https://xstate.js.org) id (for example `body.writing`),
  not by its path in the Chart.
- A refusal is output, not an error: the Open body ends with `{ outcome: "refused", report }`. A Chart wrapper that
  routes `onDone` back to the state of the pick gives the report to the planner.
- When the Turn of an Agent of the Chart cannot go on, and no transition of the Chart takes
  [`agent.fault`](../reference/mechanism-events.md#agent-fault), the Open body sends the event, unchanged, to this
  wrapper. The wrapper's root route takes it, as it takes the fault of `planner`, so the run ends `failed`.
- A Chart that gets to a ceiling stops, and the Open body ends with `{ outcome: "ceiling", ceiling, detail }`.
- A `set`, `append` or `increment` at an index above the length of a list stops the Chart. The Open body ends with
  `{ outcome: "refused", report }`, and the line is
  ``(run time): a `set` at context.<path> writes at index <index> of context.<list>, a list of <n> items; a write is at an index at most the list's length (the length appends), so a list has no holes``.

## Read next

- [Charts](../concepts/charts.md)
- [The Menu](../concepts/the-menu.md): how a pick waits for its answer.
- [Run a Chart by name](run-a-chart-by-name.md)
- Reference: [`openBody`](../reference/authoring-surface/openbody.md),
  [`OpenBodyDeclaration`](../reference/authoring-surface/type-openbodydeclaration.md),
  [`chartSchemaFor`](../reference/authoring-surface/chartschemafor.md),
  [`fromPick`](../reference/authoring-surface/frompick.md)
- [ADR-0070](../reference/decisions/0070-a-machine-lends-its-parts-to-a-chart.md): a Machine lends its parts to a Chart.
