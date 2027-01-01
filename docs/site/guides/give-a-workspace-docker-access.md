---
title: Give a Workspace Docker access
description: Give the programs of a Workspace a Docker daemon in its Sandbox, to build images and run containers.
---

Give the programs of a [Workspace](../reference/glossary.md#workspace) a Docker daemon in its
[Sandbox](../reference/glossary.md#sandbox).

[Docker access](../reference/glossary.md#docker-access) is the `docker` option of
[`workspace()`](../reference/authoring-surface/workspace.md). With `docker: true`, the Sandbox pod gets a Docker daemon
in a container of its own. The [Agent](../reference/glossary.md#agent)'s
[Working tools](../reference/glossary.md#working-tools) and each [`command`](../reference/authoring-surface/command.md)
of the Workspace that names no [Effect secret](../reference/glossary.md#effect-secret) can then build images and run
containers. For example, they can run a database for the integration tests. In this example, the
[Workflow](../reference/glossary.md#workflow) `workflows/integration.ts` starts the database of the
[Repo](../reference/glossary.md#repo) with `docker compose`, and runs the tests:

<<< @/examples/guides/give-a-workspace-docker-access/workflows/integration.ts

The [Sandbox Image](../reference/glossary.md#sandbox-image) needs the `docker` CLI. Save this file as
`workflows/docker-cli/Dockerfile`:

<<< @/examples/guides/give-a-workspace-docker-access/workflows/docker-cli/Dockerfile{dockerfile}

Docker access needs a Sandbox on a kernel of its own. A [Sandbox node](../reference/glossary.md#sandbox-node) must have
the [Proof](../reference/glossary.md#proof) of it. [`jr2 cluster init`](../reference/cli.md#cluster-init) installs Kata
on each node with KVM, and then proves the node. Then run `jr2 up`. It prints one line for each Workspace with Docker
access. Before it applies the pods of the Instance, it prints one more line when its admission policy is in force (see
[The cluster](#the-cluster)). The report names each [Requirement](../reference/glossary.md#requirement) that Docker
access adds. [Converge](../concepts/converge.md#what-a-sandbox-needs-of-its-cluster) explains the Requirements and the
Proofs:

```sh
jr2 up
```

```text
…
docker: workflow "integration": Docker access (ADR-0085)
…
docker: jr2-sandbox-privileged is in force: a server-side dry run of a Sandbox pod with the daemon's privileged container on kata-jr2 was admitted, and it denied the same pod with no RuntimeClass and the same pod with no node affinity to the Proof of a kernel of its own (ADR-0085)
…
requirements: 1 Sandbox node, RuntimeClass kata-jr2
…
  privilege   proven       1 of 1 node (needed by workflow "integration")
  work        proven       1 of 1 node
  docker      proven       1 of 1 node (needed by workflow "integration")
…
```

## Choose the value

| Value                          | What the Sandbox gets                                                                                           |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `false`, or no value           | No Docker daemon. This is the default.                                                                          |
| `true`                         | A Docker daemon that runs as root in the kernel of the Sandbox.                                                 |
| `{ enabled: true, resources }` | A Docker daemon, and a part of the [Size](../reference/glossary.md#size) for the daemon. See [Memory](#memory). |

Docker access gives [Workspace code](../reference/glossary.md#workspace-code) root in the kernel of the Sandbox, and
nothing of jr2's. A container that Workspace code starts with `--privileged` can reach the files and the processes of
each container of the pod. What it can reach there is the Sandbox's own: `/work`, the
[guest agent](../reference/glossary.md#guest-agent), and the [Stand-in](../reference/glossary.md#stand-in) of each
secret that the Workspace grants, which Workspace code can read with no Docker. While a Turn of a
[guest harness](../reference/glossary.md#guest-harness) is open, the Turn's token is there too, and Workspace code reads
it with no Docker as well ([Secrets and trust](../concepts/secrets-and-trust.md#the-keys-and-the-tokens)). The
[Harness](../reference/glossary.md#harness), the [Effector](../reference/glossary.md#effector) and each key are in the
[Custodian](../reference/glossary.md#custodian) of the Sandbox, not in the pod. Workspace code can stop the guest agent.
That ends the work of its own Sandbox, and gives it nothing outside the Sandbox.

One thing of a person's is in reach: the [User Container](../reference/glossary.md#user-container). With Docker access,
Workspace code can reach its files and processes, and thus the credentials of a session there, such as a forwarded ssh
agent. jr2 does not see these credentials. `jr2 up` warns for each Workspace with Docker access and a User Container,
and continues:

```text
warning: docker: workflow "<workflow>" has a workspace() with Docker access and a User Container: Workspace code can be root in the Sandbox's kernel and reach the files and processes of the User Container, and so the credentials of a person's session there, such as a forwarded ssh agent, which jr2 does not see (ADR-0085, ADR-0005)
```

Docker access is a fact of the [Machine](../reference/glossary.md#machine), as its Sandbox Image is. A run cannot change
it. The [Instance](../reference/glossary.md#instance) that registers the Machine can change it with
[`customize()`](../reference/authoring-surface/customize.md). For example, `customize(machine, { docker: true })` gives
Docker to a Machine of a package.

## What the Sandbox gets

- A container `dockerd` in the Sandbox pod, from the [Kit image](../reference/glossary.md#kit-image) `jr2-dockerd`, at a
  version of Docker that jr2 pins. It is privileged in the kernel of the Sandbox, not on the node. Because it is
  privileged, it has no seccomp profile. It holds no credential.
- The daemon listens on Docker's own socket, `/var/run/docker.sock`. The `sandbox` container mounts the folder of the
  socket, and the socket belongs to the work group of the pod. Thus `docker` and each tool find the daemon with no
  setting. jr2 sets no `DOCKER_HOST`, and the daemon has no TCP listener.
- The daemon mounts `/work` at `/work`.
- Docker keeps its images and its containers on a disk of its own in the virtual machine. The disk is not part of the
  Size.
- The pod is ready only when the daemon answers. Thus the first [Turn](../reference/glossary.md#turn) finds Docker. The
  daemon answers about 5 to 10 seconds after its container starts, and up to about 30 seconds on a busy node.

The [Briefing](../reference/glossary.md#briefing) of an Agent does not tell it that it has Docker. An Agent finds
Docker's socket, and `docker info` tells it the rest. Tell the Agent in its instructions when your task needs Docker.

## Give the image the docker CLI

jr2 adds no Docker client to the Sandbox. The Sandbox Image brings it, as the example does. When the image has no
`docker` on its `PATH`, the pod does not start. [Add tools to the Sandbox](add-tools-to-the-sandbox.md) tells how to
make the image.

## Pull images through the Fence

An image pull goes to the Custodian through the [Fence](../reference/glossary.md#fence), as all traffic of the Sandbox
does. jr2 adds no entry to the [Egress list](../reference/glossary.md#egress-list) for Docker. List each name of each
registry that the Workspace pulls from, on the `workspace()` or in `egress` of `jr2.config.ts`:

| Registry   | The names                                                                                                |
| ---------- | -------------------------------------------------------------------------------------------------------- |
| Docker Hub | `registry-1.docker.io`, `auth.docker.io` and `production.cloudfront.docker.com`                          |
| GitHub     | `ghcr.io` and `pkg-containers.githubusercontent.com`                                                     |
| Quay       | `quay.io`, and the names of its blob hosts, such as `cdn01.quay.io`, `cdn02.quay.io` and `cdn03.quay.io` |

A pull that fails names the host that it could not reach. Add that name to the list.

A registry must be a [Tunneled host](../reference/glossary.md#tunneled-host). Do not write `intercept: true` for a
registry. The Custodian removes each credential header that it sends to an
[Intercepted host](../reference/glossary.md#intercepted-host), and a registry needs its own token, also for a public
image. Thus a pull from an Intercepted registry fails with `401 Unauthorized`.

jr2 gives the daemon no login to a registry. Docker Hub limits the pulls with no login for each address, so many
Sandboxes that pull from Docker Hub can reach that limit.

A container that the daemon starts gets the same Egress list. A name that the list does not permit is refused there too.
It does not trust the CA of the Sandbox. When a program in a container needs an Intercepted host, copy the CA bundle
into `/work`, and mount it into the container. The daemon itself trusts the CA of the Sandbox and the `caBundle`.

## Mount a Worktree into a container

The daemon sees `/work` at the same path. Thus `-v` with a path in `/work` names the same files in the container. A path
outside `/work`, such as a folder of `mktemp -d`, is a different, empty folder for the daemon. This mounts the Worktree
of the command at the same path:

```sh
docker run --rm -v "$PWD:$PWD" -w "$PWD" node:24-slim npm test
```

A file that a container writes in a folder of a [Repo Slot](../reference/glossary.md#repo-slot) belongs to root, with
the work group of the Sandbox, and is group-writable. Thus the Agent can change it and remove it. Outside those folders,
it has the mode that the container gives it.

## Publish a port

`docker run -p 3000:80` publishes the port on each address of the pod. The Agent's programs reach it at
`127.0.0.1:3000`. The Fence admits no connection to a Sandbox, so nothing outside the pod reaches such a port. To
publish on the loopback only, write `-p 127.0.0.1:3000:80`, or `127.0.0.1:5432:5432` in the `ports` of `compose.yaml`.

`--network=host` gives a container the network of the pod.

## Memory

Each container that Docker starts runs in the `dockerd` container, and uses its memory. With no part of the Size, the
`dockerd` container has no limit of its own, and its containers can use the whole Size of the Sandbox.
`docker run --memory` and the other limits of `docker run` hold, because the daemon is root in the kernel of the
Sandbox.

When a container uses the memory of the `dockerd` container, the kernel stops a process in it, and `docker run` exits
with 137. `docker inspect` gives `OOMKilled=true`. The Agent gets no notice, because the process was not one of its own
processes. When a container uses the memory that the Agent needs, the kernel can stop a process of the Agent. Then the
Agent gets the notice that the machine ran out of memory. [Size a Workspace](size-a-workspace.md) gives the text.

To give the daemon a limit, write the object form. The part comes out of the part of the `sandbox` container:

```ts
docker: { enabled: true, resources: { limits: { memory: "1Gi" } } },
```

Then a container that passes the limit stops at the limit of the daemon, not at the limit of the Sandbox. `jr2 up`
refuses a part that leaves the `sandbox` container below its floor of memory, or with no cpu. A `customize()` that sets
`docker` replaces the whole value, with its part.

A daemon with no part, or with a part of only `memory` or only `cpu`, shares the Size, and the Sandbox pod then needs a
cluster that keeps pod-level resources. On a cluster that does not keep them, `jr2 up` refuses the Workspace.
[Size a Workspace](size-a-workspace.md#rules) gives the text. A part of `memory` and of `cpu` removes this need.

## The cluster

- **A kernel of its own.** Docker access needs a Sandbox node with the Proof of a kernel of its own, on a RuntimeClass
  that the cluster's record names. It also needs the Proofs `privilege` and `docker` there. When no Sandbox node has
  them, `jr2 up` refuses each Machine with Docker access, also where the cluster's admin accepted the kernel of the
  node. jr2 never gives such a Workspace less in silence.
- **Pod Security.** `jr2 up` sets the level `restricted` on the namespace of each Instance. The `dockerd` container is
  privileged, and Pod Security permits it only at the level `privileged`. Thus for an Instance with Docker access,
  `jr2 up` sets the level `privileged`, and jr2's admission policy holds the rest of `restricted`.
- **An admission policy.** Each `jr2 up` of an Instance with Docker access applies the ValidatingAdmissionPolicy
  `jr2-sandbox-privileged` and its binding. In the namespace of each Instance, they refuse each pod that does not meet
  `restricted`. The one exception is the `dockerd` container of a Sandbox's pod that is held to the nodes with the
  kernel Proof. They are cluster-wide objects, and `jr2 cluster init` applies them too. On a cluster that does not have
  them, `jr2 up` lists them in its question:

  ```text
  …
  Docker access (ADR-0085): jr2 applies these cluster-wide objects:
    - the ValidatingAdmissionPolicy jr2-sandbox-privileged and its binding: in the namespace of each jr2 Instance, they refuse each pod that does not meet Pod Security `restricted`, but for the Docker daemon's container of a Sandbox's pod that is held to the nodes with the Proof of a kernel of its own on its RuntimeClass, because a privileged container elsewhere would be privileged on the node
    - a later converge of a newer Kit changes them with no question, and `jr2 cluster remove` removes them
  …
  ```

  The user of your kubectl context needs the right to create ValidatingAdmissionPolicies and their bindings.
  `jr2 cluster remove` removes them. With `operator.manage: false`, `jr2 up` does not apply them: the cluster's admin
  runs `jr2 cluster init`, which does.

- **A disk.** Docker's data is one more disk of the virtual machine.

## Limits

- A `command` with an Effect secret, a `pin` or `files` runs in a [Command pod](../reference/glossary.md#command-pod),
  not in the Sandbox. The programs of a [Script](../reference/glossary.md#script) with a `pin` do too. A Command pod has
  no Docker access. Thus `docker` there does not find a daemon.
- The admin of a cluster can accept a lower [Level](../reference/glossary.md#level) of `node-reach`. There, a container
  that Docker starts with `--privileged` or with no seccomp profile can connect to a vsock listener of the node. The
  Fence does not see vsock. See
  [Move from kind to a shared cluster](move-from-kind-to-a-shared-cluster.md#the-requirements-of-a-sandbox).

## Rules

In the next three refusals, `<where>` is `workspace()` or `customize()`.

- `workspace()` and `customize()` refuse a `docker` that is not one of the values:
  ``<where>: `docker` is true, false or { enabled: true, resources? } (got <value>) — true gives the Sandbox a Docker daemon in a container of its pod, and it needs a Sandbox on a kernel of its own (ADR-0085).``
- They refuse a key of the object form other than `enabled` and `resources`:
  `<where>: docker.<key> is not accepted — Docker access is true, false or { enabled: true, resources? } (ADR-0085)`.
- They refuse an `enabled` of the object form that is not `true`:
  `<where>: docker.enabled is true in the object form (got <value>) — the object form gives the Docker daemon a part of the Size; write docker: false for no daemon (ADR-0085).`
  The `resources` of the object form has the refusals of a Size, with `<where> docker.resources`. See
  [Size a Workspace](size-a-workspace.md#rules).
- `customize()` refuses `docker` for a Machine that has no `workspace()`:
  ``customize(): `docker` say what a SANDBOX is made of, how big it is, where it runs and which Repos it attaches, and machine "<id>" composes none — only a workspace() wrapper carries those seats, that Size, that Node class and those slots (ADR-0049, ADR-0037, ADR-0051, ADR-0052, ADR-0060).``
- `jr2 up` refuses each Machine with Docker access when the cluster's record names no RuntimeClass:
  ``refusing: workflow "<workflow>" has a workspace() with Docker access, and the cluster's record names no RuntimeClass. Docker access needs a RuntimeClass with the Proof of a kernel of its own, because the daemon's container is privileged there (ADR-0089, ADR-0085). The cluster's admin runs `jr2 cluster init`, which names one, or set `docker: false` on that workspace() (or with customize() where it is registered). Nothing was applied.``
  For a child Machine, `(on the Machine composed as "<slot>")` comes after the name of the Workflow.
- `jr2 up` refuses when no Sandbox node has the Proofs that Docker access needs:
  `refusing: no Sandbox node proves what the Docker access of workflow "<workflow>" requires of its cluster (ADR-0089):`.
  One line for each node gives the cause. The last line is
  ``Docker access has no lower Level: or set `docker: false` on that workspace() (or with customize() where it is registered)``.
  [Fix a failed converge](fix-a-failed-converge.md#rules) gives the causes and the fixes.
- When no Sandbox node is there, `jr2 up` warns and continues:
  `warning: no Sandbox node right now — a Sandbox stays Pending until one appears:`. When the cluster's record accepts
  the Level `node` of the kernel, one more line says:
  `a Workspace with Docker access is refused at its provision until then: the cluster's record accepts the Level node of the kernel, and Docker access needs the Proof of a kernel of its own.`
- An image with no `docker` on its `PATH` stops the `preflight` step. Its log says:
  `jr2 preflight: this workspace() has Docker access, and there is no docker on the PATH of the Sandbox Image: install the docker CLI in it, because jr2 vendors none (ADR-0085)`.
- `jr2 up` refuses when the namespace does not permit the pod of a Sandbox with Docker access:
  ``error: docker: the namespace <namespace> refuses the pod of a Sandbox with Docker access, whose daemon's container is privileged (a server-side dry run, which makes nothing): <reason> (ADR-0085). jr2 up set the Pod Security level `privileged` on the namespace, the one level that permits a privileged container: something else refuses it, such as an admission policy of the cluster's owner or the API server's own Pod Security configuration. Ask the owner of the cluster; then run `jr2 up` again.``
- `jr2 up` refuses when it cannot apply its admission policy:
  ``error: docker: jr2 cannot apply its admission policy jr2-sandbox-privileged with its binding (<reason>). It keeps a privileged container of a Sandbox on a kernel of its own, and no Sandbox with Docker access may exist without it (ADR-0085). Give the user of this context the right to create and update ValidatingAdmissionPolicies and ValidatingAdmissionPolicyBindings (cluster-wide), or ask the owner of the cluster to run `jr2 up` once; then run `jr2 up` again.``
- `jr2 up` refuses when the policy is not in force after 30 seconds:
  ``error: docker: jr2 cannot see its admission policy jr2-sandbox-privileged in force in the namespace <namespace> (a server-side dry run, which makes nothing): <why> (ADR-0085). Look at `kubectl get validatingadmissionpolicy,validatingadmissionpolicybinding jr2-sandbox-privileged`, and fix what the message names. Then run `jr2 up` again.``

## Read next

- [Workspaces](../concepts/workspaces.md#docker-access): Docker access in the Sandbox pod.
- [Secrets and trust](../concepts/secrets-and-trust.md#docker-access): what Workspace code in a container can reach.
- [Size a Workspace](size-a-workspace.md): the part of the daemon.
- [Add tools to the Sandbox](add-tools-to-the-sandbox.md): the Sandbox Image.
- Reference: [`workspace`](../reference/authoring-surface/workspace.md),
  [`DockerDaemon`](../reference/authoring-surface/type-dockerdaemon.md),
  [`customize`](../reference/authoring-surface/customize.md), [`jr2 up`](../reference/cli.md#up)
- [ADR-0085](../reference/decisions/0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md):
  a Sandbox runs on a kernel of its own, and only such a Sandbox gets Docker.
- [ADR-0089](../reference/decisions/0089-jr2-states-what-a-sandbox-requires-of-its-cluster-and-proves-it.md): what a
  Sandbox requires of its cluster, and how jr2 proves it.
- [ADR-0076](../reference/decisions/0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md): an
  Agent's control credential lives only where no Workspace code runs, so Docker access gives nothing of jr2's that
  Workspace code cannot read without it.
