---
title: Install
description: Install the tools that jr2 needs and the jr2 CLI, and make a kind cluster on your computer.
---

At the end of this page, you have the [jr2 CLI](../reference/glossary.md#jr2-cli) and a kind cluster on your computer,
with Cilium and Kata Containers. The next pages use them to make an [Instance](../reference/glossary.md#instance) and
run it.

## Before you start

This is the first page of the tutorial. You need a computer with these tools:

- [Node.js](https://nodejs.org/) 24 or later. Node.js includes npm.
- [Docker](https://docs.docker.com/get-started/get-docker/). Make sure that the Docker daemon runs.
- [kind](https://kind.sigs.k8s.io/docs/user/quick-start/#installation), which runs a Kubernetes cluster in Docker.
- [kubectl](https://kubernetes.io/docs/tasks/tools/), which speaks to the cluster.
- The [cilium CLI](https://github.com/cilium/cilium-cli/releases), which installs Cilium in the cluster.

kind makes the cluster from Docker containers. `jr2 up` builds an image with Docker and loads it into the kind cluster.
kubectl is the tool that `jr2 up`, `jr2 run` and the other commands use to speak to the cluster. Cilium is the network
of the cluster. It enforces the NetworkPolicies that hold the [Fence](../reference/glossary.md#fence) of each
[Sandbox](../reference/glossary.md#sandbox).

A Sandbox runs on a kernel of its own when the kind node has KVM. The kind node uses the devices of Docker's host: your
computer on Linux, or on macOS and Windows, the virtual machine of Docker. On a Linux computer, KVM is the file
`/dev/kvm`. Run `ls -l /dev/kvm` to check for it.

Without KVM, a Sandbox can use only the kernel of the kind node, with no kernel boundary. `jr2 up` refuses that until
you accept it for the cluster. [Install Kata Containers](#install-kata-containers) gives the commands.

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

Save this file as `kind-jr2.yaml`. It sets the kind node so that a Sandbox can run on a kernel of its own. It also turns
off the network of kind (kindnet), because kindnet lets a new pod send for a short time before it enforces the pod's
NetworkPolicy. `jr2 up` refuses a cluster with kindnet:

<<< @/examples/get-started/install/kind-jr2.yaml

On an arm64 computer, the virtual machine of each Sandbox keeps its memory in `/dev/shm`. This file gives the node the
`/dev/shm` of Docker's host. Thus `/dev/shm` must be large enough for the memory of each Sandbox that runs at one time.
Run `df -h /dev/shm` there to see its size. `jr2 up` stops when `/dev/shm` cannot hold the memory of one Sandbox of the
largest Size. It cannot see whether `/dev/shm` holds all the Sandboxes that run at one time. On an amd64 computer, a
Sandbox keeps nothing in `/dev/shm`.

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
this cluster. The node is not `Ready` until the cluster has a network. [Install Cilium](#install-cilium) installs it.

## Check the Kubernetes version

Run:

```sh
kubectl version
```

The `Server Version` must be `v1.33` or later:

```text
Client Version: v1.35.7
Kustomize Version: v5.7.1
Server Version: v1.36.1
```

Your versions can be different. If the server version is earlier than `v1.33`, delete the cluster with
`kind delete cluster --name jr2`. Then install a newer kind release. Make the cluster again. A
[Workspace](../reference/glossary.md#workspace) and the
[Instance Custodian](../reference/glossary.md#instance-custodian) need Kubernetes 1.33 or later. For an Instance that
has one of them, `jr2 up` refuses an older cluster with this message, where `<server version>` is the `Server Version`
of the cluster:

```text
refusing: kind-jr2 runs Kubernetes <server version>; a Workspace or the Instance Custodian needs Kubernetes 1.33 or newer, where the ServiceCIDR object states the cluster's Service range, which the dial guards of each Custodian and of the Repo cache refuse (ADR-0084, ADR-0037). Run this Instance on a newer cluster, or with no workspace() and no Effect or Agent that the Instance Custodian serves. Nothing was applied.
```

## Install Cilium

Run:

```sh
cilium install --version 1.18.0
```

The cilium CLI installs Cilium 1.18.0 into the cluster of the current kubectl context. Then run:

```sh
cilium status --wait
```

The command waits until Cilium is ready, and then shows its status. This page does not show that output. Then the node
is `Ready`.

Cilium 1.18 enforces the NetworkPolicy of a new pod from its first packet. That is the condition of the Fence. At each
converge of an Instance with a Sandbox, `jr2 up` checks that the Fence holds, and refuses to converge when it does not.
A cluster that you made without `kind-jr2.yaml` runs kindnet, which does not hold the Fence. Delete it with
`kind delete cluster --name jr2`, and make it again from `kind-jr2.yaml`.

## Install Kata Containers

Run:

```sh
jr2 cluster init
```

`jr2 cluster init` prepares the cluster for jr2. It prints its steps as a plan, and asks you before it installs. On each
node that has KVM, it installs Kata Containers with the runtime of jr2. Each Sandbox then runs in a virtual machine with
a kernel of its own. The plan lists each part that the install puts in the cluster and on the node. The install restarts
the container runtime of the node one time. Type `y`:

<!-- output: not run -->

```text
jr2 cluster init — context kind-jr2
cluster init: the plan:
  1. nodes: jr2-control-plane
  2. runtime:
…
  3. policies: applies the admission policies of the operator's bound (ADR-0001) and of the rule for privilege (ADR-0085)
  4. record: names the RuntimeClass kata-jr2 in jr2-system/jr2-cluster
  5. Trials: runs each Trial on each node, and writes the Proofs on it, as jr2 cluster prove does
  6. lower Levels: when no node can serve a Sandbox, asks for each Requirement that failed and has one
run this plan? It installs Kata Containers 4.3.1-2965e57b18bd with jr2's handler on each of these nodes that has KVM, and restarts containerd there: jr2-control-plane. The command reads no Instance, so a sandbox.nodeSelector in jr2.config.ts does not limit it. To name other nodes, answer no and use -l (context kind-jr2) [y/N] y
…
requirements: 1 node, RuntimeClass kata-jr2
  fence       proven       1 of 1 node
  kernel      proven       1 of 1 node
  node reach  proven       1 of 1 node
  limits      proven       1 of 1 node
  privilege   proven       1 of 1 node (needed by Docker access)
  work        proven       1 of 1 node
  docker      proven       1 of 1 node (needed by Docker access)
  query pod   proven       1 of 1 node (needed by a Query)
  operator    proven
cluster init: each node where a Trial ran can serve a Sandbox
```

Each line under `requirements:` is a [Requirement](../reference/glossary.md#requirement), or a function that a Sandbox
needs. `query pod` is the one Requirement that is not of a Sandbox: each [Query](../reference/glossary.md#query) needs
it. `jr2 cluster init` tries each one on the node with a [Trial](../reference/glossary.md#trial). `proven` tells that
the Trial passed, and that the node has the [Proof](../reference/glossary.md#proof). `operator` is of the cluster and
not of a node, so it has no Proof.

On an arm64 computer, `node reach` can be `not proven`: a Sandbox there can connect to the vsock listeners of the node.
The command then asks if you accept the [Level](../reference/glossary.md#level) `open` for this cluster. Type `y` to
continue the tutorial. Do this only on a cluster for development.

When the node has no KVM, the command installs nothing. At the first run, it asks the question before it reads the node.
Type `y`. The command then prints the line
`cluster init: no node has KVM, so jr2 cannot give a Sandbox a kernel of its own in a VM, and it installs nothing (ADR-0085):`,
with the reason for each node, and exits with the code 1. To continue the tutorial, accept the lower Levels for this
cluster. Each Sandbox then uses the kernel of the node. The first two commands each tell you what you give up, and ask
you. Type `y`:

```sh
jr2 cluster accept kernel node
jr2 cluster accept node-reach open
jr2 cluster prove
```

`jr2 cluster prove` tries the node again. Its last line is
`cluster prove: each node where a Trial ran can serve a Sandbox`.

## What happened

You installed the jr2 CLI globally. It is the command that you use for each step of this tutorial. Each Instance also
installs its own copy of `@jr2/cli`. In an Instance folder, the global `jr2` gives the command to that copy. Thus the
version that runs is the version that the Instance pins. The glossary calls this a
[Forward](../reference/glossary.md#forward).

You also made a kind cluster with Cilium as its network, and with Kata Containers on the node when the node has KVM. It
runs Kubernetes 1.33 or later, which jr2 needs. `jr2 cluster init` installs Kata on a node, and `jr2 cluster remove`
removes it. `jr2 up` installs nothing on a node. It runs the Trials that an Instance needs again at each converge, and
writes the Proofs on the Kubernetes object of the node.

`jr2 up` puts in the cluster the parts that an Instance needs, such as the
[Orchestrator](../reference/glossary.md#orchestrator) and the [Custodian](../reference/glossary.md#custodian). It also
installs parts that each Instance of the cluster shares: the operator of jr2, which composes the pod of each Sandbox and
its Custodian, and agent-sandbox, which runs the pod of each Sandbox. `jr2 up` applies the operator at each converge.
The first install of agent-sandbox is in a list that `jr2 up` shows, and it asks you first. In this tutorial, that is
the `jr2 up` of [An Agent in a Sandbox](an-agent-in-a-sandbox.md). The Fence is NetworkPolicies in the namespace of the
Instance, which Cilium enforces. `jr2 up` installs no network and no Kata.

`jr2 up` does the same on a cluster that is not kind.
[Move from kind to a shared cluster](../guides/move-from-kind-to-a-shared-cluster.md) gives each part.
[Converge](../concepts/converge.md) explains what `jr2 up` makes. The [CLI reference](../reference/cli.md) gives each
command and its options.

## Next

[Create an Instance](create-an-instance.md).
