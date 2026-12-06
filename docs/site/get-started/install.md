---
title: Install
description: Install the tools that jr2 needs and the jr2 CLI, and make a kind cluster on your computer.
---

At the end of this page, you have the [jr2 CLI](../reference/glossary.md#jr2-cli) and a kind cluster on your computer.
The next pages use them to make an [Instance](../reference/glossary.md#instance) and run it.

## Before you start

This is the first page of the tutorial. You need a computer with these tools:

- [Node.js](https://nodejs.org/) 24 or later. Node.js includes npm.
- [Docker](https://docs.docker.com/get-started/get-docker/). Make sure that the Docker daemon runs.
- [kind](https://kind.sigs.k8s.io/docs/user/quick-start/#installation), which runs a Kubernetes cluster in Docker.
- [kubectl](https://kubernetes.io/docs/tasks/tools/), which speaks to the cluster.

kind makes the cluster from Docker containers. `jr2 up` builds an image with Docker and loads it into the kind cluster.
kubectl is the tool that `jr2 up`, `jr2 run` and the other commands use to speak to the cluster.

A [Sandbox](../reference/glossary.md#sandbox) runs on a kernel of its own when the kind node has KVM. The kind node uses
the devices of Docker's host: your computer on Linux, or on macOS and Windows, the virtual machine of Docker. On a Linux
computer, KVM is the file `/dev/kvm`. Run `ls -l /dev/kvm` to check for it.

Without KVM, jr2 still runs. Each Sandbox then uses the kernel of the kind node, and `jr2 up` prints a warning about it.
That kernel must have Landlock: Linux 6.2 or later, with `landlock` in its list of security modules. `jr2 up` refuses to
converge without Landlock. With KVM, the kernel of the Sandbox has Landlock.

## Check Node.js

Run:

```sh
node --version
```

The version must be `v24` or later:

```text
v24.18.0
```

Your version can be different.

## Install the jr2 CLI

Run:

```sh
npm i -g @jr2/cli
```

npm installs the `jr2` command and the `@jr2/orchestrator` package that it uses. npm prints its progress and a summary
of the packages that it added. This page does not show that output. The next step checks the install.

## Check the jr2 CLI

Run:

```sh
jr2 --version
```

The CLI shows its version, its folder and the version of Node.js. Outside an Instance, it shows no Instance:

```text
cli:       <version>    /tmp/jr2-dist/npm-global/lib/node_modules/@jr2/cli
instance:  none — no jr2.config.ts walking up from cwd
node:      v24.18.0
```

`<version>` is the version of jr2 that you installed, such as `0.4.1`. The folder is in the global folder of your npm,
so it can be different.

## Make the kind cluster

Save this file as `kind-jr2.yaml`. It sets the kind node so that a Sandbox can run on a kernel of its own:

<<< @/examples/get-started/install/kind-jr2.yaml

With this file, the virtual machine of each Sandbox keeps its memory in `/dev/shm` of your computer. Thus `/dev/shm`
must be large enough for the memory of each Sandbox that runs at one time. Run `df -h /dev/shm` to see its size.
`jr2 up` stops when `/dev/shm` cannot hold the memory of one Sandbox of the largest Size. It cannot see whether
`/dev/shm` holds all the Sandboxes that run at one time.

Run:

```sh
kind create cluster --name jr2 --config kind-jr2.yaml
```

kind makes a cluster with one node. It sets your current kubectl context to the new cluster:

```text
Creating cluster "jr2" ...
…
Set kubectl context to "kind-jr2"
…
```

The context of the cluster is `kind-jr2`. `jr2 up` converges into the current kubectl context, so the next pages use
this cluster.

## Check the Kubernetes version

Run:

```sh
kubectl version
```

The `Server Version` must be `v1.35` or later:

```text
Client Version: v1.35.7
Kustomize Version: v5.7.1
Server Version: v1.36.1
```

Your versions can be different. If the server version is earlier than `v1.35`, delete the cluster with
`kind delete cluster --name jr2`. Then install a newer kind release. Make the cluster again. `jr2 up` refuses an older
cluster with this message, where `<server version>` is the `Server Version` of the cluster:

```text
refusing: kind-jr2 runs Kubernetes <server version>; jr2 needs Kubernetes 1.35 or newer (every Sandbox mounts jr2's runtime as an image volume, ADR-0037). Nothing was applied.
```

## What happened

You installed the jr2 CLI globally. It is the command that you use for each step of this tutorial. Each Instance also
installs its own copy of `@jr2/cli`. In an Instance folder, the global `jr2` gives the command to that copy. Thus the
version that runs is the version that the Instance pins. The glossary calls this a
[Forward](../reference/glossary.md#forward).

You also made a kind cluster. It runs Kubernetes 1.35 or later, which jr2 needs. `jr2 up` puts in it the parts that an
Instance needs, such as the [Orchestrator](../reference/glossary.md#orchestrator) and the
[Custodian](../reference/glossary.md#custodian). A [Sandbox](../reference/glossary.md#sandbox) and the
[Instance Harness](../reference/glossary.md#instance-harness) also need three parts for their network: two admission
policies of jr2, which keep a pod of another namespace off that network; Multus; and a DaemonSet of jr2 that loads a
rule table into each node and puts the three CNI plugins `bridge`, `static` and `tuning` there. The cluster that
`kind create cluster` makes has none of them. The first `jr2 up` of an Instance with a Sandbox or the Instance Harness
installs them, with kubectl, and asks you first. In this tutorial, that is the `jr2 up` of
[A model decides](a-model-decides.md). A Sandbox also needs Kata Containers on a node that has KVM, so that it runs on a
kernel of its own. `jr2 up` installs no Kata: run [`jr2 cluster init`](../reference/cli.md#cluster-init) one time after
you make the cluster. It asks you first, installs Kata on each node that has KVM, and restarts the container runtime of
each such node once. Without KVM it installs nothing, and each Sandbox uses the kernel of its node. A Sandbox also needs
agent-sandbox, the controller that makes the pod of each Sandbox, with two more admission policies of jr2. The first
`jr2 up` of an Instance with a Sandbox installs agent-sandbox, and asks you first. In this tutorial, that is the
`jr2 up` of [An Agent in a Sandbox](an-agent-in-a-sandbox.md). `jr2 up` does the same on a cluster that is not kind.
[Move from kind to a shared cluster](../guides/move-from-kind-to-a-shared-cluster.md) gives each part.
[Converge](../concepts/converge.md) explains what `jr2 up` makes. The [CLI reference](../reference/cli.md) gives each
command and its options.

## Next

[Create an Instance](create-an-instance.md).
