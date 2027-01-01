---
title: Add tools to the Sandbox
description: Put the programs that your Agents use into the Sandbox Image, or run a service in a User Container.
---

Put the programs that your [Agents](../reference/glossary.md#agent) and
[`command`](../reference/authoring-surface/command.md) [Effects](../reference/glossary.md#effect) use into the
[Sandbox Image](../reference/glossary.md#sandbox-image).

A [Workspace](../reference/glossary.md#workspace) runs its body in a [Sandbox](../reference/glossary.md#sandbox): a pod
of its own. The Sandbox Image is the image of the pod's `sandbox` container. The Agent's
[Working tools](../reference/glossary.md#working-tools) run in that container, and so do the `command` Effects that name
no secret, the programs of a [Script](../reference/glossary.md#script), and the shell that you get with
`jr2 workspace shell`. Thus a program that is in the image is a program that they can run.

The image holds tools, and no logic of a [Workflow](../reference/glossary.md#workflow). Logic in the image needs a new
image for each change, and no type joins it to the Machine. Write it beside the Machine as a Script, with
[`script()`](../reference/authoring-surface/script.md): it starts the tools of the image, and decides on what they give.
See [Run a Script](run-a-script.md).

Use this table to choose:

| You want                                       | Do this                                                                                                                                   |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| The same tools for each Workspace              | Change `images/default/Dockerfile`.                                                                                                       |
| Different tools for the Workspaces of one file | Put a docker context beside the workflow module, and name it in the `image` option.                                                       |
| An image that you build and push yourself      | Write its registry ref in the `image` option.                                                                                             |
| A service that runs beside the Agent           | Name its image in the `user` option. It runs in the [User Container](../reference/glossary.md#user-container).                            |
| Logic of the Workflow that starts programs     | Do not change the image. Write a Script. See [Run a Script](run-a-script.md).                                                             |
| A tool that the model calls by name            | Put an MCP server in the image, and declare it in `jr2.config.ts`. See [Write a tool as an MCP server](write-a-tool-as-an-mcp-server.md). |
| Docker, to build images and run containers     | Put the `docker` CLI in the image, and set the `docker` option. See [Give a Workspace Docker access](give-a-workspace-docker-access.md).  |

`jr2 up` builds the image on your computer, so the build gets its packages as each docker build does. In the Sandbox, a
program that an Agent downloads while it works, such as a package that `npm install` gets, comes through the
[Custodian](../reference/glossary.md#custodian). The [Egress list](../reference/glossary.md#egress-list) of the
Workspace must permit its host, such as `registry.npmjs.org`. A tool that is in the image needs no entry. See
[Workspaces](../concepts/workspaces.md#the-network-of-a-sandbox).

## Add a tool to the default image

`jr2 init` writes `images/default/Dockerfile`. Each Workspace that names no `image` in
[`workspace()`](../reference/authoring-surface/workspace.md) uses it. When the Instance has no `images/default` folder,
such a Workspace uses the stock Sandbox Image of the Kit, `jr2-sandbox`. It has Node 24, git and the CA store. This
example adds pnpm to the file that `jr2 init` wrote:

<<< @/examples/guides/add-tools-to-the-sandbox/images/default/Dockerfile{dockerfile}

The example does not show the comments at the start of the file. Keep them in your file.

Install a tool at a fixed version, as the example does. Then each build of the image gets the same version.

Run [`jr2 up`](../reference/cli.md#up). It builds the image. Then it loads the image into kind, or pushes it to the
[`registry`](../reference/config.md#registry) of `jr2.config.ts`:

```sh
jr2 up
```

```text
…
sandbox image "default": building jr2-sandbox-my-instance-default:8e20773cf572-amd64
  no USER declared — the pod's uid-1000 fallback applies
  kind load → cluster "jr2"
…
```

- The tag is the hash of the files in the folder, then the architecture of the nodes. Your hash is different. A change
  to a file in the folder changes it. The architecture is such as `amd64`.
- On kind, `jr2 up` loads the image into the cluster. The next line names the cluster.
- When no file in the folder changed, `jr2 up` does not build the image again. The line then ends with
  `(fresh — build skipped; --force to rebuild anyway)`.
- `jr2 up` builds the Sandbox Images only when a registered [Machine](../reference/glossary.md#machine) has a
  `workspace()`. Otherwise it prints `sandbox images: skipped (no registered Machine composes a Sandbox)`.

A Sandbox that runs now keeps its image. The next Sandbox gets the new image. `jr2 up` removes the old image at the end
of a later converge, when no Sandbox uses it. On a kind node, it keeps the old image for one more converge. It does not
remove an image from a registry. [`jr2 gc`](../reference/cli.md#gc) does the same work when you ask for it (see
[Clean up](clean-up.md)).

To see the tool, open a shell in a Sandbox (see [Look inside a Sandbox](look-inside-a-sandbox.md)), and run it:

```sh
pnpm --version
```

```text
10.9.0
```

## What the image must have

The image is yours. jr2 adds no layer to it, and does not read the Dockerfile. When the pod starts, jr2 copies its own
programs to `/opt/jr2`, and starts the [guest agent](../reference/glossary.md#guest-agent) from there. Each program of
jr2 there is a static binary, so it runs on each C library. The [Harness](../reference/glossary.md#harness) is not in
the image: it is in the [Custodian](../reference/glossary.md#custodian) of the Sandbox. Thus:

- The `ENTRYPOINT` and the `CMD` of the image do not run. To run a process all the time, use a User Container (see
  [Run a service beside the Agent](#run-a-service-beside-the-agent)).
- jr2 adds `/opt/jr2/bin` at the end of `PATH`. Thus a tool of the same name in your image comes first.
- The image needs no git-lfs. jr2's runtime has its own, and each clone of a [Repo](../reference/glossary.md#repo) uses
  it by its full path.
- The `USER` and the `HOME` of the image stay as you set them. When an image that `jr2 up` built sets no `USER`, the pod
  runs as uid 1000, with `HOME=/home/jr2`.
- The git of each process that an Agent starts has `safe.bareRepository=explicit`. A commit can hold a bare repository,
  and its config can start a program when git runs in its folder. With this setting, git does not find a bare repository
  by the folder that it runs in. A push, a clone and a fetch by path work. To work in a bare repository, give its path
  with `--git-dir`, for example `git --git-dir=build.git log`. `git -C build.git log` stops with a message that names
  the setting. `git config` in that folder does not name it: a write stops with `fatal: not in a git directory`, and a
  read gives nothing. Other commands, such as `git remote update` in a mirror or `git worktree add` in a bare
  repository, also stop.
- Thus a test suite or a tool that runs git in a bare repository by its folder fails in a jr2 Sandbox, also when it
  passes in CI. A usual test helper does `git init --bare remote.git`, then runs git with `remote.git` as its folder.
  Fix the tool: give `--git-dir`, or set `GIT_DIR`. Or turn the setting off for each Agent of the Sandbox:
  `GIT_CONFIG_PARAMETERS="'safe.bareRepository'='all'"` in the `ENV` of the image, or in `sandbox.env`. git reads that
  variable after jr2's entry. `jr2 up` warns when an image that it builds sets it, because a bare repository in a commit
  can then start a program when git runs in its folder.
- git 2.38 or later reads this setting. An older git ignores it. git before 2.45 also stops when it runs inside a `.git`
  folder, for example `cd .git && git rev-parse --git-dir`. The git of `node:24-slim` is 2.39. Thus a hook or a tool
  that runs git in the `.git` folder needs git 2.45 or later, or `--git-dir`.
- jr2 sets this entry with the variables `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>`. When the
  image sets `GIT_CONFIG_COUNT` in its `ENV`, its entries stay, and jr2 adds its entry after them. Thus jr2's entry is
  used in place of a `GIT_CONFIG_KEY_<n>` entry of the image for `safe.bareRepository`. But git reads
  `GIT_CONFIG_PARAMETERS` after these entries. Thus a value of `safe.bareRepository` in `GIT_CONFIG_PARAMETERS` is used
  in place of jr2's entry. `jr2 up` warns about each of the two when it builds the image.

The image must have these, or the Sandbox does not start:

- A POSIX shell, `sh`.
- `git` on the system `PATH`. The guest agent clones, makes the [Worktrees](../reference/glossary.md#worktree) and
  commits with it.
- A `HOME` that the image's `USER` can write.
- A `USER` that is a number and is not `0`, such as `USER 1000`. An image that `jr2 up` builds can also have no `USER`.
  The `sandbox` container does not run as root.
- Nothing at `/opt/jr2` or `/work`.

The image does not need a git author. When the image sets none, a commit in the `sandbox` container has the author
`jr2 Agent <agent@jr2.invalid>`. jr2 puts this default at git's system level, under the image's own `/etc/gitconfig`, so
each git author that the image sets is used in its place: in `/etc/gitconfig`, in the `HOME` of its `USER`, or in
`GIT_AUTHOR_NAME` and `GIT_AUTHOR_EMAIL`. When the image sets `GIT_CONFIG_SYSTEM` or `GIT_CONFIG_NOSYSTEM`, or its git
reads another system file than `/etc/gitconfig`, jr2 does not set the default.

Before the guest agent starts, a `preflight` step in the pod checks the image. When the check fails, the run faults, and
the fault gives the last line of the step. Read the log of the step with
`kubectl -n <namespace> logs <sandbox> -c preflight`. `<namespace>` is the namespace of the Instance, such as
`my-instance`. `<sandbox>` is the `NAME` that `jr2 workspace ls` prints (see
[Look inside a Sandbox](look-inside-a-sandbox.md)).

## Give one Workflow its own image

Put a docker context in a folder beside the workflow module. Name the folder in the `image` option of `workspace()`. In
this example, `workflows/pytest.ts` runs the tests of a Python Repo, with the image in `workflows/python/`:

<<< @/examples/guides/add-tools-to-the-sandbox/workflows/python/Dockerfile{dockerfile}

<<< @/examples/guides/add-tools-to-the-sandbox/workflows/pytest.ts

- `import.meta.resolve("./python")` gives a `file:` URL to the folder. The folder is the build context. A `COPY` in the
  Dockerfile reads from it.
- jr2 reads only the `.ts` files in `workflows/` as [Workflows](../reference/glossary.md#workflow). A folder there is
  not a Workflow.
- An Agent in the body gets the same tools. Its Working tools run in the same container as the `command`.
- `jr2 up` finds the folder from the registered Machines, and builds it. Its line is
  `sandbox image "python": building jr2-sandbox-my-instance-python:<hash>-<arch>`. The name of the folder is the name in
  the tag.

A Machine that you register from a package, such as `task` from [`@jr2/machines`](../reference/machines.md), takes an
image from [`customize()`](../reference/authoring-surface/customize.md): `customize(task, { image })`. The value has the
same two forms, and it replaces the image of the Machine's `workspace()`. See
[Bind a shipped Machine's Open parts](bind-open-parts.md).

A Machine that you publish as an npm package carries its docker context in the package. See
[Publish a Machine as an npm package](publish-a-machine-as-an-npm-package.md).

## Use an image from a registry

When you build and push the image yourself, write its ref in place of the `file:` URL:
`image: "registry.example.com/python-sandbox:1.0"`. A value that does not start with `file:` is a registry ref.

- jr2 does not build the image, does not read it, and does not remove it.
- The nodes of the cluster pull it. jr2 gives the pod no pull credential.
- The image must be for the architecture of the nodes.
- The image must have each item in [What the image must have](#what-the-image-must-have). jr2 does not supply uid 1000
  for a registry image: an image with no `USER` runs as root, and the pod does not start.
- For each change, push a new tag. Then change the `image` value to the new tag. A node that has a tag does not pull it
  again, unless the tag is `latest`.

## Run a service beside the Agent

The User Container is a container of its own in the Sandbox pod. Use it for a process that must run without an Agent,
such as an sshd for a person. This image gives a person a shell beside the Agent:

<<< @/examples/guides/add-tools-to-the-sandbox/workflows/shell/Dockerfile{dockerfile}

Save it as `workflows/shell/Dockerfile`. Name it in the `workspace()` options with
`user: import.meta.resolve("./shell")`. `user` takes the same two forms as `image`, and `jr2 up` builds a `file:`
context in the same way. Open the shell with [`jr2 workspace shell`](../reference/cli.md#workspace-shell) and `--user`.
[Look inside a Sandbox](look-inside-a-sandbox.md#find-the-sandbox) tells how to find `<workspace>`:

```sh
jr2 workspace shell <workspace> --user
```

The User Container is not a second Sandbox Image:

- Its own `ENTRYPOINT` and `CMD` run. Its process must keep running. When it ends, Kubernetes starts the container
  again, so a `CMD` that ends at once restarts again and again.
- jr2 gives it `/work`, which it can write, and `/opt/jr2`, which it can only read. It also gets a system store of CA
  files that holds the CA of the Sandbox. jr2 gives it no other mount, no environment variable and no command.
- It has no floor: an Alpine base is correct here. It runs as the `USER` of its image, which must be a number above `0`.
  When the `USER` also gives a group (`USER 1000:1000`), the group must also be a number above `0`. Each number is at
  most `2147483647`. It does not run as root.
- Its user can be different from the user that owns the Worktrees. Thus an image that runs git needs
  `git config --system --add safe.directory '*'`, as the example has.
- Its traffic goes to the Custodian, as all traffic of the Sandbox does. It reaches only the names that the Egress list
  permits.
- To give it a part of the [Size](../reference/glossary.md#size), write `user: { image, resources }`. See
  [Size a Workspace](size-a-workspace.md).

A `push` and an `http` Effect whose body is a Worktree file run in the [Effector](../reference/glossary.md#effector) of
the Custodian, which uses jr2's own image. A `command` with an Effect secret, a `pin` or `files` runs in a
[Command pod](../reference/glossary.md#command-pod), and so do the programs of a Script with a `pin`. The function of a
Script runs in none of these images: it has Node and the packages of the Instance. By default the Command pod uses the
Sandbox Image. The `effector` option gives it an image of its own. See
[Run a command or call a URL with an Effect](run-a-command-or-call-a-url.md) and
[Push and sign a branch](push-and-sign-a-branch.md).

### Reach a service in the User Container

No Service of the cluster goes to the User Container. To reach a port in the Sandbox pod, run
[`jr2 workspace forward`](../reference/cli.md#workspace-forward). It forwards a port on your computer to the port in the
pod, through the API server of the cluster, until you push Ctrl-C. It carries each connection through one `kubectl exec`
into the `sandbox` container, where the guest agent's own program connects to the port. Thus it works the same when the
Sandbox runs on a kernel of its own:

```sh
jr2 workspace forward <workspace> 3000
```

```text
→ context <context> / namespace <namespace>
127.0.0.1:40727
forwarding 127.0.0.1:40727 → 4e82dbb1/x:0:3000 — Ctrl-C ends it
```

The address on stdout is the local address. The port changes on each run.

When the User Container runs an sshd, `ssh` can go through `jr2 workspace forward --stdio`. The User Container does not
run as root, so its sshd listens on a port above `1023`, such as `2222`. Add this entry to `~/.ssh/config`. Replace
`<namespace>` with the namespace of your Instance:

```text
Host *.jr2
  ProxyCommand jr2 workspace forward %h 2222 --stdio -n <namespace>
```

Then connect with the name of the Workspace, which `jr2 workspace ls` prints in `NAME`, and `.jr2`:

```sh
ssh <name>.jr2
```

With `-n`, `jr2 workspace forward` needs no Instance folder, so `ssh` can run it from each folder. The sshd and its keys
are yours: jr2 gives the User Container no key. With `ssh -A`, your `ssh-agent` goes only to the User Container. The
Agent runs nothing there, except in a Sandbox with [Docker access](../reference/glossary.md#docker-access): there,
Workspace code can reach the files and processes of the User Container, and thus use your `ssh-agent`. See
[Give a Workspace Docker access](give-a-workspace-docker-access.md).

## Rules

- `workspace()` refuses an `image` that is empty or not a string:
  ``workspace(): `image` must be a non-empty string (got <value>) — either a `file:` URL to a docker context this module ships (`import.meta.resolve("./image")`) or a registry ref (ADR-0037).``
- `workspace()` and `customize()` refuse a `user` that is not an image or `{ image, resources? }`. `<where>` is
  `workspace()` or `customize()`:
  ``<where>: `user` must be a non-empty string (an image), or { image, resources? } (got <value>) — either a `file:` URL to a docker context this module ships (`import.meta.resolve("./image")`) or a registry ref (ADR-0037, ADR-0060).``
  and `<where>: user.<key> is not accepted — the User Container is { image, resources? } (ADR-0005, ADR-0060)`.
- `customize()` refuses `image` or `user` for a Machine that has no `workspace()`:
  ``customize(): `image`/`user` say what a SANDBOX is made of, how big it is, where it runs and which Repos it attaches, and machine "<id>" composes none — only a workspace() wrapper carries those seats, that Size, that Node class and those slots (ADR-0049, ADR-0037, ADR-0051, ADR-0052, ADR-0060).``
- `jr2 up` refuses a `file:` URL to a folder that does not exist. `<path>` is the folder:
  ``the Sandbox Image context <path> is not in the staged Assembly — a `workspace()` names its image with `import.meta.resolve("./<dir>")`, so that directory must exist beside the Machine's own module and travel with it: check that it exists, and that the package's `files:` list keeps it (ADR-0037/0049, ADR-0069)``
- `jr2 up` refuses an `images/default` folder that has no `Dockerfile`:
  ``the Instance's `images/default` has no Dockerfile (<path>) — that directory IS a build context (ADR-0037), and it is the Sandbox Image every `workspace()` that names none falls back to.``
- `jr2 up` refuses a User Container image that runs as root or as root's group, whose `USER` or group is a name, or
  whose `USER` or group is a number above `2147483647`. `<why>` is one of these:
  - `declares no USER, so it runs as root`
  - `has USER <user>, which is not uid or uid:gid`
  - `has USER <user>, and USER <user> runs as root`
  - `has USER <user>, and USER <user> is a name: the kubelet cannot prove a name non-root, so give its number`
  - `has USER <user>, whose uid is above 2147483647, the most that a pod spec takes`
  - `has USER <user>, and its group <gid> is root's group`
  - `has USER <user>, and its group <gid> is a name: the kubelet cannot resolve a name, so give its number`
  - `has USER <user>, whose gid is above 2147483647, the most that a pod spec takes`

  The message is:
  ``workflow "<workflow>": the User Container image "<image>" <why>. The User Container does not run as root (ADR-0005): give the image a numeric USER above 0, such as `USER 1000` ``

- A Sandbox Image from a registry that runs as root, or whose `USER` is a name, faults the run. `<why>` is
  ``its image runs as root: it states no USER, or USER root or 0; give it a numeric USER above 0, such as `USER 1000` ``
  or ``its image's USER is a name, which the kubelet cannot prove non-root; give its number, such as `USER 1000` ``:
  `Workspace "<name>": the Sandbox pod's container "<container>" cannot start: <why> (ADR-0005, ADR-0037)`
- An image that does not have the floor stops the `preflight` step, and the run faults. The fault starts with
  `Workspace "<name>": the Sandbox pod's container "preflight" restarted <n> times before the pair was Ready`. The log
  of the step gives one of these:
  - `jr2 preflight: no git on the PATH of the Sandbox Image: install git in it (ADR-0037)`
  - `jr2 preflight: 'git config --global' failed: give the image's user a HOME that it can write (ADR-0037)`
  - `jr2 preflight: jr2's rg in /opt/jr2/bin does not run in the Sandbox Image (ADR-0037)`
- `jr2 up` warns, and continues, when the `ENV` of an image that it builds sets `GIT_CONFIG_COUNT`. `<n>` is the value:
  `warning: sandbox image "<image>" sets GIT_CONFIG_COUNT=<n> in its ENV: an Agent's git gets the image's entries 0 to <n-1> and then jr2's safe.bareRepository=explicit as entry <n>, which wins over an image entry of that key (ADR-0080)`.
  When the value is not a number, jr2 replaces it, and the warning ends
  `which is not a count: the Harness replaces it, so an Agent's git gets none of the image's GIT_CONFIG_KEY_<n> entries, only jr2's safe.bareRepository=explicit (ADR-0080)`.
- `jr2 up` warns, and continues, when the `GIT_CONFIG_PARAMETERS` in the `ENV` of an image that it builds names
  `safe.bareRepository`:
  `warning: sandbox image "<image>" sets safe.bareRepository in GIT_CONFIG_PARAMETERS in its ENV: git reads it after jr2's entry, so an Agent's git uses the image's value in place of jr2's safe.bareRepository=explicit (ADR-0080)`.

## Read next

- [Workspaces](../concepts/workspaces.md): the pod, the Sandbox Image and the User Container.
- [Converge](../concepts/converge.md): how `jr2 up` builds and loads the images.
- [Look inside a Sandbox](look-inside-a-sandbox.md)
- [Run a Script](run-a-script.md): the logic that starts the tools of the image.
- Reference: [`workspace`](../reference/authoring-surface/workspace.md),
  [`SandboxOptions`](../reference/authoring-surface/type-sandboxoptions.md),
  [`UserContainer`](../reference/authoring-surface/type-usercontainer.md), [`jr2 up`](../reference/cli.md#up)
- [ADR-0037](../reference/decisions/0037-a-sandbox-image-is-built-or-brought-jr2-adds-only-the-guest-agent.md): the
  Instance builds its Sandbox Images, and jr2 adds only the guest agent.
- [ADR-0005](../reference/decisions/0005-sandbox-pod-composition.md): the containers of the Sandbox pod, and how you
  reach the User Container.
- [ADR-0049](../reference/decisions/0049-a-machine-carries-its-parts-and-composes-by-invoke.md): a Machine carries its
  images.
