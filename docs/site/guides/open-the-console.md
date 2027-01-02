---
title: Open the Console
description: Forward the port of the Orchestrator, open the Console, and unlock it with a token or a login.
---

Open the [Console](../reference/glossary.md#console) in a browser. Paste a token, or log in, to start runs and answer
[Gates](../reference/glossary.md#gate). The Console shows only what the [Caller](../reference/glossary.md#caller) of the
token may do.

The [Orchestrator](../reference/glossary.md#orchestrator) serves the Console on port 4000, in the cluster. To reach it
from your computer, forward the port with `kubectl`. In the commands on this page, replace `<namespace>` with the
namespace of your [Instance](../reference/glossary.md#instance). It is the [`name`](../reference/config.md#name) in
`jr2.config.ts`. When `jr2.config.ts` sets no `name`, it is the name of the Instance folder. No `jr2` command opens the
Console.

## Forward the port

```sh
kubectl -n <namespace> port-forward svc/jr2-orchestrator 4000:4000
```

```text
Forwarding from 127.0.0.1:4000 -> 4000
Forwarding from [::1]:4000 -> 4000
```

The command stays in the foreground. Keep it open while you use the Console. Give the other commands in a second
terminal. To use a different port on your computer, change the first number, such as `8080:4000`. For a cluster that is
not the current kubectl context, add `--context <context>`, with the name of its kubectl context.

## Open the page in a browser

Open `http://localhost:4000` in a browser.

Without the token, the Console shows the runs, and you cannot change them:

- The Fleet rail on the left lists each [Workflow](../reference/glossary.md#workflow), with the number of its live runs.
  Click a Workflow to see its newest live runs. `all live runs ›` at the top of the rail shows those of all the
  Workflows. To see the runs that ended, use the token.
- The center shows the [Machine](../reference/glossary.md#machine) of the Workflow that you select. When you select a
  run, the Console shows the states that the run is in. A speech bubble marks an
  [Agent](../reference/glossary.md#agent), and a gear marks a Script or an Effect. Drag the graph to move it. A large
  Machine has a small map: click the map to go to that part. Click `fit` to see the whole Machine.
- A run on an [Assembly](../reference/glossary.md#assembly) that is not the current one shows the mark `older Assembly`.
  The center then shows the Machine of that run, not the current Machine.
- The Machine tab of the right panel tells what the Machine does: see [Read a Machine](#read-a-machine).
- The Activity tab of the right panel lists the type of each [Emit](../reference/glossary.md#emit) of the runs of the
  Workflow, the newest first.

## Read a Machine

The Machine tab lists each state, with the text that its author wrote for it. An author writes a text only where the
name of the state does not say enough, so a state can have none
([Describe what a name does not say](write-a-workflow.md#describe-what-a-name-does-not-say)). Below the states, the tab
shows the transitions that the Machine can take from any state, and who may send what in each state.

Click a state, on the graph or in the list, to see only that state:

- **Runs** shows what the state runs: an Agent, a Script, a Query, a different Effect or a Gate, with the longest time
  that it can take. For a Query it lists the calls. With the scope `read`, click `code` to read the function of a Script
  or a Query, with its file and its line. The code is the function alone: open the file to read a function that it
  calls.
- **Then** shows each event that the state takes, what the event means, who sends it, and where each transition goes.
  Click the target to go to that state.
- **In this run** shows what the selected run did in that state: the conversations of its Agent, and how each of its
  Effects ended. Click an end of a Script to see its command lines. A command that failed is red, with its exit code. It
  needs the scope `read`.

Click `‹ all states`, or click the state on the graph again, to go back to the list.

## Send a link

The address shows what you select: the Workflow, the run and the conversation, or the Runs page with its filter. Copy it
from the browser, or click `copy link`, to send it to a person who can open the Console.

| Address                                                       | What it shows                                                                     |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `/workflows/<workflow>`                                       | The Workflow, and its newest live run if it has one                               |
| `/runs`                                                       | The Runs page: the runs of all the Workflows                                      |
| `/workflows/<workflow>/runs`                                  | The Runs page: each run of the Workflow                                           |
| `/workflows/<workflow>/runs?show=failed&since=7d`             | The Runs page with a filter: here, the runs of the last 7 days that failed        |
| `/workflows/<workflow>/runs/<run id>`                         | One run, live or ended                                                            |
| `/workflows/<workflow>/runs/<run id>?conversation=<the rest>` | One conversation of the run: its Instance ID with no run id, such as `root/coder` |

The link gives no access. The person gives a token or logs in, and the Console then shows the same run. The Back button
of the browser goes to what you selected before.

## Get the Instance token

`jr2 up` makes the [Instance token](../concepts/secrets-and-trust.md#the-keys-and-the-tokens) when it first converges
the Instance, and keeps it after that. It is in the Kubernetes Secret `jr2-instance`:

```sh
kubectl -n <namespace> get secret jr2-instance -o jsonpath='{.data.JR2_INSTANCE_TOKEN}' | base64 -d
```

The command prints the token, with no line break after it.

::: warning

The Instance token starts runs, answers Gates and cancels runs. Keep it as you keep a password.

:::

## Paste the token

Paste the token into the box `Caller token` in the nav of the Console. Push Enter. The badge after the box shows `…`
while the Console checks the token, then `live`. The nav then shows who the Console acts as, such as
`as token/instance`. Put the pointer on the name to see its scopes.

The Console asks the Orchestrator what the token may do ([`GET /whoami`](../reference/http-api.md#get-whoami)). Then it
shows each control that a scope of the token opens:

| Scope    | What the Console shows                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start`  | A `start` button for the Workflow in the Fleet rail. It opens a form for the run input of the Workflow.                                                                                                                                                                                                                                                                                                                         |
| `answer` | The Attention tab of the right panel, with a card for each open Gate and a form for each event it takes.                                                                                                                                                                                                                                                                                                                        |
| `read`   | The full state of the selected run: why it waits, why it failed, and who started it. Its record in the Run tab: its [Usage](../reference/glossary.md#usage), its Incidents and the figures of each Workspace. The ended runs of the Workflow, in the Fleet rail and on the Runs page. The conversations of the run in the bottom drawer. The code of each Script and Query, and the command lines of a run, in the Machine tab. |
| `cancel` | A `cancel run` button on the selected run, while the run is live.                                                                                                                                                                                                                                                                                                                                                               |
| `steer`  | A box in the bottom drawer, beside the [Agent](../reference/glossary.md#agent) slot, to send a [Steering message](../reference/glossary.md#steering-message) while the run is live.                                                                                                                                                                                                                                             |

The Instance token has each scope for each Workflow, so it shows each control. A named Caller token shows the controls
of its scopes, for its Workflows ([Give a Caller a scope](give-a-caller-a-scope.md)). A Workflow that declares no run
input gets a box for JSON in its start form. In the Attention tab, select `all workflows` to see the Gates of each
Workflow.

The Console keeps the token in the browser tab. A reload keeps it. When you close the tab, the token is gone. Click
`sign out` to forget it before then.

## Find a run

With `read`, each line of the Fleet rail shows how the newest ended run of the Workflow ended, as a colored dot, and how
many runs wait for a person, such as `⚑ 2`. Under the selected Workflow, the rail has a few runs: first the runs that
wait for a person, then the other live runs, then the newest runs that ended. A run shows its
[title](../reference/glossary.md#run-title), or its run ID when it has none.
[Give a run a title](start-a-run.md#give-a-run-a-title) tells where a title comes from.

With `read`, click `all runs ›` at the top of the rail, or `Runs` above the graph, to see the runs of all the Workflows.
`Graph` goes back to the Workflow that you left. To see the runs of one Workflow, click `all runs of <workflow> ›` under
it. The Runs page lists the live runs, then the runs that ended, by the day that they started. To find a run:

- Select a Workflow, or `all Workflows`.
- Click a state: `Live`, `Waits for a person`, `Failed` or `With Incidents`. A run with Incidents can have the status
  `done`, because a Machine can continue after a fault.
- Select a time. It is the time at which an ended run started. The page shows each live run, also an old one.
- Write a part of the title of the run, or the start of its run ID.

Click a run to see its Machine, its record and its conversations. An ended run opens as a live one does, for as long as
jr2 keeps the run ([`runs.retain`](../reference/config.md#runs)). The Back button of the browser goes back to the list.

## See what a run did

The line above the graph gives the facts of the selected run: its title, its status, its Incidents, its conversations,
how long it took and its tokens. The right panel gives the rest:

- **Run** shows why the run failed or waits, its Incidents, its Usage by Agent and model, the figures of its Workspaces,
  and who started it. The same Incidents are together, with a line for each. Click the line to read the conversation
  that it happened in.
- **Activity** lists the steps of the run in time order: each conversation, each
  [Effect](../reference/glossary.md#effect), and each Incident. An Effect shows how it ended, such as `pushed`, the
  status `201` of an HTTP answer, or `exit 1`. An Effect that did not do its work is red, with the reason that jr2 has.
  A status such as `404` is red also when your Machine expects it. Click a conversation to read it.

## Read a conversation

On the graph, each state that uses an Agent shows how many [Conversations](../reference/glossary.md#conversation) the
run has there, such as `5 conversations, 5 faults`. Click this mark to open the newest one in the bottom drawer. An
Agent that the run did not use shows `no conversation`.

The bottom drawer shows the conversations of the selected run. Closed, it is a bar with one tab for each Agent of the
Machine, with the number of its conversations. A dot shows an Agent whose [Turn](../reference/glossary.md#turn) is open.
Click a tab to open the drawer on that Agent. The list on the left has each of its conversations, by the first line of
its prompt, with its state and how its Turn ended. Click `‹` or `›` to go to the one before or after.

The drawer shows the prompt, what the model wrote, each tool call with the answer of its pick, the refusals, the
Steering messages, the notices and how the Turn ended. While the Turn is open, the drawer adds each new entry. Drag the
top edge of the drawer to change its height. The browser keeps the height for you.

## Log in

When the Instance declares an issuer with [`login: true`](../reference/config.md#callers), the nav shows a `log in`
button. Click it. The browser goes to the login page of the issuer, and then comes back to the Console. The Console then
acts as you, with the scopes that your groups give. The nav shows the name that jr2 shows for you, such as your email.

To make the login work, register a client at the issuer:

- A public client, with no secret. Its client id is the `audience` of the issuer entry.
- The redirect URI is the root of the Console, such as `http://localhost:4000/`.
- The issuer must let the origin of the Console call its discovery document and its token endpoint (CORS).

The login needs the Console on `https`, or on `localhost`, because the browser makes its code challenge only there.

## Rules

- A token that the Orchestrator does not accept reads `invalid`. The Console then shows no `start` button and no
  Attention tab.
- When the Orchestrator refuses the token later, with the status 401, the Console goes back to view only. An expired
  login and a rotated token do this.
- A login whose groups give no scope reads `live` and shows no control. The nav shows who you are, so that you can see
  why.
- The [control credential](../reference/glossary.md#control-credential) of a Harness is not the credential of a Caller.
  It reads `invalid`.
- The Console hides a control that the scopes do not open, so that you do not get a 403. The Orchestrator still checks
  each request.
- The port forward stops when you stop its command, or when the Orchestrator pod restarts. Then run the command again.

## Read next

- [Architecture](../concepts/architecture.md)
- [ADR-0032](../reference/decisions/0032-the-console-unlocks-with-a-callers-credential.md): why a Caller's credential
  unlocks the Console, and how the login works.
- [ADR-0078](../reference/decisions/0078-a-caller-comes-from-one-authenticator-seam-and-acts-within-its-scopes.md): the
  Callers and their scopes.
- [ADR-0014](../reference/decisions/0014-observation-is-open-run-state-is-not.md): what the Console shows with no token.
- [`GET /`](../reference/http-api.md#get) and the [open band](../reference/http-api.md#band-open)
- [Answer a Gate](answer-a-gate.md)
- [Start a run](start-a-run.md)
