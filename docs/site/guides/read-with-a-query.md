---
title: Read with a Query
description: Make many calls that read from one function, and give one typed value to the Machine.
---

Write a function in your [Workflow](../reference/glossary.md#workflow) that makes calls which read, combines the
answers, and gives one typed value to the [Machine](../reference/glossary.md#machine).

A [Query](../reference/glossary.md#query) is an [Effect](../reference/glossary.md#effect), as an
[`http`](../reference/authoring-surface/http.md) call is. Use an `http` Effect with an `output` schema for one call. Use
a Query for a list with pages, for a call that needs the answer of an earlier call, or to try again after a failure. A
Query needs no [Workspace](../reference/glossary.md#workspace).

This Workflow reads each page of a list of issues and keeps the ones with no change for some days. Then it posts the
list. Save it as `workflows/stale-issues.ts` in your [Instance](../reference/glossary.md#instance):

<<< @/examples/guides/read-with-a-query/workflows/stale-issues.ts

`https://tracker.example.com` and `https://chat.example.com` are examples. Write the URLs of your own services. The
Workflow names the [Effect secrets](../reference/glossary.md#effect-secret) `tracker-token` and `chat-token`. Add an
entry for each one to the [`secrets`](../reference/config.md#secrets) list of `jr2.config.ts`.

The post changes something outside, so it is not in the Query. It is an `http` Effect in the state `posting`.

A Query runs in one more place than a state. It can be the read of the look of a Gate, or the read of the Source of a
Pool: see [Read for a Gate or a Pool](#read-for-a-gate-or-a-pool).

## The options

`query(fn, options)` takes the function first. The options:

- `output`: the zod schema of the value that the function returns. It is required. The value goes to the Machine as
  JSON, and it has at most 1 MiB. A function always returns a value.
- `uses`: the calls of the function, by name. At least one is required.
- `input`: the zod schema of the input. The state gives what the schema reads, and the function gets what the schema
  gives, as JSON. A schema that gives a value that JSON changes, such as a `Date`, is `invalid`. With no schema, the
  function gets no input, also when the state gives one.
- `timeout`: how long the function can run, such as `"90s"` or `"30m"`. The default is `"10m"`. It is for each run of
  the function together. The wait for a pod does not count. To put a bound on the wait too, write an `after` on the
  state.
- `maxCalls`: the most calls of one run of the function. The default is 1000.

## Name the calls

An entry of `uses` is a definition, as you write it for a state. It fixes the host, the method, the headers and the
secret. `calls.<name>(input)` makes the call. The function chooses only when it calls, and with which input. It never
gets the secret: the [Instance Effector](../reference/glossary.md#instance-effector) makes each call, and adds the
secret there.

`uses` takes only calls that read:

| The definition                                                  | In `uses`               | What to use in its place                                                     |
| --------------------------------------------------------------- | ----------------------- | ---------------------------------------------------------------------------- |
| `http` with `GET` or `HEAD`                                     | With `idempotent: true` |                                                                              |
| `mcp.read` and `mcp.prompt`                                     | With `idempotent: true` |                                                                              |
| `http` with `POST`, and `mcp.call`                              | Only with `reads: true` | For a write, a state with this Effect                                        |
| `http` with `PUT`, `PATCH`, `DELETE` or `OPTIONS`               | Refused                 | A state with this Effect                                                     |
| `http` with a file as its body                                  | Refused                 | A state in the body of a `workspace()`                                       |
| `push`, `dispatch` or a `command`                               | Refused                 | A state with this Effect                                                     |
| A [Script](../reference/glossary.md#script)                     | Refused                 | A state with the [Script](run-a-script.md), before or after the Query        |
| A different Query                                               | Refused                 | The definitions of its calls in this `uses`, and a helper function in `lib/` |
| A definition with an [Open](../reference/glossary.md#open) part | Refused                 | A definition with each part stated                                           |

The reason is one rule: a write is a state of the Machine, also when it is safe to repeat. When jr2 loses the pod of a
Query, it runs the whole function again. The second run reads again, and it can decide something else. A write in it
would then go out for two different decisions.

`reads: true` is your statement that the call changes nothing, such as a search. jr2 cannot check it. The function
chooses the body of such a POST and the arguments of such a tool. Thus give the call a token that can only read. In this
Query, `wiki` is a server of the [`mcp`](../reference/config.md#mcp) block of `jr2.config.ts`:

<<< @/examples/guides/read-with-a-query/lib/tracker.ts#reads

## Read an answer

A call that succeeds gives the output of its Effect. With an `output` schema in the definition, `value` has the typed
answer. With no schema, an `http` call gives the whole `body` as text.

Calls can run at one time, with `Promise.all`. At most 8 run, and the others wait. A function that a file of `lib/`
holds takes `calls` as a parameter, with the type `Calls<typeof uses>`:

<<< @/examples/guides/read-with-a-query/lib/tracker.ts#helper

## When a call fails

A call throws a [`CallError`](../reference/authoring-surface/callerror.md) for each failure:

- An `http` call fails when no response came, when the status is not 200 to 299, when the body was cut, or when the
  `output` schema of the definition refuses the body.
- An `mcp` call fails when no result came, when the tool gave an error, when the result was cut, or when the schema
  refuses it.
- A call that jr2 did not make fails too, with the outcome `refused`: its input is wrong, or the Query made `maxCalls`
  calls.

The error has `call` (the name in `uses`), `outcome`, `reason` and, for a response, `status`, `headers` and `body`. An
error that the function does not catch ends the Query with the outcome `threw`:

<<< @/examples/guides/read-with-a-query/lib/tracker.ts#error

`nothrow` gives a failure as a value. `calls.user(input, { nothrow: [404] })` takes only the status 404 as an answer.
`calls.user(input, { nothrow: true })` never throws for an output: route on its `outcome`, as a state does.

## Call again

jr2 makes each call one time. [`retry(call, options)`](../reference/authoring-surface/retry.md) calls again after a
failure that can pass:

- `tries`: how many times it calls, the first one included. The default is 4.
- `on`: the statuses after which it calls again. The default is `[429, 502, 503, 504]`. It always calls again after the
  outcomes `unreachable` and `unknown`.

It waits 1 second, then 2, then 4, and so on. When the server gives a `retry-after`, it waits for that time. It never
waits more than 60 seconds. It does not call again after `refused`, or after a body that the schema refuses. After the
last try, it throws the error of the call. Each try counts in `maxCalls`, and each wait counts in the timeout.

Give `retry` a function, and not the call: `retry(() => calls.page(input))`.

## Read for a Gate or a Pool

You can give a Query to two more parts of a Workflow. jr2 runs it there when it is time to read, and no state of your
Machine invokes it:

- **The look of a [Gate](../reference/glossary.md#gate) slot**, as `look: { read, input, every, until }`. The Gate waits
  for a fact, and the Query reads it. `input` makes the input of the Query from the `meta` of the Gate, and `until`
  gives an event when the fact is there.
  [Let the Gate read its own answer](answer-a-gate.md#let-the-gate-read-its-own-answer) has an example.
- **A [Source](../reference/glossary.md#source)**, as `source({ read })`. The Query gives the items of a
  [Pool](../reference/glossary.md#pool). Its input is the input of the Pool, and the value that it returns is the list
  of the items. [Read the items with a Query](run-one-worker-per-item.md#read-the-items-with-a-query) has an example.

A read that did not return a value failed. A failed read does not stop the run at once: a look reads again after its
`every`, and a Pool reads again when a worker ends. Let the function throw when it cannot read. Do not return an empty
list, because a Pool then ends as if no work is left.

Both read again and again, and each read takes a new pod. Thus prefer a [Hook](../reference/glossary.md#hook) that tells
when to read, with [`relook()`](../reference/authoring-surface/relook.md) for a Gate and
[`reread()`](../reference/authoring-surface/reread.md) for a Source, to a short interval.

A Script cannot read there. It needs a Workspace, and a look or a Source often reads when none is open.

## The bounds

| What                                 | The bound                                                                                 |
| ------------------------------------ | ----------------------------------------------------------------------------------------- |
| Calls of one Query at one time       | 8. The next one waits.                                                                    |
| Calls of one run of the function     | 1000. `maxCalls` raises it.                                                               |
| The body of one call                 | 4 MiB as UTF-8 text. The `maxBody` of the definition raises it to 16 MiB, or lowers it.   |
| The bodies in flight of one Query    | 32 MiB together. A call counts with its `maxBody` until it ends.                          |
| The answers in the Instance Effector | 512 MiB together, for all the runs. A call counts with its `maxBody`. The next one waits. |
| The input of one call                | 1 MiB as JSON                                                                             |
| The inputs of the calls              | 2 MiB as JSON in one second. More of them only wait.                                      |
| The value that the function returns  | 1 MiB as JSON                                                                             |
| Query pods of the Instance           | 16 at one time, and 2 starts in one second. `jr2.config.ts` changes both.                 |

Return only what the Machine needs: the keys of the issues, and not each issue.

The wait for a pod does not count in the timeout of the Query. Each other wait does, because the function runs then. A
byte that is not UTF-8 becomes three bytes of text, and `maxBody` bounds the text.

## After a restart or a loss

The function runs in a [query pod](../reference/glossary.md#query-pod) of its own. It goes on when the
[Orchestrator](../reference/glossary.md#orchestrator) starts again. When jr2 loses the pod, it runs the whole function
again in a new pod, from its start, at most 3 times in all. Then the outcome is `unknown`. Thus:

- jr2 can make the same call more than one time. That is the reason for the mark `idempotent: true` on a GET.
- The function keeps nothing between two runs. Put a value that you need later into the `output`.
- The clock and a random number are ordinary, so a second run can find a different time.

Write the function in the workflow file or in `lib/`, and name it by a key of `actors`.
[Put a Script in lib/](run-a-script.md#put-a-script-in-lib) gives the rules for the file, which are the same for a
Query. The pod has no network of its own, so `fetch` does not work there. jr2 also puts a filter on the pod that refuses
each new user namespace and most families of sockets. A package that needs one of them does not work in a Query.

## What the function writes to the feed

`console.log` writes a line to the feed of the run. The feed takes 100 lines in one second, and 4096 characters of each
line. A line can hold what a token read, and it does not go through the Machine. Each person who can read the feed reads
it. Thus write counts and keys, and not whole answers. `jr2 watch <run id> --output` prints these lines
([Print what the Effects write](watch-a-run.md#print-what-the-effects-write)).

The Machine tab of the Console shows the calls of the Query, each with its method and its host, and the code of the
function to a Caller with the `read` scope ([Read a Machine](open-the-console.md#read-a-machine)).

## Where a false value comes from

An answer of a service is only as true as the text that people can write there. A person who can open an issue can
choose its title. When such a value becomes the argument of a write, the Machine sends the text of that person. Filter
on a field that only the service or your team sets, or show the value at a [Gate](../reference/glossary.md#gate) before
the write. The input of a Query is such a place too: when an [Agent](../reference/glossary.md#agent) gives it, the Agent
chooses what the token reads.
[Where a false value reaches a write](../concepts/effects.md#where-a-false-value-reaches-a-write) gives each place.

## What jr2 prints

[`jr2 check`](../reference/cli.md#check) and [`jr2 up`](../reference/cli.md#up) print a line for each Query: its
timeout, its methods, its hosts and its secrets. They make no call. For the Workflow of this page:

```sh
jr2 check
```

```text
…
effects: workflow "stale-issues" — what it runs outside itself (ADR-0067)
  post: http POST https://chat.example.com — 30s, in the Instance Effector, secrets "chat-token"
  staleIssues: query — 600s, in a query pod, GET to tracker.example.com, secrets "tracker-token"
…
```

Each call with `reads: true` has a line of its own, because only you say that it changes nothing. For a Workflow with
the slot `related`, with the Query of [Name the calls](#name-the-calls):

```text
…
effects: workflow "related" — what it runs outside itself (ADR-0067)
  related: query — 600s, in a query pod, POST, mcp call to tracker.example.com, wiki.example.com, secrets "tracker-read-token", "wiki-token"
    related.search: http POST to tracker.example.com, reads: true, secrets "tracker-read-token" — the function chooses the body of this POST: give it a token that can only read
    related.notes: mcp call wiki/search_pages to wiki.example.com, reads: true, secrets "wiki-token" — the function chooses the arguments of this tool: give it a token that can only read
…
```

Read these lines before you converge. They are the hosts, the methods and the secrets that a fault in the function can
reach, and no other one.

[`jr2 status`](../reference/cli.md#status) prints a line on stderr for each Query of the run. When a Query waits for a
pod or for a bound, it also prints a `waiting:` line with the reason:

```sh
jr2 status <run id>
```

```text
…
query: staleIssues returned, 1 run
```

A call can wait for room while the function runs. After one second, `jr2 status` shows that too:

```text
…
waiting: staleIssues: the answers that the Effector holds and reads are at their bound of 512 MiB together (since 2027-01-01T09:32:02.253Z)
query: staleIssues running, 1 run
```

For the read of a look, the slot is `look` and the Gate comes after `in`. For the read of a Source, the slot is `read`.
[`jr2 gates`](../reference/cli.md#gates) shows how the reads of each look go.

## Rules

When you call `query()`, it refuses:

- a first argument that is not a function:
  `query(): the first argument is the function that it runs, and this one is <type> (ADR-0090)`
- no `output`: ``query(): `output` is required, and it is a zod schema (ADR-0090)``
- an `output` schema that accepts only no value, such as `z.void()`:
  ``query(): `output` accepts no value, and a function always returns one (ADR-0090)``
- no call:
  ``query(): `uses` has at least one call, by name: uses: { runs: http({ method: "GET", url, idempotent: true }) } (ADR-0090)``
- a `PUT`, a `PATCH`, a `DELETE` or an `OPTIONS`:
  ``query(): `uses.<name>` is an http with <method>, which a Query never makes. A write is a state of the Machine, also when it is safe to repeat (ADR-0090)``
- a `POST` with no `reads: true`:
  ``query(): `uses.<name>` is an http with POST, which a Query makes only with `reads: true`: your statement that the call changes nothing, such as a search. If it changes nothing, write `reads: true` in its definition. A write is a state of the Machine, also when it is safe to repeat (ADR-0090)``.
  For a tool, the text says `is an mcp.call` in place of `is an http with POST`.
- a `GET`, or an `mcp.read`, with no mark:
  ``query(): `uses.<name>` is an http with GET that is not marked `idempotent: true`, and jr2 runs a whole Query again after a loss: mark it. A write is a state of the Machine, also when it is safe to repeat (ADR-0090)``
- a file as the body:
  ``query(): `uses.<name>` is an http with a file as its body, and a Query has no Workspace that holds the file. A write is a state of the Machine, also when it is safe to repeat (ADR-0090)``
- an Effect of a different kind:
  ``query(): `uses.<name>` is a <kind> Effect, and a Query makes only calls that read: an http or an mcp. A write is a state of the Machine, also when it is safe to repeat (ADR-0090)``
- a different Query:
  ``query(): `uses.<name>` is a Query, and a Query calls no other one: name the calls of that one here. A write is a state of the Machine, also when it is safe to repeat (ADR-0090)``
- a definition with an Open part:
  ``query(): `uses.<name>` leaves its <parts> Open, and a call of a Query is fixed by its definition: state it here. A write is a state of the Machine, also when it is safe to repeat (ADR-0090)``
- a secret:
  ``query(): "secrets" is not an option; a Query holds no secret: the definition of a call in `uses` names it, such as auth: bearer(secret("<name>")) (ADR-0090)``
- `idempotent`:
  `query(): "idempotent" is not an option; a Query only reads, so jr2 always runs it again after a loss (ADR-0090)`
- `worktree`:
  `query(): "worktree" is not an option; a Query needs no Workspace, and it reaches no file of one: a Script does (ADR-0090)`
- `pin`: `query(): "pin" is not an option; a Query starts no program: a Script does (ADR-0090)`
- a `maxCalls` that is not a whole number above 0:
  ``query(): `maxCalls` is a whole number above 0: the most calls of one Query (ADR-0090)``

TypeScript refuses the same entries of `uses` before you run anything.

A call throws a `CallError` with the outcome `refused`, and jr2 sends nothing, for:

- a call above the bound:
  ``this Query made <n> calls, which is its bound: raise `maxCalls` of the query, or make fewer calls (ADR-0090)``
- an input that the `input` schema of the definition does not accept. The `reason` gives each problem.

An answer above its bound throws with the `reason`
``the answer was cut: it is longer than maxBody (<n> bytes), or it stopped before its end. Raise `maxBody` of the definition, to at most 16 MiB, or ask for less (ADR-0090)``.

`createMachine`, `jr2 check` and `jr2 up` refuse a Query that has no key of `actors`, with the texts of a Script and
`query(...)` in them. See [the rules of a Script](run-a-script.md#rules).

## Read next

- [Effects](../concepts/effects.md): the three places of a Workflow's logic, and why a write is a state.
- [Secrets and trust](../concepts/secrets-and-trust.md): who holds an Effect secret.
- [Set the pods of Scripts and Queries](set-the-pods-of-scripts-and-queries.md): the bounds of the Instance.
- [Run a Script](run-a-script.md): the function that starts programs in the [Sandbox](../reference/glossary.md#sandbox).
- [Run a command or call a URL with an Effect](run-a-command-or-call-a-url.md#call-a-url): each option of an `http`
  definition.
- [Call an MCP tool from a Machine](call-an-mcp-tool-from-a-machine.md): each option of an `mcp` definition.
- Reference: [`query`](../reference/authoring-surface/query.md), [`retry`](../reference/authoring-surface/retry.md),
  [`CallError`](../reference/authoring-surface/callerror.md), [`Calls`](../reference/authoring-surface/type-calls.md)
  and [`QueryOutput`](../reference/authoring-surface/type-queryoutput.md).
- [ADR-0090](../reference/decisions/0090-a-workflows-logic-runs-as-a-script-or-a-query-and-a-write-is-a-state.md): the
  logic of a Workflow runs as a Script or a Query, and a write is a state.
