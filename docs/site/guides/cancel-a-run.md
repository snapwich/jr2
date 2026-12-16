---
title: Cancel a run
description: End a live run with CANCEL, and delete its Sandboxes or keep them to look inside.
---

End a live run with `CANCEL`, and delete its [Sandboxes](../reference/glossary.md#sandbox) or keep them to look inside.

In the commands on this page, replace these values:

- `<run id>`: the id of the run. A prefix of the id, 4 characters or more, also works with `jr2`. `jr2 run` prints the
  id in the line `run <run id> (<workflow>) — attached`.
- `<namespace>`: the namespace of your [Instance](../reference/glossary.md#instance). It is the
  [`name`](../reference/config.md#name) in `jr2.config.ts`. When `jr2.config.ts` sets no `name`, it is the name of the
  Instance folder.
- `<context>`: the kubectl context that `jr2` uses. It is the current kubectl context, or the value of `--context`.

Give each `jr2` command in the Instance folder.

## Cancel the run

```sh
jr2 send <run id> --event CANCEL
```

```text
→ context <context> / namespace <namespace>
sent CANCEL to dd2ed6b9-1f62-4a50-ab81-ee9bb595c1bf
```

`jr2` prints the full run id, also when you give a prefix. Your run id is different. Then these things occur:

- The run ends with the status `cancelled`. It does not start again when the
  [Orchestrator](../reference/glossary.md#orchestrator) restarts.
- The [Turn](../reference/glossary.md#turn) of each [Agent](../reference/glossary.md#agent) in the run ends.
- The Orchestrator deletes each Sandbox of the run. When a Sandbox goes, a commit that you did not push goes with it.
- A run that a `dispatch` [Effect](../reference/glossary.md#effect) of this run started does not end. It is a run of its
  own. Cancel it with its own run id. `jr2 status <run id>` lists it in a `dispatched:` line. See
  [Start a run from a run](start-a-run-from-a-run.md).

A `jr2 run` that is attached to the run prints `→ cancelled`, then the state that the run was in. Then it prints the
status of the run as JSON and exits with the code 1.

## Keep the Sandboxes

To look inside the Sandboxes after the run ends, add `--keep`:

```sh
jr2 send <run id> --event CANCEL --keep
```

```text
→ context <context> / namespace <namespace>
sent CANCEL to 4fed0b50-ef62-45e1-8a31-7db6a0ef9fd8; its Workspaces are kept
```

The run ends as before, but the Orchestrator does not delete its Sandboxes. To open a shell in one, see
[Look inside a Sandbox](look-inside-a-sandbox.md). A [Workspace](../reference/glossary.md#workspace) in
[Placing](../reference/glossary.md#placing) deletes its Sandbox at once, also with `--keep`. Its Sandbox has no node
yet, so it has nothing to look inside.

Nothing renews the [Lease](../reference/glossary.md#lease) of a Workspace that you keep.
[agent-sandbox](../concepts/architecture.md#agent-sandbox) deletes its Sandbox 30 minutes after the last renewal. To
delete the Sandbox before then, find its handle with [`jr2 workspace ls`](../reference/cli.md#workspace-ls). After the
cancel, its `RUN` column shows `released`:

```sh
jr2 workspace ls <run id>
```

[Look inside a Sandbox](look-inside-a-sandbox.md#find-the-sandbox) tells what each column shows. Then give the handle in
the `WORKSPACE` column to [`jr2 workspace rm`](../reference/cli.md#workspace-rm):

```sh
jr2 workspace rm <workspace>
```

```text
→ context <context> / namespace <namespace>
removed Workspace 4fed0b50/x:16 (ws-4fed0b50-x-16-70285a90bcd3)
```

Your handle and your Sandbox name are different. `jr2 workspace rm` refuses the Sandbox of a run that is live.

## Read how the run ended

```sh
jr2 status <run id>
```

```text
→ context <context> / namespace <namespace>
{"runId":"dd2ed6b9-1f62-4a50-ab81-ee9bb595c1bf","workflow":"task","instanceId":"27068a14-7140-4d02-9035-5a98942d59ad","startedAt":"2026-12-16T18:11:36.182Z",…,"status":"cancelled","value":"running",…}
started by: token/instance on behalf of kubernetes-admin
cancelled by: token/instance on behalf of kubernetes-admin
worktree: /work/target/task (target), branch jr2/task-27068a14-7140-4d02-9035-5a98942d59ad
workspace ws-dd2ed6b9-x-3-94646d981d82: peak 2Mi of 2Gi (sandbox container), 0 Egress list refusals, 0 DNS refusals, 0 dial guard refusals of proxy
usage: 47966 in, 918 out, 0 cache read, 0 cache write, $0.0000
```

`jr2 status` prints the status of the run as one line of JSON. Its `status` is `cancelled`, and its `value` is the state
that the run was in when you cancelled it.

## Cancel from HTTP

A client that is not the CLI sends `CANCEL` to
[`POST /runs/:runId/events`](../reference/http-api.md#post-runs-runid-events), with the credential of a
[Caller](../reference/glossary.md#caller) that has the `cancel` scope for the Workflow of the run. The Instance token
has it. [Give a Caller a scope](give-a-caller-a-scope.md) makes a token with less. The path takes the full run id, not a
prefix. To get the Instance token, see [Open the Console](open-the-console.md#get-the-instance-token). To keep the
Sandboxes, add `"keep": true` to the body. This example reaches the Orchestrator through the port forward in
[Open the Console](open-the-console.md):

```sh
curl -X POST http://localhost:4000/runs/<run id>/events \
  -H "authorization: Bearer <Instance token>" \
  -d '{"type":"CANCEL","keep":true}'
```

```text
{"ok":true}
```

## Rules

- `--keep` goes only with `--event CANCEL`. With `--gate` or with a different event, `jr2 send` exits with the code 2:
  `jr2 send: --keep goes with --event CANCEL alone (it keeps a cancelled run's Workspaces)`
- Without `--gate`, `CANCEL` is the only event. Each other event exits with the code 2:
  `jr2 send: unknown event "<event>" (run control accepts: CANCEL; workflow events need --gate)`. To send an event of
  the [Workflow](../reference/glossary.md#workflow) to a [Gate](../reference/glossary.md#gate), see
  [Answer a Gate](answer-a-gate.md).
- A prefix of fewer than 4 characters exits with the code 2: `jr2: run id "<run id>" is too short (need 4+ characters)`
- A prefix that finds no run exits with the code 1: `no run "<run id>"`. A prefix that finds two or more runs exits with
  the code 1, and lists them: `error: run id "<run id>" is ambiguous`
- `CANCEL` changes only a live run. A run that has already ended does not change, and `jr2 send` still prints
  `sent CANCEL to <run id>`. A full id of no run also prints `sent CANCEL to <run id>`, because `jr2 send` does not look
  up a full id.
- A run that faults is not live, so `CANCEL` does not delete its Sandboxes. agent-sandbox deletes them 30 minutes after
  the last renewal of their Lease.
- A cancelled run does not continue. To do the work again, start a new run.
- [`POST /runs/:runId/events`](../reference/http-api.md#post-runs-runid-events) refuses a body with a different `type`
  with the status 400: `unknown event type "<type>" (accepts: CANCEL)`
- It refuses a `keep` that is not `true` or `false` with the status 400: `"keep" must be a boolean`
- It refuses a request with no valid token with the status 401: `unauthorized`. It refuses the control credential of a
  Harness with the status 403:
  `this route needs a Caller, and a Harness's control credential is not one: no Agent reaches run state, run control or a Gate`
- It refuses a Caller that does not have the `cancel` scope for the Workflow of the run with the status 403:
  `the Caller <via>/<name> needs the "cancel" scope for Workflow "<workflow>" (ADR-0078)`
- A path with a prefix of the run id, or with an id of no run, gets `{"ok":true}` with the status 200. Nothing changes.

## Read next

- [Durable runs](../concepts/durable-runs.md)
- [ADR-0025](../reference/decisions/0025-cancel-ends-a-run-stop-parks-it.md): why CANCEL ends a run and deletes its
  Sandboxes.
- [`jr2 send`](../reference/cli.md#send)
- [Look inside a Sandbox](look-inside-a-sandbox.md)
