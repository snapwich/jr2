---
title: Send the logs to a log store
description: Send the pod logs and the Kubernetes Events of an Instance to Loki with Alloy, and find the lines of a run.
---

Send the pod logs and the Kubernetes Events of an [Instance](../reference/glossary.md#instance) to a log store, so that
you can read the lines of a run after its pods are gone.

Each component of jr2 writes its lines to the output of its own container, the pod log. jr2 has no client of a log
store. The log of a [Custodian](../reference/glossary.md#custodian) goes away with its pod, when its
[Workspace](../reference/glossary.md#workspace) ends. A log store that collects the pod logs keeps them.

The example on this page uses Alloy 1, Loki 3 and Grafana 11 or later, from the Helm charts `grafana/alloy` and
`grafana/loki`, in the namespace `monitoring`. The Instance is in the namespace `my-instance`. Change `my-instance` to
the namespace of your Instance in the files and in the queries. It is the [`name`](../reference/config.md#name) in
`jr2.config.ts`. When `jr2.config.ts` sets no `name`, it is the name of the Instance folder.

## What each pod prints

| Pod                                                                                                                                                     | Container      | Its lines                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| The [Orchestrator](../reference/glossary.md#orchestrator), `app=jr2-orchestrator`                                                                       | `orchestrator` | `jr2.orchestrator`, one `jr2.incident` line for each new [Incident](../reference/glossary.md#incident), and `jr2.routability`                   |
| The [Instance Custodian](../reference/glossary.md#instance-custodian), `app=jr2-instance-custodian`                                                     | `harness`      | `jr2.harness`, and the conversations of the [Menu](../reference/glossary.md#menu)-only [Agents](../reference/glossary.md#agent) of all the runs |
|                                                                                                                                                         | `proxy`        | `jr2.custodian`                                                                                                                                 |
|                                                                                                                                                         | `effector`     | `jr2.effector`                                                                                                                                  |
| The Custodian of a [Sandbox](../reference/glossary.md#sandbox), `jr2.dev/role=custodian`                                                                | `harness`      | `jr2.harness`, the conversations of the Agents in the Sandbox, and the story of the run in lines that start with `[run]`                        |
|                                                                                                                                                         | `proxy`        | `jr2.custodian`, such as each refusal of the [Egress list](../reference/glossary.md#egress-list)                                                |
|                                                                                                                                                         | `effector`     | `jr2.effector`                                                                                                                                  |
| The Sandbox, `jr2.dev/role=sandbox`                                                                                                                     | `sandbox`      | `jr2.guest`, such as each memory kill of the guard                                                                                              |
|                                                                                                                                                         | `jr2-install`  | `jr2.install`                                                                                                                                   |
| A [Command pod](../reference/glossary.md#command-pod), `jr2.dev/role=command`                                                                           | `command`      | `jr2.guest`                                                                                                                                     |
| A [script pod](../reference/glossary.md#script-pod), `jr2.dev/role=script`, and a [query pod](../reference/glossary.md#query-pod), `jr2.dev/role=query` | `function`     | `jr2.function`: the start of the pod and its errors. What a function writes is on the feed of the run.                                          |
| The Repo cache, `app.kubernetes.io/name=jr2-repo-cache`                                                                                                 |                | `jr2.instance-cache`                                                                                                                            |
| The operator, in `jr2-system`, `app.kubernetes.io/name=operator`                                                                                        |                | The JSON lines of its logger                                                                                                                    |

A line of jr2 starts with `jr2.<family>`, then has `key=value` pairs, one space apart. The first pair is `action=`. A
`jr2.incident` line starts with `level=warn`, then `kind=`. It is the only line of jr2 with `level=`, so a log store
shows each Incident as a warning. A value with a space or another special character is in double quotes. A line that the
Orchestrator writes about one run has `run=`. A reader reads a line by its keys, not by its words. Loki's `logfmt`
parser reads these pairs.

The lines of a [Conversation](../reference/glossary.md#conversation) are prose for a person:
`[<agent>] [<Instance ID>] …`. They hold the prompts, the words of the model, the calls of its tools and their results.
Thus they can hold the words that people wrote, and what an Agent read in a [Repo](../reference/glossary.md#repo).
[Read the pod log](watch-a-run.md#read-the-pod-log) tells how to read them.

## Choose the labels

Loki keeps one stream for each set of label values. A label that gets a new value for each run makes a new stream for
each run, and Loki slows down. Thus this config keeps two kinds of fields:

| Field       | From                                                   | Kept as             |
| ----------- | ------------------------------------------------------ | ------------------- |
| `namespace` | the namespace of the pod                               | a stream label      |
| `container` | the name of the container                              | a stream label      |
| `app`       | the pod label `app`, else `app.kubernetes.io/name`     | a stream label      |
| `role`      | the pod label `jr2.dev/role`                           | a stream label      |
| `run`       | the pod label `jr2.dev/run`, or the run id on the line | structured metadata |
| `workspace` | the pod label `jr2.dev/workspace`                      | structured metadata |
| `pair`      | the pod label `jr2.dev/pair`                           | structured metadata |
| `pod`       | the name of the pod                                    | structured metadata |

The pods of a Sandbox, of its Custodian and of a Command pod have the pod labels `jr2.dev/run`, `jr2.dev/workspace` and
`jr2.dev/pair`. Their lines have no `run=`, because the pod serves one run. The Orchestrator puts `run=` on each line
about one run. The pod of the Instance Custodian serves all the runs, and has no pod label `jr2.dev/run`. Of its lines,
only the conversation lines of the [Instance Harness](../reference/glossary.md#instance-harness) and a few `jr2.harness`
lines with `instance_id=` name a run, in the [Instance ID](../reference/glossary.md#instance-id), which starts with the
run id. The config copies the run id of these lines to `run` too.

Thus `run` finds the lines of the Orchestrator, the conversation lines and each line of the pods of the run. It does not
find the other lines of the Instance Custodian: most `jr2.harness` lines, and each line of its `proxy` and `effector`
containers, name no run. Find those lines by their time, and by `agent=` where a line has it, in
`{namespace="my-instance", app="jr2-instance-custodian"}`.

A script pod and a query pod have no label of a run, and their lines name none. Find them by `role`.

These pods have no label `jr2.dev/instance`. The namespace is the Instance.

## Collect the logs with Alloy

This config reads the logs of the pods in `my-instance` and `jr2-system`, and the Events of `my-instance`:

<<< @/examples/guides/send-the-logs-to-a-log-store/config.alloy

- `discovery.kubernetes` finds each container of the pods of the two namespaces.
- `discovery.relabel` makes the fields of the table above from the pod labels.
- `loki.source.kubernetes` reads the logs through the Kubernetes API. Thus one Alloy reads the pods of all the nodes.
- `loki.process` copies the run id of the lines of the Orchestrator and of the Instance Harness to `run`. Then it moves
  `run`, `workspace`, `pair` and `pod` to structured metadata, and removes them from the labels. It also removes the
  label `instance` of `loki.source.kubernetes`, which names the pod.
- `loki.source.kubernetes_events` reads the Events of the namespace, with the label `job="jr2-events"`.

Put the config in a ConfigMap in the namespace of Alloy:

```sh
kubectl -n monitoring create configmap alloy-jr2 --from-file=config.alloy
```

```text
configmap/alloy-jr2 created
```

Then install Alloy with these values. The default ClusterRole of the chart lets Alloy read the pods, their logs and the
Events:

<<< @/examples/guides/send-the-logs-to-a-log-store/alloy-values.yaml

## Let Loki keep structured metadata

Loki keeps structured metadata only with the `tsdb` index, the schema `v13`, and `allow_structured_metadata`. Add these
values to the values of your Loki. They are not a full install: the chart also needs your deployment mode and your
storage. They are for a new Loki:

<<< @/examples/guides/send-the-logs-to-a-log-store/loki-values.yaml

Do not apply the file as it is to a Loki that holds lines. Helm replaces a list in full, so the file would remove the
older entries of `schemaConfig.configs`, and Loki would read the older lines with the wrong schema. Keep each entry that
is there, and add one `v13` entry with a `from` date after today. Then add only `limits_config` and `compactor` from the
file. Loki keeps the older lines in their schema.

## Read the lines of a run

In Grafana, open Explore, select the Loki data source, and give one of these LogQL queries.

The Incident lines of the Instance. Each line has `level=warn`, `kind=`, `run=`, `trace_id=` and the facts of its kind:

```text
{namespace="my-instance", app="jr2-orchestrator"} |= "jr2.incident"
```

Add `| logfmt | kind="memory-kill"` to keep only the memory kills. A memory kill names the processes that held the most
memory, in `top1=` to `top5=`. [Size a Workspace](size-a-workspace.md) tells how to read them.

The lines that name one run: those of the Orchestrator, the conversation lines, and each line of the pods of the run.
Replace `<run id>` with the full run id:

```text
{namespace="my-instance"} | run="<run id>"
```

The Events of the Sandbox of a run. The kubelet and the scheduler write them, such as `FailedScheduling`, `Pulling` or
`Killing`. First find the name of the pod: each line of the run has it in `pod`. Then replace `<sandbox pod>` with it:

```text
{job="jr2-events", namespace="my-instance"} |= "<sandbox pod>"
```

## Link an Incident line to its trace

The `trace_id=` of a `jr2.incident` line is the trace id of its run. A derived field of the Loki data source makes it a
link to the trace. This provisioning file gives Grafana the Loki data source with the derived field:

<<< @/examples/guides/send-the-logs-to-a-log-store/grafana-datasource.yaml

The link goes to the data source with the uid `tempo`. [Follow a run in a trace](follow-a-run-in-a-trace.md) adds it.

## Who can read a conversation

The log store keeps each conversation of each run, by its own rules:

- Each person who can query the log store can read each conversation. A conversation can hold what a Repo holds, the
  output of a [`command`](../reference/authoring-surface/command.md) [Effect](../reference/glossary.md#effect), and the
  words that a person sent to an Agent.
- The log store keeps a line for its own time, such as `retention_period` in the Loki values above. It is not
  [`runs.retain`](../reference/config.md#runs), which is the time that the Orchestrator keeps a run.

Give the log store the trust that you give the Repos of your [Workflows](../reference/glossary.md#workflow). To keep the
conversations out of the log store, use the `stage.match` with `action = "drop"` that is a comment in the config. It
drops each line of a `harness` container that does not start with `jr2.`.

## Rules

- jr2 writes no Kubernetes Event of its own. The Events of the namespace are those of the kubelet, the scheduler and the
  other controllers of the cluster.
- jr2 has no client of a log store. Each component writes only to its pod log, on stdout or on stderr.
- A run id is never a stream label. A run id, a Workspace, a pair and a pod get a new value for each run, so they are
  structured metadata.
- A line of a Sandbox's Custodian and of the [guest agent](../reference/glossary.md#guest-agent) has no `run=`. The pod
  label `jr2.dev/run` names its run.
- A conversation line is not in the form `jr2.<family>`. Do not read it with `| logfmt`.

## Read next

- [Architecture](../concepts/architecture.md)
- [ADR-0087](../reference/decisions/0087-jr2-tells-what-it-does.md): the form of the log lines, each family, and the
  `jr2.incident` line.
- [ADR-0023](../reference/decisions/0023-the-harness-prints-the-conversation.md): the conversation in the pod log.
- [Watch a run](watch-a-run.md)
- [Read a conversation](read-a-conversation.md)
- [Follow a run in a trace](follow-a-run-in-a-trace.md)
- [See an Instance in Grafana](see-an-instance-in-grafana.md): the panel "Incident lines" of the Reliability dashboard
  reads these labels.
