---
title: Follow a run in a trace
description: Send the spans of each run to a trace store, find the trace of one run, and read where its time went.
---

Send the spans of each run to a trace store, then find the trace of one run and read where its time went.

The [Orchestrator](../reference/glossary.md#orchestrator) makes one trace for each run. The trace shows each
[Turn](../reference/glossary.md#turn) of each [Agent](../reference/glossary.md#agent), the tool calls and the picks of
the Turn, each [Gate](../reference/glossary.md#gate), each [Effect](../reference/glossary.md#effect), the start of each
[Workspace](../reference/glossary.md#workspace) and each [Incident](../reference/glossary.md#incident), in time. Thus
you see which Turn was long, how long a Gate waited for a person, and how long a
[Sandbox](../reference/glossary.md#sandbox) waited for a node. The Orchestrator sends the spans as OTLP over HTTP. Any
trace store that receives OTLP over HTTP can keep them.

The example on this page uses Tempo 3, from the Helm chart `tempo` of the repository
`https://grafana-community.github.io/helm-charts`, in the namespace `monitoring`, and Grafana 11 or later. In the
commands and the queries, replace these values:

- `<namespace>`: the namespace of your [Instance](../reference/glossary.md#instance). It is the
  [`name`](../reference/config.md#name) in `jr2.config.ts`. When `jr2.config.ts` sets no `name`, it is the name of the
  Instance folder.
- `<run id>`: the full run id. `jr2 run` prints it in the line `run <run id> (<workflow>) — attached`, and `jr2 runs`
  lists it as `runId`.

## Run a trace store

Install Tempo with these values. They make the Service `tempo` in the namespace `monitoring`, which receives OTLP over
HTTP on port 4318 and answers Grafana on port 3200:

<<< @/examples/guides/follow-a-run-in-a-trace/tempo-values.yaml

The Orchestrator's NetworkPolicy does not limit what it sends, so it reaches a trace store in each namespace. An
OpenTelemetry Collector that receives OTLP over HTTP also works, in place of Tempo or in front of it.

## Send the spans

Set [`traces.endpoint`](../reference/config.md#traces) in `jr2.config.ts` to the receiver of the trace store:

<<< @/examples/guides/follow-a-run-in-a-trace/jr2.config.ts

Then run [`jr2 up`](../reference/cli.md#up). The Orchestrator loads the config with no restart, and sends each span that
ends after the publish. jr2 posts to `<endpoint>/v1/traces`. When the path of the URL ends in `/v1/traces`, jr2 posts to
the URL as it is. A URL with no port uses port 80 for `http:` and 443 for `https:`, not 4318.

jr2 sends no header but the content type, and no key. Thus a receiver that asks for a key refuses each batch. An
`https:` endpoint needs a certificate of a public CA or of the cluster's own CA.

A Turn that was open when you ran `jr2 up` has a span with no tool calls and no picks. Its `jr2.usage.complete` is
`false`. The runs that start after the publish have full traces.

## What a trace holds

A run is one trace, and each span comes when it ends:

| Span              | Its time                                                                                                        |
| ----------------- | --------------------------------------------------------------------------------------------------------------- |
| `run <workflow>`  | The whole run. It is the root span, with the status and the [Usage](../reference/glossary.md#usage) of the run. |
| `turn <agent>`    | One Turn, with the Usage of its model calls.                                                                    |
| `tool <name>`     | A tool call of the Turn. Read [Read a Turn](#read-a-turn) before you use it.                                    |
| `pick <event>`    | A pick of the Turn, until jr2 answered it.                                                                      |
| `incident <kind>` | An Incident, at its time, with no length.                                                                       |
| `gate <gate>`     | A Gate, from when it opened to when it closed.                                                                  |
| `effect <kind>`   | An Effect, from its first intent to its end.                                                                    |
| `workspace start` | The start of a Workspace, until its body started.                                                               |
| `placing`         | The wait of the Sandbox for a node or for quota, under its `workspace start`.                                   |
| `function wait`   | The wait of a Script or of a Query until its function started in a pod, under its `effect <kind>`.              |
| `program`         | A program that a Script started, with its outcome and its exit code. It never has the arguments.                |
| `call <kind>`     | A call of a Query, `http` or `mcp`, with its name in `uses`, its outcome and its status. It never has the url.  |

[Spans](../reference/spans.md) gives each span with its attributes, its events and its status.

The span of a Turn comes 5 to 30 seconds after the Turn ends, because jr2 waits for the Usage of its last model call.
The root span comes up to 30 seconds after the run ends. Thus the trace of a live run shows the spans that ended, and it
has no root span until the run ends.

## Read the traces in Grafana

Add Tempo as a data source of Grafana. This provisioning file gives it the uid `tempo`:

<<< @/examples/guides/follow-a-run-in-a-trace/grafana-datasource.yaml

[Send the logs to a log store](send-the-logs-to-a-log-store.md) links each Incident line to its trace with this uid.

## Find the trace of a run

The trace id of a run is its run id with no dashes. Thus you need no search. Remove the dashes:

```sh
echo <run id> | tr -d -
```

For the run `41ca7842-786f-44ca-9083-47109500da5f`, the command prints:

```text
41ca7842786f44ca908347109500da5f
```

In Grafana, open Explore and select the Tempo data source. In the TraceQL query, paste the trace id, then run the query.
Grafana shows the trace.

There are two more ways to the trace of a run:

- **From a histogram of the metrics.** Each bucket of a jr2 histogram keeps the last run that fell in it, as an exemplar
  with the labels `trace_id` and `run_id`. A heatmap with exemplars shows each one as a point, and the point links to
  the trace. Prometheus keeps exemplars only with its feature `exemplar-storage`, and Grafana links a point to the trace
  only with `exemplarTraceIdDestinations`:
  [Turn on two features of Prometheus](see-an-instance-in-grafana.md#turn-on-two-features-of-prometheus) tells both. The
  heatmaps of the jr2 dashboards show the exemplars. [Metrics](../reference/metrics.md) tells which metrics are
  histograms.
- **From an Incident line.** The Orchestrator prints one `jr2.incident` line for each Incident. Its `trace_id=` is the
  trace id of the run. [Send the logs to a log store](send-the-logs-to-a-log-store.md) makes it a link to the trace.

## Search with TraceQL

Only the root span of a run has `jr2.run.id`. These are the runs of the [Workflow](../reference/glossary.md#workflow)
`release` that ended `failed`:

```text
{ resource.service.name = "jr2" && resource.service.namespace = "<namespace>" && span.jr2.workflow = "release" && span.jr2.run.status = "failed" }
```

These are the memory kills of the Instance. Each one is a span of its own, under the Turn of its time:

```text
{ resource.service.name = "jr2" && resource.service.namespace = "<namespace>" && span.jr2.incident.kind = "memory-kill" }
```

`span.jr2.run.status` also takes `done`, `error`, `cancelled`, `lost` and `drifted`. `span.jr2.incident.kind` takes each
kind of Incident: `memory-kill`, `kernel-kill`, `sandbox-lost`, `sandbox-replaced`, `harness-restart`, `runaway`,
`provider-error` and `orchestrator-restart`. The root span also has `span.jr2.usage.cost_usd`, the cost of the run in US
dollars. Thus `span.jr2.usage.cost_usd > 1` finds the runs that cost more than one dollar.

A run can have [Incidents](../reference/glossary.md#incident) and end `done`, because its Machine recovered from the
fault or went on without the work. The root span then has no error. Its `span.jr2.run.incidents` has the count, so this
finds each run that had a fault:

```text
{ resource.service.name = "jr2" && resource.service.namespace = "<namespace>" && span.jr2.run.incidents > 0 }
```

## Read a Turn

The span `turn <agent>` holds the Turn from its start to its end. Its attributes give the model, how the Turn ended
(`jr2.turn.cause`: `pick`, `aborted` or `fault`) and the tokens and the cost of its model calls. When
`jr2.usage.complete` is `false`, the Usage on the span is a lower bound. Its events tell what jr2 did in the Turn:

- `nudge`: the Agent sent no pick, and jr2 prompted it again.
- `wake`: the picks of the Agent are allowed again.
- `reroll`: the [Harness](../reference/glossary.md#harness) ended a [Runaway](../reference/glossary.md#runaway), and the
  Turn starts again in a new [Conversation](../reference/glossary.md#conversation).
- `notice`: the Agent got a Notice, such as `memory-limit`. The event gives the kind of the Notice only.
- `compaction`: jr2's engine made the context of the Turn smaller, a [Compaction](../reference/glossary.md#compaction).

Under the Turn are its tool calls and its picks:

- A `tool <name>` span starts when the model asked for the call. It ends at the next entry of the conversation that is
  not of the same answer. Thus the calls of one answer end together, and the span holds the time of all of them and,
  most times, the time of the model's next answer. It is not the time of the call. jr2 does not know when a call ran.
- A `pick <event>` span starts when the model asked for the pick, and ends when jr2 answered it. It holds the work that
  the pick started, such as an Effect that the [Machine](../reference/glossary.md#machine) ran before it answered.
- An `incident <kind>` span under the Turn tells what went wrong during the Turn, such as a memory kill. Its status is
  `ERROR`.

The other spans under the root tell where the time of the run went outside the Turns. A long `gate <gate>` is a person
who did not answer. A long `placing` is a Sandbox that waited for a node or for quota.

## Read a Script or a Query

The span `effect script` or `effect query` holds the whole time of a [Script](../reference/glossary.md#script) or of a
[Query](../reference/glossary.md#query). The spans under it tell where that time went:

- `function wait` is the time before the function started. A long one is a wait for a pod or for a bound of the
  Instance. The panels of [See an Instance in Grafana](see-an-instance-in-grafana.md#find-why-a-script-or-a-query-waits)
  tell which one.
- `program` starts when the Script asked for the program. So it holds the wait for room too, and not only the time that
  the program ran.
- `call http` and `call mcp` start when the function made the call. Each one also holds its wait for room.

The time that no span under the Effect has is the time of the function itself, of its file calls such as `$.read`, and
of each program or call after the first 128. jr2 writes no arguments, no url and no output into a span. To read what a
program wrote, use the feed: [Watch the output of an Effect](watch-a-run.md#watch-the-output-of-an-effect).

## When spans are lost

The Orchestrator never holds a run for a span. It keeps at most 2048 spans that wait to go. When the trace store is slow
or does not answer, a span that comes to a full buffer is lost. A batch that the store refuses is lost too. The counter
[`jr2_dropped_spans`](../reference/metrics.md#metric-jr2-dropped-spans) counts each lost span. The Orchestrator also
prints one line when the losses start, and one when the sends work again:

```text
jr2.orchestrator action=spans-dropped reason=full spans=1
jr2.orchestrator action=spans-resumed dropped=37
```

`reason=` is `full`, `refused`, `rejected`, `removed`, `closed`, `no-endpoint` or `unencodable`. With `refused`, the
line also gives the HTTP status of the store in `status=`. The Orchestrator follows no redirect. A store that answers
with a redirect, such as `status=307` or `status=308`, refuses each batch: write its final URL in `traces.endpoint`. An
exemplar of a run whose spans were lost names a trace that is not complete.

## Rules

- The config load refuses a `traces` that is not an object:
  `<file> at traces: expected an object — traces is { endpoint: "http://<host>:4318" }, a literal URL (ADR-0087)`
- The config load refuses a field of `traces` other than `endpoint`:
  `<file> at traces.<field>: not a field — traces is { endpoint: "http://<host>:4318" }, a literal URL (ADR-0087)`
- The config load refuses an endpoint that is absent or empty, such as one that reads `process.env`:
  `<file> at traces.endpoint: expected a URL, got <type> — the Orchestrator reads this file in its pod with no .env, so write the endpoint as a literal — traces is { endpoint: "http://<host>:4318" }, a literal URL (ADR-0087)`
- The config load refuses an endpoint that is not a URL:
  `<file> at traces.endpoint: "<endpoint>" is not a URL — traces is { endpoint: "http://<host>:4318" }, a literal URL (ADR-0087)`
- The config load refuses an endpoint that is not `http:` or `https:`:
  `<file> at traces.endpoint: "<endpoint>" is not an http: or https: URL`
- The config load refuses an endpoint with a user or a password:
  `<file> at traces.endpoint: the URL has a user or a password; jr2 sends no credential to the endpoint`
- The config load refuses an endpoint with a query or a fragment:
  `<file> at traces.endpoint: "<endpoint>" has a query or a fragment`
- The config load refuses a port to which `fetch` never connects, such as 6000:
  `<file> at traces.endpoint: port <port> is a port to which fetch never connects (a "bad port" of the Fetch standard); give the collector another port, such as 4318`
- A span never holds the text of a conversation, the arguments of a tool, a
  [Steering message](../reference/glossary.md#steering-message), the payload of an event, or the name of a
  [Caller](../reference/glossary.md#caller).
- The trace store gets run ids, [Turn IDs](../reference/glossary.md#turn-id),
  [Instance IDs](../reference/glossary.md#instance-id), the ids of the Effects, the names of the Workspaces, the names
  of the Machine, the state names of a [Chart](../reference/glossary.md#chart), the id of each item of a
  [Pool](../reference/glossary.md#pool) in `jr2.dispatch.key` (the author's `itemId` makes it from the item's data) and
  the Usage of each run and Turn, with no token of jr2. Whoever can read the trace store reads them. Give it the trust
  that you give the log store of the cluster.
- A standing run sends no span. Each worker of its Pool is a trace of its own, and its `jr2.starter.run` names the
  standing run.
- The time of a `tool` span is not the run time of the call.

## Read next

- [Durable runs](../concepts/durable-runs.md)
- [ADR-0087](../reference/decisions/0087-jr2-tells-what-it-does.md): the spans, their ids, and what the trace store
  gets.
- [Spans](../reference/spans.md)
- [`traces`](../reference/config.md#traces)
- [Metrics](../reference/metrics.md)
- [See an Instance in Grafana](see-an-instance-in-grafana.md)
- [Send the logs to a log store](send-the-logs-to-a-log-store.md)
- [Watch a run](watch-a-run.md)
