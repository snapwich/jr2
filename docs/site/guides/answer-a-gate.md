---
title: Answer a Gate
description: Send an event to an open Gate of a run, from the CLI, the Console, a webhook handler or a CI job.
---

Send an event to an open [Gate](../reference/glossary.md#gate) of a run from the CLI, the
[Console](../reference/glossary.md#console), a webhook handler or a CI job.

A run waits at a Gate until a person or a different system answers it. The Gate is open while the run is in the state
that invokes it, and it closes when the run leaves that state. An open Gate has an id, its events, and the input schema
of each event. Its `meta` is the data that the [Machine](../reference/glossary.md#machine) shows to the person or the
system that answers.

The examples on this page use the [Workflow](../reference/glossary.md#workflow) `release`. Its Gate `review` takes
`approve`, with no input, and `reject`, with a `reason`. The Workflow has no [Agent](../reference/glossary.md#agent), so
you can try the steps with no model. Save the file as `workflows/release.ts` in your
[Instance](../reference/glossary.md#instance). Then run `jr2 up`:

<<< @/examples/guides/answer-a-gate/release.ts

In the commands, replace these values:

- `<namespace>`: the namespace of your Instance. It is the [`name`](../reference/config.md#name) in `jr2.config.ts`.
  When `jr2.config.ts` sets no `name`, it is the name of the Instance folder.
- `<run id>`: the run id, or its first 4 characters or more. `jr2 run` prints the run id in the line
  `run <run id> (<workflow>) — attached`.

Give each `jr2` command in the Instance folder.

## Start a run that waits

Start a run in one terminal. `jr2 run` stays attached while the run waits at the Gate:

```sh
jr2 run release --input '{"version":"1.4.0"}'
```

```text
→ context <context> / namespace <namespace>
run 0c948d65-fd6f-453a-87fa-71ec00c7fe68 (release) — attached
  → active "review"
```

Your run id is different, and so are the instance id and the `assembly` hash in the next steps. Give the commands in the
next steps in a second terminal. [Start a run](start-a-run.md) gives the other ways to start a run.

## Find the open Gate

Run [`jr2 status`](../reference/cli.md#status) with the run id:

```sh
jr2 status 0c94
```

```text
→ context <context> / namespace <namespace>
{"runId":"0c948d65-fd6f-453a-87fa-71ec00c7fe68","workflow":"release","instanceId":"6db54032-0b87-4005-9583-049f7335b75f","startedAt":"2026-11-06T19:15:39.018Z","startedBy":{"kind":"caller","via":"token","name":"instance","onBehalfOf":"kubernetes-admin"},"status":"active","value":"review","context":{"version":"1.4.0"},"children":[],"waiting":[],"held":[],"assembly":"19d0bf0cbe10","gates":[{"gate":"review","path":["review"],"accepts":[{"name":"approve","description":"Release this version.","input":{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{},"additionalProperties":false}},{"name":"reject","description":"Do not release this version. Say why.","input":{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"reason":{"type":"string","minLength":1}},"required":["reason"],"additionalProperties":false}}],"acceptsNow":["approve","reject"],"meta":{"version":"1.4.0"}}]}
started by: token/instance on behalf of kubernetes-admin
```

`gates` holds each open Gate of the run, as a [`GateView`](../reference/http-api.md#type-gateview):

- `gate` is the id of the Gate. Give it in `--gate`. When the Machine gives the Gate no id, jr2 makes the id from the
  path of the Gate's state. Here it is `review`, the key of the state.
- `accepts` holds each event that the Gate accepts: its `name`, its `description`, and its `input` as JSON Schema.
- `acceptsNow` holds the events that the run takes now. A guard on a transition can remove an event from this list.
- `meta` holds the data that the Machine gives to the Gate.

A run that has no open Gate has `"gates":[]`.

To find the open Gates of all the live runs, run [`jr2 gates`](../reference/cli.md#gates). It prints the Gates that you
can answer, the oldest first. Give `--workflow <name>` to see only the Gates of the runs of one Workflow:

```sh
jr2 gates --workflow release
```

```text
→ context <context> / namespace <namespace>
[{"runId":"0c948d65-fd6f-453a-87fa-71ec00c7fe68","workflow":"release","gate":"review","path":["review"],"accepts":[{"name":"approve","description":"Release this version.","input":{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{},"additionalProperties":false}},{"name":"reject","description":"Do not release this version. Say why.","input":{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"reason":{"type":"string","minLength":1}},"required":["reason"],"additionalProperties":false}}],"acceptsNow":["approve","reject"],"meta":{"version":"1.4.0"},"openedAt":"2026-11-06T19:15:39.019Z"}]
```

Each entry has the fields of a Gate in `gates`, and also `runId`, `workflow` and `openedAt`, the time when the Gate
opened. When the Gate hears a [Hook](../reference/glossary.md#hook), `hook` gives the
[Hook kinds](../reference/glossary.md#hook-kind). An entry never holds the `context` of the run. A Gate that takes no
event from a [Caller](../reference/glossary.md#caller), such as the `source` Gate of a
[Pool](../reference/glossary.md#pool) that hears only Hooks, is not in the list. `jr2 gates` reads
[`GET /gates`](../reference/http-api.md#get-gates), and it needs the `answer` scope.

## Answer from the CLI

Run [`jr2 send`](../reference/cli.md#send). Give the Gate in `--gate`, the event in `--event`, and the input of the
event as a JSON object in `--input`:

```sh
jr2 send 0c94 --gate review --event reject --input '{"reason":"The changelog is not ready."}'
```

```text
→ context <context> / namespace <namespace>
delivered reject to gate "review" on 0c948d65-fd6f-453a-87fa-71ec00c7fe68
```

`jr2 send` prints `delivered` only when the run took the event. In the first terminal, the run ends. A `reject` ends the
release, so the `rejected` state invokes [`fail`](../reference/authoring-surface/fail.md) with the reason, and the run
ends `failed`. Its output is the [Failure](../reference/glossary.md#failure), and `jr2 run` exits with `1`:

```text
  → active "rejected"
  → failed "rejected"
failed: The changelog is not ready.
{"runId":"0c948d65-fd6f-453a-87fa-71ec00c7fe68","workflow":"release","instanceId":"6db54032-0b87-4005-9583-049f7335b75f","startedAt":"2026-11-06T19:15:39.018Z","startedBy":{"kind":"caller","via":"token","name":"instance","onBehalfOf":"kubernetes-admin"},"status":"failed","value":"rejected","context":{"version":"1.4.0","reason":"The changelog is not ready."},"children":[],"waiting":[],"held":[],"answers":[{"gate":"review","type":"reject","at":"2026-11-06T19:15:52.901Z","answeredBy":{"via":"token","name":"instance","onBehalfOf":"kubernetes-admin"}}],"assembly":"19d0bf0cbe10","output":{"reason":"The changelog is not ready."}}
```

The run ended, so its Gate closed. Each example below answers a run that waits. Before each example, start a new run in
the first terminal:

```sh
jr2 run release --input '{"version":"1.4.0"}'
```

For an event with no input, such as `approve`, do not give `--input`:

```sh
jr2 send <run id> --gate review --event approve
```

```text
→ context <context> / namespace <namespace>
delivered approve to gate "review" on 342fef91-53a1-4640-87bf-6fb4395beebf
```

`jr2 send` prints the full run id, also when you give a prefix.

## Answer from the Console

You need a credential with the `answer` scope for the Workflow, such as the Instance token, to answer a Gate from the
Console. [Open the Console](open-the-console.md) tells how to open it, how to get the token and how to log in.

1. Open the Console.
2. Type the token in the `Caller token` box in the nav, or click `log in`.
3. Push Enter. The badge beside the box shows `…`, then `live`.
4. Click the `Attention` tab in the drawer on the right. It shows a card for each open Gate of the Workflow that you
   selected and that your credential can answer, the oldest first. To see the Gates of all the Workflows, select
   `all workflows`. When you select no Workflow, it shows them all. The Console reads the cards from
   [`GET /gates`](../reference/http-api.md#get-gates).
5. Find the card. Its top line shows `⚑` and the id of the Gate at the left. At the right, it shows the Workflow, the
   first 8 characters of the run id and `open since <time>`. Below it, the card shows the `meta` of the Gate.
6. The card has a form for each event that the Gate accepts. Fill in the form of the event that you send. A field that
   has `*` after its name is necessary.
7. Click `send` in that form.

When the run takes the event, the card goes away. When the [Orchestrator](../reference/glossary.md#orchestrator) refuses
the event, the form shows the refusal text below the `send` button.

The `⚑` badge in the nav gives the number of open Gates in all the Workflows. Click it to open the `Attention` tab.

## Answer from a webhook or CI

A webhook handler or a CI job answers a Gate with
[`POST /runs/:runId/gates/:gate/events`](../reference/http-api.md#post-runs-runid-gates-gate-events) and the token of a
named Caller with the `answer` scope for the Workflow. A CI job has no access to the cluster, so it cannot read the
Instance token, and it must not have it: the Instance token can do everything.
[Give a Caller a scope](give-a-caller-a-scope.md) makes the Caller token. A service that a Hook kind covers, such as a
forge, sends its webhook to a Hook: see [Answer a Gate from a forge](./answer-a-gate-from-a-forge.md). Any other handler
or CI job uses the Gate route. It reads its own event, finds the run and the Gate, and sends the call. The body is the
event: `type` is the name of the event, and the other properties are its input.

`jr2 up` makes the Service `jr2-orchestrator` on port 4000, with no address outside the cluster. Thus a caller outside
the cluster uses a port forward, or an address that you make for the Service.

In a new terminal, forward a port to the Orchestrator. Keep this command open:

```sh
kubectl -n <namespace> port-forward svc/jr2-orchestrator 4000:4000
```

In a different terminal, put a token into a variable. A CI job uses its Caller token. To try the route from your own
terminal, you can use the Instance token:

```sh
TOKEN=$(kubectl -n <namespace> get secret jr2-instance -o jsonpath='{.data.JR2_INSTANCE_TOKEN}' | base64 -d)
```

Send the event. Use the full run id, because the route does not accept a prefix:

```sh
curl -s -X POST http://localhost:4000/runs/<run id>/gates/review/events \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"type":"approve"}'
```

```text
{"ok":true}
```

A webhook handler often knows a fact, such as a version, but not the run id. It can find the run from the `meta` of the
Gate. [`GET /gates`](../reference/http-api.md#get-gates) gives the open Gates of all the live runs that the token can
answer, each with its run id and its `meta`. It needs only the `answer` scope. This script approves the `release` run
that waits for one version. It needs `curl` and `jq`. Save it as `approve-release.sh`:

<<< @/examples/guides/answer-a-gate/approve-release.sh

```sh
JR2_URL=http://localhost:4000 JR2_TOKEN=$TOKEN VERSION=1.4.0 sh approve-release.sh
```

```text
{"ok":true}
```

A CI job can also run `jr2 send`. With `JR2_URL` and `JR2_TOKEN`, `jr2 send` needs no Instance folder and no kubectl
context, and it accepts a prefix of the run id:

```sh
JR2_URL=http://localhost:4000 JR2_TOKEN=$TOKEN jr2 send <run id> --gate review --event approve
```

```text
→ http://localhost:4000
delivered approve to gate "review" on cad78069-0d8d-4c04-9cf4-3f771693274f
```

## Rules

- The Orchestrator refuses a Gate that is not open on the run, with the status code `404`:
  `no open gate "<gate>" on run "<run id>" (open: <gates>)`. The part `(open: <gates>)` shows only when the run has an
  open Gate that the Caller can answer. When an event takes the run out of the state of the Gate, the Gate closes. Thus
  a second answer gets this refusal.
- The Orchestrator refuses an event that the Gate does not accept, with the status code `400`:
  `"<gate>" does not accept "<event>" (accepts: <events>)`
- The Orchestrator refuses an input that does not agree with the schema of the event, with the status code `400`:
  `invalid "<event>" payload: <issues>`. `<issues>` is the list of the problems as JSON.
- The Orchestrator refuses an event that the run does not take now, with the status code `409`, and delivers nothing:
  `gate "<gate>" is open, and the run does not take "<event>" now: <why> — not delivered (takes now: <events>)`. The
  body also holds `acceptsNow`.
- The Orchestrator refuses a body with no `type`, with the status code `400`:
  `event body must carry a string "type" (one of the gate's accepted names)`
- The Orchestrator refuses a body that holds `sender`, with the status code `400`:
  `` `sender` is written by the Orchestrator on every delivered event; a caller cannot send it ``
- The Orchestrator refuses an event with no valid credential, with the status code `401`: `unauthorized`. A credential
  is the Instance token, or that of a [Caller](../reference/glossary.md#caller) with the `answer` scope.
  [Give a Caller a scope](give-a-caller-a-scope.md) makes one.
- The Orchestrator refuses an event with the control credential of a [Harness](../reference/glossary.md#harness), with
  the status code `403`:
  `this route needs a Caller, and a Harness's control credential is not one: no Agent reaches run state, run control or a Gate`.
  Thus an Agent cannot answer a Gate.
- The Orchestrator refuses an event from a Caller that has the `answer` scope for no Workflow, with the status code
  `403`, before it reads the run: `the Caller <via>/<name> has no "answer" scope for any Workflow (ADR-0078)`. The body
  also holds `scope`.
- The Orchestrator refuses an event from a Caller that does not have the `answer` scope for the Workflow of the run,
  with the status code `403`: `the Caller <via>/<name> needs the "answer" scope for Workflow "<workflow>" (ADR-0078)`
- The Orchestrator refuses an event to an open Gate from a Caller whose `answer` scope names other Gates of the
  Workflow, with the status code `403`:
  `the Caller <via>/<name> needs the "answer" scope for Gate "<name>" of Workflow "<workflow>" (ADR-0078)`. `<name>` is
  the name of the Gate, its invoke id. The body also holds `scope`, `workflow` and `gate`.
  [Give a Caller a scope](give-a-caller-a-scope.md) tells how a scope names single Gates.
- `jr2 send` prints each refusal of the Orchestrator as `error: <refusal>`, and exits with `1`. After a `404` refusal,
  it also prints the version of the Instance in one more line:
  ``instance: <version> (<hash>) — if it predates this CLI, `jr2 up` converges the cluster to this kit``. `<hash>` is
  the hash of the current [Assembly](../reference/glossary.md#assembly).
- `jr2 send` without `--gate` sends run control, and run control accepts only `CANCEL`. For a different event, it exits
  with `2`: `jr2 send: unknown event "<event>" (run control accepts: CANCEL; workflow events need --gate)`
- With `--gate`, `jr2 send` sends nothing when `--input` is not valid JSON. It exits with `2`:
  `jr2 send: --input is not valid JSON`
- `jr2 send` with no run id or no `--event` sends nothing. It prints its help and exits with `2`.

## Read next

- [Gates](../concepts/gates.md)
- [ADR-0011](../reference/decisions/0011-workflow-defined-events.md): a Gate, its events, and its `meta`.
- [ADR-0013](../reference/decisions/0013-the-agent-reaches-its-machine-through-a-container-it-cannot-read.md): why an
  Agent cannot answer a Gate, and why a refused event is not delivered.
- [ADR-0032](../reference/decisions/0032-the-console-unlocks-with-a-callers-credential.md): a Caller's credential in the
  Console.
- [Start a run](start-a-run.md)
- [Watch a run](watch-a-run.md)
