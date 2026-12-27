---
title: Mirror the Kit images
description: Copy the Kit images and the Pinned images to your registry, and make the cluster pull them from there.
---

Copy the Kit images and the Pinned images into your own registry, and make the cluster pull them from there.

An installed Kit builds none of its own images. The nodes pull the [Kit images](../reference/glossary.md#kit-image) from
`ghcr.io/snapwich`: `jr2-orchestrator` and `jr2-operator`; `jr2-harness`, `jr2-proxy` and `jr2-effector`, the three
containers of each [Custodian](../reference/glossary.md#custodian); `jr2-guest`, `jr2-sandbox` and `jr2-repo-cache` when
a Machine has a Workspace; and `jr2-dockerd` when a Workspace has
[Docker access](../reference/glossary.md#docker-access). They pull the
[Pinned images](../reference/glossary.md#pinned-image) from the registries of their owners: the images of kata-deploy,
which `jr2 cluster init` runs to install Kata Containers on a node that has KVM, and the image of the agent-sandbox
controller, from `registry.k8s.io`, which makes the pod of each Sandbox. Mirror these images when the nodes cannot reach
those registries, or when the cluster pulls from one registry only.

`jr2 up` also checks each model that an [Agent](../reference/glossary.md#agent) names, from a pod in the cluster. That
pod uses the Kit images of a Custodian, so the nodes also pull the images of that pod from the mirror.

[`jr2 kit push`](../reference/cli.md#kit-push) copies the images. [`kitRegistry`](../reference/config.md#kitregistry)
tells `jr2 up` where the nodes pull them from:

<<< @/examples/guides/mirror-the-kit-images/jr2.config.ts

## Before you start

- An [Instance](../reference/glossary.md#instance), with its dependencies installed at the
  [Kit version](../reference/glossary.md#kit-version) that you want to mirror.
- Docker with Buildx on your computer. `jr2 kit push` uses `docker buildx imagetools`.
- A registry that you can push to, and that the nodes can pull from. Log in to it with `docker login`. In the commands
  on this page, `<registry>` is the registry and its path, such as `registry.example.com/jr2`.
- Your computer can pull from `ghcr.io`, `quay.io` and `registry.k8s.io`.

## Copy the images

Run `jr2 kit push` in the Instance folder:

```sh
jr2 kit push <registry>
```

```text
…
jr2 kit push — mirroring the v<version> kit images to <registry>
orchestrator: copied ghcr.io/snapwich/jr2-orchestrator:<version> → <registry>/jr2-orchestrator:<version>
operator: copied ghcr.io/snapwich/jr2-operator:<version> → <registry>/jr2-operator:<version>
harness: copied ghcr.io/snapwich/jr2-harness:<version> → <registry>/jr2-harness:<version>
proxy: copied ghcr.io/snapwich/jr2-proxy:<version> → <registry>/jr2-proxy:<version>
effector: copied ghcr.io/snapwich/jr2-effector:<version> → <registry>/jr2-effector:<version>
guest: copied ghcr.io/snapwich/jr2-guest:<version> → <registry>/jr2-guest:<version>
sandbox: copied ghcr.io/snapwich/jr2-sandbox:<version> → <registry>/jr2-sandbox:<version>
repo-cache: copied ghcr.io/snapwich/jr2-repo-cache:<version> → <registry>/jr2-repo-cache:<version>
dockerd: copied ghcr.io/snapwich/jr2-dockerd:<version> → <registry>/jr2-dockerd:<version>
kata/k8s-job-dispatcher: copied ghcr.io/kata-containers/k8s-job-dispatcher:<tag>@<digest> → <registry>/k8s-job-dispatcher:<tag>@<digest>
kata/kata-deploy: copied quay.io/kata-containers/kata-deploy:<tag>@<digest> → <registry>/kata-deploy:<tag>@<digest>
kata/kubectl: copied quay.io/kata-containers/kubectl:<tag>@<digest> → <registry>/kubectl:<tag>@<digest>
agent-sandbox-controller: copied registry.k8s.io/agent-sandbox/agent-sandbox-controller:<tag>@<digest> → <registry>/agent-sandbox-controller:<tag>@<digest>
mirrored 13 image(s), 0 already present
{"registry":"<registry>","version":"<version>","images":{"orchestrator":"<registry>/jr2-orchestrator:<version>","operator":"<registry>/jr2-operator:<version>","harness":"<registry>/jr2-harness:<version>","proxy":"<registry>/jr2-proxy:<version>","effector":"<registry>/jr2-effector:<version>","guest":"<registry>/jr2-guest:<version>","sandbox":"<registry>/jr2-sandbox:<version>","repo-cache":"<registry>/jr2-repo-cache:<version>","dockerd":"<registry>/jr2-dockerd:<version>","kata/k8s-job-dispatcher":"<registry>/k8s-job-dispatcher:<tag>@<digest>","kata/kata-deploy":"<registry>/kata-deploy:<tag>@<digest>","kata/kubectl":"<registry>/kubectl:<tag>@<digest>","agent-sandbox-controller":"<registry>/agent-sandbox-controller:<tag>@<digest>"}}
```

`<version>` is the Kit version. On each line, `<tag>` and `<digest>` are the tag and the digest of that image, which
this Kit version pins. The images of kata-deploy have the names that start with `kata/`. `jr2 kit push` copies each Kit
image, also one that your Instance does not deploy, such as `jr2-dockerd` when no Workspace has Docker access. The first
line (`…`) is the `.env` line, when `.env` sets a variable that your shell does not set. The last line is on stdout. The
other lines are on stderr.

`jr2 kit push` copies the images from registry to registry. It copies each platform of an image, with the same digests,
and it does not put the images on your computer.

`jr2 kit push` does not read the Instance. In the Instance folder, the global `jr2` runs the Instance's own `@jr2/cli`
([Forward](../reference/glossary.md#forward)), so the command copies the images of the Instance's Kit version. Outside
an Instance, it copies the images of the version of your global `jr2`.

A version tag of jr2 never moves to different content. Thus `jr2 kit push` does not copy an image that is in the
registry already. You can run it again at any time:

```text
…
jr2 kit push — mirroring the v<version> kit images to <registry>
orchestrator: already present — <registry>/jr2-orchestrator:<version>
operator: already present — <registry>/jr2-operator:<version>
harness: already present — <registry>/jr2-harness:<version>
proxy: already present — <registry>/jr2-proxy:<version>
effector: already present — <registry>/jr2-effector:<version>
guest: already present — <registry>/jr2-guest:<version>
sandbox: already present — <registry>/jr2-sandbox:<version>
repo-cache: already present — <registry>/jr2-repo-cache:<version>
dockerd: already present — <registry>/jr2-dockerd:<version>
kata/k8s-job-dispatcher: already present — <registry>/k8s-job-dispatcher:<tag>@<digest>
kata/kata-deploy: already present — <registry>/kata-deploy:<tag>@<digest>
kata/kubectl: already present — <registry>/kubectl:<tag>@<digest>
agent-sandbox-controller: already present — <registry>/agent-sandbox-controller:<tag>@<digest>
mirrored 0 image(s), 13 already present
…
```

## Pull from the mirror

Set `kitRegistry` in `jr2.config.ts`, as in the example. The example reads it from `.env`. Add this line to `.env`:

```text
JR2_KIT_REGISTRY=<registry>
```

Give `kitRegistry` the same value that you gave `jr2 kit push`, with no `/` at the end. The nodes then pull each Kit
image that the Instance deploys as `<registry>/jr2-<name>:<version>`, each image of kata-deploy and
`<registry>/agent-sandbox-controller:<tag>@<digest>`. Each Pinned image is under `<registry>`, with the last part of its
name and the same tag and digest.

`jr2 version --local` shows where the Kit images come from:

```sh
jr2 version --local
```

```text
→ .env: JR2_KIT_REGISTRY, …
cli:       <version>    <instance folder>/node_modules/@jr2/cli
global:    <global version>    <global folder>
kit:       <version>    <instance folder>/node_modules/@jr2/orchestrator  ok
instance:  my-instance  <instance folder>  (installed kit → <registry>)
node:      v24.18.0
```

`<instance folder>` is the path of your Instance folder. `<global version>` and `<global folder>` are the version and
the folder of your global `jr2`, which runs the Instance's own `@jr2/cli`. `node` gives your version of Node.js.

Then converge:

```sh
jr2 up
```

```text
…
images: installed kit — the published v<version> Kit images orchestrator, operator, harness, proxy, effector, guest, sandbox, repo-cache, pulled from <registry> (kitRegistry)
…
converged — `jr2 run <workflow>` when ready
```

The `images:` line names the Kit images that this converge deploys. With
[Docker access](../reference/glossary.md#docker-access), it also names `dockerd`.

The [`jr2 cluster`](../reference/cli.md#cluster-init) commands read no `jr2.config.ts`. On a cluster that pulls from the
mirror, give each of these the registry on the command line:

```sh
jr2 cluster init --kit-registry <registry>
jr2 cluster prove --kit-registry <registry>
jr2 cluster remove --kit-registry <registry>
```

`jr2 cluster init` and `jr2 cluster prove` run short pods to read and to try each node. The nodes pull their images
`<registry>/jr2-operator:<version>` and `<registry>/jr2-harness:<version>`. `jr2 cluster init` and `jr2 cluster remove`
also run the images of kata-deploy from `<registry>`, to install and to remove Kata.

## Mirror each new Kit version

The mirror holds the images of the versions that you copied, and no others. `jr2 up` never pushes to `kitRegistry`.
Thus, when you upgrade the Kit version, run `jr2 kit push <registry>` again before `jr2 up`. Run it in the Instance
folder after you install the new version. See [Upgrade the Kit version](upgrade-the-kit-version.md).

One mirror can serve each Instance on the cluster, and each cluster of your organization. It can hold the images of more
than one Kit version.

`kitRegistry` is not `registry`. [`registry`](../reference/config.md#registry) is where `jr2 up` pushes the images that
it builds. `kitRegistry` is where the nodes pull the Kit images and the Pinned images. You can set one, the other, or
both.

jr2 sets no image pull secret on its pods. The nodes must pull from the mirror with no pull secret.

## Rules

- `jr2 kit push` needs the registry:

  ```text
  jr2 kit push: no target registry
  usage: jr2 kit push <registry>
  …
  ```

  It exits with code 2.

- `push` is the only subcommand of `jr2 kit`. `jr2 kit` refuses any other word with `unknown kit subcommand: <word>`,
  and exits with code 2. With no word, it prints `jr2 kit: no subcommand`, and exits with code 2.
- When the image is not at its published place, `jr2 kit push` stops:
  `error: <image>: <source> is not there, so nothing can be mirrored to <target>`. `<image>` is the name at the start of
  the line of that image, such as `harness`, `dockerd` or `agent-sandbox-controller`. `<source>` is its published
  reference, and `<target>` is its reference in the mirror. The next lines of the error say why. Check that `<version>`
  is a released Kit version.
- When a copy fails, `jr2 kit push` stops, and exits with code 1. It gives
  `error: Command failed: docker buildx imagetools create -t <target> <source>`, then the lines of Docker. Check that
  `docker login` has logged you in to the registry, and that the registry is reachable.

## Read next

- [Converge](../concepts/converge.md)
- [ADR-0044](../reference/decisions/0044-kit-images-live-at-a-canonical-home-a-self-host-mirrors-it.md): the canonical
  place of the Kit images, and the mirror.
- [ADR-0059](../reference/decisions/0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md): the Custodian
  and its `proxy` container.
- [ADR-0001](../reference/decisions/0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md):
  agent-sandbox, whose controller image is a Pinned image.
- [ADR-0085](../reference/decisions/0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md):
  Kata Containers, whose kata-deploy images are Pinned images, and the Kit image `jr2-dockerd`.
- [Move from kind to a shared cluster](move-from-kind-to-a-shared-cluster.md)
