---
title: Start a run
description: Start a run of a Workflow from the CLI, from the Console, or with a call to the HTTP API.
---

Start a run of a [Workflow](../reference/glossary.md#workflow) from the CLI, from the
[Console](../reference/glossary.md#console), or with a call to the HTTP API.

A Workflow is a [Machine](../reference/glossary.md#machine) that your [Instance](../reference/glossary.md#instance)
registers. Its name is the name of its file in `workflows/`, without `.ts`. Thus `workflows/ping.ts` is the Workflow
`ping`. A named [Chart](../reference/glossary.md#chart) is a Workflow too, with the name `<wrapper>/<name>`: start it
with `jr2 run <wrapper>/<name>`. See [Run a Chart by name](run-a-chart-by-name.md). A run is one execution of that
Machine. The run input is a JSON object, and the Machine reads it when the run starts.

The examples on this page start `ping`, the Workflow that `jr2 init` writes. In the commands, replace `<namespace>` with
the namespace of your Instance. It is the [`name`](../reference/config.md#name) in `jr2.config.ts`. When `jr2.config.ts`
sets no `name`, it is the name of the Instance folder.

## Start a run from the CLI

Run [`jr2 run`](../reference/cli.md#run) in the Instance folder, with the name of the Workflow. Give the run input in
`--input`:

```sh
jr2 run ping --input '{"message":"hi"}'
```

```text
→ context <context> / namespace <namespace>
run 17b959ed-5200-4d98-adae-403dd706277b (ping) — attached
  → done "done"
{"runId":"17b959ed-5200-4d98-adae-403dd706277b","workflow":"ping","instanceId":"32e6e954-8cc5-4b52-b6df-6c9ef6533192","startedAt":"2026-11-06T19:16:12.219Z","status":"done","value":"done","context":{"message":"hi","reply":"pong: hi"},"children":[],"waiting":[],"held":[],"assembly":"50e6f81e3bfb","startedBy":{"kind":"caller","via":"token","name":"instance","onBehalfOf":"kubernetes-admin"}}
```

Your run id, your instance id and your `assembly` hash are different. When your Instance folder has a `.env` file, the
output starts with one more line, `→ .env:`, with the keys that the CLI took from it.

- `jr2 run` finds the [Orchestrator](../reference/glossary.md#orchestrator) in the current kubectl context, in the
  namespace of the Instance. The first line names the two. To use a different context or namespace, add
  `--context <ctx>` or `-n <ns>`.
- The lines before the last are activity, on stderr. An indented line that starts with `→` is a change of the run's
  status and its state. [Watch a run](watch-a-run.md) gives each kind of activity line.
- The last line is the result, on stdout: the status of the run when it ends, as one JSON object. Thus
  `jr2 run ping … | jq` gets only the result.
- `jr2 run` stays attached until the run ends. A run that waits at a [Gate](../reference/glossary.md#gate) does not end,
  so `jr2 run` waits too. To answer the Gate, use a second terminal. See [Answer a Gate](answer-a-gate.md).
- When you stop `jr2 run`, for example with Ctrl-C, the run continues in the Orchestrator. To attach again, run
  `jr2 watch <run id>`.
- With `--output`, `jr2 run` also prints what the Effects of the run write. See
  [Print what the Effects write](watch-a-run.md#print-what-the-effects-write).
- `jr2 run` exits with `0` only when the run ends with the status `done`. It exits with `1` for each other end:
  `failed`, `error`, `cancelled`, `lost` and `drifted`, and also when the run stops before it ends. For a run that ends
  `failed`, the line `failed: <reason>` on stderr gives the reason.

### Start a run and return at once

Add `--detach`. `jr2 run` starts the run, prints its run id on stdout, and returns:

```sh
jr2 run ping --input '{"message":"hi"}' --detach
```

```text
→ context <context> / namespace <namespace>
{"runId":"fc8b82d1-bd73-498d-9057-ef13cf962240"}
```

Use the run id, or its first 4 characters or more, with `jr2 status`, `jr2 watch`, `jr2 logs` and `jr2 send`.

### Give a run a title

A list of runs shows a run by its [title](../reference/glossary.md#run-title), and by its run id when it has none. Give
the title in `--title`. It is one line of at most 120 characters, and jr2 cuts a longer one:

```sh
jr2 run ping --input '{"message":"hi"}' --title "Say hi"
```

The title shows in the Console, in `jr2 runs` and in `jr2 status`. The Machine does not read it. These starts also give
a title:

- The form of the Console has a field for it.
- A call to the HTTP API gives it in the header `jr2-title`, percent-encoded.
- A `dispatch` slot gives it in [`title`](start-a-run-from-a-run.md#give-the-new-run-a-title), and a Pool of runs in
  [`itemTitle`](start-a-run-for-each-alert.md#write-the-standing-pool).

### Let a model write the titles

To get a title for each run that gets none at its start, name a model in [`titles`](../reference/config.md#titles):

<<< @/examples/guides/start-a-run/jr2.config.ts

Then run `jr2 up`. A small and fast model is sufficient. The run does not wait for its title, which comes some seconds
after the start.

- The model reads the name of the Workflow, the `description` of its Machine, and the run input. Thus the run input of
  each Workflow goes to the provider of this model.
- A title that the start gives is the only title. jr2 then does not ask the model.
- A run with no input gets no title, and the run of a standing Workflow gets none.
- When the model gives no title, the run shows its run id. The log of the Orchestrator tells why, with
  `action=title-failed`.
- The cost of the titles is not in the Usage of the run. The log of the Instance Harness has a line `action=title` with
  the tokens and the cost of each title.

## Start a run from the Console

You need a credential with the `start` scope for the Workflow, such as the Instance token, to start a run from the
Console. [Open the Console](open-the-console.md) tells how to open it, how to get the token and how to log in.

1. Open the Console.
2. Type the token in the `Caller token` box in the nav, or click `log in`.
3. Push Enter. The badge beside the box shows `…`, then `live`.
4. In the Fleet rail on the left, find the Workflow. Click `start` beside its name.
5. Fill in the form. When the Machine declares its input, the form has one field for each property of the input. A field
   that has `*` after its name is necessary. When the Machine declares no input, the form has a box for the run input as
   JSON. An empty box starts the run with `{}`. The first field is the title of the run, which is not necessary.
6. Click `start run`.

While the run continues, the number beside the name of the Workflow counts it. To see the run, click the name of the
Workflow. When the Orchestrator refuses the input, the form shows the refusal text below the `start run` button, and no
run starts.

For a property that is an object or an array, the form has a box for JSON of that type. For a
[`chartSchema`](../reference/authoring-surface/chartschema.md) field, the form has a box for the TOML text of a Chart,
and it sends the text as you write it.

The `start` button shows only while the badge shows `live`. Without the token, the Console shows the runs, but you
cannot start one.

## Start a run with the HTTP API

Send [`POST /workflows/:name/runs`](../reference/http-api.md#post-workflows-name-runs) to the Orchestrator, with the
token of a [Caller](../reference/glossary.md#caller) that has the `start` scope for the Workflow. The body is the run
input. A script, a webhook handler or a CI job can start a run this way. A CI job uses a named Caller token, not the
Instance token: [Give a Caller a scope](give-a-caller-a-scope.md) makes it. The example below uses the Instance token,
because it can do everything.

`jr2 up` makes the Service `jr2-orchestrator` on port 4000, with no address outside the cluster. Thus a caller outside
the cluster uses a port forward, or an address that you make for the Service.

Forward a port to the Orchestrator. Keep this command open:

```sh
kubectl -n <namespace> port-forward svc/jr2-orchestrator 4000:4000
```

In a second terminal, get the Instance token into a variable:

```sh
TOKEN=$(kubectl -n <namespace> get secret jr2-instance -o jsonpath='{.data.JR2_INSTANCE_TOKEN}' | base64 -d)
```

Start the run:

```sh
curl -s -X POST http://localhost:4000/workflows/ping/runs \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"message":"hi"}'
```

```text
{"runId":"41cfa794-3501-43f3-8b0d-48c83d9fea88","instanceId":"4e334e60-c4ba-4f63-8560-d86d649675f6"}
```

The status code is `201`. `runId` is the id of the run. `instanceId` is the
[Instance ID](../reference/glossary.md#instance-id) that the run starts with. It is not the run id.

When the Machine declares its input, the run starts with the input as the schema reads it. A `z.object` schema removes a
property that it does not name, and it adds each default that it sets. When the Machine declares no input, the run
starts with the JSON object that you send.

To find the input that a Workflow takes, send [`GET /workflows/:name`](../reference/http-api.md#get-workflows-name) with
`Accept: application/json`. This route needs no token. `input` is the input schema of the Machine, as JSON Schema, or
`null` when the Machine declares no input:

```sh
curl -s http://localhost:4000/workflows/ping -H "Accept: application/json"
```

```text
{"name":"ping","machineId":"ping","input":null}
```

[`GET /workflows`](../reference/http-api.md#get-workflows) gives all the Workflows, each with where it comes from, and
the named Charts of each Chart wrapper. It also needs no token. [`jr2 workflows`](../reference/cli.md#workflows) prints
the same list.

### Use the CLI without the Instance folder

The CLI can also speak to an Orchestrator at a URL. Then it does not look for the Instance folder or for a kubectl
context. Give the URL in `--url`, or in `JR2_URL`. Give a credential in `JR2_TOKEN`: the Instance token, or the token of
a [Caller](../reference/glossary.md#caller) with the `start` scope ([Give a Caller a scope](give-a-caller-a-scope.md)):

```sh
JR2_URL=http://localhost:4000 JR2_TOKEN=$TOKEN jr2 run ping --input '{"message":"hi"}' --detach
```

```text
→ http://localhost:4000
{"runId":"d28309a1-f8bc-4e15-b4c6-3f2b1642e826"}
```

## Rules

- `jr2 run` with no Workflow name starts no run. It prints its usage and exits with `2`:
  `usage: jr2 run <workflow> [--input <json>] [--title <text>] [--detach] [--output] [--drop-held] [--url <u>] [-n <ns>] [--context <ctx>]`
- The Orchestrator refuses a name that no file in `workflows/` registers, with the status code `404`:
  `no workflow registered as "<workflow>"`. `jr2 run` prints `error: no workflow registered as "<workflow>"` and exits
  with `1`. It also prints the version of the Instance in one more line:
  ``instance: <version> (<hash>) — if it predates this CLI, `jr2 up` converges the cluster to this kit``. `<hash>` is
  the hash of the current [Assembly](../reference/glossary.md#assembly).
- When the Machine declares its input, the Orchestrator checks each run input against it. It refuses an input that does
  not agree, with the status code `400`: `invalid input for workflow "<workflow>": <issues>`. `<issues>` is the list of
  the problems as JSON. The Console shows the same text below its form.
- The Console form starts no run when its box holds text that is not a JSON object. It shows `not valid JSON` or
  `the body must be a JSON object`. For a property that is an object or an array, it shows `<property>: not valid JSON`
  or `<property>: must be a JSON <type>`.
- `jr2 run` starts no run when `--input` is not valid JSON. It prints `error: <message>`, where `<message>` is the
  message of the JSON parser, and exits with `1`.
- The Orchestrator refuses a `jr2-title` header that is not percent-encoded, with the status code `400`:
  `the jr2-title header is percent-encoded UTF-8, with "%25" for a percent sign (ADR-0009)`. It refuses a title for a
  standing Workflow too: `"<workflow>" is a standing Workflow: its run takes no title (ADR-0009)`.
- The Orchestrator refuses a start with no valid credential, with the status code `401`: `unauthorized`.
- The Orchestrator refuses a start with the control credential of a [Harness](../reference/glossary.md#harness), with
  the status code `403`:
  `this route needs a Caller, and a Harness's control credential is not one: no Agent reaches run state, run control or a Gate`.
  Thus an [Agent](../reference/glossary.md#agent) cannot start a run.
- The Orchestrator refuses a start from a Caller that does not have the `start` scope for the Workflow, with the status
  code `403`: `the Caller <via>/<name> needs the "start" scope for Workflow "<workflow>" (ADR-0078)`
- `jr2 run` outside an Instance folder, with no `--url` and no `JR2_URL`, starts no run:
  `error: not inside a jr2 instance — no jr2.config.ts found walking up from cwd`
- `jr2 run` starts no run when the namespace holds no Instance:
  ``error: not deployed here — right context? (context <context>, namespace <namespace>; `jr2 up` deploys)``
- `jr2 run` starts no run when kubectl has no current context:
  ``error: no kube context — `kind create cluster` (or point kubectl at one), then `jr2 up` ``
- When the connection to the Orchestrator ends before the run ends, for example when the Orchestrator stops, `jr2 run`
  prints `error: <message>` and exits with `1`. The run continues when the Orchestrator starts again. To attach again,
  run `jr2 watch <run id>`.
- When the Orchestrator holds the run but did not continue it, `jr2 run` exits with `1`:
  ``run <run id> is parked: stopped before it settled — `jr2 watch <run id>` follows it once restored``

## Read next

- [Machines and Workflows](../concepts/machines-and-workflows.md)
- [ADR-0009](../reference/decisions/0009-cli-and-instance-interface.md): `jr2 run`, its output, and its exit codes.
- [ADR-0019](../reference/decisions/0019-one-converging-command-against-the-current-context.md): how the CLI finds the
  Orchestrator.
- [ADR-0033](../reference/decisions/0033-a-machine-declares-the-input-that-starts-it.md): the input that a Machine
  declares.
- [ADR-0078](../reference/decisions/0078-a-caller-comes-from-one-authenticator-seam-and-acts-within-its-scopes.md): the
  Callers, and the `start` scope.
- [Answer a Gate](answer-a-gate.md)
- [Watch a run](watch-a-run.md)
