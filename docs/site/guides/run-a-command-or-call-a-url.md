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
fills, whatever its characters. When one program is not sufficient, write a [Script](../reference/glossary.md#script)
with [`script()`](../reference/authoring-surface/script.md), and not a shell string or a program in the image. A Script
is a function of the Workflow that starts programs and decides on what they give. See [Run a Script](run-a-script.md).

The options:

- `timeout`: how long the program can run, such as `"90s"`, `"10m"` or `"1h"`. The default is `"1h"`. After it, jr2
  kills the process group, and the outcome is `timeout`.
- `tail`: how many characters of the end of `stdout`, and of the end of `stderr`, the Machine gets. The default is 4096,
  and the most is 65536. The feed of the run gets the full text of both while the program runs, in the Sandbox and in a
  Command pod. `jr2 watch <run id> --output` prints it. See
  [Print what the Effects write](watch-a-run.md#print-what-the-effects-write). `0` keeps neither, and the feed gets no
  text of the program: the output and the feed then say only how the program ended. Only an `output` schema still gives
  something of `stdout` (see [Get a typed value](#get-a-typed-value)).
- `env`: plain environment variables. Each value is a string of the definition, or the path of a file (see
  [Give a command its files](#give-a-command-its-files)). A value never comes from the input. For a value of the run,
  use `arg()` in the argv.
- `stdin`: a string of the definition that the program reads on its stdin.
- `output`: a zod schema of `stdout` as JSON. See [Get a typed value](#get-a-typed-value).
- `secrets`, `pin`, `files`, `worktree: false` and `idempotent`: see
  [Use an Effect secret in a command](#use-an-effect-secret-in-a-command) and the sections after it.

The input of the Effect says where the program runs. Under [Repo Slots](../reference/glossary.md#repo-slot), `worktree`
is required: the path of a Worktree that a cut made, or `/work/<slot>/default`. The program starts in the root of that
folder. In a Workspace with no Repo Slot, it starts in `/work`, the folder that the steps of the Workspace share (see
[Workspaces](../concepts/workspaces.md#a-workspace-with-no-repo)). To run it in a subfolder, give the path as an
argument, such as `["node", "--test", "<dir>/test/*.test.js"]`. A program that must start in the subfolder needs a
Script, whose `$` has the option `cwd`. A Script names no secret, so a program that needs an Effect secret stays a
`command`. Give it the folder with an option of its own, such as `["npm", "--prefix", "<dir>", "run", "release"]`. When
the program has no such option, use a shell in the argv: `["sh", "-c", "cd <dir> && <program>"]`.

A `command` with no Effect secret, no `pin` and no `files` runs in the [Sandbox](../reference/glossary.md#sandbox),
beside the [Working tools](../reference/glossary.md#working-tools) of the Agent: the
[Harness](../reference/glossary.md#harness) starts it there through the
[guest agent](../reference/glossary.md#guest-agent), as it starts the programs of the Agent. It uses the tools of the
[Sandbox Image](../reference/glossary.md#sandbox-image). Thus invoke it in the body of a
[`workspace()`](../reference/authoring-surface/workspace.md).

Each outcome is output for `onDone`, also a failure
([`CommandOutput`](../reference/authoring-surface/type-commandoutput.md)). Each one but `unknown` has `stdout` and
`stderr`, the end of what the program wrote to each:

- `exited`, with `code`. A test that fails is `exited` with a `code` that is not 0. A program that jr2 could not start
  is `exited` with code 127, and `stderr` gives the reason, also with `tail: 0`. Causes are a program that the container
  does not have, and a bad `worktree`. A bad path does not add an outcome.
- `timeout`.
- `killed`, with `signal`.
- `unknown`, with `reason`: jr2 cannot tell what the program did. jr2 does not run it again.
- `invalid`, with `reason`: only with an `output` schema. The program exited with code 0, but the schema does not accept
  what it printed.

[`passed(output)`](../reference/authoring-surface/passed.md) is true for `exited` with code 0. Use it as the guard, as
the example does. [`faultOf(output)`](../reference/authoring-surface/faultof.md) gives the reason in words when `passed`
is false: the exit code, and the end of `stderr`. Some programs, such as `node --test`, print their failures on
`stdout`. For such a program, give the Agent `stdout` too, as the example does.

## Use an Effect secret in a command

The next Workflow has no Agent. It releases a commit that a person approved, and each of its commands uses one of the
options of this section and of the next ones. Save it as `workflows/release.ts`:

<<< @/examples/guides/run-a-command-or-call-a-url/release.ts

It names the Effect secrets `npm-token`, `github-token` and `files-token`. Add an entry for each one to the `secrets`
list of `jr2.config.ts`, as for `hook-token`. The Sandbox Image must have `gh`: see
[Add tools to the Sandbox](add-tools-to-the-sandbox.md).

A program that needs a credential gets it from the `secrets` option. Each key is the name of an environment variable,
and each value is an Effect secret, for example `secrets: { GH_TOKEN: secret("github-token") }`.
[`secret("<name>")`](../reference/authoring-surface/secret.md) gives the value. `secret("<name>").path` gives the path
of a file that holds the value.

A `command` with an Effect secret does not run beside the Agent. It runs in a
[Command pod](../reference/glossary.md#command-pod): a pod of its own, which holds only the secrets that the command
names, and which the Agent cannot reach. The [Effector](../reference/glossary.md#effector) of the
[Custodian](../reference/glossary.md#custodian) of the Workspace drives it, and the pod ends with the command. The other
options say what the pod holds:

| The options            | The program starts in                                                    |
| ---------------------- | ------------------------------------------------------------------------ |
| `secrets` alone        | A clone of the tip of the branch of the Worktree, when the Effect starts |
| `pin: true`            | A clean clone of the commit that the input names                         |
| `files`, with no `pin` | A folder that holds the files alone                                      |
| `worktree: false`      | An empty folder, or one with the text files of `files`                   |

Without `worktree: false`, `worktree` must be a Worktree that a cut made in this Sandbox, because a path alone does not
name the target of a credential. A clone needs a Worktree with a branch. When the Worktree holds changes that the clone
does not have, the output has `dirty: true`.

The Command pod runs the Sandbox Image, or the image of the `effector` option of `workspace()`:
`effector: { image: "<image>" }`. No command states an image of its own. Thus that image must hold each program, and
`git`. The pod has the [Size](../reference/glossary.md#size) of the Workspace, and it reaches out only through the
Custodian of the Workspace, with the same [Egress list](../reference/glossary.md#egress-list) as the Sandbox. Thus the
program can send its secret to each host that the list permits.

When the program runs a file of the commit, such as `npm publish`, `make release` or `./scripts/deploy.sh`, that file
gets the secret, and the Agent wrote it. The file can write the secret in a changed form that the Effector does not
remove. The output gives it to the Machine, and so to an Agent, and the feed of the run gives it to each Caller with
`read` on the Workflow. For such a command, set `tail: 0`: the output and the feed then say how the program ended, and
have nothing that it wrote. Without `tail: 0`, the Effector writes `[secret:<name>]` in both, in the place of each
secret that it finds. Read [Secrets and trust](../concepts/secrets-and-trust.md#effect-secrets).

In a clone, each Git LFS file is its pointer, not its contents. When a program must read a large file, name the file in
`files`. Read [Large files and submodules](../concepts/workspaces.md#large-files-and-submodules).

A `command` in a Command pod starts at most one time. When jr2 loses it, the outcome is `unknown`. With
`idempotent: true`, jr2 starts it again in a new pod. Write it only when a second start is safe. It needs `pin: true`,
`worktree: false` or `files`, and a `sha256` on each file of the Worktree, so that the second start runs the same bytes.

## Run a command on an approved commit

An Agent can change its folder after a person approved its work. With `pin: true`, the commit is the `sha` of the input
of the Effect, `{ worktree, sha: "<full commit id>" }`, such as a commit that a [Gate](../reference/glossary.md#gate)
approved. The program needs no secret. It runs in a Command pod, so it finds no file that the commit does not have:

<<< @/examples/guides/run-a-command-or-call-a-url/release.ts#pin

Use it for tests that decide if a branch goes out. The clone has no installed packages. When a program needs them, use a
Script with `pin: true` in place of the `command`: it starts `npm ci`, and then the tests, on one clone. See
[Verify a commit before a write](run-a-script.md#verify-a-commit-before-a-write). A program that needs a secret stays a
`command`, because a Script names no secret.

## Give a command its files

`files` is a list of 1 to 64 files that jr2 puts in the Command pod. `to` is the name of the file in the pod, and
[`fileAt("<to>")`](../reference/authoring-surface/fileat.md) in the argv or in `env` gives its path. A file is one of
two:

- `{ to, from, sha256 }`: a file of the Worktree. In a Workspace with no Repo Slot, `from` is relative to `/work`. An
  `arg("name")` in `from` or in `sha256` takes the value from the input.
- `{ to, text }`: a text of the definition. With a [`text`](../reference/authoring-surface/text.md) template it can hold
  an Effect secret, for a program that reads its credential from a config file.

`sha256` is the expected hash of the file: 64 hex characters in lower case. When the file has a different one, jr2
starts nothing, and the output is `exited` with code 127. Take the hash from a place apart from the Sandbox, such as the
input of the run or the reply of a person at a Gate. A hash that a program of the Sandbox made proves nothing. In the
output, `files` gives the `sha256` of each file of the Worktree that the program got.

With no `pin`, the pod holds the files and no commit:

<<< @/examples/guides/run-a-command-or-call-a-url/release.ts#files

With `pin: true`, the files are in a folder beside the clone. A text file with a secret puts the command in a Command
pod as `secrets` does. Set `tail: 0` then: a program can print its config in a form that the Effector does not remove.

<<< @/examples/guides/run-a-command-or-call-a-url/release.ts#secrets

A hash does not tell which commit a file was built from. To publish a file that a program builds, build and publish it
in one command with `pin: true`.

## Run a command with no Worktree

A program that needs no file of the Workspace, such as one that starts a deployment, takes `worktree: false`. Its input
then has no `worktree`, and it starts in an empty folder of a Command pod:

<<< @/examples/guides/run-a-command-or-call-a-url/release.ts#no-worktree

## Get a typed value

When a program prints JSON, give its schema as `output`. jr2 parses all of `stdout`, up to 1 MiB, before `tail` cuts it:

<<< @/examples/guides/run-a-command-or-call-a-url/release.ts#output

With exit code 0, the output then has `value`, with the type of the schema, in place of `stdout`.
[`returnedOf(output)`](../reference/authoring-surface/returnedof.md) reads it in the `assign`. When `stdout` is not
JSON, or the schema does not accept it, the outcome is `invalid`, and `passed` is false:

<<< @/examples/guides/run-a-command-or-call-a-url/release.ts#reading

The `reason` of `invalid` tells why, and it can quote a part of `stdout`. With `tail: 0`, the output and the feed of the
run still have the `value`, or that `reason`.

An `http` Effect takes `output` too, for a body that is JSON. A `command` with an Effect secret takes no `output`.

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
- `request`: a function of the input. It gives the `path` segments that jr2 adds to the URL, the `query` parameters, and
  a `json` or a `text` body. jr2 encodes each segment and each parameter. It cannot change the host, a header or an
  Effect secret.
- `output`: a zod schema of the body as JSON, for a status of 200 to 299.
- `timeout`: how long jr2 waits for the answer. The default is `"30s"`. After it, the outcome is `unknown`.
- `maxBody`: how many bytes of a text body the output keeps. The default is 65536, and 1048576 (1 MiB) with an `output`
  schema. The most is 16777216 (16 MiB).
- `idempotent`: `true` when a second call is safe. The default is `false`. See
  [Effects](../concepts/effects.md#at-most-once).
- `reads`: `true` on a `POST` that changes nothing, such as a search. It includes `idempotent`. jr2 does not check it.

This Workflow reads one issue and searches for its duplicates. Save it as `workflows/find-a-duplicate.ts`, and add an
entry for `tracker-token` to the `secrets` list:

<<< @/examples/guides/run-a-command-or-call-a-url/find-a-duplicate.ts

Each call that changes something, such as a comment, has a state of its own, and no `reads`. See
[Why a write is a state](../concepts/effects.md#why-a-write-is-a-state).

To send a file of a Worktree as the body, use [`file(path)`](../reference/authoring-surface/file.md) as `body`. The
input of the Effect names the Worktree, `{ worktree }`, and a cut in this Sandbox must have made it. The path is
relative to that Worktree. In a Workspace with no Repo Slot, the input has no `worktree`, and the path is relative to
`/work`. jr2 sends a file body only with `PUT`, `POST` or `PATCH`.

With `sha256`, jr2 sends the file only when it has that hash. It is a string, or a function of the input. When the hash
is different or is missing, the outcome is `refused`, and jr2 sends nothing. The output has the `sha256` of the bytes
that jr2 sent:

<<< @/examples/guides/run-a-command-or-call-a-url/release.ts#upload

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

Each outcome is output for `onDone`. Use `passed` as the guard, or route on `outcome`
([`HttpOutput`](../reference/authoring-surface/type-httpoutput.md)):

- `response`, with `status`, `headers`, `contentType`, `size` and, for a text body, `body`. A 4xx or 5xx status is a
  `response` too, and `passed` is true only for a status of 200 to 299. With an `output` schema, a good answer has
  `value` in place of `body`.
- `invalid`, with `status`, `headers` and `reason`: only with an `output` schema. The status is 200 to 299, but the body
  is not JSON, or it is longer than `maxBody`, or the schema does not accept it. The call went out.
- `unreachable`: the call did not go out.
- `refused`: jr2 or the Effector refused the call, and sent nothing. For example, a path segment is empty, or has a part
  `.` or `..`, or a `query` parameter is in the `url` already.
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
where. It also shows where each Effect secret goes. For `fix-and-report.ts`:

```sh
jr2 up
```

```text
…
effects: workflow "fix-and-report" — what it runs outside itself (ADR-0067)
  cut: worktree — 600s, in the Sandbox
  test: command ["node","--test","<file>"] — 300s, in the Sandbox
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

The line of a command in a Command pod says why it runs there. For `release.ts`:

<!-- output: not run -->

```text
…
effects: workflow "release" — what it runs outside itself (ADR-0067)
  cut: worktree — 600s, in the Sandbox
  test: command ["node","--test"] — 900s, in a Command pod, pinned, no secret
  readManifest: command ["npm","pkg","get","name","version"] — 3600s, in a Command pod, pinned, no secret
  publish: command ["npm","publish","--ignore-scripts","--userconfig","<file npmrc>"] — 3600s, in a Command pod, pinned, files "npmrc", secrets "npm-token"
  announce: command ["gh","release","create","<tag>","--repo","<you>/app","--notes-file","<file NOTES.md>"] — 3600s, in a Command pod, files "NOTES.md", secrets "github-token"
  store: http PUT https://files.example.com — 30s, in the Workspace's Effector, a Worktree file as its body, secrets "files-token"
  deploy: command ["gh","workflow","run","deploy.yml","--repo","<you>/app","--ref","<tag>"] — 3600s, in a Command pod, with no Worktree, secrets "github-token"
…
```

`<file npmrc>` is the `fileAt("npmrc")` entry.

## Rules

When you call `command()`, it refuses an argv or a value that is not legal:

- an empty argv: `command(argv): argv is a non-empty list — each entry one argument, never shell text`
- an entry of another kind: `command(argv): an argv entry is a string, arg("name") or fileAt("name"), got <entry>`
- an empty program name: `command(argv): argv[0] names the program, and it is empty`
- a file as the program. Give it to an interpreter of the image, such as `["sh", fileAt("<to>")]`:
  ``command(argv): argv[0] is fileAt("<to>"), and the program is one of the image, never a file of `files` (ADR-0068)``
- a `fileAt()` that names no file: ``command: fileAt("<to>") names no `to` of its `files` (ADR-0068)``
- a timeout that is not a positive duration:
  `command: timeout "<timeout>" is not a positive duration (like "90s", "10m", "1h")`
- a `tail` that is not legal: `command: tail is a whole number from 0 to 65536, got <tail>`
- a `stdin` that is not a string: `command: stdin is a string of the definition, never a value of the input (ADR-0067)`

It refuses a variable of `env` or `secrets`. In the first two texts, `<option>` is `env` or `secrets`:

- a name that is not a variable name: `command: <option>: "<name>" is not the name of a variable`
- a name that jr2 sets:
  `command: <option>: <name> is not a variable that an author sets — PATH, HOME and TMPDIR are jr2's (ADR-0067)`
- one name in both: ``command: <name> is in `env` and in `secrets` ``
- a value from the input:
  `command: env: <name> is an arg(), and a variable never comes from the input (ADR-0067) — pass it in argv`
- a secret in `env`:
  ``command: env: <name> is a secret, and `env` takes plain values — write it in `secrets` (ADR-0067)``
- another value in `env`: `command: env: <name> is a string or fileAt("name")`
- a plain value in `secrets`:
  ``command: secrets: <name> is secret("x") or secret("x").path — a plain value goes in `env` ``

It refuses a list of `files` that is not legal:

- a list with no file, or with more than 64: `command: files is a list of 1 to 64 files`
- a `to` that is not a literal: ``command: files: `to` is a literal, and each file has one (ADR-0068)``
- a `to` that leaves the folder: `command: files: "<to>" is not a relative path with no "." and no ".." part`
- two files of one name: ``command: files: "<to>" is the `to` of two files``
- a key that a file does not have: `command: files: "<to>" has a key "<key>", which no file has`
- both `from` and `text`, or none: ``command: files: "<to>" has one of `from` and `text` ``
- a `from` that leaves the Worktree:
  ``command: files: "<to>": `from` is a path beneath the Worktree, with no "." and no ".." part, or arg("name")``
- a `sha256` of another form:
  ``command: files: "<to>": `sha256` is 64 lowercase hex characters or arg("name"), got <value>``
- a `sha256` on a text: ``command: files: "<to>" is a text, and only a `from` file has a `sha256` ``
- a text that is too long or of another kind:
  ``command: files: "<to>": `text` is a string or a text`…` of at most 1 MiB``
- an Open secret in a text:
  ``command: files: "<to>" holds secret(open): an Open secret of a command goes in `secrets` (ADR-0054)``

It refuses options that do not agree:

- `pin: true` with a file of the Worktree that has no `sha256`:
  ``command: `pin: true` runs an approved commit, and files: "<to>" is the Agent's file and names no `sha256` (ADR-0068) — name its expected `sha256` ``
- `worktree` with a value other than `false`:
  ``command: the option `worktree` is `false` or absent: the input names the Worktree (ADR-0067)``
- `worktree: false` with `pin: true`:
  ``command: `worktree: false` starts in an empty folder, and `pin: true` on a commit — write one of them``
- `worktree: false` with a file of the Worktree:
  ``command: `worktree: false` names no Worktree, and files: "<to>" is read `from` one``
- `worktree: false` with no secret and no `files`:
  ``command: `worktree: false` is for a command in a Command pod, and this one names no secret and no `files`, so it runs in the Sandbox (ADR-0067) — drop `worktree: false` ``
- an `output` schema with an Effect secret:
  ``command: an `output` schema takes no command with a secret: its `value` can hold the secret in a form that no scrub finds (ADR-0067) — route on the exit code, or give the program no secret``
- `idempotent: true` in the Sandbox:
  ``command: `idempotent: true` is for a command in a Command pod whose bytes are fixed, and this one runs in the Sandbox, where it starts at most one time (ADR-0067) — drop it, or name its commit with `pin: true` ``
- `idempotent: true` on the tip of a branch:
  ``command: `idempotent: true` needs fixed bytes, and this command runs on the tip of a branch, which moves (ADR-0067) — name the commit with `pin: true`, or write `worktree: false` or `files` ``
- `idempotent: true` with a file that has no `sha256`:
  ``command: `idempotent: true` needs fixed bytes, and files: "<to>" names no `sha256` (ADR-0067)``

`workspace()` refuses a body with an invoke that does not say where it works, when it can read the input:
``workspace(): state "<state>": "<slot>" names no `<key>`, and a Workspace with Repo Slots says where each Turn and Effect works: a Worktree, or `cwd: "/work"` for a Turn (ADR-0057)``

When a `command` starts, it refuses:

- a state outside a `workspace()`. For a command in the Sandbox:
  `command "<slot>" runs in the Sandbox of a Workspace, and its state is not inside a workspace() — invoke it from a Workspace's body (ADR-0067)`.
  For a command in a Command pod:
  `command "<slot>" runs in the Effector of a Workspace's Custodian, and its state is not inside a workspace() — invoke it from a Workspace's body (ADR-0067)`
- no `worktree` under Repo Slots, for a command in the Sandbox:
  ``command "<slot>" runs under a Workspace with Repo Slots (<slots>) and its input names no `worktree`: say which, a Worktree that a cut gave or `<slot>/default` ``.
  For a command in a Command pod:
  ``command "<slot>" runs under a Workspace with Repo Slots (<slots>) and its input names no `worktree`: say which, a Worktree that a cut gave (ADR-0067)``
- a command that runs on a commit, in a Workspace with no Repo Slot. `<why>` is the text that `jr2 up` gives below:
  `command "<slot>" runs under a Workspace with no Repo Slot: <why> (ADR-0051)`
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
- a `maxBody` that is not a positive whole number, or is more than 16 MiB:
  `http({ maxBody }): a positive number of bytes, at most 16777216 (16 MiB)`
- a file body with a method other than `PUT`, `POST` or `PATCH`:
  `http({ method: "<method>", body: file(...) }): a file body is sent with PUT, POST, PATCH (ADR-0068)`
- a `body` that is not `file()`:
  ``http({ body }): a body is file(path, { segments?, contentType?, sha256? }) — json and text come from `request` ``
- a `content-type` header beside the `contentType` of `file()`:
  `http({ headers, body: file(path, { contentType }) }): "content-type" is set by file()'s contentType — write one of them (ADR-0067)`
- a `request` with a file body:
  ``http({ body: file(...), request }): with a file body the run's part is file()'s — its path, from the input if it must be, and its `segments` — so write no `request` (ADR-0068)``
- `reads` on another method than `POST`:
  ``http({ method: "<method>", reads }): `reads` is for a POST that changes nothing — a GET or a HEAD that is safe to send again is `idempotent: true`, and another method is a write (ADR-0067)``
- `reads: true` beside `idempotent: false`:
  ``http({ reads }): `reads: true` says that the call changes nothing, so it is safe to send again — do not write `idempotent: false` beside it (ADR-0067)``
- a URL whose host is not a host: `http({ url }): "<scheme>://<host>" is not a host`

When you call `file()`, it refuses:

- a path that is not a string or a function:
  `file(path): the path is a string, or a function of the Effect's input that returns one`
- a `sha256` with no value:
  `file(path, { sha256 }): the expected sha256 is a string, or a function of the Effect's input that returns one — leave the key out to expect none`

`command()` and `http()` refuse an `output` that is not a zod schema: ``command({ output }): `output` is a zod schema``
and ``http({ output }): `output` is a zod schema``.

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
`command` settles `exited` with code 127, with the reason in `stderr`. A `command` on a commit and a file body need a
cut: `no cut made <path> in this Sandbox: cut it with worktree()`

When you call `secret()`, `bearer()` or `text`, they refuse:

- an Effect secret name with characters other than letters, digits, `.`, `_` and `-`, or that starts with `.`:
  `secret("<name>"): a secret's name is letters, digits, ".", "_" and "-", and does not start with "." — it is the file the Effector reads it from (ADR-0068)`
- a `bearer()` value that is not a `secret()`: `bearer(…) takes a secret("name")`
- a `text` value that is not a `secret()` or a string: ``text`…`: a value is a secret("name") or a string, got <value>``

`createMachine` refuses:

- an `onDone` of an Effect whose last arm has a guard. Give the last arm no guard, as the example does:
  `machine "<id>": state "<state>" (Effect "<slot>") has an onDone with no unguarded last arm — an Effect's outcomes are open, and an output that no arm matches holds the run in that state with no fault: add a last arm with no guard, as onDone: [..., { target: "<the state that handles the rest>" }] (ADR-0075)`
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

- a `command` that runs on a commit, in a Workspace with no Repo Slot:
  `workflow "<workflow>": command "<slot>" runs in Workspace of workflow "<workflow>", which has no Repo Slot: <why> (ADR-0051)`.
  With `pin: true`, `<why>` is
  ``a command with `pin: true` runs against one commit of a Repo Slot, and there is none — declare one: repos: { app: "<url>" }``.
  With a secret and no `pin`, it is
  ``a command with an Effect secret runs against one commit of a Repo Slot's branch, and there is none — write `worktree: false`, and it starts in an empty folder, or name the files of /work that it reads in `files`, or declare a Repo Slot``
- a Script with a `pin`, in a Workspace with no Repo Slot:
  ``workflow "<workflow>": script "<slot>" runs in a Workspace that has no Repo Slot: a Script with `pin: true` runs against one commit of a Repo Slot, and there is none — declare one: repos: { app: "<url>" } (ADR-0051, ADR-0090)``
- more than 64 commands and Scripts of one Workspace that run in a Command pod:
  ``workflow "<workflow>": the Workspace has <n> commands and Scripts that run in a Command pod, and the most is 64. Each command with a secret, a `pin` or `files` runs in one, and the programs of each Script with a `pin`: put some of them in another workspace(), or run them in the Sandbox (ADR-0068, ADR-0090)``
- a command, or a Script with a `pin`, with a timeout that is too long. `<kind>` is `command` or `script`:
  ``workflow "<workflow>": the <kind> "<slot>" runs in a Command pod with a timeout of <n> s, and the longest is 604500 s (7 days less 5 minutes). Give it a shorter `timeout` (ADR-0068)``
- an Effect secret that the `secrets` list does not have:
  ``workflow "<workflow>": the <kind> Effect "<slot>" names secret("<name>"), which the `secrets` list does not hold — add it: secrets: [{ name: "<name>", value: process.env.<NAME> }] (ADR-0068)``
- an Effect secret with no value, for example when `HOOK_TOKEN` is not in `.env`. `<name>` is the `name` of the entry,
  such as `hook-token`. Set the variable that `process.env` reads, such as `HOOK_TOKEN`:
  `secrets[<i>] needs exactly one of value or valueFrom — <name> has neither, which is what an unset .env variable reads as: set <name> in .env, or reference a Secret with valueFrom: { secretKeyRef: { name, key } } (ADR-0059)`
- an Effect secret with a value shorter than 8 characters:
  `secrets[<i>] (<name>) is an Effect secret shorter than 8 characters — the Effector replaces every match of a secret in what it returns, and a value this short would match ordinary text. Use the whole credential; the value itself is not shown (ADR-0068)`

## Read next

- [Effects](../concepts/effects.md): the kinds of Effect, where each runs, and at most once.
- [Secrets and trust](../concepts/secrets-and-trust.md): who holds an Effect secret.
- [The Menu](../concepts/the-menu.md): how a pick waits for its answer.
- [Run a Script](run-a-script.md): more than one program, and the logic between them.
- [Read with a Query](read-with-a-query.md): more than one call that reads, and the logic between them.
- [Push and sign a branch](push-and-sign-a-branch.md): the `push` Effect.
- [Cut a Worktree](cut-a-worktree.md): the Worktree that a `command` runs in, and the removal of a Worktree.
- Reference: [`command`](../reference/authoring-surface/command.md),
  [`CommandOptions`](../reference/authoring-surface/type-commandoptions.md),
  [`fileAt`](../reference/authoring-surface/fileat.md), [`http`](../reference/authoring-surface/http.md),
  [`file`](../reference/authoring-surface/file.md), [`passed`](../reference/authoring-surface/passed.md),
  [`returnedOf`](../reference/authoring-surface/returnedof.md), [`faultOf`](../reference/authoring-surface/faultof.md),
  [`secret`](../reference/authoring-surface/secret.md), [`fromPick`](../reference/authoring-surface/frompick.md) and
  [`answer`](../reference/authoring-surface/answer.md).
- [ADR-0067](../reference/decisions/0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md):
  an Effect is an actor slot, and runs at most once unless marked idempotent.
- [ADR-0068](../reference/decisions/0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md): an
  Effector holds the secrets of an Effect, and proves its key on its wire.
