---
title: Give a Workspace Docker access
description: Give the programs of a Workspace a Docker daemon in its Sandbox, to build images and run containers.
---

Give the programs of a [Workspace](../reference/glossary.md#workspace) a Docker daemon in its
[Sandbox](../reference/glossary.md#sandbox).

[Docker access](../reference/glossary.md#docker-access) is the `docker` option of
[`workspace()`](../reference/authoring-surface/workspace.md). With `docker: "rootless"`, the Sandbox pod gets a Docker
daemon in a container of its own. The [Agent](../reference/glossary.md#agent)'s
[Working tools](../reference/glossary.md#working-tools) and each [`command`](../reference/authoring-surface/command.md)
of the Workspace that names no [Effect secret](../reference/glossary.md#effect-secret) can then build images and run
containers. For example, they can run a database for the integration tests. In this example, the
[Workflow](../reference/glossary.md#workflow) `workflows/integration.ts` starts the database of the
[Repo](../reference/glossary.md#repo) with `docker compose`, and runs the tests:

<<< @/examples/guides/give-a-workspace-docker-access/workflows/integration.ts

The [Sandbox Image](../reference/glossary.md#sandbox-image) needs the `docker` CLI. Save this file as
`workflows/docker-cli/Dockerfile`:

<<< @/examples/guides/give-a-workspace-docker-access/workflows/docker-cli/Dockerfile{dockerfile}

Docker access needs a Sandbox on a kernel of its own: a cluster whose
[Sandbox nodes](../reference/glossary.md#sandbox-node) have KVM. The
[Isolation case](../reference/glossary.md#isolation-case) that `jr2 up` prints tells you. Then run `jr2 up`. It prints
one line for each Workspace with Docker access. Before it applies the [Custodian](../reference/glossary.md#custodian),
it prints one more line when its admission policy is in force (see [The cluster](#the-cluster)):

```sh
jr2 up
```

<!-- output: not run -->

```text
…
docker: workflow "integration": rootless Docker access (ADR-0085)
…
docker: jr2-sandbox-privileged is in force: a server-side dry run of a privileged container on kata-jr2 was admitted, and one of a Sandbox pod with no RuntimeClass was denied by it (ADR-0085)
…
```

## Choose the value

| Value                   | What the Sandbox gets                                                                                                       |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `"none"`                | No Docker daemon. This is the default.                                                                                      |
| `"rootless"`            | A rootless Docker daemon. Use this value when your Agents need Docker.                                                      |
| `"rootful"`             | A Docker daemon that runs as root in the kernel of the Sandbox. Only this name gives it. See [Rootful](#rootful-docker).    |
| `{ access, resources }` | `"rootless"` or `"rootful"`, and a part of the [Size](../reference/glossary.md#size) for the daemon. See [Memory](#memory). |

With `"rootless"`, a container that the daemon starts runs as a user with no privilege in the Sandbox's kernel. It holds
no credential, and it cannot read what the [Harness](../reference/glossary.md#harness) holds. Thus code in it cannot act
as an Agent. Rootless does the usual work of a Workspace: a run, a multi-stage build, a bind mount of a
[Worktree](../reference/glossary.md#worktree), a published port, and a pull through the
[Fence](../reference/glossary.md#fence).

Docker access is a fact of the [Machine](../reference/glossary.md#machine), as its Sandbox Image is. A run cannot change
it. The [Instance](../reference/glossary.md#instance) that registers the Machine can change it with
[`customize()`](../reference/authoring-surface/customize.md): it can make the value lower, and it can change `"none"` to
`"rootless"`. It can never set `"rootful"`. For example, `customize(machine, { docker: "rootless" })` gives Docker to a
Machine of a package.

## What the Sandbox gets

- A container `dockerd` in the Sandbox pod, from the [Kit image](../reference/glossary.md#kit-image) `jr2-dockerd`. It
  runs Docker 29.9.3. It is privileged in the virtual machine of the Sandbox, not on the node. Because it is privileged,
  it has no seccomp profile. The [Orchestrator](../reference/glossary.md#orchestrator) puts it in the pod that it
  composes, and agent-sandbox makes the pod (see [Workspaces](../concepts/workspaces.md#the-pod)). The Orchestrator
  reads the restarts, the last end and the uid of the daemon's container from the status of the pod. It does this for
  each container of the pod.
- `DOCKER_HOST=tcp://127.0.0.1:2375` in the environment of the `harness` container. The Agent's programs and each
  `command` that names no Effect secret get it. Thus `docker` and each tool that reads `DOCKER_HOST` find the daemon
  with no setting.
- The daemon listens on the loopback of the pod only, with no TLS. Only the processes of the pod reach it.
- The daemon mounts `/work` at `/work`, and each `/repos/<key>` of the Sandbox, read-only, at the same path.
- Docker keeps its images and its containers on a disk of its own in the virtual machine. The disk is not part of the
  Size.
- The pod is ready only when the daemon answers. Thus the first [Turn](../reference/glossary.md#turn) finds Docker. The
  daemon answers about 5 to 15 seconds after its container starts, and up to about 30 seconds on a busy node.

The [Briefing](../reference/glossary.md#briefing) of an Agent does not tell it that it has Docker. An Agent finds
`DOCKER_HOST` in its environment, and `docker info` tells it the rest. Tell the Agent in its instructions when your task
needs Docker.

## Give the image the docker CLI

jr2 adds no Docker client to the Sandbox. The Sandbox Image brings it, as the example does. When the image has no
`docker` on its `PATH`, the pod does not start. [Add tools to the Sandbox](add-tools-to-the-sandbox.md) tells how to
make the image.

With `"rootless"`, the daemon has the uid `2375` and the uids from `100000` to `165535`. Root in a container of the
daemon can read and change the files of each of these uids. Thus no container of the pod but the daemon's may run as one
of these uids: not the Harness, not a [Sandbox Effector](../reference/glossary.md#sandbox-effector) with its own image,
and not a [User Container](../reference/glossary.md#user-container). jr2 refuses such a Sandbox (see [Rules](#rules)).
Give each such image a different `USER`. A Sandbox Image or a Sandbox Effector's image that `jr2 up` builds can also
have no `USER`: then jr2 runs it as uid `1000`. A User Container runs as the `USER` of its image, and as root when the
image has none. Root is not a uid of the daemon.

## Pull images through the Fence

An image pull goes through the Custodian, as all traffic of the Sandbox does. jr2 adds no entry to the
[Egress list](../reference/glossary.md#egress-list) for Docker. List each name of each registry that the Workspace pulls
from, on the `workspace()` or in `egress` of `jr2.config.ts`:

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
It does not trust the CA of the Sandbox, which only the `harness` container has. When a program in a container needs an
Intercepted host, copy the CA bundle into `/work`, and mount it into the container.

## Mount a Worktree into a container

The daemon sees `/work` at the same path. Thus `-v` with a path in `/work` names the same files in the container. A path
outside `/work`, such as a folder of `mktemp -d`, is a different, empty folder for the daemon. This mounts the Worktree
of the command at the same path:

```sh
docker run --rm -v "$PWD:$PWD" -w "$PWD" node:24-slim npm test
```

A Worktree gets its git objects from the Repo cache at `/repos`. Thus git in a container needs `/repos` too. Add
`-v /repos:/repos:ro`, or git fails with `unable to normalize alternate object path: /repos/<key>/objects`.

A file that a container writes in a folder of a [Repo Slot](../reference/glossary.md#repo-slot) belongs to the work
group of the Sandbox and is group-writable. Thus the Agent can change it and remove it. Outside those folders, it has
the mode that the container gives it.

## Publish a port

`docker run -p 3000:80` publishes the port on each address of the pod. The Agent's programs reach it at
`127.0.0.1:3000`. On the Fence, only the Custodian can reach the other addresses of the pod. To publish on the loopback
only, write `-p 127.0.0.1:3000:80`, or `127.0.0.1:5432:5432` in the `ports` of `compose.yaml`.

The User Container and a published port cannot use the ports of jr2's containers: `8080`, `8082` and `2375`.

With `"rootless"`, `--network=host` gives a container the network of the daemon, not the network of the pod. It reaches
the daemon, and not the port of the Harness on the loopback of the pod. With `"rootful"`, it gives the network of the
pod.

## Memory

Each container that Docker starts runs in the `dockerd` container, and uses its memory. With no part of the Size, the
`dockerd` container has no limit of its own, and its containers can use the whole Size of the Sandbox. With
`"rootless"`, `docker run --memory` and the other limits of `docker run` do nothing. With `"rootful"`, they hold.

When a container uses the memory of the `dockerd` container, the kernel stops a process in it, and `docker run` exits
with 137. `docker inspect` gives `OOMKilled=true`. The Agent gets no notice, because the process was not one of its own
processes. When a container uses the memory that the Agent needs, the kernel can stop a process of the Agent. Then the
Agent gets the notice that the Sandbox ran out of memory. [Size a Workspace](size-a-workspace.md) gives the text.

To give the daemon a limit, write the object form. The part comes out of the part of the `harness` container:

```ts
docker: { access: "rootless", resources: { limits: { memory: "1Gi" } } },
```

Then a container that passes the limit stops at the limit of the daemon, not at the limit of the Sandbox. `jr2 up`
refuses a part that leaves the `harness` container less than `256Mi` of memory, or no cpu. A `customize()` that sets
`docker` replaces the whole value, with its part.

## Rootful Docker

`docker: "rootful"` runs the daemon as root in the kernel of the Sandbox. A container that it starts can be root there.
Use it only for a program that rootless cannot run, and only with Agents and Repos that you trust.

With `"rootful"`, the token protection of jr2 is off in the Sandbox. A container that
[Workspace code](../reference/glossary.md#workspace-code) starts with `--privileged` can read and change each file of
the pod's other containers. Thus Workspace code can act as each Agent of the Sandbox, spend each
[Stand-in](../reference/glossary.md#stand-in) of the Sandbox at the host that its secret is bound to, and read the key,
the Effect secrets and the signing keys of the Sandbox Effector. With the key of the Sandbox Effector, it can stop the
Effector and give the Orchestrator an outcome of its choice for each Effect of the Effector. It can also reach the files
and processes of the User Container, and thus the credentials of a session there, such as a forwarded ssh agent. jr2
does not see these credentials: the warning below names the User Container, not what a session there holds.
`--network=host` joins the network of the pod, and reaches each port on its loopback. These still hold: the real value
of each [Held secret](../reference/glossary.md#held-secret) stays in the Custodian, the Fence holds, the kernel of the
Sandbox keeps the node safe, and the Orchestrator checks each pick against the
[Allowed picks](../reference/glossary.md#allowed-picks) of its Turn.

At each converge, `jr2 up` warns for each Workspace with rootful Docker access, and lists what its Workspace code can
do. It does not stop:

<!-- output: not run -->

```text
…
docker: workflow "integration": rootful Docker access (ADR-0085)
…
warning: docker: workflow "integration" has a workspace() with rootful Docker access, so the token protection is off in its Sandbox: Workspace code can be root in the Sandbox's kernel, read and change each file of the pod's other containers, and stop their processes (ADR-0085, ADR-0076). In that Sandbox, Workspace code can:
  - act as each Agent of the Sandbox with the Stand-in of the control token: read each Agent's Menu, deliver its picks, and mark its notices heard, so that the Agent never gets them
  - change the Harness's record of the conversations of the Sandbox, and send entries to the record of each Agent's conversation that the Orchestrator keeps
  - spend the Stand-in of no Held secret: the Sandbox holds none
  Write docker: "rootless" on that workspace() to keep the token protection.
…
```

When the Workspace has a Sandbox Effector, the warning also names each of its Effect secrets, its key, the
`git.credentials` entry of each `push`, and the signing key of that entry when it has one. The Sandbox Effector holds
the signing key of the entry also for a `push` that does not sign. When it has a User Container, the warning says that
Workspace code can reach it, and the credentials of a session there.

With `"rootful"`, the daemon runs as root, so the `USER` of an image can be a uid that `"rootless"` refuses. An Agent of
such a Workspace cannot have an allowlist of [MCP tools](../reference/glossary.md#mcp-tools): see
[Give an Agent MCP tools](give-an-agent-mcp-tools.md).

## The cluster

- **A kernel of its own.** Docker access needs a Sandbox in a virtual machine. When no Sandbox node has KVM, `jr2 up`
  refuses each Machine with Docker access. jr2 never gives such a Workspace less in silence.
- **Pod Security.** The `dockerd` container is privileged. Pod Security permits it only at the level `privileged`. jr2's
  Repo cache already needs this level in the namespace of the Instance. `jr2 up` checks it with a server-side dry run,
  which makes nothing, and refuses with the label to set.
- **An admission policy.** The first `jr2 up` of an Instance with Docker access applies the ValidatingAdmissionPolicy
  `jr2-sandbox-privileged` and its binding. It refuses a Sandbox pod with a privileged container that does not run in a
  virtual machine of jr2's Kata. They are cluster-wide objects, so `jr2 up` lists them in its question first:

  <!-- output: not run -->

  ```text
  …
  Docker access (ADR-0085): jr2 applies these cluster-wide objects:
    - the ValidatingAdmissionPolicy jr2-sandbox-privileged and its binding: in the namespace of each jr2 Instance, they refuse a Sandbox's pod with a privileged container that does not name the RuntimeClass kata-jr2, because such a container would be privileged on the node
    - a later converge of a newer Kit changes them with no question, and `jr2 down --all` removes them
  …
  ```

  The user of your kubectl context needs the right to create ValidatingAdmissionPolicies and their bindings.
  `jr2 down --all` removes them.

- **A disk.** Docker's data is one more disk of the virtual machine, which costs about 0.08 % of the disk of the node.

## Limits

- The daemon has no Unix socket in the `harness` container. A tool that only knows `/var/run/docker.sock` does not find
  the daemon. A tool that reads `DOCKER_HOST` does.
- A `command` that names an Effect secret runs in the Sandbox Effector, not in the `harness` container. Its environment
  has no `DOCKER_HOST`, and it runs in a checkout of a pinned commit, not in `/work`. Thus `docker` in such a command
  does not find the daemon.
- A container that Docker starts with `--privileged` or with no seccomp profile can open a vsock socket, which the Fence
  does not see. Read the vsock line of `jr2 up` for each Sandbox node.
- The daemon of a rootless Sandbox has no cgroup driver. `docker info` says
  `WARNING: Running in rootless-mode without cgroups`.
- A Docker 29 daemon logs that a TCP listener with no TLS becomes a refusal in a later version. jr2 pins the version of
  the daemon in its Kit image.

## Rules

In the next three refusals, `<where>` is `workspace()` or `customize()`. For `customize()`, each list of values in the
text has no `"rootful"`.

- `workspace()` and `customize()` refuse a `docker` that is not one of the values:
  ``<where>: `docker` is "none", "rootless", "rootful" or { access, resources? } (got <value>) — "rootless" gives the Sandbox a Docker daemon in a container of its pod, and it needs a Sandbox on a kernel of its own (ADR-0085).``
- They refuse a key of the object form other than `access` and `resources`:
  `<where>: docker.<key> is not accepted — Docker access is "none", "rootless", "rootful" or { access, resources? } (ADR-0085)`.
- They refuse an `access` of the object form that is not `"rootless"` or `"rootful"`:
  `<where>: docker.access is "rootless" or "rootful" in the object form (got <value>) — the object form gives the Docker daemon a part of the Size, and "none" has no daemon (ADR-0085).`
  The `resources` of the object form has the refusals of a Size, with `<where> docker.resources`. See
  [Size a Workspace](size-a-workspace.md#rules).
- The type of `customize()` refuses `"rootful"`, and so does `customize()` when it runs:
  ``customize(): `docker` cannot be "rootful": only the Machine's author gives Workspace code root in the guest, by that name on its workspace(). A customization can lower Docker access, or raise "none" to "rootless" (ADR-0085).``
- `customize()` refuses `docker` for a Machine that has no `workspace()`:
  ``customize(): `docker` say what a SANDBOX is made of, how big it is and which Repos it attaches, and machine "<id>" composes none — only a workspace() wrapper carries those seats, that Size and those slots (ADR-0049, ADR-0037, ADR-0051, ADR-0060).``
- `jr2 up` refuses each Machine with Docker access when no Sandbox node has a kernel of its own. `<access>` is the
  value:
  ``refusing: workflow "<workflow>" has a workspace() with Docker access ("<access>"), and this Instance's Isolation case is the node's kernel: no Sandbox node has jr2's Kata, so its Docker daemon's privileged container would be root on the node (ADR-0085). Run the Instance on nodes with KVM, or set `docker: "none"` on that workspace() (or with customize() where it is registered).``
  For a child Machine, `(on the Machine composed as "<slot>")` comes after the name of the Workflow. The provision of
  such a Workspace fails for the same reason:
  ``Sandbox "<sandbox>" cannot be provisioned: its Workspace has Docker access ("<access>"), and this Instance's Isolation case is the node's kernel: no Sandbox node has jr2's Kata, so a Sandbox has no kernel of its own, and the Docker daemon's privileged container would be root on the node. Run the Instance on nodes with KVM, or set `docker: "none"` on the `workspace()` (ADR-0085).``
- When no Sandbox node is there, `jr2 up` warns and continues:
  `warning: docker: no Sandbox node right now, so the Isolation case is not known; a Workspace with Docker access is refused at its provision until a converge finds a Sandbox node with jr2's Kata (ADR-0085)`.
  When an earlier converge found the Kata case, the Orchestrator keeps it, and the warning is
  `warning: docker: no Sandbox node right now; the Orchestrator keeps the Kata case of an earlier converge, so a Sandbox with Docker access stays Pending until a Sandbox node with jr2's Kata is there (ADR-0085)`.
  When an earlier converge found the node's-kernel case, the warning is
  `warning: docker: no Sandbox node right now; the Orchestrator keeps the node's-kernel case of an earlier converge, so a Workspace with Docker access is refused at its provision until a converge finds a Sandbox node with jr2's Kata (ADR-0085)`.
- `jr2 up` refuses a built image of a Workspace with rootless Docker access whose `USER` is a uid of the daemon.
  `<image>` is `Sandbox Image`, `User Container's image` or `Sandbox Effector's image`, and `<seat>` is the container
  that runs it:
  ``refusing: workflow "<workflow>" has a workspace() with rootless Docker access, and its <image> declares `USER <user>`, a uid of the Docker daemon (2375 and 100000 to 165535): root in a container of the daemon could then read and change the files of <seat> on a volume that they share. Give the image a USER that is not one of these uids (ADR-0085).``
  `jr2 up` does not read the uid of a `USER` by name, or the `USER` of an image from a registry. The provision refuses a
  pod in which another container than the daemon's runs as a uid of the daemon: the `harness` container, the Sandbox
  Effector or the User Container. `<containers>` names each one, with its uid:
  ``Sandbox "<sandbox>" cannot serve its Workspace's Docker access: its container <containers> runs as a uid of the Docker daemon (2375 and 100000 to 165535), so root in a container of the daemon could read and change the files of that container on a volume that they share. Give that container's image a `USER` that is not one of these uids (ADR-0085).``
- The provision of a Workspace with rootless Docker access fails when the cluster does not report the uid of such a
  container. Its text starts with
  ``Sandbox "<sandbox>" cannot serve its Workspace's Docker access: the pod's status gives no uid for its container <containers> (`status.containerStatuses[].user.linux.uid`)``.
- `jr2 up` refuses each Machine with rootless Docker access when the trial pod on jr2's RuntimeClass reports no uid. A
  kubelet or a container runtime that does not report it would fail each provision. The text starts with
  `refusing: workflow "<workflow>" has a workspace() with rootless Docker access, and the trial pod on the RuntimeClass kata-jr2 on <nodes> reported no uid for its container`.
- An image with no `docker` on its `PATH` stops the `preflight` step. Its log says:
  `jr2: this Workspace has Docker access, and its Sandbox Image has no docker on its PATH (ADR-0085): jr2 vendors no Docker client. Add one to the image, for example COPY --from=docker:29-cli /usr/local/bin/docker /usr/local/bin/docker`.
- A daemon that ends before the pod is ready fails the provision, with the last lines of its output:
  ``Sandbox "<sandbox>" cannot start: its Docker daemon ended before the pod was Ready (<reason>, exit <code>) — see `kubectl logs <sandbox> -c dockerd --previous` (ADR-0085)``.
- `jr2 up` refuses a namespace that does not permit a privileged container:
  ``error: docker: the namespace <namespace> refuses a pod with a privileged container on the RuntimeClass kata-jr2 (a server-side dry run, which makes nothing: <reason>), and the Docker daemon of a Sandbox with Docker access is such a container (ADR-0085). Pod Security permits it only at the level `privileged`: `kubectl label namespace <namespace> pod-security.kubernetes.io/enforce=privileged --overwrite`, or ask the owner of the cluster; then run `jr2 up` again.``
- `jr2 up` refuses when it cannot apply its admission policy:
  ``error: docker: jr2 cannot apply its admission policy jr2-sandbox-privileged with its binding (<reason>). It keeps a privileged container of a Sandbox on the RuntimeClass kata-jr2, and no Sandbox with Docker access may exist without it (ADR-0085). Give the user of this context the right to create and update ValidatingAdmissionPolicies and ValidatingAdmissionPolicyBindings (cluster-wide), or ask the owner of the cluster to run `jr2 up` once; then run `jr2 up` again.``
- `jr2 up` refuses when the policy is not in force after 30 seconds. The text starts with
  `error: docker: the cluster admits a Sandbox pod with a privileged container and no RuntimeClass in the namespace <namespace>`,
  or, when something other than the policy refused the dry run, with
  `error: docker: jr2 cannot see its admission policy jr2-sandbox-privileged in force`.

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
- [ADR-0076](../reference/decisions/0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md): an
  Agent's control credential lives only where no Workspace code runs.
