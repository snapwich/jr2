---
title: Charts
description: How an Agent writes a Machine as data at run time, which cannot reach the process of the Orchestrator.
---

A [Chart](../reference/glossary.md#chart) is a [Machine](../reference/glossary.md#machine) that is written as data, in
TOML, with no code. An [Agent](../reference/glossary.md#agent) writes it while a run runs, or you keep it in a file. A
Chart runs only under a [Chart wrapper](../reference/glossary.md#chart-wrapper): a Machine that declares an
[Open body](../reference/glossary.md#open-body). The Open body names the parts that a Chart can use.

## Why Charts exist

Some work has a shape that nobody knows before the run. A planner Agent reads the task and decides the steps: first a
coder, then a reviewer, then a person. You cannot write that Machine before the run.

An Agent cannot write code for the [Orchestrator](../reference/glossary.md#orchestrator). Only
[`jr2 up`](../reference/cli.md#up) publishes code, because the Orchestrator holds the credentials of the
[Instance](../reference/glossary.md#instance). Code that an Agent wrote could reach them. A Chart is data: the
Orchestrator reads it, but it cannot reach the process of the Orchestrator or its credentials. It can only name parts
that your code gives it, and jr2 checks each name before the Chart runs. Thus an Agent can make a Machine while a run
runs, and it can do only what the Open body lets it do. A Chart becomes a Workflow only when it is kept under a name
(see [Four ways to run a Chart](#four-ways-to-run-a-chart)). This is true also when the model is wrong or someone gives
it bad text.

## The Open body

[`openBody()`](../reference/authoring-surface/openbody.md) makes the actor slot that a Chart binds. It is the one
[Open](../reference/glossary.md#open) part that a run binds, not a composer. Its declaration has three parts:

- **`lends`**: the parts of the Chart wrapper that a Chart can use, by their slot keys. These are Agents, Effects,
  Machines, Gate slots (`gates`), guards, actions and delays. `gate: true` lends the
  [Gate](../reference/glossary.md#gate), so that a Chart can wait for a person. A lent Gate slot hears a
  [Hook](../reference/glossary.md#hook), and the door refuses a Chart whose `events` do not hold each event of the
  slot's `delivers`. `fail: true` lends [`fail()`](../reference/authoring-surface/fail.md), so that a Chart can end its
  run as a [Failure](../reference/glossary.md#failure) with `invoke: { src: "fail", input: { reason } }`.
- **`allows`**: what the Agents that a Chart adds can have. `models` lists the models, and `workspace` lists the
  Workspace accesses. With no model, a Chart cannot add an Agent.
- **`ceilings`**: the limits of one Chart: the Agent Turns, the wall clock, the transitions, the children at one time,
  and the size of the text of the Chart in bytes.

A Chart gets nothing else. A lent Effect keeps its url, its argv and its secrets, so a Chart fills only its input. A
lent [`worktree()`](../reference/authoring-surface/worktree.md) must state `expect`, because a Chart cannot state it. A
Chart reads the cut with the kit guard `jr2.ready`, then gives the same literal path as `cwd` and `worktree`. A Chart
has no url, no secret, no image and no Repo of its own.

A lent [Script](../reference/glossary.md#script) or [Query](../reference/glossary.md#query) is a lent Effect too, by its
slot in `lends.effects`. The Chart decides when it runs, and gives its input. The function, its programs, its calls,
their secrets, its timeout and its `pin` stay in your code. The Chart reads its outcome with the guard `jr2.returned`,
and it takes `event.output` whole. So give a lent function a narrow `input` schema: that schema is the one bound on what
the Chart can ask for. A lent Gate slot keeps its look, and a lent Pool keeps its Source, also when each reads with a
Query. A Chart gives a lent Gate slot only its `meta`.
[Lend a Script or a Query](../guides/let-an-agent-write-a-chart.md#lend-a-script-or-a-query) has an example.

The Open body also decides where each Turn of the Chart runs: in the Sandbox of its `workspace()`, or on the
[Instance Harness](../reference/glossary.md#instance-harness).

## What a Chart holds

A Chart is a TOML document. Its tables hold [xstate](https://xstate.js.org)'s own config, as data. Each table header is
the full path of its table, such as `[states.review.invoke]`, so a long Chart needs no closing braces. A Chart has these
limits:

- States, transitions, `after` delays, and nested and parallel states. A Chart has 200 states at most, 8 levels deep,
  and at most 2000 transitions, 2000 actions and 2000 invokes.
- Each `invoke.src` is a lent slot key or an Agent of the Chart. Each guard, action and delay is a lent name. Each Chart
  also has the guard `jr2.failure`, which is true on an `onError` when the error is a Failure, the guard `jr2.ready`,
  which is true on an `onDone` when the cut is `ready`, the guard `jr2.returned`, which is true on the `onDone` of a
  lent Script or Query when its function returned a value, and the guard `jr2.sentBy` with `params = { id }`, which is
  [`sentBy`](../reference/authoring-surface/sentby.md) (see [The Sender](the-menu.md#the-sender)).
- A state that invokes an Agent can route [`agent.fault`](../reference/mechanism-events.md#agent-fault) in its `on`, but
  it does not have to. When no transition of the Chart takes `agent.fault`, the Open body sends it, unchanged, to the
  Chart wrapper. The wrapper's own `agent.fault` route takes it, as for an Agent of the wrapper, so one route on the
  wrapper's root is the route for each Agent of each Chart.
- Its events, with a JSON Schema for the input of each, written as TOML tables. An Agent of the Chart picks these
  events.
- Its own Agents, under `agents`, each with a model that the Open body allows.
- A way to its end. A Chart ends at a final state directly under `states`, or as a
  [Failure](../reference/glossary.md#failure) at a state that runs a lent `fail`. A final state inside another state
  does not end it, and a parallel state does not end with its regions.
- Its `context`, and its `output`, at the root beside `states`. jr2 resolves the `output` when the Chart gets to a final
  state. A state has no `output`: a Chart has no `onDone` on a state that could read one, and the door refuses it.
- Only the values that JSON has. TOML has no `null`. A TOML date is not a Chart value, so write a date as a string, in
  quotes. A number is finite: `inf` and `nan` are refused.

A Chart moves data with a [Reference](../reference/glossary.md#reference): a path that jr2 reads when the state starts.
`{{input.topic}}` reads the input of the Chart, `{{context.notes}}` reads its context, and `{{event.summary}}` reads the
pick that a transition handles. `{ "$ref" = "event.summary" }` is the same. A Reference is a path, not an expression:
`{{context.round + 1}}` is refused. Four actions write the context: `set`, `append`, `increment` and `clear`. A list has
no holes: a `set` at index 3 of a list of 3 items appends, and a `set` at index 4 stops the Chart, `refused`. A `path`
has no index above 10 000.

A placeholder in data stays text. When a ticket holds `{{context.notes}}`, the prompt gets those characters, not the
notes.

## An example

This Chart wrapper is `workflows/notes.ts`. Its Open body lends the Agent `writer`, the guard `below` and the Gate. It
lets a Chart add its own Agents, with the model of the tab and with no Sandbox:

<<< @/examples/concepts/charts/anthropic/notes.ts#body

The guard `below` gets its values from the Chart, as params:

<<< @/examples/concepts/charts/anthropic/notes.ts#guard

This Chart is `workflows/notes/review.chart.toml`:

::: tabs key:provider

== Anthropic

<<< @/examples/concepts/charts/anthropic/review.chart.toml

== Local

<<< @/examples/concepts/charts/local/review.chart.toml

:::

The Chart starts in `writing`, where the lent Agent `writer` writes the release notes for `{{input.topic}}`. When
`writer` picks `drafted`, the Chart keeps the text in `draft`, adds 1 to `rounds`, and goes to `reviewing`. There the
Chart's own Agent `reviewer` reads the draft. On `approved`, the Chart goes to `asking`. On `changes`, the Chart has two
transitions, and xstate takes the first whose guard is true. While `rounds` is below 3, the Chart keeps the notes of the
reviewer and goes back to `writing`. That guard ends the loop: without it, the door refuses the Chart. After the third
round, the Chart goes to `asking`. In `asking`, the Gate waits for a person to send `publish` or `reject`, the two
events with `audience = "external"`. The Chart then ends in `done`, with the draft and the reason of a rejection as its
output.

The Chart names no url, no secret and no code. Each `src`, guard and event is a name that the Open body lends or that
the Chart declares, and the door checks each one before the Chart runs.

## The door

jr2 checks each Chart before it runs. The door reads the text, and refuses a text that is not TOML with one line that
gives the line and the column. Then it reads the whole Chart, and gives one line for each problem:

- each name that is not lent, or not declared by the Chart
- each event that no state handles, and each payload schema that uses a part that jr2 does not check
- each model that the Open body does not allow
- each loop with no guard, and each Agent state that nothing can end
- a state from which the Chart can never end, such as a state whose edges have no `target`. The door does not find each
  one: it does not read whether a guard can be true or whether an event comes, and it can miss one below a parallel
  state or in a Chart with a history state. A ceiling stops such a Chart.
- each Reference that nothing supplies, such as `{{context.summary}}` when no `set` writes `summary`

A report has at most 50 lines, and a line has at most 1000 characters. When there are more problems, the last line gives
the number of lines that the report does not show.

A refusal is the output of the Open body: `{ outcome: "refused", report }`. The Chart wrapper routes it. Usually it goes
back to the planner as the answer to its pick, and the planner sends a corrected Chart. The other outputs are
`{ outcome: "done", output }` when the Chart ends, and `{ outcome: "ceiling", ceiling, detail }` when it gets to a
ceiling.

The pick of a planner carries the text of the Chart as its parameter, a string. Its schema is
[`chartSchemaFor(declaration)`](../reference/authoring-surface/chartschemafor.md): a string, with the Chart briefing of
this Open body as its description. The briefing gives the rules for how to write a Chart in TOML, one rule on each line,
with the lent names of this Open body. It speaks only of the parts that this Open body can use: for example, it speaks
of `[agents]` only when the body allows a model. Thus the model reads the rules in the parameters of its tool, and each
text that it sends gets to the door, which reports each problem. On each Turn where the pick is an
[Allowed pick](../reference/glossary.md#allowed-picks), the [Briefing](../reference/glossary.md#briefing) also tells the
Agent how a Chart runs.

[`GET /workflows/:wrapper/chart-schema`](../reference/http-api.md#get-workflows-wrapper-chart-schema) gives the JSON
Schema of the data of a Chart, after the parse, with the names that the wrapper lends. Its description is the Chart
briefing.

## Four ways to run a Chart

| Who                  | One time                                                      | By name                                                             |
| -------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------- |
| You, a tool or a CLI | The Chart in the run input of the Chart wrapper               | A Chart file, or a runtime Chart, run as `jr2 run <wrapper>/<name>` |
| An Agent             | Its pick carries the Chart, and a state invokes the Open body | The Open body gets `{ chart: { name } }`                            |

A Chart wrapper takes a Chart in its run input when a field of its input is
[`chartSchema`](../reference/authoring-surface/chartschema.md). Only such a wrapper keeps Charts under a name. A named
Chart is a [Workflow](../reference/glossary.md#workflow), with the name `<wrapper>/<name>`, and it runs under that
wrapper only. It comes from one of two places:

- A **Chart file** in the Assembly: `workflows/<wrapper>/<name>.chart.toml`. `jr2 up` checks it at the door before it
  converges, and refuses a Chart file that the door refuses.
- A **runtime Chart**: `PUT /workflows/<wrapper>/charts/<name>`, with the TOML text as the body and the Instance token.
  The Orchestrator keeps the text as you sent it, with its comments, on its volume. `DELETE` on the same path removes
  it.

[`jr2 workflows`](../reference/cli.md#workflows) lists each named Chart under its wrapper. When a publish removes a part
that a runtime Chart uses, the Chart stays, and it is unrunnable until a publish gives the part back.

## A run keeps its Chart

The run keeps the text of its Chart, and its hash, in its snapshot. The hash is of the Chart's data, after the parse, so
a comment or a different layout of the text does not change it. Thus a run continues when its named Chart changes or
goes. After a restart, jr2 checks the text at the door again. A Chart that the door refuses then makes the run
`drifted`.

The [Console](../reference/glossary.md#console) draws the Machine that the run binds, with its Chart in it. Thus you see
the states of the Chart while it runs.

## Rules

- A Chart is a TOML document, given as text, at each door. The door refuses each other value.
- A Chart runs only under a Chart wrapper.
- A Chart names only the parts that the Open body lends, its own Agents, and the four generic actions.
- An Agent of a Chart has a model that the Open body allows, and a Workspace access that it allows.
- A Reference starts at `context`, `event` or `input`, and something must supply it.
- The door refuses the whole Chart when it finds one problem, and it lists each problem.
- A Chart cannot go past a ceiling. The Open body then stops it. The data of a Chart that runs, such as its context, has
  a bound too: 4 MiB as JSON, and 256 levels deep. The Open body then ends with the ceiling `size`.
- Only a wrapper with a `chartSchema` field in its input takes a Chart in the run input, and keeps named Charts.
- A Chart file and a runtime Chart with the same name: the Chart file wins, and the runtime Chart is unrunnable.

[Let an Agent write a Chart](../guides/let-an-agent-write-a-chart.md) and
[Run a Chart by name](../guides/run-a-chart-by-name.md) give the refusal text of each rule.

## Read next

- [Let an Agent write a Chart](../guides/let-an-agent-write-a-chart.md)
- [Run a Chart by name](../guides/run-a-chart-by-name.md)
- [Composition](composition.md), [The Menu](the-menu.md), [Agents and Turns](agents-and-turns.md)
- Reference: [`openBody`](../reference/authoring-surface/openbody.md),
  [`OpenBodyDeclaration`](../reference/authoring-surface/type-openbodydeclaration.md),
  [`OpenBodyOutput`](../reference/authoring-surface/type-openbodyoutput.md),
  [`chartSchema`](../reference/authoring-surface/chartschema.md),
  [`chartSchemaFor`](../reference/authoring-surface/chartschemafor.md),
  [`PUT /workflows/:wrapper/charts/:name`](../reference/http-api.md#put-workflows-wrapper-charts-name)
- [ADR-0070](../reference/decisions/0070-a-machine-lends-its-parts-to-a-chart.md): a Machine lends its parts to a Chart
