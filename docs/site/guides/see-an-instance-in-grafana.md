---
title: See an Instance in Grafana
description: Scrape the metrics of an Instance with Prometheus, load its three dashboards into Grafana, and add alerts.
---

Get the metrics of an [Instance](../reference/glossary.md#instance) into Prometheus, and its three dashboards into
Grafana.

The [Orchestrator](../reference/glossary.md#orchestrator) counts what its runs do: the runs and their
[Run status](../reference/glossary.md#run-status), the [Gates](../reference/glossary.md#gate), the
[Usage](../reference/glossary.md#usage) of each model, the [Incidents](../reference/glossary.md#incident) and the
[Workspaces](../reference/glossary.md#workspace). It serves these counts on its own port. The Kit ships three Grafana
dashboards that read them: Overview, Usage and Reliability. jr2 does not install Prometheus or Grafana, and `jr2 up`
writes no dashboard and no alert.

The example on this page uses Prometheus 3 and Grafana 11 or later, from the Helm chart
`prometheus-community/kube-prometheus-stack`, in the namespace `monitoring`. The Instance is in the namespace
`my-instance`. Change `my-instance` to the namespace of your Instance in the files. It is the
[`name`](../reference/config.md#name) in `jr2.config.ts`. When `jr2.config.ts` sets no `name`, it is the name of the
Instance folder.

## What the Orchestrator serves

The Orchestrator serves its metrics at `GET /metrics` on port 9464, in OpenMetrics text, with no token. It does this
with no config. `jr2 up` names the port `metrics` on the Orchestrator's container and on its Service `jr2-orchestrator`.
The Service has the label `app: jr2-orchestrator`. The NetworkPolicy of the Orchestrator admits port 9464 from each
namespace, so a Prometheus in another namespace can scrape it. One text of the metrics answers each scrape for 1 s, and
the port holds at most 64 connections.

[Metrics](../reference/metrics.md) gives each metric, its labels and its sample names.

## Scrape with the Prometheus Operator

kube-prometheus-stack has the Prometheus Operator, which reads a ServiceMonitor. Set
[`metrics.serviceMonitor`](../reference/config.md#metrics) in `jr2.config.ts`, so that `jr2 up` writes the
ServiceMonitors:

<<< @/examples/guides/see-an-instance-in-grafana/jr2.config.ts

Then run [`jr2 up`](../reference/cli.md#up):

```sh
jr2 up
```

```text
…
metrics: applying the ServiceMonitor jr2-orchestrator and jr2-system/jr2-operator
…
```

`jr2 up` writes two ServiceMonitors. The Prometheus Operator gives each target the label `job`, from the name of the
Service, and the label `namespace`:

| ServiceMonitor     | Its namespace  | What it scrapes                                                          | `job`                                    |
| ------------------ | -------------- | ------------------------------------------------------------------------ | ---------------------------------------- |
| `jr2-orchestrator` | the Instance's | The port `metrics` of the Service `jr2-orchestrator`, over `http`        | `jr2-orchestrator`                       |
| `jr2-operator`     | `jr2-system`   | The port `https` of the operator's Service, with the scraper's own token | `jr2-controller-manager-metrics-service` |

The operator answers the scrape only when the ServiceAccount of Prometheus can `get` the URL `/metrics`. The ClusterRole
`jr2-metrics-reader` of the operator's manifest gives this right. The Prometheus of kube-prometheus-stack has this right
from the ClusterRole of its chart: with it, the two commands that follow are not necessary. For another Prometheus, find
its ServiceAccount:

```sh
kubectl -n monitoring get prometheus -o jsonpath='{.items[0].spec.serviceAccountName}'
```

Then bind it to the ClusterRole. Replace `<prometheus service account>` with the name that the first command printed:

```sh
kubectl create clusterrolebinding jr2-metrics-reader-prometheus --clusterrole=jr2-metrics-reader --serviceaccount=monitoring:<prometheus service account>
```

```text
clusterrolebinding.rbac.authorization.k8s.io/jr2-metrics-reader-prometheus created
```

A default kube-prometheus-stack reads only the ServiceMonitors that have the label `release` with the name of its Helm
release. The values in [Turn on two features of Prometheus](#turn-on-two-features-of-prometheus) let it read each
ServiceMonitor and each PrometheusRule. If you do not change the values, give the label in `jr2.config.ts`:
`metrics: { serviceMonitor: { labels: { release: "<release>" } } }`. Replace `<release>` with the name of the Helm
release.

## Scrape with no Prometheus Operator

A Prometheus with no Prometheus Operator reads its jobs from `prometheus.yml`. Do not set `metrics.serviceMonitor`: with
it, `jr2 up` refuses a cluster that has no CRD of the ServiceMonitor. Add these jobs:

<<< @/examples/guides/see-an-instance-in-grafana/prometheus.yml

Each job keeps the label `namespace`, because each dashboard selects the Instance by it. The name of each job is the
`job` that the Prometheus Operator gives, so the dashboards and the alerts work in the two setups. The operator's job
needs the ClusterRole binding of the section before.

## Turn on two features of Prometheus

Prometheus reads two parts of the jr2 metrics only when a feature is on:

- **The first value of a new series.** Each series of a jr2 counter and of a histogram has a `_created` sample: the time
  that the series was made, at its first count. With the feature `created-timestamp-zero-ingestion`, Prometheus reads it
  as the start of the series, and `increase()` counts the first value of a new series. Without the feature, Prometheus
  stores each `_created` sample as one more series, one for each series of a counter and of a histogram. The tiles and
  the tables of the dashboards then do not count the first value of each new series, such as the first run of a Workflow
  after the Orchestrator starts.
- **The exemplars.** Each bucket of a jr2 histogram keeps the last run that fell in it as an exemplar, with the labels
  `trace_id` and `run_id`. A heatmap of the dashboards shows each exemplar as a point. The point opens the trace of that
  run. Prometheus keeps exemplars only with its feature `exemplar-storage`. The Prometheus data source of Grafana links
  the label `trace_id` to the data source of the trace store, in `exemplarTraceIdDestinations`.

Add these values to kube-prometheus-stack, and upgrade the Helm release with them:

<<< @/examples/guides/see-an-instance-in-grafana/kube-prometheus-stack-values.yaml

For a Prometheus with no Prometheus Operator, start Prometheus with
`--enable-feature=created-timestamp-zero-ingestion,exemplar-storage`, and give Grafana this data source:

<<< @/examples/guides/see-an-instance-in-grafana/grafana-datasource.yaml

The uid `tempo` is the Tempo data source of [Follow a run in a trace](follow-a-run-in-a-trace.md), which also tells how
to send the spans. An exemplar has the label `trace_id` only while jr2 sends spans, and never for a standing run.

## Load the dashboards

The Kit ships the three dashboards as JSON files in the package `@jr2/orchestrator`. After `npm install`, they are in
`node_modules/@jr2/orchestrator/dashboards/` of the Instance folder. The repo of jr2 has them in
`packages/orchestrator/dashboards/`, at the tag of each release:

| File                   | Dashboard       | Its uid           |
| ---------------------- | --------------- | ----------------- |
| `jr2-overview.json`    | jr2 Overview    | `jr2-overview`    |
| `jr2-usage.json`       | jr2 Usage       | `jr2-usage`       |
| `jr2-reliability.json` | jr2 Reliability | `jr2-reliability` |

Each dashboard asks for a data source of each kind as a variable, so it needs no import step that names a data source.

### With the Grafana sidecar

The sidecar of the Grafana chart loads each ConfigMap with the label `grafana_dashboard: "1"`. The values in
[Turn on two features of Prometheus](#turn-on-two-features-of-prometheus) turn it on for each namespace. This script
makes one ConfigMap for each file:

<<< @/examples/guides/see-an-instance-in-grafana/load-dashboards.sh

```text
configmap/jr2-overview serverside-applied
configmap/jr2-reliability serverside-applied
configmap/jr2-usage serverside-applied
```

Run the script again after you change the [Kit version](../reference/glossary.md#kit-version), so that Grafana has the
dashboards of that version. If a GitOps repo holds your Grafana, copy the three files into it and make one ConfigMap for
each file, with the same label.

### By hand

In Grafana, open Dashboards, then New, then Import. Upload one of the three files, then click Import. Do this for each
file. A dashboard that you import by hand does not change when the Kit version changes: import it again.

## Read the dashboards

Each dashboard has these variables at its top:

- `prometheus`, `tempo` and `loki`: the data sources. The Overview also asks for `tempo`, and the Reliability also asks
  for `loki`. Without a trace store or a log store, only the panel that needs it is empty.
- `namespace`: the Instance. It lists each namespace that has a jr2 Orchestrator. Select one.
- `workflow`: one or more [Workflows](../reference/glossary.md#workflow) of the Instance, or All.

The time range is the last 24 hours, and the dashboards refresh each minute. The link `jr2` at the top opens the other
two dashboards with the same time range and the same variables. Each panel has a description: point to the `i` at its
title to read what it shows and what to do when it is bad.

**jr2 Overview** tells you how the Instance is now:

- How many runs are live, how many Gates are open, and how long the oldest Gate waits.
- How many Workspaces wait for a [Sandbox](../reference/glossary.md#sandbox), what the runs cost, and the part of the
  runs that ended `done`.
- How many [Incidents](../reference/glossary.md#incident) the runs had. A run can have Incidents and end `done`, because
  its Machine recovered from the fault or went on without the work.
- The runs that started and ended over time, by Workflow and by Run status.
- For each Workflow: the runs that ended, the time of a run, and what is live now.
- How many [Scripts](../reference/glossary.md#script) and [Queries](../reference/glossary.md#query) wait, and the pods
  that they have.
- How fast people answer the Gates, the deliveries of each [Hook](../reference/glossary.md#hook), and the standing
  Workflows.
- The runs that ended, from the trace store, with the count of their Incidents and a link to each trace.
- jr2 itself: is the Orchestrator up, its version, the state volume, failed saves, dropped spans, the runs that a
  restart restored, and the API answers.

**jr2 Usage** tells you what the runs use and where it goes:

- The cost, the tokens, and the part of the input that came from the cache, in the time range.
- The cost over time by Workflow and by model, and the tokens by kind.
- How much one run costs and how many tokens it uses, as heatmaps with exemplars.
- A table by Workflow, [Agent](../reference/glossary.md#agent) and model, and a table by Workflow and Agent with the
  nudges for each [Turn](../reference/glossary.md#turn).
- The [Submissions](../reference/glossary.md#submission) with no Usage, which make a total a lower bound.

**jr2 Reliability** tells you what went wrong, and where:

- The Incidents, the memory kills, the Workspaces near their memory limit and the Turns that ended by a fault, in the
  time range.
- The Incidents by kind over time, and the Incident lines from the log store.
- The peak memory of each Workspace against its limit, and the time until a Workspace is ready.
- The time of a Turn, how each Turn ended, and the [Settlements](../reference/glossary.md#settlement).
- The refusals of the [Custodian](../reference/glossary.md#custodian), and the
  [Runaway](../reference/glossary.md#runaway) rerolls.
- The [Effects](../reference/glossary.md#effect) that ended by outcome, and their time.
- The time until a Script or a Query starts in its pod, the script pods that the pool had ready, the programs and the
  calls by outcome, and what jr2 refused of those pods.
- The reads of the looks and of the [Sources](../reference/glossary.md#source), and how each
  [Pool](../reference/glossary.md#pool) ended.

The panel "Incident lines" reads the labels that [Send the logs to a log store](send-the-logs-to-a-log-store.md) gives
the lines. A point on a heatmap opens a trace: [Follow a run in a trace](follow-a-run-in-a-trace.md) tells how to read
it.

### Find why a Script or a Query waits

Open jr2 Overview, and read the row "Scripts and Queries":

| Panel             | The question that it answers                                               | What to do                                                                                                                |
| ----------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Functions waiting | How many Scripts and Queries wait now, for a pod, for a bound or for room? | When it stays above 0, find a run that waits, and read the `waiting:` line of `jr2 status <run id>`. It gives the reason. |
| Pods of functions | How many script pods and query pods are there, ready for work or serving?  | With 0 ready script pods, the next Workspace with a Script waits for a new pod. Raise `functions.readyScriptPods`.        |

Then open jr2 Reliability, and read the row with the same name:

| Panel                    | The question that it answers                                      | What to do                                                                                                                                                                                                                                                                  |
| ------------------------ | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Time to start a function | How long is it from the state to the first start of the function? | Click a point to open the trace. A long time tells of a pool with no ready pod, of a bound, or of a cluster with no room.                                                                                                                                                   |
| Script pods taken        | Did a Script get a `ready` pod, or did it wait for a `new` one?   | Many `new` pods: raise the number of ready pods. If ready pods are there too, they are for other nodes: set `functions.readyScriptPods.nodeClasses` ([Set the pods of Scripts and Queries](set-the-pods-of-scripts-and-queries.md#choose-the-number-of-ready-script-pods)). |
| Programs of Scripts      | How did the programs end?                                         | `exited` has each exit code, also one that is not 0. For `timeout`, `killed` and `unknown`, read `jr2 status <run id>`.                                                                                                                                                     |
| Calls of Queries         | How did the calls end?                                            | `response` has each HTTP status, also a 500. For `refused`, `unreachable` and `unknown`, check the host and the Effect secret.                                                                                                                                              |
| Refusals of functions    | What did jr2 refuse of a pod?                                     | `value` and `request` are faults of your function, such as a call above `maxCalls`. For `frame` and `late`, look for a package that changes how the process works.                                                                                                          |

For each refusal, the log of the Orchestrator has a line `jr2.orchestrator action=function-refused`, with the run and
the Effect. [Set the pods of Scripts and Queries](set-the-pods-of-scripts-and-queries.md) tells how to change each
bound.

### See how the reads of Gates and Pools go

A look and a Source read again and again, and a read that fails does not stop a run at once. The row "Reads and Pools"
of jr2 Reliability shows it:

| Panel          | The question that it answers                                         | What to do                                                                                                                                  |
| -------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Reads          | How many reads of looks and Sources `passed`, and how many `failed`? | For a look, read `look.last.reason` in `jr2 gates`, or the lines `action=look-failed` of the log. For a Source, read `jr2 status <run id>`. |
| Reads by cause | What started the reads?                                              | `timer` is the interval, and `relook` is a Hook or a `wake`. Many `timer` reads beside a Hook: make `every` or `pollEvery` longer.          |
| Pools ended    | How did the Pools end?                                               | For `unread`, the last read of the Source failed and the run ended `failed`. For `deadlocked`, items are left that cannot start.            |

A look that read `not yet` counts as `passed`: the read worked. A standing Pool never ends by itself, so it is not in
"Pools ended". A standing run sends no span, so no point opens its trace. Its metrics count.

## Add the alerts

jr2 ships no alert. This PrometheusRule holds three examples. Change them to agree with how you work:

<<< @/examples/guides/see-an-instance-in-grafana/jr2-alerts.yaml

- `Jr2OrchestratorDown`: no target of the Orchestrator of `my-instance` answers. `absent()` also fires when Prometheus
  has no target, such as when the ServiceMonitor is gone. `absent()` of an expression gives a series with no label, so
  the rule writes the label `namespace` itself. Write one rule for each Instance.
- `Jr2StateVolumeAlmostFull`: the state volume is more than 80% full. At 80% the space guard starts to delete the
  conversations of the runs that ended. Make the volume larger with [`runs.volume`](../reference/config.md#runs).
- `Jr2GateOpenTooLong`: a Gate is open for more than one day. `jr2 gates` lists the open Gates.

Apply the file:

```sh
kubectl apply -f jr2-alerts.yaml
```

```text
prometheusrule.monitoring.coreos.com/jr2-alerts created
```

## Rules

- `jr2 up` refuses `metrics.serviceMonitor` on a cluster with no CRD of the ServiceMonitor, and applies nothing:
  `refusing: metrics.serviceMonitor is set, and <context> has no CRD servicemonitors.monitoring.coreos.com. The Prometheus Operator brings it, and jr2 cluster init does not install it. If you meant another cluster, name it with --context. If not, install the Prometheus Operator (or its CRDs) first, or remove metrics.serviceMonitor from jr2.config.ts (ADR-0087). Nothing was applied.`
- `jr2 up` refuses when it cannot read the CRDs:
  ``refusing: cannot read the CRD servicemonitors.monitoring.coreos.com (<error>). metrics.serviceMonitor needs `list` on customresourcedefinitions, a cluster-scoped right, for the person who runs jr2 up (ADR-0087). Nothing was applied.``
- The config load refuses a `metrics` that is not an object:
  `<file> at metrics: expected an object — metrics is { serviceMonitor?: true | { labels: { release: "prometheus" } } } (ADR-0087)`
- The config load refuses a field of `metrics` other than `serviceMonitor`:
  `<file> at metrics.<field>: not a field — metrics is { serviceMonitor?: true | { labels: { release: "prometheus" } } } (ADR-0087)`
- The config load refuses a `serviceMonitor` that is not `true`, `false` or `{ labels }`:
  `<file> at metrics.serviceMonitor: expected true, false or { labels } — metrics is { serviceMonitor?: true | { labels: { release: "prometheus" } } } (ADR-0087)`
- The config load refuses a field of `serviceMonitor` other than `labels`:
  `<file> at metrics.serviceMonitor.<field>: not a field — metrics is { serviceMonitor?: true | { labels: { release: "prometheus" } } } (ADR-0087)`
- The config load refuses `labels` that is not an object:
  `<file> at metrics.serviceMonitor.labels: expected an object of label keys and values — metrics is { serviceMonitor?: true | { labels: { release: "prometheus" } } } (ADR-0087)`
- The config load refuses a key that is not a Kubernetes label key:
  `<file> at metrics.serviceMonitor.labels: "<key>" is not a label key: <problem>`
- The config load refuses a value that is not a Kubernetes label value:
  `<file> at metrics.serviceMonitor.labels.<key>: "<value>" is not a label value — at most 63 characters of [A-Za-z0-9-_.] that start and end with a letter or a digit, or empty`
- The config load refuses a label key of jr2's own:
  `<file> at metrics.serviceMonitor.labels: "<key>" is a key that jr2 writes on its ServiceMonitors; use another key`
- The operator answers 403 to a Prometheus that is not bound to the ClusterRole `jr2-metrics-reader`. Its target is
  down.
- With `operator.manage: false`, `jr2 up` writes no ServiceMonitor in `jr2-system`. The operator's ServiceMonitor is the
  cluster admin's.
- Without `metrics.serviceMonitor`, `jr2 up` deletes the ServiceMonitor `jr2-orchestrator` of the namespace, if an
  earlier converge wrote it.
- jr2 writes no dashboard object and no PrometheusRule. The dashboards and the alerts are yours.
- A bar and a cell of a heatmap give the exact count of their interval, at each scrape interval. The bars add up to the
  count of the time range. After more than 1 hour with no scrape, the first bar shows the whole count of each series.
- A label of a metric is never a run id. An exemplar and the trace find a run.
- A count starts at 0 when the Orchestrator starts. Without the feature `created-timestamp-zero-ingestion`, a tile and a
  table do not count the first value of a series that is new.
- A collector that scrapes jr2 and sends the samples to Prometheus by remote write 1.0 loses the time of each `_created`
  sample. Remote write 2.0 keeps it, and so does a Prometheus that scrapes jr2 itself.

## Read next

- [Architecture](../concepts/architecture.md)
- [ADR-0087](../reference/decisions/0087-jr2-tells-what-it-does.md): the metrics, their labels, the exemplars and the
  ServiceMonitors.
- [Metrics](../reference/metrics.md)
- [`metrics`](../reference/config.md#metrics)
- [Follow a run in a trace](follow-a-run-in-a-trace.md)
- [Send the logs to a log store](send-the-logs-to-a-log-store.md)
- [Watch a run](watch-a-run.md)
