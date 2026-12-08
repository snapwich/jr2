---
title: Run a command or call a URL with an Effect
description: Run a program or call a URL as an Effect, give it input from a pick, and route on its output.
---

Run a program in the [Workspace](../reference/glossary.md#workspace), or call a URL, as an
[Effect](../reference/glossary.md#effect), and route the [Machine](../reference/glossary.md#machine) on its output.

Put the Effect under `actors` in [`jr2Setup`](../reference/authoring-surface/jr2setup.md), beside the
[Agents](../reference/glossary.md#agent). Then invoke it by its key from a state, and route on its output in `onDone`.
In this [Workflow](../reference/glossary.md#workflow), the Machine cuts a [Worktree](../reference/glossary.md#worktree),
and a coder fixes the tests there. It picks `run_test` to run one test file with a
[`command`](../reference/authoring-surface/command.md) Effect. When it picks `finished`, an
[`http`](../reference/authoring-surface/http.md) Effect posts its summary to a URL. Save the file as
`workflows/fix-and-report.ts` in your [Instance](../reference/glossary.md#instance):

::: tabs key:provider

== Anthropic

<<< @/examples/guides/run-a-command-or-call-a-url/anthropic/fix-and-report.ts

== Local

<<< @/examples/guides/run-a-command-or-call-a-url/local/fix-and-report.ts

:::

The `coding` state routes [`agent.fault`](../reference/mechanism-events.md#agent-fault) to `failed`. jr2 sends it when a
Turn of the coder fails with no pick. Each state that invokes an Agent has a route for it, on the state or on a state
above it: `jr2 check` refuses a Machine without one. When no transition takes the event, the run ends `error`.

`notCut`, `failed`, `notReported` and `lost` are not final states. Each one invokes
[`fail`](../reference/authoring-surface/fail.md), and the run ends `failed` with its reason: a final state means `done`.
Do not throw from a promise to fail, because a throw is a defect, and the run ends `error`.

Write your GitHub user name in place of `<you>`. The Agent uses the model of the tab. `https://hooks.example.com/jr2` is
an example. Write the URL of your own service.

The `http` Effect names the [Effect secret](../reference/glossary.md#effect-secret) `hook-token`. Add it to the
[`secrets`](../reference/config.md#secrets) list of `jr2.config.ts`, beside the entries that are there:

<<< @/examples/guides/run-a-command-or-call-a-url/jr2.config.ts

The file shows only the `secrets` field. Keep the other fields and entries of your `jr2.config.ts`.

Then put the value in `.env`:

```sh
HOOK_TOKEN=<token>
```

`<token>` is the token of your service. It has 8 characters or more.

## Run a command

`command(argv, options)` runs one program. `argv` is a list, and each entry is one argument. jr2 starts `argv[0]` with
no shell. An [`arg("name")`](../reference/authoring-surface/arg.md) entry is one argument that the input of the Effect
fills, whatever its characters. To use a shell, write it in the argv: `["sh", "-c", "<script>"]`.

The options:

- `timeout`: how long the program can run, such as `"90s"`, `"10m"` or `"1h"`. The default is `"10m"`. After it, jr2
  kills the process group, and the outcome is `timeout`.
- `tail`: how many characters of the end of the output the Machine gets. The default is 4096.

The input of the Effect says where the program runs. Under [Repo Slots](../reference/glossary.md#repo-slot), `worktree`
is required: the path of a Worktree that a cut made, or `/work/<slot>/default`. The program starts in the root of that
folder. In a Workspace with no Repo Slot, it starts in `/work`, the folder that the steps of the Workspace share (see
[Workspaces](../concepts/workspaces.md#a-workspace-with-no-repo)). To run it in a subfolder, give the path as an
argument, such as `["node", "--test", "<dir>/test/*.test.js"]`, or write `["sh", "-c", "cd <dir> && <program>"]`.

A `command` with no Effect secret runs in the [Sandbox](../reference/glossary.md#sandbox), beside the
[Working tools](../reference/glossary.md#working-tools) of the Agent: the [Harness](../reference/glossary.md#harness)
starts it there through the [guest agent](../reference/glossary.md#guest-agent), as it starts the programs of the Agent.
It uses the tools of the [Sandbox Image](../reference/glossary.md#sandbox-image). Thus invoke it in the body of a
[`workspace()`](../reference/authoring-surface/workspace.md).

Each outcome is output for `onDone`, also a failure. Route on `outcome`
([`CommandOutput`](../reference/authoring-surface/type-commandoutput.md)):

- `exited`, with `code` and `tail`. A test that fails is `exited` with a `code` that is not 0. A program that the
  container does not have is `exited` with code 127. A bad `worktree` is `exited` with code 127 too, and `tail` gives
  the reason. A bad path does not add an outcome.
- `timeout`, with `tail`.
- `killed`, with `signal` and `tail`.
- `unknown`, with `reason`: jr2 cannot tell what the program did. jr2 does not run it again.

## Use an Effect secret in a command

A program that needs a credential gets it from the `env` option. Each value is an Effect secret, for example
`env: { NODE_AUTH_TOKEN: secret("npm-token") }`. [`secret("<name>")`](../reference/authoring-surface/secret.md) gives
the value. `secret("<name>").path` gives the path of a file that holds the value. The name is an entry of the `secrets`
list of `jr2.config.ts`, as for `hook-token`.

A `command` with an Effect secret in `env` does not run beside the Agent. It runs in a
[Command pod](../reference/glossary.md#command-pod): a pod of its own, which holds only the secrets that the command
names, and which the Agent cannot reach. The [Effector](../reference/glossary.md#effector) of the
[Custodian](../reference/glossary.md#custodian) of the Workspace drives it, and the pod ends with the command. Its
`worktree` must be a branch Worktree that a cut made in this Sandbox, because a path alone does not name the target of a
credential. It runs against one commit of that branch, in a clone of its own, not against the live Worktree:

- By default, the commit is the tip of the branch when the Effect starts. When the Worktree holds changes that the
  program did not see, its output has `dirty: true`.
- With `pin: true`, the commit is the `sha` of the input of the Effect: `{ worktree, sha: "<full commit id>" }`. Use it
  for a commit that a [Gate](../reference/glossary.md#gate) approved.

The Command pod runs the Sandbox Image, or the image of the `effector` option of `workspace()`. Thus that image must
hold the program, and `git`. The pod has the [Size](../reference/glossary.md#size) of the Workspace, and it reaches out
only through the Custodian of the Workspace, with the same [Egress list](../reference/glossary.md#egress-list) as the
Sandbox. Thus the program can send its secret to each host that the list permits.

The program gets the files of the commit in a copy of its own. In that copy, each Git LFS file is its pointer, not its
contents. Thus a program that must read a large file cannot run as a `command` with an Effect secret. Read
[Large files and submodules](../concepts/workspaces.md#large-files-and-submodules).

## Call a URL

`http(definition)` makes one call to a URL. The definition fixes all of the call except what `request` makes:

- `method`: `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE` or `OPTIONS`.
- `url`: `http://` or `https://`, then a literal host. An Effect secret can be only in the path, in a
  [`text`](../reference/authoring-surface/text.md) template:
  `` text`https://api.example.com/bot${secret("<name>")}/send` ``.
- `auth`: the `Authorization` header. Use [`bearer(secret("<name>"))`](../reference/authoring-surface/bearer.md),
  [`basic(user, password)`](../reference/authoring-surface/basic.md), or a `text` that is the full value.
- `headers`: the headers that are the same for each run. Each name is in lower case. A value is a string, a
  `secret("<name>")` or a `text`.
- `input`: the zod schema of the input of the Effect. jr2 parses the input with it before the call.
- `request`: a function of the input. It gives the `path` segments that jr2 adds to the URL, and a `json` or a `text`
  body. It cannot change the host, a header or an Effect secret.
- `timeout`: how long jr2 waits for the answer. The default is `"30s"`. After it, the outcome is `unknown`.
- `maxBody`: how many bytes of a text body the output keeps. The default is 65536.
- `idempotent`: `true` when a second call is safe. The default is `false`. See [Effects](../concepts/effects.md).

To send a file of a Worktree as the body, use [`file(path)`](../reference/authoring-surface/file.md) as `body`. The
input of the Effect names the Worktree, `{ worktree }`, and a cut in this Sandbox must have made it. The path is
relative to that Worktree. In a Workspace with no Repo Slot, the input has no `worktree`, and the path is relative to
`/work`. jr2 sends a file body only with `PUT`, `POST` or `PATCH`.

An `http` Effect runs in the [Instance Effector](../reference/glossary.md#instance-effector). The Effector puts the
value of each Effect secret into the call. The Agent never reads the value. You can invoke an `http` Effect in a Machine
with no Workspace. An `http` Effect with a file body runs in the Effector of the Custodian of its Workspace, so invoke
it in the body of a `workspace()`. The Effector reads the file from the Sandbox through the guest agent. No
[Workspace code](../reference/glossary.md#workspace-code) runs in an Effector.

An Effector is outside each Sandbox, so it makes the call itself, and the host of the `url` needs no entry on an Egress
list. Its dial guard refuses a private address, or an address of the pods and Services of the cluster, unless the `url`
names the host exactly. The guard looks up a name as it is written, with no search list. Thus give a Service of the
cluster its full name, such as `hooks.tools.svc.cluster.local`. For a short name, `jr2 up` warns:
`workflow "<workflow>": http Effect "<slot>": the host "<host>" is a short name of a cluster Service — the dial guard looks a name up as it is written, with no search list, so a call there gets no answer; name its full form, <full name> (ADR-0068, ADR-0084)`.

Each outcome is output for `onDone`. Route on `outcome`
([`HttpOutput`](../reference/authoring-surface/type-httpoutput.md)):

- `response`, with `status`, `headers`, `contentType`, `size` and, for a text body, `body`. A 4xx or 5xx status is a
  `response` too. The example goes to `done` only for a status below 300.
- `unreachable`: the call did not go out.
- `refused`: jr2 or the Effector refused the call, and sent nothing.
- `unknown`: the call can have gone out, but no answer came.

## Give the input from a pick

The input of an Effect is the `input` of the invoke. When a pick of the Agent enters the state, the input can come from
the params of the pick:

- [`fromPick(def)`](../reference/authoring-surface/frompick.md) gives each param of the pick to the key of the same
  name. In the `testing` state, the `file` of `run_test` goes to `arg("file")`.
- `fromPick(def, fill)` adds the keys that `fill` gives. In the `reporting` state, the Agent gives `summary`, and the
  Machine gives `branch`. Thus the Agent cannot choose the branch in the report.
- [`paramsOf(event, def)`](../reference/authoring-surface/paramsof.md) reads the params in a plain `input` function. Use
  it when the Machine changes a param before the Effect gets it.

Each param of a pick that enters an Effect's state must go somewhere: to a key of the Effect's input, to `fill`, or to
the context with `assign`. `createMachine` refuses a param that nothing reads, because the Agent gives it and nothing
uses it. The compiler does not find this error. `jr2 check` and `jr2 up` find it when they load the module. Thus when
you copy `finished` with its `summary` into a Machine that does not send or keep the summary, drop `summary` from the
`input` of the event. [Rules](#rules) gives the text of each refusal.

TypeScript checks the keys of the pick and of `fill` against the input of the Effect. When the Agent's state holds the
Effect, the Agent waits for the answer to its pick. [`answer(fn)`](../reference/authoring-surface/answer.md) sets that
answer. In the `testing` state, the Agent reads one line, or the end of the test output. Without `answer`, it reads the
`CommandOutput` of the command, as JSON.

## What jr2 up shows

Run [`jr2 up`](../reference/cli.md#up). It reads each Effect without running it, and it shows what the Effect runs, and
where. It also shows where each Effect secret goes:

```sh
jr2 up
```

```text
…
effects: workflow "fix-and-report" — what it runs outside itself (ADR-0067)
  cut: worktree — 600s, in the Harness
  test: command ["node","--test","<file>"] — 300s, in the Harness
  report: http POST https://hooks.example.com — 30s, in the Instance Effector, secrets "hook-token"
…
failures: workflow "fix-and-report" — the states that fail the run (ADR-0073)
  fix-and-report.notCut: invokes fail
  fix-and-report.notReported: invokes fail
  fix-and-report.failed: invokes fail
  fix-and-report.lost: invokes fail
…
secret hook-token: an Effect secret in the Instance Effector (fix-and-report/report)
…
```

`<file>` is the `arg("file")` entry. Each time is in seconds. `failures` lists each state that can end the run `failed`.

## Rules

When you call `command()`, it refuses:

- an empty argv: `command(argv): argv is a non-empty list — each entry one argument, never shell text`
- an entry that is not a string or an `arg()`: `command(argv): an argv entry is a string or arg("name"), got <entry>`
- a timeout that is not a positive duration:
  `command: timeout "<timeout>" is not a positive duration (like "90s", "10m", "1h")`
- an `env` name that is not a variable name, or that is `PATH`, `HOME` or `TMPDIR`:
  `command(argv, { env }): "<name>" is not a variable the author sets — PATH, HOME and TMPDIR are the Effector's (ADR-0067)`
- `pin: true` with no Effect secret in `env`:
  ``command(argv, { pin: true }) names no secret in its env: `pin` chooses the commit a credentialed command runs against in the Sandbox Effector, and a command that names no secret runs in the live Worktree (ADR-0067) — name its secret, command(argv, { env: { NAME: secret("x") }, pin: true }), or drop `pin` ``

`workspace()` refuses a body with an invoke that does not say where it works, when it can read the input:
``workspace(): state "<state>": "<slot>" names no `<key>`, and a Workspace with Repo Slots says where each Turn and Effect works: a Worktree, or `cwd: "/work"` for a Turn (ADR-0057)``

When a `command` starts, it refuses:

- a state outside a `workspace()`. With no Effect secret in `env`:
  `command "<slot>" runs in the Harness container of a Workspace, and its state is not inside a workspace() — invoke it from a Workspace's body (ADR-0067)`.
  With one:
  `command "<slot>" runs in the Effector of a Workspace's Custodian, and its state is not inside a workspace() — invoke it from a Workspace's body (ADR-0067)`
- no `worktree` under Repo Slots, with no Effect secret in `env`:
  ``command "<slot>" runs under a Workspace with Repo Slots (<slots>) and its input names no `worktree`: say which, a Worktree that a cut gave or `<slot>/default` ``
- with an Effect secret in `env`, a Workspace with no Repo Slot:
  `command "<slot>" runs under a Workspace with no Repo Slot: a command with an Effect secret runs against one commit of a Repo Slot's branch, and there is none — declare a Repo Slot, or name no secret in its env, and it runs in /work beside the Agent (ADR-0051)`
- an `arg()` with no string in the input. The angle brackets around the name are in the text, and `<type>` is `nothing`
  when the input has no such key:
  `command "<slot>": argv slot <<name>> has no string value in its input (got <type>) — map it in the invoke's input`
- with `pin: true`, an input `sha` that is not a full commit id:
  `command "<slot>" (pin): its input's sha is not a full commit id`

When you call `http()`, it refuses:

- a method that is not in the list:
  `http({ method: "<method>" }): the method is one of GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS`
- a scheme or a host that is not literal:
  ``http({ url }): the url is an http:// or https:// url whose scheme and host are literal — a secret may sit only in its path, after a "/": text`https://api.example.com/bot${secret("tg")}/send` (ADR-0068)``
- an Effect secret after `?` or `#` in the URL:
  ``http({ url }): secret("<name>") sits in the url's query or fragment — a secret may sit only in its path; send it in `auth` or a header instead: headers: { "x-api-key": text`${secret("...")}` } (ADR-0068)``
- a user name or a password in the URL: ``http({ url }): the url carries userinfo — use `auth` ``
- a header name that is not in lower case, or that frames or routes the request, such as `host` or `content-length`:
  `http({ headers }): "<name>" is not a header an Effect sets — a lowercase name that does not frame or route the request (ADR-0068)`
- an `authorization` header beside `auth`: ``http({ headers }): "authorization" is set by `auth` — write one of them``
- a timeout that is not a positive duration: `http: timeout "<timeout>" is not a positive duration (like "30s", "2m")`
- a `maxBody` that is not a positive whole number: `http({ maxBody }): a positive number of bytes`
- a file body with a method other than `PUT`, `POST` or `PATCH`:
  `http({ method: "<method>", body: file(...) }): a file body is sent with PUT, POST, PATCH (ADR-0068)`
- a `body` that is not `file()`:
  ``http({ body }): a body is file(path, { segments?, contentType? }) — json and text come from `request` ``
- a `content-type` header beside the `contentType` of `file()`:
  `http({ headers, body: file(path, { contentType }) }): "content-type" is set by file()'s contentType — write one of them (ADR-0067)`
- a `request` with a file body:
  ``http({ body: file(...), request }): with a file body the run's part is file()'s — its path, from the input if it must be, and its `segments` — so write no `request` (ADR-0068)``
- a URL whose host is not a host: `http({ url }): "<scheme>://<host>" is not a host`

When an `http` Effect starts, it refuses an input that its `input` schema does not accept. The Effect takes its
`onError` route, and each problem is `<path>: <message>`, with `; ` between them:
`http "<slot>": its input does not match the definition's input schema — <path>: <message>`. With a file body, the text
ends after `input schema`.

An `http` Effect with a file body runs in the Effector of the Custodian of its Workspace. When it starts, it refuses:

- a state outside a `workspace()`:
  `http "<slot>" runs in the Effector of a Workspace's Custodian, and its state is not inside a workspace() — invoke it from a Workspace's body (ADR-0067)`
- no `worktree` under Repo Slots:
  ``http "<slot>" reads a Worktree file, under a Workspace with Repo Slots, and its input names no `worktree` ``

A bad `worktree` is output, because a word of a run can cause it. An `http` Effect with a file body settles `refused`. A
`command` settles `exited` with code 127, with the reason in `tail`. A credentialed `command` and a file body need a
cut: `no cut made <path> in this Sandbox: cut it with worktree()`

When you call `secret()`, `bearer()` or `text`, they refuse:

- an Effect secret name with characters other than letters, digits, `.`, `_` and `-`, or that starts with `.`:
  `secret("<name>"): a secret's name is letters, digits, ".", "_" and "-", and does not start with "." — it is the file the Effector reads it from (ADR-0068)`
- a `bearer()` value that is not a `secret()`: `bearer(…) takes a secret("name")`
- a `text` value that is not a `secret()` or a string: ``text`…`: a value is a secret("name") or a string, got <value>``

`createMachine` refuses:

- an Effect that you write directly in an `invoke`:
  `machine "<id>": state "<state>" invokes an Effect inline — a Part is a key of actors, so it has a name that the ledger, the report and customize() share: actors: { <name>: <kind>(...) }, then invoke: { src: "<name>" }`
- a param of a pick that reaches no key of the Effect's input, and that nothing else reads:
  ``machine "<id>": pick "<pick>" enters state "<state>" (Effect "<slot>") with fromPick: "<param>" is no key of the Effect's input (<keys>), and nothing else reads it — the Agent supplies it and it reaches nothing; name an argv slot for it, read it in `fill`, store it with assign, or drop it from the def``
- a key that `fill` sets and that is also a param of the pick:
  ``machine "<id>": pick "<pick>" enters state "<state>" (Effect "<slot>"): `fill` sets "<param>", which is also a param of the pick — the Machine's value wins and the Agent's is dropped; rename one, or drop it from the def``
- a `fromPick` in a state that a different event enters:
  `machine "<id>": state "<state>" (Effect "<slot>") reads the params of pick "<pick>" but is entered on "<event>" — that event does not carry them`
- a param of a pick that enters an Effect's state with no `fromPick`, when nothing reads it:
  `machine "<id>": pick "<pick>" enters state "<state>" (Effect "<slot>"), which never reads "<param>": the Agent supplies it and nothing uses it — map it in an invoke's input, store it with assign, or drop it from the def`

[`paramsOf()`](../reference/authoring-surface/paramsof.md) refuses an event that is not the pick:
`state entered by "<event>", but its input reads the params of pick "<pick>"`

`jr2 up` refuses:

- a `command` with an Effect secret in a Workspace with no Repo Slot:
  `workflow "<workflow>": command "<slot>" runs in Workspace of workflow "<workflow>", which has no Repo Slot: a command with an Effect secret runs against one commit of a Repo Slot's branch, and there is none — declare a Repo Slot, or name no secret in its env, and it runs in /work beside the Agent (ADR-0051)`
- an Effect secret that the `secrets` list does not have:
  ``workflow "<workflow>": the <kind> Effect "<slot>" names secret("<name>"), which the `secrets` list does not hold — add it: secrets: [{ name: "<name>", value: process.env.<NAME> }] (ADR-0068)``
- an Effect secret with no value, for example when `HOOK_TOKEN` is not in `.env`. `<name>` is the `name` of the entry,
  such as `hook-token`. Set the variable that `process.env` reads, such as `HOOK_TOKEN`:
  `secrets[<i>] needs exactly one of value or valueFrom — <name> has neither, which is what an unset .env variable reads as: set <name> in .env, or reference a Secret with valueFrom: { secretKeyRef: { name, key } } (ADR-0059)`
- in an `http` whose body is a Worktree file, a header that holds a secret in a form that the Custodian cannot swap (a
  Basic user from a secret, text on both sides of the secret, or a scheme that is not in the list):
  `workflow "<workflow>": the http Effect "<slot>" runs in Workspace of workflow "<workflow>", and its <header> header holds secret("<name>") in a form the Custodian cannot swap: the Custodian holds a Sandbox Effector's header secret, and swaps its Stand-in when the header is the secret alone, a scheme, one space and the secret, where the scheme is "Bearer", "Token", "ApiKey", "Bot" or "SSWS" in any case, or a Basic pair whose user is text and whose password is the secret (ADR-0068, ADR-0059)`
- in an `http` whose body is a Worktree file, a header secret toward `http://` on a port other than 80, or toward
  `https://` on port 80:
  `workflow "<workflow>": the http Effect "<slot>" runs in Workspace of workflow "<workflow>", and its <header> header holds secret("<name>"), which the Custodian holds, toward <scheme>://<host>:<port>: the Custodian reads plain HTTP on port 80 alone and ends TLS on each other port of a host it holds a secret for, so this call cannot work. Use https on a port other than 80, or http on port 80 (ADR-0068, ADR-0084)`
- in an `http` whose body is a Worktree file, a header secret that a credentialed `command` or a url's path of the same
  Workspace also names. Name two secrets:
  `workflow "<workflow>": the http Effect "<slot>" runs in Workspace of workflow "<workflow>", and secret("<name>") rides its <header> header, where the Custodian holds it, and the command "<slot>", where the Sandbox Effector holds its value: one file cannot hold both. Name two secrets (ADR-0068)`.
  When a url's path holds the secret, the text says `the url of "<slot>"` in place of `the command "<slot>"`.
- in an `http` whose body is a Worktree file, a header secret whose name is too long for the Custodian. Use a shorter
  name:
  `workflow "<workflow>": the http Effect "<slot>" runs in Workspace of workflow "<workflow>", and the name of secret("<name>") is too long for the Custodian, which holds it: the binding name "effector_" + the name, where each character other than a letter or a digit takes three, may have at most 128 characters. Use a shorter name (ADR-0068)`
- an Effect secret with a value shorter than 8 characters:
  `secrets[<i>] (<name>) is an Effect secret shorter than 8 characters — the Effector replaces every match of a secret in what it returns, and a value this short would match ordinary text. Use the whole credential; the value itself is not shown (ADR-0068)`

## Read next

- [Effects](../concepts/effects.md): the kinds of Effect, where each runs, and at most once.
- [Secrets and trust](../concepts/secrets-and-trust.md): who holds an Effect secret.
- [The Menu](../concepts/the-menu.md): how a pick waits for its answer.
- [Push and sign a branch](push-and-sign-a-branch.md): the `push` Effect.
- [Cut a Worktree](cut-a-worktree.md): the Worktree that a `command` runs in, and the removal of a Worktree.
- Reference: [`command`](../reference/authoring-surface/command.md),
  [`CommandOptions`](../reference/authoring-surface/type-commandoptions.md),
  [`http`](../reference/authoring-surface/http.md), [`secret`](../reference/authoring-surface/secret.md),
  [`fromPick`](../reference/authoring-surface/frompick.md) and [`answer`](../reference/authoring-surface/answer.md).
- [ADR-0067](../reference/decisions/0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md):
  an Effect is an actor slot, and runs at most once unless marked idempotent.
- [ADR-0068](../reference/decisions/0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md): an
  Effector holds the secrets of an Effect, and proves its key on its wire.
