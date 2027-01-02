---
title: Run a Script
description: Start many programs in the Sandbox from one function, and give one typed value to the Machine.
---

Write a function in your [Workflow](../reference/glossary.md#workflow) that starts programs in the
[Sandbox](../reference/glossary.md#sandbox), decides, and gives one typed value to the
[Machine](../reference/glossary.md#machine).

A [Script](../reference/glossary.md#script) is an [Effect](../reference/glossary.md#effect), as a
[`command`](../reference/authoring-surface/command.md) is. Use a `command` for one program. Use a Script when the
Workflow needs more than one program, or a decision between two programs. A Script makes no call and no write outside:
[The three places of a Workflow's logic](../concepts/effects.md#the-three-places-of-a-workflows-logic) tells where a
call goes.

This Workflow installs the packages of a branch with pnpm, then runs three scripts of its `package.json` at one time.
When one of them fails, the run ends `failed` with a report. Save the file as `workflows/verify.ts` in your
[Instance](../reference/glossary.md#instance):

<<< @/examples/guides/run-a-script/workflows/verify.ts

Write your GitHub user name in place of `<you>`. Your [Repo](../reference/glossary.md#repo) has the scripts `typecheck`,
`lint` and `test` in its `package.json`. The [Sandbox Image](../reference/glossary.md#sandbox-image) must have pnpm: see
[Add tools to the Sandbox](add-tools-to-the-sandbox.md). `egress` permits the registry of the packages.

The state `verifying` has three arms. The first two read the value of the function: green, or not green. The last one,
with no guard, gets each outcome with no value.

## The options

`script(fn, options)` takes the function first. The options:

- `output`: the zod schema of the value that the function returns. It is required. The value goes to the Machine as
  JSON, and it has at most 1 MiB. A function always returns a value.
- `input`: the zod schema of the input, a `z.object`. The state gives what the schema reads, and the function gets what
  the schema gives, as JSON. With no schema, the function gets `{}`, and none of the other keys that the state gives.
  The state also gives the `worktree`, beside the input of the schema. Do not write `worktree` in the schema.
- `timeout`: how long the function can run, such as `"90s"`, `"10m"` or `"2h"`. The default is `"1h"`. It is for each
  run of the function together. The wait for its script pod does not count. To put a bound on the wait too, write an
  `after` on the state.
- `idempotent`: `true` when the whole Script is safe to run again. The default is `false`. See
  [After a restart or a loss](#after-a-restart-or-a-loss).
- `pin`: `true` runs each program on a clean clone of one commit. The default is `false`. See
  [Verify a commit before a write](#verify-a-commit-before-a-write).

Under [Repo Slots](../reference/glossary.md#repo-slot), the state names the
[Worktree](../reference/glossary.md#worktree) as `worktree`, and each program starts there. In a
[Workspace](../reference/glossary.md#workspace) with no Repo Slot, the input has no `worktree`, and each program starts
in `/work`.

## Start a program

`` await $`<program> <arguments>` `` starts one program, and waits for its end. `$` is no shell. It makes a list of
arguments by the rules of [execa](https://github.com/sindresorhus/execa/blob/main/docs/scripts.md):

- The fixed text splits at spaces.
- A value `${…}` is exactly one argument, also when it has a space, a quote or a `;`.
- A list is one argument for each entry. An empty list is no argument.
- A value that touches fixed text is a part of that argument: `` $`git show ${sha}:package.json` ``.

<<< @/examples/guides/run-a-script/lib/scripts.ts#values

Thus text that a program printed can never add an argument or start a second program. `$` refuses these things that a
shell permits:

| You write                                                       | Write this                                                          |
| --------------------------------------------------------------- | ------------------------------------------------------------------- |
| A shell word or a quote: `` $`ls \| wc -l` ``                   | Two programs and TypeScript between them, or a shell as the program |
| Text that touches a list: `` $`npm run --workspace=${names}` `` | `` $`npm run ${names.map((n) => `--workspace=${n}`)}` ``            |
| The result of an earlier program: `` $`git show ${head}` ``     | Its text: `` $`git show ${head.stdout.trim()}` ``                   |
| A variable before the program: `` $`CI=1 npm test` ``           | `` $({ env: { CI: "1" } })`npm test` ``                             |
| `cd` as the program: `` $`cd packages/a` ``                     | `` $({ cwd: "packages/a" })`npm test` ``                            |

`$` expands no pattern. It refuses a `*`, and `?`, `[ab]` and `{a,b}` go to the program as they are.

Some forms of a shell are not refused, and they do nothing. Each one goes to the program as text:

| You write                                     | The program gets        | Write this                                                          |
| --------------------------------------------- | ----------------------- | ------------------------------------------------------------------- |
| A numbered argument: `` $`git show $1` ``     | The text `$1`           | A value: `` $`git show ${sha}` ``                                   |
| The last exit code: `` $`echo $?` ``          | The text `$?`           | The field `code` of a program that you started with `nothrow: true` |
| A comment: `` $`npm test # the unit tests` `` | `#` and each word of it | A comment of TypeScript, on a line before the call                  |

When you need a shell, start one. Give each value as an argument of the shell, and not as a part of its script:

<<< @/examples/guides/run-a-script/lib/scripts.ts#shell

`$(options)` gives the options of one program: `` $({ timeout: "15m" })`pnpm test` ``.

- `nothrow`: `true` gives a failure as a value. See [When a program fails](#when-a-program-fails).
- `cwd`: the folder where the program starts, relative to `$.cwd`.
- `env`: plain variables, added to those of the Sandbox. Each value is a string, and never a `secret()`.
- `timeout`: how long this program can run. The default is what is left of the timeout of the Script.
- `stdin`: what the program reads on its stdin: a text or bytes, at most 16 MiB.
- `maxOutput`: the bound of `stdout`, and of `stderr`. The default is `"1Mi"`, and the most is `"16Mi"`.

[`$.exec(argv, options)`](../reference/authoring-surface/type-shell.md) starts a program from a list, for arguments that
the function makes:

<<< @/examples/guides/run-a-script/lib/scripts.ts#exec

## When a program fails

A program gives a [`Program`](../reference/authoring-surface/type-program.md):

- `ok`: `true` when the program exited with code 0.
- `outcome`: `exited`, `timeout` when its own timeout passed, or `killed` when a signal ended it.
- `code`: the exit code, or `null` when it did not exit. A program that the image does not have gives 127.
- `stdout` and `stderr`: the text of each, apart. They are not trimmed.
- `cut`: `true` when `stdout` or `stderr` was longer than `maxOutput`. Its middle is then not there.

When the program did not exit with code 0, or when its output was cut, `$` throws a
[`ProgramError`](../reference/authoring-surface/programerror.md). It has the same fields, and its message has the
command line and the end of `stderr`. An error that the function does not catch ends the Script with the outcome
`threw`. Catch it when one exit code is an answer:

<<< @/examples/guides/run-a-script/lib/scripts.ts#failure

With `nothrow: true`, no failure throws. Then read `ok`, and read `cut` when you need all of the output. Use it for more
than one program at one time, as `verify` does: with `Promise.all`, the first throw would end the function before the
others gave a result.

## Read and write files

<<< @/examples/guides/run-a-script/lib/scripts.ts#files

- `$.read(path)` gives a file as text. `$.read(path, { bytes: true })` gives its bytes. A file that is not there throws
  an error with the `code` `ENOENT`.
- `$.write(path, content)` writes a whole file. It makes the missing folders. A new file has no execute bit.
- `$.exists(path)` tells if a file or a folder is there.
- `$.cwd` is the folder where the programs start: the Worktree, `/work`, or the clone of a pinned Script.
- `$.log(text)` writes a line to the feed of the run. `console.log` does the same. jr2 removes control characters and
  invisible format characters from the line.
- `$.sleep("30s")` waits. The wait counts in the timeout.

A path is relative to `$.cwd`, or absolute. A file has the bound `maxOutput` of a program: `"1Mi"`, and at most
`"16Mi"`. For a larger file, start a program that works on it in the Sandbox.

`node:fs` in the function does not read the Sandbox. The function runs in a
[script pod](../reference/glossary.md#script-pod), and `node:fs` reads that pod. Use it only for a file of the Instance,
such as a template beside the workflow file: `readFile(new URL("../lib/notes.md", import.meta.url), "utf8")`. The pod
has no network, so `fetch` does not work there.

## The bounds

| What                                   | The bound                                                                       |
| -------------------------------------- | ------------------------------------------------------------------------------- |
| Scripts of one Workspace at one time   | 4 with no `pin`, and 8 with `pin: true`. The next one waits.                    |
| Programs of one Script at one time     | 8. The next one waits.                                                          |
| `stdout`, and `stderr`, of one program | 1 MiB each. `maxOutput` raises it to 16 MiB.                                    |
| The outputs in flight of one Script    | 32 MiB together. A program counts with two times its `maxOutput` until it ends. |
| The outputs of one Sandbox             | 64 MiB together, for its Scripts and each `command`. The next program waits.    |
| The value that the function returns    | 1 MiB as JSON                                                                   |
| Programs and file calls of one Script  | 10000 in one run of the function. No option raises it.                          |
| Lines on the feed                      | 100 in one second, and 4096 characters each                                     |
| Arguments and `env` of the programs    | 2 MiB as JSON in one second. More of them only wait.                            |

Thus a program with `maxOutput: "16Mi"` runs with no other program beside it. For a long output, write a file in the
Sandbox and read the part that you need. For many files, start one program that works on all of them, such as `xargs`
with their names on its `stdin`.

The Scripts with no `pin` of one Workspace share one script pod, which has 1280 MiB of memory. At most 4 of them run at
one time. The next one waits, and this wait does not count in its timeout. These Scripts have one more bound together:
the outputs that jr2 sent to the pod, and that no function read yet, have at most 32 MiB. The next output waits, and
this wait counts in the timeout. The memory holds 4 Scripts that each have 32 MiB in flight, and about 250 MiB more for
what your functions keep. When the memory is full, the kernel ends a function or the pod, and a Script ends `threw` or
`unknown`.

All programs in the Sandbox of a Workspace, those of a Script and each `command`, have a bound together too: 64 MiB of
output. A program counts with two times its `maxOutput` until it ends. A program above the bound waits, and this wait
counts in the timeout. `jr2 status` shows each of these waits with its reason. Thus raise `maxOutput` only for a program
that is short.

## After a restart or a loss

The function goes on when the [Orchestrator](../reference/glossary.md#orchestrator) starts again, and so do its
programs. The restarted Orchestrator takes the value when the function ends.

A program of a Script starts at most one time, because jr2 cannot know what a lost program did. When jr2 loses the
script pod, or cannot tell how a program ended, the Script ends `unknown` with a `reason`. The function cannot catch
that. A run that was lost before the function started is made again.

`idempotent: true` is your statement that the whole Script is safe to run again, each of its programs too. After a loss,
jr2 ends the programs of the lost run, and runs the function again from its start, at most 3 times in all. An install, a
build and a test are safe. A `git commit` is not: the second run finds the commit of the first one.

A function keeps nothing between two runs. Put a value that you need later into the `output`.

When the run leaves the state, jr2 ends the function and each program that it started.

## Verify a commit before a write

A Script with no `pin` runs in the Sandbox, beside the programs of the [Agent](../reference/glossary.md#agent). An Agent
can change a test, a tool or a file there, so the value is the word of the Sandbox. That is sufficient to send an Agent
back to work. It is not sufficient for a publish.

With `pin: true`, each program and each file call runs in a [Command pod](../reference/glossary.md#command-pod), on a
clean clone of one commit. The pod has no [Effect secret](../reference/glossary.md#effect-secret), and no Agent reaches
it. The state gives the commit as `sha`. It also gives a `worktree`, which tells only the Repo Slot: a Worktree that a
[cut](../reference/glossary.md#cut) made, or `/work/<slot>/default`, which needs no cut. The clone gets nothing from the
branch or the files of that Worktree. This Workflow verifies a commit that a person approved, and then publishes the
same commit. Save it as `workflows/publish.ts`:

<<< @/examples/guides/run-a-script/workflows/publish.ts

It names the Effect secrets `npm-token` and `github-token`. Add an entry for each one to the
[`secrets`](../reference/config.md#secrets) list of `jr2.config.ts`, and put your own Repo in the URL of `release`.

The function gets `sha`, and does not get `worktree`. A pinned Script proves that these programs ran on a clean clone of
this commit, on a clean machine, with no Effect secret. It does not prove that the tests of the commit are honest.
**After the first program of the commit runs, each answer of that pod is the word of the commit.** `pnpm install` and
`pnpm test` are such programs, because they run the scripts of the commit. Thus read each fact that matters before them,
as `verify` reads the version and the subject.

What is different from a Script with no `pin`:

- It needs a Workspace with a Repo Slot, and `sha` is a full commit id.
- The clone has no installed packages and no file of the live Worktree. A Git LFS file is its pointer.
- `$.read`, `$.write`, `$.exists` and `cwd` take only a path in the clone, in the `TMPDIR` of the programs or in `/tmp`.
  A different path fails with `EACCES`.
- Each file that `$.write` writes has the mode 0644. So a file that it replaces loses its execute bit, and in the
  Sandbox it keeps the bit.
- It needs a Command pod too, and a Workspace has at most 8 of them at one time. Each `command` that runs in one counts.
  Above 8, the Script waits for one, and that wait counts in its `timeout`.
- The files are gone when the Script ends. To publish a file that a program builds, build and publish it in one
  `command` with `pin: true`.
- It takes two pods: a script pod that no other function used, and a Command pod with the
  [Size](../reference/glossary.md#size) and the [Egress list](../reference/glossary.md#egress-list) of the Workspace.
  For one program, a `command` with `pin: true` takes one pod.
- The Command pod runs the Sandbox Image, or the image of the `effector` option of `workspace()`. That image must have
  each program, such as pnpm here.

## Put a Script in lib/

Write the function in the workflow file, or in a file of `lib/` that the workflow file imports. A function can import
other files of the Instance and the npm packages in its `dependencies`. When the Instance is a member of a pnpm
workspace and its `package.json` has a `files` list, the list must name `lib`. If not, the published
[Assembly](../reference/glossary.md#assembly) does not have it. For an Instance with a lockfile of its own, jr2 does not
read the `files` list.

The script pod imports the same workflow file as the Orchestrator does. Thus:

- The top of the file runs in both, and it must give the same result in both. Do not read the clock, a random number or
  an environment variable there.
- The pod does not get `jr2.config.ts` and `images/`. Do not import them from a workflow file.
- Name the Script by a key of `actors`. The pod finds the function by that key.

The script pod holds the code of each Workflow of the Instance, and a program of the Sandbox gives its text to the
function. A package that the function gives this text to can have a fault. Then somebody who controls that text can copy
the code of the Instance into the Sandbox. Write no secret into the code, and give the text to few packages.

## What jr2 prints

[`jr2 check`](../reference/cli.md#check) and [`jr2 up`](../reference/cli.md#up) print a line for each Script: its
timeout, where its programs run, and `idempotent`. They run no function. For the two Workflows of this page:

```sh
jr2 check
```

```text
…
effects: workflow "publish" — what it runs outside itself (ADR-0067)
  cut: worktree — 600s, in the Sandbox
  publish: command ["npm","publish","--ignore-scripts","--userconfig","<file npmrc>"] — 3600s, in a Command pod, pinned, files "npmrc", secrets "npm-token"
  release: http POST https://api.github.com — 30s, in the Instance Effector, secrets "github-token"
  verify: script — 1800s, in a script pod, its programs in a Command pod of the Workspace of the Workflow, pinned, no secret, idempotent
effects: workflow "verify" — what it runs outside itself (ADR-0067)
  cut: worktree — 600s, in the Sandbox
  verify: script — 1800s, in a script pod, its programs in the Sandbox of the Workspace of the Workflow, idempotent
functions: ready script pods: 1 for the Instance's own nodes (functions.readyScriptPods, ADR-0052)
…
```

The last line tells how many script pods wait for work. See
[Set the pods of Scripts and Queries](set-the-pods-of-scripts-and-queries.md).

[`jr2 status`](../reference/cli.md#status) prints a line on stderr for each Script of the run, with its programs and how
each one ended:

```sh
jr2 status <run id>
```

```text
…
script: verify in body returned, 1 run: pnpm exit 0, pnpm exit 0, pnpm exit 1, pnpm exit 0
…
```

`verify` is the slot, and `body` is the Machine in the Workspace. When a Script waits for a pod, or when one of its
programs, files or outputs waits for more than one second, `jr2 status` prints a `waiting:` line with the reason. For a
run that starts five Scripts of one Workspace at one time, each with the slot `verify`:

```text
…
waiting: verify in body: 4 Scripts of the Workspace run in its script pod, and the bound is 4 (since 2027-01-01T09:20:05.085Z)
script: verify in body running, 1 run
script: verify in body running, 1 run
script: verify in body running, 1 run
script: verify in body running, 1 run
script: verify in body running, 0 runs
…
```

Other reasons are:

- `the Harness has no room: <text>`: 8 programs of the Script run now, or the outputs that the Harness holds for the
  Sandbox are at their bound of 64 MiB.
- `the Workspace <name> has 8 Command pods, the most that live at one time`: a pinned Script waits for its Command pod.
- `8 pinned Scripts of its Workspace have a script pod, and the bound is 8`: a pinned Script waits for its script pod.

## What the feed of the run shows

The feed of the run is [`GET /runs/:runId/events`](../reference/http-api.md#get-runs-runid-events). It shows the work of
a Script while it runs, in the Sandbox and with `pin: true`:

- the command line of each program, after `$ `, on one line of at most 200 characters
- what each program writes to `stdout` and `stderr`, in the order in which it comes
- each line of `$.log` and `console.log`

The feed does not wait for the end of a program. A program can write faster than jr2 reads. jr2 holds about 1 MiB of
such text for each program. Above that, the oldest text is lost, and `dropped` in the line tells how much. The function
still gets the whole output, up to `maxOutput`.

The feed keeps nothing. jr2 keeps the command lines with the run, each of at most 1000 characters, and not the output.
The Machine tab of the Console shows them, with the code of the function
([Read a Machine](open-the-console.md#read-a-machine)), and the JSON of `jr2 status` has them
([Watch a run](watch-a-run.md)).

::: warning

Do not give a token as an argument of a program. jr2 gives no secret to a Script, but a Script can read a file of the
Sandbox that has one. Each Caller with the `read` scope for the Workflow reads the command lines, for as long as jr2
keeps the run. Give the program the name of the file, or give the value in `env` or in `stdin`, which jr2 does not show.

:::

A Script holds no [Effect secret](../reference/glossary.md#effect-secret), and neither does its Command pod. Thus its
programs have none to print. jr2 does not change what a program writes. In a command line and in a line of `$.log`, it
removes the control characters. Each [Caller](../reference/glossary.md#caller) with the `read` scope for the Workflow
reads the feed.

`jr2 watch --output` prints it. For the slot `verify`, a program is `verify[<number>]`, with the number of its call of
`$`, and a line of `$.log` is `verify`:

```sh
jr2 watch <run id> --output
```

```text
…
  verify[1] │ $ pnpm install --frozen-lockfile
  verify[1] │ Lockfile is up to date, resolution step is skipped
…
  verify[1] │ Done in 1.8s using pnpm v10.9.0
…
  verify[2] │ $ pnpm run typecheck
  → active "running"
  verify[3] │ $ pnpm run lint
  → active "running"
  verify[4] │ $ pnpm run test
…
  verify[4] │ ✔ greets (6.082835ms)
  verify[4] │ ✔ parses (0.710514ms)
…
  verify[3] │ Checking formatting...
  → active "running"
  verify │ test: passed
  verify[3] │ [warn] src/greet.js
  verify[3] │ [warn] Code style issues found in the above file. Run Prettier with --write to fix.
  verify[3] │  ELIFECYCLE  Command failed with exit code 1.
  → active "running"
  verify │ lint: failed
…
```

[Print what the Effects write](watch-a-run.md#print-what-the-effects-write) gives the form of each line, and
[Watch the output of an Effect](watch-a-run.md#watch-the-output-of-an-effect) gives the events.

## Rules

When you call `script()`, it refuses:

- a first argument that is not a function:
  `script(): the first argument is the function that it runs, and this one is <type> (ADR-0090)`
- no options: ``script(fn, options): the options are missing, and `output` is required (ADR-0090)``
- no `output`: ``script(): `output` is required, and it is a zod schema (ADR-0090)``
- an `input` that is not a schema: ``script(): `input` is a zod schema (ADR-0090)``
- a call or a write:
  `script(): "uses" is not an option; a Script makes no call: a call that reads goes into a Query, and a write is a state of the Machine, also when it is safe to repeat (ADR-0090)`
- a secret:
  ``script(): "secrets" is not an option; a Script holds no secret: a program that needs one is a `command` with `secrets`, in a state of its own (ADR-0090)``
- one `env` for all programs:
  ``script(): "env" is not an option; each program has its own, in the options of `$`, and each value there is a plain value, never a secret() — a Script holds no secret: a program that needs one is a `command` with `secrets`, in a state of its own (ADR-0090)``
- an image:
  `script(): "image" is not an option; the Workspace states one image for all its Command pods, and a pinned Script gets it too: workspace(body, { effector: { image } }) (ADR-0090)`
- a different option that it does not have:
  `script(): "<option>" is not an option; the options are output, input, timeout, pin, idempotent (ADR-0090)`
- an `input` schema that is no `z.object`:
  ``script(): `input` is a z.object, and jr2 cannot read the keys of this schema: the state gives an object, with the `worktree` beside the keys of the schema. Write z.object({ ... }) (ADR-0090)``
- an `output` schema that accepts only no value, such as `z.void()`:
  ``script(): `output` accepts no value, and a function always returns one (ADR-0090)``
- `worktree` in the `input` schema, or `sha` with `pin: true`:
  ``script(): `input` has the key "<key>", which jr2 reads itself: the state gives it beside the input of the schema, so leave it out of the schema (ADR-0090)``
- a bad timeout:
  `script(): timeout "<timeout>" is not a positive duration (like "90s", "10m", "2h") of at most 596 hours (ADR-0090)`

`$` throws in the function, and starts nothing, for:

- a shell word (`|`, `>`, `<`, `&&`, `||`, `;`, `*`, `$(`, `$NAME` or `&`):
  ``$: the fixed text "<text>" has the shell word <word>, and $ is no shell. To give it to the program, write it as a value: $`echo ${"<word>"}`, or use $.exec([...]). To use a shell, start one: $`sh -c ${"ls | wc -l"}` (ADR-0090)``
- an argument that starts with `~`:
  ``$: the fixed text "<text>" has the shell word ~, and $ is no shell. Write the whole path: $ does not put the home folder there. To use a shell, start one: $`sh -c ${"ls | wc -l"}` (ADR-0090)``
- a quote:
  ``$: the fixed text "<text>" has a quote, and $ is no shell: a quote joins nothing. Give the text as a value, which is one argument: $`git commit -m ${"a message"}`, or use $.exec([...]). To use a shell, start one: $`sh -c ${"ls | wc -l"}` (ADR-0090)``
- fixed text or a value that touches a list:
  ``$: an array gives one argument for each entry, and fixed text or a value touches it. Put a space on each side: $`git add ${files} --verbose`. To join a text and each entry, make the entries first: ${files.map((f) => `--file=${f}`)} (ADR-0090)``
- the result of an earlier program:
  `$: a value is the result of an earlier call. Write its text: ${r.stdout.trim()} (ADR-0090)`
- a call with no `await` as a value:
  ``$: a value is a call with no `await`. Write: const r = await $`git rev-parse HEAD`, and then ${r.stdout.trim()} (ADR-0090)``
- a variable before the program:
  ``$: the fixed text "<text>" has a variable before the program, and $ is no shell. Give it in the options: $({ env: { <NAME>: "<value>" } })`npm test` (ADR-0090)``
- `cd` as the program:
  ``$: `cd` is a word of a shell, and $ is no shell: each program starts in `$.cwd`. Give the folder in the options: $({ cwd: "packages/a" })`npm test` (ADR-0090)``
- a secret in `env`:
  ``$: env: <NAME> holds a secret, and `env` takes plain values — a Script holds no secret: a program that needs one is a `command` with `secrets`, in a state of its own (ADR-0090)``

Call 10001 of one run throws, for a program and for a file call:
``$: this Script made 10000 calls, its programs and its file calls together, and it can make no more. Start one program that works on many files, such as `xargs` with their names on its `stdin` (ADR-0090)``

A program whose output is above its bound throws, with no `nothrow`:
`` `<command line>` wrote more than its bound of <n> bytes, and the middle of it is not here: raise `maxOutput`, to at most "16Mi", or write a file in the Sandbox (ADR-0090) ``

`createMachine` of [`jr2Setup`](../reference/authoring-surface/jr2setup.md) refuses a Script that you write directly in
an `invoke`:
`machine "<id>": state "<state>" invokes an Effect inline — a Part is a key of actors, so it has a name that the ledger, the report and customize() share: actors: { <name>: script(...) }, then invoke: { src: "<name>" }`

`jr2 check` and `jr2 up` refuse:

- a Script that no `workspace()` encloses:
  `workflow "<workflow>": script "<slot>" is in no Workspace, and a Script starts its programs in the Sandbox of one — invoke it from the body of a workspace(); a function that only reads from a service is a Query, which needs none (ADR-0090)`
- a pinned Script in a Workspace with no Repo Slot:
  ``workflow "<workflow>": script "<slot>" runs in a Workspace that has no Repo Slot: a Script with `pin: true` runs against one commit of a Repo Slot, and there is none — declare one: repos: { app: "<url>" } (ADR-0051, ADR-0090)``
- a Script with no key of `actors`, in a Machine that `jr2Setup` did not make:
  `workflow "<workflow>": machine "<id>": state "<state>" invokes a Script with no key of actors, so the function has no address and no pod can find it — write actors: { <name>: script(...) }, and name it: src: "<name>" (ADR-0090)`

These are outcomes, and the Machine routes on them:

- `invalid`, when an Agent or the run gave a wrong input. Nothing ran. The `message` starts with
  `the input of the state: `.
- `invalid`, when the `input` schema gave a value that JSON changes, such as the `Date` of a `z.coerce.date()`:
  `the input of the state: the input schema gave a value that is not plain JSON: <key> is a Date`. Give a date as a
  text.
- `invalid`, when the function returned no value:
  `the function returned no value, and a value has a JSON form (ADR-0090)`.
- `invalid`, when the value is too large: `the value has <n> bytes as JSON, and its bound is 1 MiB (ADR-0090)`.
- `threw`, with the `message` of the error that the function did not catch.
- `timeout`, and `unknown` with a `reason`.

The state takes `onError` for a defect of the Machine. These are two of them:

- no `worktree` under Repo Slots:
  ``script "<slot>" runs under a Workspace with Repo Slots (<slots>) and its input names no `worktree`: say which, a Worktree that a cut gave or `<slot>/default` (ADR-0090)``
- with `pin: true`, a `sha` that is not a full commit id:
  `script "<slot>" (pin): its input's sha is not a full commit id (ADR-0090)`

## Read next

- [Effects](../concepts/effects.md): the three places of a Workflow's logic, and at most once.
- [Workspaces](../concepts/workspaces.md): the Sandbox, the Worktree and the Egress list.
- [Read with a Query](read-with-a-query.md): the function for calls that read.
- [Run a command or call a URL with an Effect](run-a-command-or-call-a-url.md): one program, or one that needs a secret.
- Reference: [`script`](../reference/authoring-surface/script.md),
  [`Shell`](../reference/authoring-surface/type-shell.md),
  [`ProgramOptions`](../reference/authoring-surface/type-programoptions.md),
  [`ProgramError`](../reference/authoring-surface/programerror.md) and
  [`ScriptOutput`](../reference/authoring-surface/type-scriptoutput.md).
- [ADR-0090](../reference/decisions/0090-a-workflows-logic-runs-as-a-script-or-a-query-and-a-write-is-a-state.md): the
  logic of a Workflow runs as a Script or a Query, and a write is a state.
