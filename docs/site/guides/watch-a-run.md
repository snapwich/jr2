---
title: Watch a run
description: "See where a run is and what its Agents do: in the CLI, in the Console, and in the pod log."
---

See where a run is and what its [Agents](../reference/glossary.md#agent) do, in the CLI, the
[Console](../reference/glossary.md#console) and the pod log of an Agent.

The CLI shows the status of a run: where its [Machine](../reference/glossary.md#machine) is, its context, and its open
[Gates](../reference/glossary.md#gate). The Console shows where the Machine is and, with the credential of a
[Caller](../reference/glossary.md#caller) that has the `answer` scope, the open Gates. `jr2 logs` and the pod log show
the [Conversation](../reference/glossary.md#conversation) of each Agent: its prompts, its text, and its calls.

The examples on this page use a run of the [Workflow](../reference/glossary.md#workflow) `release`. Its Gate `review`
waits for `approve` or `reject`. [Answer a Gate](answer-a-gate.md) gives the file `workflows/release.ts`. In the
commands, replace these values:

- `<namespace>`: the namespace of your [Instance](../reference/glossary.md#instance). It is the
  [`name`](../reference/config.md#name) in `jr2.config.ts`. When `jr2.config.ts` sets no `name`, it is the name of the
  Instance folder.
- `<run id>`: the run id, or its first 4 characters or more. `jr2 run` prints the run id in the line
  `run <run id> (<workflow>) — attached`. `kubectl` and the HTTP routes need the full run id.

Give each `jr2` command in the Instance folder.

## Start a run to watch

Start a run of `release` with `--detach`. `jr2 run` prints the run id and returns, and the run waits at the Gate:

```sh
jr2 run release --input '{"version":"2.0.0"}' --detach
```

```text
→ context <context> / namespace <namespace>
{"runId":"41ca7842-786f-44ca-9083-47109500da5f"}
```

Your run ids, instance ids and `assembly` hash are different from the values on this page.

## List the live runs

Run [`jr2 runs`](../reference/cli.md#runs):

```sh
jr2 runs
```

```text
→ context <context> / namespace <namespace>
[{"runId":"41ca7842-786f-44ca-9083-47109500da5f","workflow":"release","status":"active","startedBy":{"kind":"caller","via":"token","name":"instance","onBehalfOf":"kubernetes-admin"},"startedAt":"2026-11-06T19:17:04.653Z","assembly":"19d0bf0cbe10","openGates":1}]
```

`jr2 runs` prints a JSON array of the runs that did not end, the newest start first. Each item is a summary of the run:
its id, its Workflow, its status, its title when it has one (`title`), who started it and when, its
[Assembly](../reference/glossary.md#assembly), and the number of its open Gates (`openGates`). `--status ended` lists
the runs that ended, and `--status all` lists both. `--workflow` and `--since` (such as `7d`) filter the list.
[`jr2 workflows`](../reference/cli.md#workflows) lists the Workflows that a run can start. To read the state and the
context of a run, use `jr2 status <run id>`. A run with a [Workspace](../reference/glossary.md#workspace) that waits for
capacity also has `placing`: the path of each such Workspace in the run. `jr2 status` tells why it waits. A run that a
`dispatch` [Effect](../reference/glossary.md#effect) started has `dispatchedBy`: the run that started it, the slot of
the Effect, the id of the Effect (`effect`), and its `depth` in the chain.
[Start a run from a run](start-a-run-from-a-run.md) shows it. A run that has counted the Usage of a Submission has
`cost`: the cost of its [Usage](../reference/glossary.md#usage) in US dollars, also when it is 0. `costComplete: false`
tells that the Usage of the run is not complete, so `cost` is a lower bound, or is absent when jr2 knows no Usage of the
run yet.

## List the runs that ended

Give `--status ended` to list the runs that ended. Give `--workflow` and `--since` to make the list shorter. `--since`
takes a duration, such as `2h` or `7d`, or an ISO-8601 time:

```sh
jr2 runs --status ended --workflow release --since 7d
```

```text
→ context <context> / namespace <namespace>
[{"runId":"cad78069-0d8d-4c04-9cf4-3f771693274f","workflow":"release","status":"done","startedBy":{"kind":"caller","via":"token","name":"instance","onBehalfOf":"kubernetes-admin"},"startedAt":"2026-11-06T19:16:37.594Z","endedAt":"2026-11-06T19:16:39.762Z","assembly":"19d0bf0cbe10","openGates":0},{"runId":"a4099c00-88a6-4add-8068-dcf39e8c4224","workflow":"release","status":"done","startedBy":{"kind":"caller","via":"token","name":"instance","onBehalfOf":"kubernetes-admin"},"startedAt":"2026-11-06T19:16:30.787Z","endedAt":"2026-11-06T19:16:34.593Z","assembly":"19d0bf0cbe10","openGates":0},{"runId":"08b42407-1c4f-4776-9879-7c505bfa6695","workflow":"release","status":"done","startedBy":{"kind":"caller","via":"token","name":"instance","onBehalfOf":"kubernetes-admin"},"startedAt":"2026-11-06T19:16:18.276Z","endedAt":"2026-11-06T19:16:22.355Z","assembly":"19d0bf0cbe10","openGates":0},{"runId":"342fef91-53a1-4640-87bf-6fb4395beebf","workflow":"release","status":"done","startedBy":{"kind":"caller","via":"token","name":"instance","onBehalfOf":"kubernetes-admin"},"startedAt":"2026-11-06T19:16:00.147Z","endedAt":"2026-11-06T19:16:05.091Z","assembly":"19d0bf0cbe10","openGates":0},{"runId":"0c948d65-fd6f-453a-87fa-71ec00c7fe68","workflow":"release","status":"failed","reason":"The changelog is not ready.","startedBy":{"kind":"caller","via":"token","name":"instance","onBehalfOf":"kubernetes-admin"},"startedAt":"2026-11-06T19:15:39.018Z","endedAt":"2026-11-06T19:15:52.902Z","assembly":"19d0bf0cbe10","openGates":0}]
```

An ended run has `endedAt`. `reason` tells why a run is `failed`, `error`, `lost` or `drifted`. `--status` also takes a
comma list of statuses, such as `--status failed,error`. jr2 keeps an ended run for
[`runs.retain`](../reference/config.md#runs), 30 days by default. `jr2 runs` reads every page of the list.
[`GET /runs`](../reference/http-api.md#get-runs) gives the list one page at a time, with a `cursor`.

## Read the status of a run

Run [`jr2 status`](../reference/cli.md#status) with the run id. It reads a run that ended too:

```sh
jr2 status 41ca
```

```text
→ context <context> / namespace <namespace>
{"runId":"41ca7842-786f-44ca-9083-47109500da5f","workflow":"release","instanceId":"a17469b8-b648-44dc-acb9-dcce6fcb81ad","startedAt":"2026-11-06T19:17:04.653Z","startedBy":{"kind":"caller","via":"token","name":"instance","onBehalfOf":"kubernetes-admin"},"status":"active","value":"review","context":{"version":"2.0.0"},"children":[],"waiting":[],"held":[],"assembly":"19d0bf0cbe10","gates":[{"gate":"review","path":["review"],"accepts":[{"name":"approve","description":"Release this version.","input":{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{},"additionalProperties":false}},{"name":"reject","description":"Do not release this version. Say why.","input":{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"reason":{"type":"string","minLength":1}},"required":["reason"],"additionalProperties":false}}],"acceptsNow":["approve","reject"],"meta":{"version":"2.0.0"}}]}
started by: token/instance on behalf of kubernetes-admin
```

The status is a [`RunStatus`](../reference/http-api.md#type-runstatus), with the open Gates of the run:

| Field              | What it holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`           | `active` while the run continues. `done`, `failed`, `error` or `cancelled` when it ended. `lost` or `drifted` when jr2 did not continue it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `value`            | The state of the root Machine.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `context`          | The context of the root Machine.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `children`         | The Machines that the run invokes now, such as its Workspaces, each with its state.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `waiting`          | Each Workspace that waits for capacity: what it waits for, since when, and the words of the scheduler or the quota, or of the operator while no node has the Proofs. With `on: "function"`, a [Script](../reference/glossary.md#script) or a [Query](../reference/glossary.md#query) waits for its pod or for a bound, or one of its programs, files, calls or answers waits: `slot` names it. With `on: "effect"`, each other Effect waits before it runs: `slot` names it, and `message` says for what. With `on: "replacement"`, the Workspace waits for a Sandbox that the operator [makes again](../concepts/workspaces.md#placing). |
| `held`             | Each [outstanding](../reference/glossary.md#outstanding) pick of an Agent: the Agent, the pick, and since when.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `fault`            | The error, when the status is `error`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `output`           | The output of the Machine, when the run ended. For `failed`, the Failure: `{ reason, detail? }`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `reason`           | Why jr2 set the status, when the Machine did not set it, such as `drifted`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `assembly`         | The hash of the Assembly that the run started under, and holds.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `gates`            | Each open Gate. [Answer a Gate](answer-a-gate.md) explains its fields.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `worktrees`        | Each [Worktree](../reference/glossary.md#worktree) that the run cut: its `slot`, its `path`, and its `branch`, which is `null` when the Worktree is detached.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `functions`        | Each Script and each Query that runs, and the newest 50 that ended, the oldest first: its `kind`, its `slot`, its `outcome`, and its `runs`, how many times jr2 ran it. For a Script, `programs` holds the newest 20 programs of its newest run, each with its command line (`line`) and how it ended.                                                                                                                                                                                                                                                                                                                                    |
| `effects`          | Each other [Effect](../reference/glossary.md#effect) that runs, and the newest 50 that ended, the oldest first: its `kind`, its `slot`, its `outcome`, and `passed`, if it did its work. An answer has its `status`, and a command its `code` or its `signal`. One that did not do its work can have a `reason`. The outputs are not here. `effectsDropped` counts the older ones.                                                                                                                                                                                                                                                        |
| `incidents`        | Each [Incident](../reference/glossary.md#incident) of the run, in the order that jr2 recorded them: its `kind`, when it happened (`at`), its Workspace and Agent when jr2 knows them, and the facts of its kind. jr2 keeps the last 50 that it recorded.                                                                                                                                                                                                                                                                                                                                                                                  |
| `incidentsDropped` | How many Incidents of each kind jr2 did not keep, when the run had more than 50.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `workspaces`       | The figures of each Sandbox of the run: its peak memory against the limit of its `sandbox` container, and the refusals of its `proxy`. `final` when jr2 read them before it deleted the Sandbox.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `usage`            | The [Usage](../reference/glossary.md#usage) of the run: the tokens and the cost of its model calls, `complete`, and `by`, the Usage of each Agent on each model. [Read what a run cost](#read-what-a-run-cost) tells its fields.                                                                                                                                                                                                                                                                                                                                                                                                          |

`jr2 status` also prints on stderr who started the run, from `startedBy`: `started by: <via>/<name>`, then the name that
jr2 shows and `on behalf of <party>` when the [Caller](../reference/glossary.md#caller) gave them. For a run that a
`dispatch` started, `jr2 status` reads each run of the chain, up to the first run that a Caller started. Then the line
also names the runs between, as `through run <run id> (<slot>)`. A run that jr2 started says `started by: jr2 (<why>)`.
A cancelled run also prints `cancelled by: <via>/<name>`.

For a run that cut a Worktree, `jr2 status` also prints one line on stderr for each cut:
`worktree: <path> (<slot>), branch <branch>`, or `worktree: <path> (<slot>), detached`. jr2 reads each line from the
record of the cut, so these lines do not change when an Agent changes the branch in the Worktree.

For a wait and for each Script and Query, `jr2 status` also prints a line on stderr. The first lines are the waits, and
then the lines of the Scripts and the Queries follow, the newest last:

| Line                                                            | What it tells                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `waiting: <slot>[ in <child>]: <message> (since <time>)`        | An Effect waits: for its pod, for a bound, or for room in the Harness or in the Effector. `<child>` is the Machine that invokes it, when that is not the root of the run. `<message>` is the words of the scheduler, or the bound of the config that holds it, such as `16 query pods of the Instance exist, and its bound is 16 (functions.maxQueryPods)`. A pod whose node has no [Proof](../reference/glossary.md#proof) now waits too, until `jr2 cluster prove` writes the Proof again. A Script with `pin: true` also waits while 8 pinned Scripts of its Workspace have a pod, and one with no `pin` while 4 such Scripts of its Workspace run. No key of the config changes these two bounds. These waits do not count in the timeout. When the function runs, one of its programs, files, calls or answers can wait, for example `the Harness has no room: …` or `an answer waits for its place in …`. This wait counts in the timeout. Each other Effect waits in the same way before it runs, for room in the Harness or in the Effector, or for its Command pod. For a Workspace, the line starts with `waiting: Workspace`. |
| `script: <slot>[ in <child>] <outcome>, <n> runs[: <programs>]` | One Script. `<outcome>` is `running` while its state holds it. When it ended, it is the outcome of its output, `aborted` when its state exited, or `error` for a defect. `<programs>` gives each program and how it ended, such as `git exit 0, npm exit 1, sleep timeout`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `query: <slot>[ in <child>] <outcome>, <n> runs`                | One Query, with the same outcomes. The slot is `look` for the read of a Gate's look, with the Gate as `<child>`, and `read` for the read of a Source, with the Pool as `<child>`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

`<n>` above 1 tells that jr2 lost a pod and ran the function again. `0 runs` tells that it has no pod yet. The CLI
prints each one that runs, the last 20 that ended, and the last 20 programs of each Script. It counts the older ones:
`functions: <n> older Scripts and Queries; the result lists them all`. For one, the line says `1 older Script or Query`.
When the JSON does not have them all, the line ends with `the result lists the newest ones`. The JSON has each one that
runs and the newest 50 that ended, and `functionsDropped` counts the older ones. Of the reads of one look, jr2 keeps the
newest 20. The JSON keeps the programs of the newest 20 Scripts that ended and of each one that runs, 20 for each. In
the JSON, `line` is the command line of a program, cut at 1000 characters. Its output, its `env` and its `stdin` are not
in the status.

The lines that a function writes with `$.log` or `console.log` go to the feed of the run
([`GET /runs/:runId/events`](../reference/http-api.md#get-runs-runid-events)), and not to the status. A line of a Query
can hold what a token read, so do not write a value that a reader of the run must not see.

For a run with Incidents or figures, `jr2 status` also prints these lines on stderr, after these lines:

```text
incident: memory-kill in ws-f9350930-x-6-58b9e88098ff (coder): peak 1.8Gi of 2Gi; top node:MainThread 1.8Gi, bash 0Mi, bash 0Mi, bash 0Mi, timeout 0Mi
incident: orchestrator-restart
workspace ws-f9350930-x-6-58b9e88098ff: peak 1.8Gi of 2Gi (sandbox container), 3 Egress list refusals, 1 DNS refusal, 0 dial guard refusals of proxy
```

Here, `ws-f9350930-x-6-58b9e88098ff` is the name of the Sandbox of the run, and `coder` is the name of its Agent. In the
table, `<sandbox>` and `<agent>` are those names:

| Line                                                            | What it tells                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `incident: <kind>[ in <sandbox>][ (<agent>)][: <facts>]`        | One Incident, in the order that jr2 recorded them. `<kind>` is `memory-kill`, `kernel-kill`, `sandbox-lost`, `sandbox-replaced`, `harness-restart`, `runaway`, `provider-error` or `orchestrator-restart`. The facts of a `memory-kill` are its peak, its limit and the processes that held the most memory.                                     |
| `incidents dropped: <n> <kind>, …; the run keeps the newest 50` | How many Incidents of each kind jr2 did not keep.                                                                                                                                                                                                                                                                                                |
| `workspace <sandbox>: <peak>, <refusals>[, not final]`          | The figures of one Sandbox. `<peak>` is `peak <size> of <limit> (sandbox container)`, or `no peak reported`. `<refusals>` counts the connections and requests that the Egress list refused, the DNS queries that it refused, and the dials that the dial guard of `proxy` refused. `not final` until jr2 reads the Sandbox before it deletes it. |

Each name and text on these lines comes from a Sandbox, a model provider or the cluster. `jr2 status` cuts it at 300
characters and writes `�` in place of each control character. [Size a Workspace](size-a-workspace.md) tells how to read
a memory kill.

[Durable runs](../concepts/durable-runs.md) tells how long jr2 keeps a run that ended.

`jr2 status` with no run id does not read a run. It prints the current Assembly, each Assembly that a live run holds,
and the [Repos](../reference/glossary.md#repo) of the Instance.

## Read what a run cost

For a run whose Agents ran a model, `jr2 status` also prints its [Usage](../reference/glossary.md#usage) on stderr, as
the last lines. A run with two Agents prints a line for the run, then one line for each Agent on each model:

```text
usage: 10498 in, 5230 out, 0 cache read, 0 cache write, $0.0000
usage: writer on local/qwen4-35b-a3b: 7889 in, 2076 out, 0 cache read, 0 cache write, $0.0000, 4 Submissions
usage: reviewer on local/qwen4-35b-a3b: 2609 in, 3154 out, 0 cache read, 0 cache write, $0.0000, 4 Submissions
```

This output is from an endpoint that serves Qwen4-35B-A3B, so it shows `local/qwen4-35b-a3b`. The first line counts the
input tokens, the output tokens, the tokens that the provider read from its cache and wrote to it, and the cost in US
dollars, with 4 decimals. A cost above 0 that rounds to 0 is `<$0.0001`. A run with one Agent on one model prints only
the first line. The model's provider reports the tokens. The cost is at the rates of the model:
[Use a local model](use-a-local-model.md#give-the-model-its-rates) tells how to give rates to a model of your own
endpoint. A model with no rates costs `$0.0000`, and its tokens are still counted.

jr2 counts the Usage of each Submission when the Submission ends, once, also after a restart of the Orchestrator. When
jr2 does not know the Usage of a Submission, the cost is a lower bound, and the first line says `at least`:

```text
usage: 31687 in, 460 out, 0 cache read, 0 cache write, at least $0.0067 (1 Submission not known)
```

In this run, the model has the rates `{ input: 0.2, output: 0.8 }`, and the Harness of the Sandbox restarted during the
second Submission. A Submission is not known when its Usage was lost: the Harness restarted under it, its Sandbox was
lost, or jr2 could not read how it ended. `(a Settlement is not read yet)` tells that jr2 still reads the end of a
Submission. The end of a Workspace waits for that read, at most 25 seconds. A Submission of an Agent that runs on the
Instance Custodian can be read after the run ended, so read the run again a little later.

In the JSON, `usage` holds the same Usage: `input`, `output`, `cacheRead`, `cacheWrite` and `cost` for the run;
`complete`, which is `false` when the cost is a lower bound; `unknown`, the number of Submissions that are not known;
and `by`, one entry for each Agent and model, with its `agent`, its `model` and its number of `submissions`. jr2 keeps
64 entries. The Usage of each Agent and model after them is in `rest`, and `jr2 status` prints it as
`usage: other Agents: …`. The cost is a sum of numbers with decimals, so compare it with a small tolerance, not for
equality.

To see the cost of all the runs over time, by Workflow, Agent and model, load the Usage dashboard into Grafana:
[See an Instance in Grafana](see-an-instance-in-grafana.md) tells how.

## Follow a run

Run [`jr2 watch`](../reference/cli.md#watch). It prints the state now, then each change, until the run ends. It prints
the lines that `jr2 run` prints while it is attached:

```sh
jr2 watch 41ca
```

While `jr2 watch` runs, send `approve` to the Gate in a second terminal:

```sh
jr2 send 41ca --gate review --event approve
```

The run ends. `jr2 watch` prints the state when it attached, then the last status, and stops:

```text
→ context <context> / namespace <namespace>
run 41ca7842-786f-44ca-9083-47109500da5f (release) — attached
  → active "review"
  → done "released"
```

When the run ended before you attach, `jr2 watch` prints only its last status. With `--json`, it prints each status as
one JSON line:

```sh
jr2 watch 41ca --json
```

```text
→ context <context> / namespace <namespace>
{"runId":"41ca7842-786f-44ca-9083-47109500da5f","workflow":"release","instanceId":"a17469b8-b648-44dc-acb9-dcce6fcb81ad","startedAt":"2026-11-06T19:17:04.653Z","status":"done","value":"released","context":{"version":"2.0.0"},"children":[],"waiting":[],"held":[],"assembly":"19d0bf0cbe10","startedBy":{"kind":"caller","via":"token","name":"instance","onBehalfOf":"kubernetes-admin"},"answers":[{"gate":"review","type":"approve","at":"2026-11-06T19:17:14.022Z","answeredBy":{"via":"token","name":"instance","onBehalfOf":"kubernetes-admin"}}]}
```

After the last status of a run that failed, `jr2 watch` prints `failed: <reason>`, as `jr2 run` does. `jr2 watch` exits
with `0` when it reads the run, also when the run ended with the status `error`. Read `status` in the last status.

Without `--json`, `jr2 watch` prints each line on stdout. With `--json`, it prints each status as one JSON line on
stdout, and the other activity of the run on stderr, one line for each item of activity:

| Line                                                                      | What happened                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `emit <emit>`                                                             | The Machine sent an [Emit](../reference/glossary.md#emit). `<emit>` is its JSON.                                                                                                                                                                                                                              |
| `retry <child> attempt <n> (<reason>)`                                    | jr2 tries a [Turn](../reference/glossary.md#turn) of an Agent again. `<child>` names its Machine. `<reason>` says why. With `runaway reroll`, the Harness ended a [Runaway](../reference/glossary.md#runaway), and jr2 runs the Turn one more time in a new conversation. A second Runaway is an Agent fault. |
| `placing <child>: waits for a node — <message>`                           | The [Sandbox](../reference/glossary.md#sandbox) of a Workspace waits for a node. With a quota, the line says `waits for quota`.                                                                                                                                                                               |
| `placed <child> after <n>s`                                               | The Sandbox got its node after `<n>` seconds.                                                                                                                                                                                                                                                                 |
| `replacing <child> — <message>`                                           | The pod of the Sandbox never started, and the operator makes the Sandbox again one time. `<message>` names the pod and its node.                                                                                                                                                                              |
| ``child-error: `<child>` failed below <agent>'s pick `<pick>` — <error>`` | A child that an Agent's pick started failed. The Agent does not get this error.                                                                                                                                                                                                                               |
| `looked: gate <gate> read its fact, and the run took "<event>"`           | The look of a Gate slot read the fact that the Gate waits for, and the run took the event of its `until`. No Caller answered.                                                                                                                                                                                 |
| `hook-refused: hook <hook> delivery <delivery> at gate <gate> — <reason>` | A delivery of a [Hook](../reference/glossary.md#hook) arrived at a Gate, and the Gate did not take it. When the delivery named an event, `("<event>")` comes before `—`. The run continues.                                                                                                                   |
| `pool <pool>: started <key> run <run id>`                                 | A [Pool](../reference/glossary.md#pool) of runs started a run for an item. The Pool also prints `skipped`, `carry-refused` and `settled` lines for its items.                                                                                                                                                 |

A line about the root Workspace of the run has no `<child>`. `jr2 run` prints the same lines, with two spaces before
each line. It prints each change of status as `→ <status> <state>`.

### Print what the Effects write

`--output` also prints what the [Effects](../reference/glossary.md#effect) of the run write, while they run. Give it to
`jr2 watch` or to `jr2 run`. For a run with a Workspace that runs a `command` with the slot `tests`:

```sh
jr2 watch <run id> --output
```

```text
…
→ context <context> / namespace <namespace>
run e04834af-2b0e-4c79-94d9-8dd5b4fe5fb2 (suite) — attached
  → active "placing"
…
  → active "running"
  tests │ ✔ greets (1.230647ms)
  tests │ ✔ parses (0.985453ms)
  tests │ ℹ tests 2
…
  → active "running"
  → active "teardown"
  → active "teardown"
  → done "done"
```

`jr2 watch` prints a line for each new status of the run. Thus the line `→ active "running"` can show more than one
time.

Each line of an Effect starts with the name of its writer, then `│`:

| Name                | Who wrote the line                                                                                                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `<slot>`            | The program of a `command`, or the function of a [Script](../reference/glossary.md#script) or a [Query](../reference/glossary.md#query).                                                                     |
| `<slot>[<number>]`  | A program of a Script. The number is that of its call of `$`. A file call, such as `$.write`, has a number too, so the first program is not always `1`.                                                      |
| `<slot> in <child>` | An Effect of a child Machine, such as a worker of a Pool. `<child>` is the path of that Machine, as [`jr2 status`](../reference/cli.md#status) shows it. The `body` of the Workspace of the run has no `in`. |

- A line comes when the program writes its end. A last line with no end comes when the Effect ends. For a program of a
  Script, that is the end of the Script.
- A line with `:` in the place of `│` is from jr2 and not from a program. For a `dispatch`, it is
  `<name>: <workflow>: run <run id>`, with the run that the Effect started.
- `jr2` cuts a line at 4096 characters and writes `…` at the end. It removes colors, control characters and invisible
  format characters, so a program cannot change your terminal.
- `<name>: at least <n> bytes of output are lost here: the program wrote faster than jr2 reads` tells that text is
  missing at that place. The output that the Machine gets does not change.
- `output can be lost here: jr2 attached to the feed again` tells that the connection to the feed ended, for example
  because your terminal reads too slowly. What the Effects write while `jr2` is not attached does not come.
- You see only what comes after `jr2` attaches. An Effect that started a run prints nothing of that run: watch that run
  with its own run id.
- A `command` with [`tail: 0`](run-a-command-or-call-a-url.md#run-a-command) gives no line of its program: what it
  writes does not go to the feed.
- A [`worktree()`](../concepts/effects.md#worktree) gives no line: the program that cuts the Worktree is jr2's own.
- The flag does not change the exit code. With `--json`, these lines go to stderr with the other activity.

## Watch in the Console

[Open the Console](open-the-console.md) tells how to open it. With no token, the Console shows each run and its state:

- The Fleet rail on the left lists each Workflow. Click the name of a Workflow, or click `▸` beside it, to see its runs.
  Each run shows the first 8 characters of its id and its status.
- Click a run. The diagram of its Machine shows the states that the run is in now.
- The `Activity` tab in the right panel lists the Emits of the runs of the Workflow that you selected. Each Emit shows
  the first 8 characters of the run id, and only the type of the Emit.

To see more, type a Caller token, such as the Instance token, in the `Caller token` box in the nav. Push Enter. When the
badge beside the box shows `live`, the nav shows who the Console acts as, such as `as token/instance`. With the `answer`
and `read` scopes for the Workflow ([Open the Console](open-the-console.md) gives what each scope shows):

- In the Fleet rail, `⚑` and a number show the open Gates of each run.
- The `Attention` tab shows the open Gates, and you can answer them. See [Answer a Gate](answer-a-gate.md).
- For the run that you selected, the Console shows each Workspace that waits for capacity, and why. It also shows each
  outstanding pick of an Agent, and since when.
- For a run that you selected that ended `failed`, the Console shows the reason of its
  [Failure](../reference/glossary.md#failure): `failed: <reason>`, as `jr2 status` shows it. With no token, the rail
  shows only the status `failed`, in orange.
- For the run that you selected, the Console shows who started it, such as `started by token/ci`.
- For the run that you selected, the `Run` tab shows its record: its Incidents, the total of its Usage with each Agent
  and model, and the figures of each Workspace. The `Activity` tab shows its steps. While an ended run's Usage is not
  complete, or a figure of a Workspace is not final, the Console reads the run again every 10 s, at most 12 times.
- The Fleet rail lists the ended runs of the Workflow under its live runs, with the number of Incidents of each. The
  graph and the bottom drawer show the conversations of each Agent of the run that you selected
  ([Open the Console](open-the-console.md#read-a-conversation)).

## Watch from a program

The [Orchestrator](../reference/glossary.md#orchestrator) sends the activity of a run as Server-Sent Events. A program
can read them:

| Route                                                                                                      | Token        | What it sends                                                                            |
| ---------------------------------------------------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------- |
| [`GET /runs/:runId/events`](../reference/http-api.md#get-runs-runid-events)                                | `read` scope | The full status of one run, its Emits, and its other activity, until it ends.            |
| [`GET /workflows/:name/runs/:runId/events`](../reference/http-api.md#get-workflows-name-runs-runid-events) | none         | The state of one live run, and the type of each Emit, with no context.                   |
| [`GET /workflows/:name/events`](../reference/http-api.md#get-workflows-name-events)                        | none         | A `runs` event with all the live runs, then the same events for each run. It stays open. |

The run of the steps above ended, and a feed of one run sends only a live run. Start a new run:

```sh
jr2 run release --input '{"version":"2.0.0"}' --detach
```

```text
→ context <context> / namespace <namespace>
{"runId":"0e4a6a62-587e-4550-aee8-58642dde0637"}
```

To read its feed, forward a port to the Orchestrator, as [Start a run](start-a-run.md#start-a-run-with-the-http-api)
shows. Then use the full run id of the new run:

```sh
curl -s -N http://localhost:4000/workflows/release/runs/<run id>/events
```

While `curl` runs, send `approve` to the Gate in a second terminal:

```sh
jr2 send <run id> --gate review --event approve
```

The feed sends the status when you attached, then the last status, and closes:

```text
event: status
data: {"runId":"0e4a6a62-587e-4550-aee8-58642dde0637","workflow":"release","status":"active","value":"review","children":[]}

event: status
data: {"runId":"0e4a6a62-587e-4550-aee8-58642dde0637","workflow":"release","status":"done","value":"released","children":[]}
```

The first event is the status when you attach. The feed of one run closes when the run ends. While the run waits, the
feed also sends a comment line, `:`, at intervals, to keep the connection open.

## Watch the output of an Effect

The feed of one run with its full status, `GET /runs/:runId/events`, also has an `effect` event for each stage of an
[Effect](../reference/glossary.md#effect). It shows what a program writes while the program runs. It needs the `read`
scope. Put the Instance token in a variable, and use the full run id of a live run:

```sh
TOKEN=$(kubectl -n <namespace> get secret jr2-instance -o jsonpath='{.data.JR2_INSTANCE_TOKEN}' | base64 -d)
curl -s -N -H "Authorization: Bearer $TOKEN" http://localhost:4000/runs/<run id>/events
```

For a `command` with the slot `tests`, the feed has these events, among others:

```text
event: effect
data: {"kind":"effect","slot":"tests","child":"body","effect":"d1801f50-38c3-4999-bbad-c40e9eee2c34","stage":"started","text":"node --test"}
…
event: effect
data: {"kind":"effect","slot":"tests","child":"body","effect":"d1801f50-38c3-4999-bbad-c40e9eee2c34","stage":"output","text":"✔ greets (1.230647ms)\n"}

event: effect
data: {"kind":"effect","slot":"tests","child":"body","effect":"d1801f50-38c3-4999-bbad-c40e9eee2c34","stage":"output","text":"✔ parses (0.985453ms)\n"}
…
event: effect
data: {"kind":"effect","slot":"tests","child":"body","effect":"d1801f50-38c3-4999-bbad-c40e9eee2c34","stage":"settled","output":{"outcome":"exited","ok":true,"code":0,…}}
```

- `slot` is the key of the Effect in `actors`. `child` is the path of the Machine that invokes the Effect, when that is
  not the root Machine. `stage` is `started`, `output`, `settled` or `aborted`.
- `text` holds `stdout` and `stderr` together, in the order in which they come. Each program of yours is there, but not
  that of a `command` with `tail: 0`: one in the Sandbox, one in a [Command pod](../reference/glossary.md#command-pod),
  and each program of a [Script](../reference/glossary.md#script). `program` is the number of the call of `$` that
  started it. A file call of the Script has a number too.
- `by` is `function` for a line that the function of a Script or of a [Query](../reference/glossary.md#query) wrote. It
  is `jr2` for a sentence of jr2 about the Effect.
- `dropped` tells how much text is lost before `text`, because the program wrote faster than jr2 reads. It counts bytes
  for a Command pod, and characters for the Sandbox. The output that the Machine gets does not change.

A program in the Sandbox holds no [Effect secret](../reference/glossary.md#effect-secret). For a program in a Command
pod, jr2 writes `[secret:<name>]` in the place of each Effect secret, before the text leaves the pod. It finds the
secret as it is and in common encodings. It does not find a changed form, such as a hash or a part of the secret
([Secrets and trust](../concepts/secrets-and-trust.md#effect-secrets)). The feed has no text that a `command` with
`tail: 0` wrote, in the Sandbox or in a Command pod: it has the start and the end of that `command`, and the sentences
of jr2 about it. With an `output` schema, that end still has the value, or a reason that can quote a part of `stdout`.

The feed sends only what comes after you attach. `jr2 run`, `jr2 watch` and `jr2 logs` do not print these events, but
`jr2 watch --output` and `jr2 run --output` print the text of each `output` event
([Print what the Effects write](#print-what-the-effects-write)).

## Read an Agent's conversation

Run [`jr2 logs`](../reference/cli.md#logs) with the run id. It prints the conversation of each Agent of the run, in the
order of the time of each entry. Give an Agent slot or the name of an Agent to print only that Agent. Add `-f` to follow
the conversations while the run continues:

```sh
jr2 logs <run id> coder -f
```

The Orchestrator keeps each conversation for as long as it keeps the run, so `jr2 logs` also reads a run that ended.
[Read a conversation](read-a-conversation.md) tells what each line shows, how long jr2 keeps a conversation, and how the
Console shows it.

## Read the pod log

The [Harness](../reference/glossary.md#harness) that runs an Agent's Turn also prints the conversation to the log of its
container, `harness`. The lines have the form that `jr2 logs` prints. Read them with `kubectl logs`. Add `-f` to follow
them. A cluster that sends its pod logs to a log store keeps them there for as long as that store keeps them:
[Send the logs to a log store](send-the-logs-to-a-log-store.md) tells how.

For a [Menu](../reference/glossary.md#menu)-only Agent, an Agent with `workspace: "none"`, read the log of the
[Instance Harness](../reference/glossary.md#instance-harness). It is the `harness` container of the
[Instance Custodian](../reference/glossary.md#instance-custodian), the StatefulSet `jr2-instance-custodian`:

```sh
kubectl -n <namespace> logs -f statefulset/jr2-instance-custodian -c harness
```

The Instance Harness runs the Turns of all the Menu-only Agents of the Instance. Thus its log can hold the lines of more
than one run. Each line of a conversation holds its [Instance ID](../reference/glossary.md#instance-id), which starts
with the run id. To read the lines of one run, keep the lines that hold `[<run id>/`:

```sh
kubectl -n <namespace> logs statefulset/jr2-instance-custodian -c harness | grep -F '[<run id>/'
```

For an Agent that works in a Workspace, read the log of the Harness of its [Sandbox](../reference/glossary.md#sandbox).
That Harness is the `harness` container of the [Custodian](../reference/glossary.md#custodian) pod of the Sandbox, not a
container of the Sandbox. Find the Workspace with [`jr2 workspace ls`](../reference/cli.md#workspace-ls), as
[Look inside a Sandbox](look-inside-a-sandbox.md) shows. Its name is in the `NAME` column. The Workspace object gives
the name of its Custodian pod:

```sh
jr2 workspace ls <run id>
kubectl -n <namespace> get workspaces.jr2.dev <name> -o jsonpath='{.status.custodian.pod.name}'
kubectl -n <namespace> logs -f <custodian pod> -c harness
```

The log of the Harness of a Sandbox's Custodian also tells the story of its run, in lines that start with `[run]`.
`jr2 logs` does not print these lines:

```text
…
jr2.harness action=ready listener=orchestrator port=8443 tls=mutual
[run] [status] running · body: cutting
[run] [status] running · body: working
[coder] [c1fc2dfa-b6e3-498c-a45a-ea54674587d6/body/coder] [prompt] In docs/intro/repo, run `node bin/greet.js`. Then finish, with what it printed.
…
[coder] [c1fc2dfa-b6e3-498c-a45a-ea54674587d6/body/coder] [finish answer] Delivered "finish" to the workflow (delivery 799ae819-c5ec-4e4a-99e0-1d85d0e44591). The workflow consumed it and moved on: your turn is over.
[run] [status] running · body: review
```

`[run] [status] <state>` gives the state of the run, then the state of each Machine that it invokes, separated by `·`,
such as `running · body: working`. When the run ends, the line gives its status. `[run] [emit] <type> <payload>` gives
an Emit. A Turn that runs in a different Harness shows only as `[<agent>] [admitted] <prompt>` and
`[<agent>] [pick] <pick> <input>`. `<input>` is the JSON of the input of the pick, and it is absent for a pick with no
input. The lines of the story of the run have no Instance ID.

A line that starts with `jr2.harness` is a line of the Harness itself, such as `action=ready` when it serves the
Orchestrator. Each such line is `jr2.<family>`, then `key=value` pairs, and the first pair, `action=`, tells what
happened. The Orchestrator, `proxy` and the Effector write their own lines in the same form.

The log of the Harness of a Sandbox's Custodian goes away with its Custodian pod. The Workspace deletes its Sandbox and
its Custodian when its body gets to its final state, and when a [Failure](../reference/glossary.md#failure) goes up
through it. `jr2 send <run id> --event CANCEL` without `--keep` also deletes it. `jr2 logs` still reads the
conversations after that.

::: warning

A person who can read the pod logs of the namespace can read each conversation, and the answers that jr2 gives to the
picks. An answer can hold the output of a [`command`](../reference/authoring-surface/command.md) Effect or what a Script
returned. On a shared cluster, decide who can read the pod logs.

:::

## Rules

- A run id prefix of fewer than 4 characters is a usage error. The command exits with `2`:
  `jr2: run id "<prefix>" is too short (need 4+ characters)`
- A prefix that no run id starts with is an error. The command exits with `1`: `no run "<prefix>"`
- A prefix that more than one run id starts with is an error. The command lists the run ids, and exits with `1`:
  `error: run id "<prefix>" is ambiguous`
- `GET /runs/:runId/events` refuses a call without a Caller's credential, with the status code `401`: `unauthorized`. It
  refuses a Caller without the `read` scope for the Workflow of the run with the status code `403`.
- `GET /workflows/:name/runs/:runId/events` sends only a live run of that Workflow. For a different run, it refuses with
  the status code `404`: `no live run "<run id>" of "<workflow>"`
- The Orchestrator holds at most 2048 event streams, and at most 1024 of them without a token. A stream past a bound is
  refused with the status code `503` and `retry-after: 5`:
  `the Orchestrator holds 1024 event streams with no token, the most that it holds: ask again later`, or
  `the Orchestrator holds 2048 event streams, the most that it holds: ask again later`

## Read next

- [Durable runs](../concepts/durable-runs.md)
- [Run a Script](run-a-script.md#what-jr2-prints) and [Read with a Query](read-with-a-query.md#what-jr2-prints): the
  lines of a Script and of a Query.
- [ADR-0009](../reference/decisions/0009-cli-and-instance-interface.md): `jr2 runs`, `jr2 status`, `jr2 watch`,
  `jr2 logs`, and run id prefixes.
- [ADR-0014](../reference/decisions/0014-observation-is-open-run-state-is-not.md): what the Console and the feeds show
  without the token.
- [ADR-0022](../reference/decisions/0022-observation-is-a-level-triggered-feed.md): the feeds.
- [ADR-0023](../reference/decisions/0023-the-harness-prints-the-conversation.md): the conversation in the pod log, and
  the copy that the Orchestrator keeps.
- [ADR-0087](../reference/decisions/0087-jr2-tells-what-it-does.md): the Incidents of a run, the figures of its
  Sandboxes, and the form of the log lines of jr2.
- [ADR-0090](../reference/decisions/0090-a-workflows-logic-runs-as-a-script-or-a-query-and-a-write-is-a-state.md): the
  Scripts and the Queries of a run.
- [Architecture](../concepts/architecture.md): the Harness and the Instance Harness.
- [Read a conversation](read-a-conversation.md)
- [Look inside a Sandbox](look-inside-a-sandbox.md)
- [See an Instance in Grafana](see-an-instance-in-grafana.md)
- [Follow a run in a trace](follow-a-run-in-a-trace.md)
- [Send the logs to a log store](send-the-logs-to-a-log-store.md)
