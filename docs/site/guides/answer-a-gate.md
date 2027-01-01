---
title: Answer a Gate
description: Send an event to an open Gate of a run, or let the Gate read its own answer with a look.
---

Send an event to an open [Gate](../reference/glossary.md#gate) of a run from the CLI, the
[Console](../reference/glossary.md#console), a webhook handler or a CI job. A Gate can also read the answer itself:
[Let the Gate read its own answer](#let-the-gate-read-its-own-answer).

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
opened. When the Gate has a look, `look` tells how its reads go: see
[See the reads of a look](#see-the-reads-of-a-look). When the Gate hears a [Hook](../reference/glossary.md#hook), `hook`
gives the [Hook kinds](../reference/glossary.md#hook-kind). An entry never holds the `context` of the run. A Gate that
takes no event from a [Caller](../reference/glossary.md#caller), such as the `source` Gate of a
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

## Let the Gate read its own answer

Some answers are a fact that a service has, such as the result of the checks of a commit. A person does not decide it.
Give such a Gate a `look`: a read of the fact, which gives the event when the fact is there.

This Workflow waits until each named check of one commit on GitHub passed, or until one of them failed. Save it as
`workflows/checks.ts`:

<<< @/examples/guides/answer-a-gate/checks.ts

The read is the [Query](../reference/glossary.md#query) `readChecks`, because GitHub gives the checks in pages. For one
call, use an [`http`](../reference/authoring-surface/http.md) [Effect](../reference/glossary.md#effect) with
`idempotent: true`. A look also takes a promise (`fromPromise`).

The Workflow names the [Effect secret](../reference/glossary.md#effect-secret) `github-token`, and the Hook of GitHub
has a secret of its own, `GH_HOOK`. Add both secrets and the Hook to `jr2.config.ts`, and set `GITHUB_TOKEN` and
`GH_HOOK` in `.env`. The token needs only the right to read the checks:

<<< @/examples/guides/answer-a-gate/jr2.config.ts

[Answer a Gate from a forge](answer-a-gate-from-a-forge.md#the-hook) tells how GitHub reaches the Hook. The Gate works
with no Hook too. Then only `every` starts the next read. Start a run with the commit and the names of its checks:

```sh
jr2 run checks --input '{"owner":"<you>","repo":"app","sha":"<commit>","checks":["build","test"]}'
```

### How a look reads

- The look reads once after the Gate opens, and once after each restart of the Orchestrator. While the Gate is open, it
  reads again after each `every`. The default `every` is `"10m"`.
- `input` makes the input of the read from the `meta` of the Gate.
- `until` gets the output of the read. It gives one event of `delivers`, or `undefined` for "not yet".
- What `until` reads decides what the run does next, and no person looks at it. Read a field that only the service sets,
  such as `conclusion` here, and no text that anybody can write. When the next state is a write, see
  [Where a false value reaches a write](../concepts/effects.md#where-a-false-value-reaches-a-write).
- One look has one read at a time. When the run takes the event, the look stops until the Gate opens again.
- When the Gate closes, jr2 ends the read that runs. That is no failure.

### Read again when something changed

`every: "1h"` alone would be slow, and `every: "10s"` would start a pod each 10 seconds for nothing. So let a Hook tell
when to read. A handler of the Gate gives [`relook()`](../reference/authoring-surface/relook.md), and the look reads
now.

Use `relook()` when the delivery says that something changed, and does not say the answer. Here, GitHub sends
`check_suite.completed` for each suite. One suite that ended does not tell if the other checks passed. When the delivery
is the answer, such as an approval, let the handler give the event.

A `relook()` that comes during a read starts one more read after it, also when more than one came. The next `every`
counts from the end of the last read. Keep a long `every` beside the Hook, because a delivery can be lost.

The door drops a delivery whose id or body this Hook got before, and a dropped delivery starts no read: its answer has
`seen: true`. A forge sends an id and a time in each body, so each body is different. When a program of your own sends
the delivery, put a value that changes into the body, such as the time.

With the same body each time, only the first delivery makes the look read now. After the others, the look reads at the
next `every`.

### When a read fails

A read failed when its Query did not return a value, when its `http` call got no status from 200 to 299, or when its
promise rejected. The run goes on, and the Gate stays open. The look reads again after `every`, or at the next
`relook()`. A read that waits for a pod or for a bound did not fail.

`until` also gets the output of an Effect that failed. Thus it can take a 404 as an answer. In the example,
[`returnedOf`](../reference/authoring-surface/returnedof.md) gives `undefined` for a Query with no value, and `until`
then gives "not yet".

A look has no last try. To stop a wait that is too long, write an `after` on the state of the Gate. A person can also
answer the Gate with `jr2 send`.

### See the reads of a look

`jr2 gates` shows the look of each Gate that you can answer:

```sh
jr2 gates --workflow checks
```

```text
…
[{"runId":"f2fff4ae-d847-416d-a32a-6f83a5b11f6c","workflow":"checks","gate":"waiting",…,"hook":["github"],"look":{"last":{"at":"2027-01-01T09:37:11.849Z","cause":"relook","outcome":"failed","reason":"calls.checkRuns: status 401: {   \"message\": \"Bad credentials\",   \"documentation_url\": \"https://docs.github.com/rest\",   \"status\": \"401\" }"},"failed":1,"waits":{"message":"16 query pods of the Instance exist, and its bound is 16 (functions.maxQueryPods)","since":"2027-01-01T09:37:25.507Z"}}}]
```

Here, the last read failed because GitHub refused the token. The next read waits for a query pod. Your values are
different.

- `look.last`: the last read that ended. `cause` is `start`, `timer` (the `every`) or `relook`. `outcome` is `passed` or
  `failed`, and `reason` says why it failed. Before the end of the first read, there is no `last`.
- `look.failed`: how many reads in a row failed. It is `0` after a read that passed.
- `look.waits`: why the read waits now, and since when. A Query waits for a
  [query pod](../reference/glossary.md#query-pod) or for a bound, and an `http` read waits for room in the
  [Instance Effector](../reference/glossary.md#instance-effector).

The Orchestrator keeps `last` and `failed` in its memory. So they start again after a restart.

`jr2 status <run id>` prints a line for each of the last reads with a Query. The slot is `look`, and the Gate is after
`in`. A read that waits has a `waiting:` line too. At the same time as the output above, for the same run:

```text
…
waiting: look in waiting: 16 query pods of the Instance exist, and its bound is 16 (functions.maxQueryPods) (since 2027-01-01T09:37:25.507Z)
query: look in waiting returned, 1 run
query: look in waiting threw, 1 run
query: look in waiting running, 0 runs
```

### Many open Gates

Each read with a Query starts a pod. The Instance starts at most 2 query pods in one second, and has at most 16 at one
time. All the runs of the Instance share these bounds. For 200 open Gates:

- With `every: "10m"`, there are 20 reads in one minute. They need no wait when they are spread in time.
- After a restart of the Orchestrator, each look reads at once. So there are 200 reads at one time, and 2 starts in one
  second make the last one wait for about 100 seconds. The same is true when many runs open their Gates together.
- With `every: "1m"`, the Gates ask for 200 reads in one minute, and 2 starts in one second permit 120. So the reads
  wait, and each Gate gets a read less than one time in a minute. The other Queries of the Instance wait behind them.

A wait is not a failure, but an answer comes later. First make `every` longer and use `relook()`. Then raise the bounds:
[Set the pods of Scripts and Queries](set-the-pods-of-scripts-and-queries.md#many-reads-of-gates-and-pools). An `http`
read starts no pod.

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
- `gate()` refuses a look whose read is a [Script](../reference/glossary.md#script), a write, or an `http` Effect with
  no `idempotent: true`. [Answer a Gate from a forge](answer-a-gate-from-a-forge.md#rules) gives each text.
- The Hook's answer names the Gate in `refused` when its look cannot follow a `relook()`. The `reason` is one of these:
  - `the run took the event of the look, and the look reads again when the Gate opens again`
  - `its handler gave relook(), and this Gate has no look that can read again`
- A look whose `input` throws reads nothing. The `reason` of `look.last` is `the input of the look threw: <error>`.
- The Orchestrator's log has a line `jr2.orchestrator action=look-failed` with `run`, `gate` and `reason`. `reason` is
  one of these:
  - `read-failed` or `input-threw`: the read failed.
  - `until-threw`: `until` threw an error.
  - `not-delivered`: `until` gave an event that is not in `delivers`.
  - `not-accepted`: the Gate does not accept the event now, or the input of the event is wrong.
  - `not-taken`: the run did not take the event.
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
- [Read with a Query](read-with-a-query.md): the options of a Query and its failures.
- [Answer a Gate from a forge](answer-a-gate-from-a-forge.md): a Hook that answers a Gate.
- [ADR-0011](../reference/decisions/0011-workflow-defined-events.md): a Gate, its events, and its `meta`.
- [ADR-0013](../reference/decisions/0013-the-agent-reaches-its-machine-through-a-container-it-cannot-read.md): why an
  Agent cannot answer a Gate, and why a refused event is not delivered.
- [ADR-0032](../reference/decisions/0032-the-console-unlocks-with-a-callers-credential.md): a Caller's credential in the
  Console.
- [Start a run](start-a-run.md)
- [Watch a run](watch-a-run.md)
