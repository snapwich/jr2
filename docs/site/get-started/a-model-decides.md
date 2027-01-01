---
title: A model decides
description: Write a Workflow in which a model chooses the next state, and answer its question at a Gate.
---

At the end of this page, you have a [Workflow](../reference/glossary.md#workflow), `triage`, in which a model makes a
decision. An [Agent](../reference/glossary.md#agent) reads a feature request and picks one of three events. When it asks
a question, the run waits at a [Gate](../reference/glossary.md#gate) until you answer. You answer one run from the CLI
and one run from the [Console](../reference/glossary.md#console).

## Before you start

Do [Connect a model](connect-a-model.md) first. The [Instance](../reference/glossary.md#instance) `my-instance` must
have the model of your tab.

You need the port forward of [Create an Instance](create-an-instance.md). Keep it open in its terminal. Then open a new
terminal in `my-instance` for `jr2 send`. This page calls it the send terminal. Give the other commands in your first
terminal, in `my-instance`.

## Write the Workflow

Make the file `workflows/triage.ts` in `my-instance`. The name of the file is the name of the Workflow, so the Workflow
is `triage`. Copy this code into the file:

::: tabs key:provider

== Anthropic

<<< @/examples/get-started/a-model-decides/anthropic/triage.ts

== Local

<<< @/examples/get-started/a-model-decides/local/triage.ts

:::

::: graph @/examples/get-started/a-model-decides/anthropic/triage.ts

:::

The two tabs are different only in the `model` line and its comment. The file has five parts:

- **The run input.** `door` is a zod schema. A run of `triage` starts with one `request`.
- **The Vocabulary.** Each [`defineEvent()`](../reference/authoring-surface/defineevent.md) makes one event of the
  [Vocabulary](../reference/glossary.md#vocabulary). Each transition belongs to the party that its state invokes.
  `triaging` invokes the Agent, so only the Agent can send `accept`, `needs_info` and `reject`. `clarify` invokes a
  Gate, so only the Gate can take `answer`.
- **The Agent.** [`agent()`](../reference/authoring-surface/agent.md) makes the Agent `triager`, with its model and its
  instructions. `workspace: "none"` gives it no [Sandbox](../reference/glossary.md#sandbox) and no
  [Working tools](../reference/glossary.md#working-tools). It can only read its prompt and pick an event.
  `thinkingLevel: "off"` makes the model pick with no thinking step. [Agents and Turns](../concepts/agents-and-turns.md)
  explains the other fields.
- **The Machine.** [`jr2Setup()`](../reference/authoring-surface/jr2setup.md) takes the Vocabulary and the Agent. Then
  `createMachine` gives the states of the [Machine](../reference/glossary.md#machine).
- **The prompt.** `prompt()` makes the text of each [Turn](../reference/glossary.md#turn) from the request and each
  question and answer.

The state `triaging` invokes `triager`. Its transitions take `accept`, `needs_info` and `reject`, so these three events
are the [Menu](../reference/glossary.md#menu) of the Agent. The model sees each event as a tool, with its `description`
and its input schema. The Agent ends its Turn when it calls one of them. The fourth transition,
[`agent.fault`](../reference/mechanism-events.md#agent-fault), is not on the Menu. jr2 sends it when a Turn fails with
no pick. Then the run waits at the Gate, and the Gate shows a `fault` in place of a question.

The state `clarify` invokes [`gate`](../reference/authoring-surface/jr2setup.md), which jr2 supplies. Its `meta` holds
the question of the Agent, and its one transition takes `answer`. The Gate has the name of its state: `clarify`. When
you send `answer`, the run goes back to `triaging`. The next Turn gets the request, the question, and your answer in its
prompt.

## Converge the Instance

[`jr2 up`](../reference/cli.md#up) publishes the Workflows to the [Orchestrator](../reference/glossary.md#orchestrator).
Thus you run it each time that you change a Workflow. In the first terminal, run:

```sh
jr2 up
```

`jr2 up` prints who can send each event, in each state of `triage`. Then it converges the cluster.

This `jr2 up` is the first that converges the [Instance Custodian](../reference/glossary.md#instance-custodian), the pod
`jr2-instance-custodian-0`. Its [Instance Harness](../reference/glossary.md#instance-harness) runs the Turns of
`triager`, because `triager` declares `workspace: "none"`. No Sandbox runs for it, so this `jr2 up` installs nothing
more on the cluster and asks nothing.

::: tabs key:provider

== Anthropic

The output shows where the model key goes. Then `jr2 up` asks your model for one tool call, from inside the cluster:

```text
→ .env: ANTHROPIC_API_KEY
jr2 up — instance "my-instance" → context kind-jr2 / namespace my-instance
typecheck: tsc --noEmit (the instance's own compiler)
seats: workflow "triage" — who may send what, per state (ADR-0015)
  triage.triaging agent:triager: [accept, needs_info, reject]
  triage.clarify gate: [answer]
agents: triager (carried by 2 workflow machine(s))
…
held secret ANTHROPIC_API_KEY → api.anthropic.com (literal)
…
provider: checking anthropic/claude-haiku-5-5, through the check pod's proxy, which holds ANTHROPIC_API_KEY for api.anthropic.com
provider: the check pod has up to 5 min to start, then up to 6 min for its model
…
provider: anthropic/claude-haiku-5-5 reachable, and it completed a tool call
…
Instance Effector: none (no Effect is placed there, and no Hook needs it)
Instance Custodian: needed (triager declares workspace: "none")
Instance Custodian: applying jr2-instance-custodian (proxy holds ANTHROPIC_API_KEY)
…
converged — `jr2 run <workflow>` when ready
```

The warning of Connect a model, `secrets[0] (ANTHROPIC_API_KEY) is named by nothing; goes nowhere`, is gone. `triager`
names an Anthropic model, so `jr2 up` gives the key to `proxy`, the container of the
[Custodian](../reference/glossary.md#custodian) that holds the keys. Before that, it checks the model from a check pod,
which calls the model as a Turn does. If the check fails, `jr2 up` stops and prints what to examine.

== Local

`jr2 up` asks your model for one tool call, from inside the cluster:

<!-- output: not run -->

```text
→ .env: LOCAL_MODEL_URL
jr2 up — instance "my-instance" → context kind-jr2 / namespace my-instance
typecheck: tsc --noEmit (the instance's own compiler)
seats: workflow "triage" — who may send what, per state (ADR-0015)
  triage.triaging agent:triager: [accept, needs_info, reject]
  triage.clarify gate: [answer]
agents: triager (carried by 2 workflow machine(s))
…
provider: checking local/qwen4-35b-a3b, with no held key (harness.provider has no secret), through the check pod's proxy, as a Turn calls it
provider: the check pod has up to 5 min to start, then up to 6 min for its model
…
provider: local/qwen4-35b-a3b reachable, and it completed a tool call
…
Instance Effector: none (no Effect is placed there, and no Hook needs it)
Instance Custodian: needed (triager declares workspace: "none")
Instance Custodian: applying jr2-instance-custodian (proxy holds nothing)
…
converged — `jr2 run <workflow>` when ready
```

This output is from an endpoint that serves Qwen4-35B-A3B, so it shows `local/qwen4-35b-a3b`. Your output shows
`local/qwen3.6-35b-a3b`.

The line of Connect a model, `provider: <url> configured, but no carried Agent names a "local/…" model — skipped`, is
gone. `triager` names a `local/…` model, so `jr2 up` checks that the endpoint completes a tool call. It checks from a
check pod, which calls the model through its `proxy` as a Turn does, with no key. If the check fails, `jr2 up` stops and
prints what to examine.

:::

The Orchestrator loads the new Workflows with no restart, so the port forward stays open.

## Start the first run

In the first terminal, run:

```sh
jr2 run triage --input '{"request":"People keep asking what version they are running."}'
```

[`jr2 run`](../reference/cli.md#run) starts the run and stays attached to it. The Agent reads the request. The request
does not say where to show the version, so the Agent normally asks a question. The run goes to `clarify` and waits
there:

```text
…
→ context kind-jr2 / namespace my-instance
run b3e134e7-1f6c-4aaa-af04-e28beaa2921b (triage) — attached
  → active "triaging"
  → active "triaging"
  → active "clarify"
```

The output of each `jr2` command starts with the line `→ .env:`, with the keys that the CLI took from `.env`. From this
step on, the output on this page shows `…` in place of that line. Your run id is different. The line
`→ active "triaging"` can show more than one time. `jr2 run` prints a line for each status that the run sends. Two lines
can show the same state. `jr2 run` does not return while the run waits. Keep it open.

::: info

The model decides, so your run can be different. If the Agent picks `accept` or `reject`, the run ends with no Gate. A
request that says what to change and how to tell that it is done is clear, and the Agent accepts it immediately. For
example, this run started with the request
`Add a --version flag to the CLI. It prints the installed version and exits.`:

```text
…
→ context kind-jr2 / namespace my-instance
run 693127be-eb8f-44e0-9d3d-7523403bd630 (triage) — attached
  → active "triaging"
  → done "accepted"
{"runId":"693127be-eb8f-44e0-9d3d-7523403bd630","workflow":"triage","instanceId":"44bcc4db-7bfb-4b1c-ae11-eeac8d9a7177","startedAt":"2026-12-16T06:54:59.486Z","startedBy":{"kind":"caller","via":"token","name":"instance","onBehalfOf":"kubernetes-admin"},"status":"done","value":"accepted","context":{"request":"Add a --version flag to the CLI. It prints the installed version and exits.","exchange":[],"summary":"Add a --version flag to the CLI that prints the installed version and exits, verified by running the command with --version and seeing the version output with no other action."},"children":[],"waiting":[],"held":[],"assembly":"539459702301","output":{"outcome":"accepted","summary":"Add a --version flag to the CLI that prints the installed version and exits, verified by running the command with --version and seeing the version output with no other action."},"usage":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"cost":0,"complete":false,"by":[]}}
```

Your run id and your [Instance ID](../reference/glossary.md#instance-id) are different, and so is the `summary`, the
text of the model. If your run with the first request ends with no Gate, start it again until it waits at `clarify`.

:::

## Read the question

The Gate holds the question of the Agent in its `meta`. In the send terminal, run:

```sh
jr2 status <run id>
```

`<run id>` is the run id that `jr2 run` printed. You can give its first 4 characters or more, such as `b3e134e7`.
[`jr2 status`](../reference/cli.md#status) prints the status of the run as one line of JSON. The Gate is in `gates`, at
the end:

```text
…
→ context kind-jr2 / namespace my-instance
{"runId":"b3e134e7-1f6c-4aaa-af04-e28beaa2921b","workflow":"triage","instanceId":"98e68dbb-5a08-4798-9176-ebaf6b433682","startedAt":"2026-12-16T06:54:44.976Z","startedBy":{"kind":"caller","via":"token","name":"instance","onBehalfOf":"kubernetes-admin"},"status":"active","value":"clarify","context":{"request":"People keep asking what version they are running.","exchange":[{"question":"Where should the running version be shown — e.g. a CLI `--version` flag, the app's About/help screen, or a status bar/footer — and what should count as done (e.g. \"`some-command --version` prints the version and it's visible on the About screen\")?"}]},"children":[],"waiting":[],"held":[],"assembly":"539459702301","usage":{"input":796,"output":120,"cacheRead":0,"cacheWrite":0,"cost":0,"complete":true,"by":[{"agent":"triager","model":"local/qwen4-35b-a3b","input":796,"output":120,"cacheRead":0,"cacheWrite":0,"cost":0,"submissions":1}]},"gates":[{"gate":"clarify","path":["clarify"],"accepts":[{"name":"answer","description":"Answer the triager's question. It triages the request again with the answer in hand.","input":{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"info":{"type":"string","description":"The answer, in prose."}},"required":["info"],"additionalProperties":false}}],"acceptsNow":["answer"],"meta":{"question":"Where should the running version be shown — e.g. a CLI `--version` flag, the app's About/help screen, or a status bar/footer — and what should count as done (e.g. \"`some-command --version` prints the version and it's visible on the About screen\")?"}}]}
started by: token/instance on behalf of kubernetes-admin
usage: 796 in, 120 out, 0 cache read, 0 cache write, $0.0000
```

The `question` is in the words of the model, so your question is different. Your instance id is different too. The Gate
`clarify` takes `answer`, with an `info` string. The last line gives the [Usage](../reference/glossary.md#usage) of the
run to this point: the tokens of its model calls and their cost. `usage` in the JSON holds the same numbers and names
the model. This run used `local/qwen4-35b-a3b`, and yours names your model.

## Answer from the CLI

In the send terminal, run:

```sh
jr2 send <run id> --gate clarify --event answer --input '{"info":"Add a --version flag to the CLI. It prints the installed version and exits."}'
```

[`jr2 send`](../reference/cli.md#send) gives the event to the Gate:

```text
…
→ context kind-jr2 / namespace my-instance
delivered answer to gate "clarify" on b3e134e7-1f6c-4aaa-af04-e28beaa2921b
```

The run goes back to `triaging`, and the Agent reads your answer. Look at the first terminal. When the Agent picks
`accept`, the run ends, and `jr2 run` prints the last status:

```text
…
  → active "triaging"
  → active "triaging"
  → done "accepted"
{"runId":"b3e134e7-1f6c-4aaa-af04-e28beaa2921b","workflow":"triage","instanceId":"98e68dbb-5a08-4798-9176-ebaf6b433682","startedAt":"2026-12-16T06:54:44.976Z","startedBy":{"kind":"caller","via":"token","name":"instance","onBehalfOf":"kubernetes-admin"},"status":"done","value":"accepted","context":{"request":"People keep asking what version they are running.","exchange":[{"question":"Where should the running version be shown — e.g. a CLI `--version` flag, the app's About/help screen, or a status bar/footer — and what should count as done (e.g. \"`some-command --version` prints the version and it's visible on the About screen\")?","info":"Add a --version flag to the CLI. It prints the installed version and exits."}],"summary":"Add a --version flag to the CLI that prints the installed version and exits, verified by running the CLI with --version and seeing the version output."},"children":[],"waiting":[],"held":[],"answers":[{"gate":"clarify","type":"answer","at":"2026-12-16T06:54:54.980Z","answeredBy":{"via":"token","name":"instance","onBehalfOf":"kubernetes-admin"}}],"assembly":"539459702301","output":{"outcome":"accepted","summary":"Add a --version flag to the CLI that prints the installed version and exits, verified by running the CLI with --version and seeing the version output."},"usage":{"input":796,"output":120,"cacheRead":0,"cacheWrite":0,"cost":0,"complete":false,"by":[{"agent":"triager","model":"local/qwen4-35b-a3b","input":796,"output":120,"cacheRead":0,"cacheWrite":0,"cost":0,"submissions":1}]}}
```

`summary` is the request as the model wrote it again, in one sentence. Your summary is different. `jr2 run` does not
wait until jr2 has read the Usage of the last Turn, so `usage` in this line can show `"complete":false`.
`jr2 status <run id>` gives the complete Usage a short time later. The `output` of the run holds the decision. The job
of a triage is the decision, so a `reject` is a correct answer too: the run ends `done`, with `"outcome":"rejected"` and
the reason in its output. If the Agent asks a second question, the run goes to `clarify` again. Read the question, and
answer it in the same way.

## Start the second run

In the first terminal, run:

```sh
jr2 run triage --input '{"request":"The greeting looks wrong sometimes."}'
```

This request does not say what is wrong. The run goes to `clarify` and waits, as the first run did:

```text
…
→ context kind-jr2 / namespace my-instance
run 7e6c9deb-ca65-4103-b517-abf6b0028aff (triage) — attached
  → active "triaging"
  → active "clarify"
```

`7e6c9deb-ca65-4103-b517-abf6b0028aff` is the id of the second run. Your run id is different. If the Agent picks
`accept` or `reject`, start the run again.

## Answer from the Console

Open `http://localhost:4000` in your browser. If the nav shows `as token/instance` and the badge `live`, go to the next
step. If the nav shows the `Caller token` box, get the token. In the send terminal, run:

```sh
kubectl -n my-instance get secret jr2-instance -o jsonpath='{.data.JR2_INSTANCE_TOKEN}' | base64 -d
```

Type the token in the `Caller token` box. Push Enter. The badge after the box shows `live`, and the nav shows
`as token/instance`.

Click `triage` in the Fleet rail on the left. The center shows the Machine of `triage`, with its states and transitions.
Click the run in the rail. The Console lights the state of the run, `clarify`.

Click the `Attention` tab in the drawer on the right. It has one card for the Gate:

- The card starts with `⚑ clarify`, then `triage` and the first 8 characters of the run id.
- Under `question`, it shows the question of the Agent.
- Under `answer`, it has a form with the field `info *`. The `*` shows that the field is necessary.

Type this text in the `info` field:

```text
Spaces around the name show in the greeting. Trim the name.
```

Click `send`. The card disappears, and the run goes back to `triaging`. If the Agent asks one more question, a new card
shows it. Answer it in your own words, in the same way. When the Agent picks `accept`, the run ends. The `jr2 run` in
the first terminal prints the last status.

## What happened

You wrote a Machine with two waiting states. In `triaging`, a model chose the next state. In `clarify`, a person sent
the event that moved it. The Machine gave all of the transitions. The model chose only among the events of its state.
[Agents and Turns](../concepts/agents-and-turns.md) explains the Agent and its Turn.

The Menu of `triager` came from the transitions of `triaging`. You did not give the Agent a list of picks. A pick that
the state does not take moves nothing. [The Menu](../concepts/the-menu.md) explains what the Agent can pick, and
[ADR-0015](../reference/decisions/0015-authoring-surface-absorbs-the-mechanism.md) gives the reasons.

The Gate `clarify` was open only while the run was in its state. It took only `answer`. `jr2 send` and the Console sent
the same event to a Gate with the same name, through the same route. [Gates](../concepts/gates.md) explains who can
answer a Gate. [Answer a Gate](../guides/answer-a-gate.md) gives the other ways to answer one.

`triager` has `workspace: "none"`, so its Turns ran on the Instance Harness, in the Instance Custodian. No Sandbox
started for the run. [Architecture](../concepts/architecture.md) shows what runs where.

## Next

[An Agent in a Sandbox](an-agent-in-a-sandbox.md).
