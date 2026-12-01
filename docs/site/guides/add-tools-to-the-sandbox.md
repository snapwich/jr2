---
title: Add tools to the Sandbox
description: Put the programs that your Agents use into the Sandbox Image, or run a service in a User Container.
---

Put the programs that your [Agents](../reference/glossary.md#agent) and
[`command`](../reference/authoring-surface/command.md) [Effects](../reference/glossary.md#effect) use into the
[Sandbox Image](../reference/glossary.md#sandbox-image).

A [Workspace](../reference/glossary.md#workspace) runs its body in a [Sandbox](../reference/glossary.md#sandbox): a pod
of its own. The Sandbox Image is the image of the pod's `harness` container. The Agent's
[Working tools](../reference/glossary.md#working-tools) run in that container, and so do the `command` Effects and the
shell that you get with `jr2 workspace shell`. Thus a program that is in the image is a program that they can run.

Use this table to choose:

| You want                                       | Do this                                                                                                                                   |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| The same tools for each Workspace              | Change `images/default/Dockerfile`.                                                                                                       |
| Different tools for the Workspaces of one file | Put a docker context beside the workflow module, and name it in the `image` option.                                                       |
| An image that you build and push yourself      | Write its registry ref in the `image` option.                                                                                             |
| A service that runs beside the Agent           | Name its image in the `user` option. It runs in the [User Container](../reference/glossary.md#user-container).                            |
| A tool that the model calls by name            | Put an MCP server in the image, and declare it in `jr2.config.ts`. See [Write a tool as an MCP server](write-a-tool-as-an-mcp-server.md). |
| Docker, to build images and run containers     | Put the `docker` CLI in the image, and set the `docker` option. See [Give a Workspace Docker access](give-a-workspace-docker-access.md).  |

`jr2 up` builds the image on your computer, so the build gets its packages as each docker build does. In the Sandbox, a
program that an Agent downloads while it works, such as a package that `npm install` gets, comes through the
[Custodian](../reference/glossary.md#custodian). The [Egress list](../reference/glossary.md#egress-list) of the
Workspace must permit its host, such as `registry.npmjs.org`. A tool that is in the image needs no entry. See
[Workspaces](../concepts/workspaces.md#the-network-of-a-sandbox).

## Add a tool to the default image

`jr2 init` writes `images/default/Dockerfile`. Each Workspace that names no `image` in
[`workspace()`](../reference/authoring-surface/workspace.md) uses it. This example adds pnpm to the file that `jr2 init`
wrote:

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
sandbox image "default": building jr2-sandbox-my-instance-default:a6eff204f3dc-amd64
  no USER declared — the pod's uid-1000 fallback applies
  user context: none (no USER, so the home is jr2's emptyDir)
  kind load → cluster "jr2"
…
```

- The tag is the hash of the files in the folder, then the architecture of the nodes. Your hash is different. A change
  to a file in the folder changes it. The architecture is such as `amd64`.
- On kind, `jr2 up` loads the image into the cluster. The next line names the cluster.
- `user context:` names the image user's `~/.pi/agent` directory when the image has one, or tells why there is none. The
  Agents read its `AGENTS.md` and its skills, from a read-only mount of the image
  ([the project context](../concepts/agents-and-turns.md#the-project-context)). An image with no `USER` has none.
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

The image is yours. jr2 adds no layer to it, and does not read the Dockerfile. When the pod starts, jr2 mounts its own
runtime at `/opt/jr2`, and starts the [Harness](../reference/glossary.md#harness) from there. Thus:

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
  `GIT_CONFIG_PARAMETERS="'safe.bareRepository'='all'"` in the `ENV` of the image, or in `harness.env`. git reads that
  variable after jr2's entry. `jr2 up` warns when an image that it builds sets it, because a bare repository in a commit
  can then start a program when git runs in its folder.
- git 2.38 or later reads this setting. An older git ignores it, and the Harness then logs one warning when it starts.
  git before 2.45 also stops when it runs inside a `.git` folder, for example `cd .git && git rev-parse --git-dir`. The
  git of `node:24-slim` is 2.39. Thus a hook or a tool that runs git in the `.git` folder needs git 2.45 or later, or
  `--git-dir`.
- jr2 sets this entry with the variables `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>`. When the
  image sets `GIT_CONFIG_COUNT` in its `ENV`, its entries stay, and jr2 adds its entry after them. Thus jr2's entry is
  used in place of a `GIT_CONFIG_KEY_<n>` entry of the image for `safe.bareRepository`. But git reads
  `GIT_CONFIG_PARAMETERS` after these entries. Thus a value of `safe.bareRepository` in `GIT_CONFIG_PARAMETERS` is used
  in place of jr2's entry. `jr2 up` warns about each of the two when it builds the image.

The image must have these, or the Sandbox does not start:

- A glibc base no older than the glibc of jr2's node, such as a current Debian or Ubuntu. An Alpine base has musl, and
  jr2's runtime does not run on it.
- `git` on the system `PATH`. The Harness clones, makes the [Worktrees](../reference/glossary.md#worktree) and commits
  with it.
- A `HOME` that the image's `USER` can write.
- A `USER` that is a number and is not `0`, such as `USER 1000`. An image that `jr2 up` builds can also have no `USER`.
  The `harness` container does not run as root.
- Nothing at `/opt/jr2` or `/work`, and nothing that listens on port `8080`.

The image does not need a git author. When the image sets none, a commit in the `harness` container has the author
`jr2 Agent <agent@jr2.invalid>`. jr2 puts this default at git's system level, under the image's own `/etc/gitconfig`, so
each git author that the image sets is used in its place: in `/etc/gitconfig`, in the `HOME` of its `USER`, or in
`GIT_AUTHOR_NAME` and `GIT_AUTHOR_EMAIL`. When the image sets `GIT_CONFIG_SYSTEM` or `GIT_CONFIG_NOSYSTEM`, or its git
reads another system file than `/etc/gitconfig`, jr2 does not set the default.

Before the Harness starts, a `preflight` step in the pod checks the image. When the check fails, the run faults. Read
the log of the step with `kubectl -n <namespace> logs <sandbox> -c preflight`. `<namespace>` is the namespace of the
Instance, such as `my-instance`. [Look inside a Sandbox](look-inside-a-sandbox.md) tells how to find `<sandbox>`.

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
- jr2 gives it `/work`, which it can write, and `/repos` and `/opt/jr2`, which it can only read. jr2 gives it no other
  mount, no environment variable and no command.
- It has no floor: an Alpine base is correct here. It runs as the `USER` of its image, and root is permitted.
- Its user can be different from the user that owns the Worktrees, for example root. Thus an image that runs git needs
  `git config --system --add safe.directory '*'`, as the example has.
- The pod has one network. The User Container cannot listen on the ports of jr2's containers: `8080` and `8082`, and
  `2375` with [Docker access](../reference/glossary.md#docker-access).
- Its traffic goes through the Custodian, as all traffic of the Sandbox does. It reaches only the names that the Egress
  list permits.
- To give it a part of the [Size](../reference/glossary.md#size), write `user: { image, resources }`. See
  [Size a Workspace](size-a-workspace.md).

A `push`, an `http` Effect whose body is a Worktree file, and a `command` that names an Effect secret run in a different
container, the [Sandbox Effector](../reference/glossary.md#sandbox-effector). By default it uses the Sandbox Image. The
`effector` option gives it an image of its own. See
[Run a command or call a URL with an Effect](run-a-command-or-call-a-url.md) and
[Push and sign a branch](push-and-sign-a-branch.md).

### Reach a service in the User Container

No Service of the cluster goes to the User Container. To reach a port in the Sandbox pod, run
[`jr2 workspace forward`](../reference/cli.md#workspace-forward). It forwards a port on your computer to the port in the
pod, through the API server of the cluster, until you push Ctrl-C. It carries each connection through one `kubectl exec`
into the `harness` container, where a relay of jr2 connects to the port. Thus it works the same when the Sandbox runs on
a kernel of its own:

```sh
jr2 workspace forward <workspace> 3000
```

<!-- output: not run -->

```text
→ context <context> / namespace <namespace>
127.0.0.1:36779
forwarding 127.0.0.1:36779 → 7a0e8b50/x:0:3000 — Ctrl-C ends it
```

The address on stdout is the local address. The port changes on each run.

When the User Container runs an sshd on port `22`, `ssh` can go through `jr2 workspace forward --stdio`. Add this entry
to `~/.ssh/config`. Replace `<namespace>` with the namespace of your Instance:

```text
Host *.jr2
  ProxyCommand jr2 workspace forward %h 22 --stdio -n <namespace>
```

Then connect with the name of the Sandbox, which `jr2 workspace ls` prints, and `.jr2`:

```sh
ssh <sandbox>.jr2
```

With `-n`, `jr2 workspace forward` needs no Instance folder, so `ssh` can run it from each folder. The sshd and its keys
are yours: jr2 gives the User Container no key. With `ssh -A`, your `ssh-agent` goes only to the User Container. The
Agent runs nothing there, except in a Sandbox with rootful Docker access: there, Workspace code can reach the files and
processes of the User Container, and thus use your `ssh-agent`. See
[Rootful Docker](give-a-workspace-docker-access.md#rootful-docker).

## Rules

- `workspace()` refuses an `image` that is empty or not a string:
  ``workspace(): `image` must be a non-empty string (got <value>) — either a `file:` URL to a docker context this module ships (`import.meta.resolve("./image")`) or a registry ref (ADR-0037).``
- `workspace()` and `customize()` refuse a `user` that is not an image or `{ image, resources? }`. `<where>` is
  `workspace()` or `customize()`:
  ``<where>: `user` must be a non-empty string (an image), or { image, resources? } (got <value>) — either a `file:` URL to a docker context this module ships (`import.meta.resolve("./image")`) or a registry ref (ADR-0037, ADR-0060).``
  and `<where>: user.<key> is not accepted — the User Container is { image, resources? } (ADR-0005, ADR-0060)`.
- `customize()` refuses `image` or `user` for a Machine that has no `workspace()`:
  ``customize(): `image`/`user` say what a SANDBOX is made of, how big it is and which Repos it attaches, and machine "<id>" composes none — only a workspace() wrapper carries those seats, that Size and those slots (ADR-0049, ADR-0037, ADR-0051, ADR-0060).``
- `jr2 up` refuses a `file:` URL to a folder that does not exist. `<path>` is the folder:
  ``the Sandbox Image context <path> cannot be read (<code>) — a `workspace()` names its image with `import.meta.resolve("./<dir>")`, so that directory must exist beside the Machine's own module (ADR-0037/0049).``
- `jr2 up` refuses an `images/default` folder that has no `Dockerfile`:
  ``the Instance's `images/default` has no Dockerfile (<path>) — that directory IS a build context (ADR-0037), and it is the Sandbox Image every `workspace()` that names none falls back to.``
- An image that `jr2 up` built, with a `USER` that is not a number or is `0`, faults the run before the pod is made.
  `<image>` is the `image` value, or `default`:
  ``the Sandbox Image "<image>" declares `USER <user>`, which cannot run a jr2 seat: every jr2-owned container is `runAsNonRoot` with no `runAsUser`, so the kubelet needs a NUMERIC non-zero uid it can check without reading the image (ADR-0005). Change the Dockerfile's last `USER` to that uid (e.g. `USER 1000`, or drop the line entirely and jr2 supplies uid 1000 with a writable HOME — ADR-0037), then re-run `jr2 up`.``
- A registry image that runs as root faults the run. The text starts with
  `Sandbox "<sandbox>" cannot start: its image runs as ROOT, and every jr2-owned seat is hardened with runAsNonRoot (ADR-0005).`
- An image that does not have the floor stops the `preflight` step. Its log says:
  `jr2: this Sandbox Image does not meet the floor (ADR-0037): a glibc base no older than jr2's node (musl is out entirely), git on the system PATH, a writable HOME for the image's USER, and /opt/jr2 + /work + :8080 unclaimed. jr2 vendors the rest.`
  The run faults with a text that starts with
  ``Sandbox "<sandbox>" never reached Ready (last phase: <phase>) — if its Sandbox Image is new, check the preflight: `kubectl logs <sandbox> -c preflight` ``.
- `jr2 up` warns, and continues, when the `ENV` of an image that it builds sets `GIT_CONFIG_COUNT`. `<n>` is the value:
  `warning: sandbox image "<image>" sets GIT_CONFIG_COUNT=<n> in its ENV: an Agent's git gets the image's entries 0 to <n-1> and then jr2's safe.bareRepository=explicit as entry <n>, which wins over an image entry of that key (ADR-0080)`.
  When the value is not a number, the Harness replaces it, and the warning ends
  `which is not a count: the Harness replaces it, so an Agent's git gets none of the image's GIT_CONFIG_KEY_<n> entries, only jr2's safe.bareRepository=explicit (ADR-0080)`.
- `jr2 up` warns, and continues, when the `GIT_CONFIG_PARAMETERS` in the `ENV` of an image that it builds names
  `safe.bareRepository`:
  `warning: sandbox image "<image>" sets safe.bareRepository in GIT_CONFIG_PARAMETERS in its ENV: git reads it after jr2's entry, so an Agent's git uses the image's value in place of jr2's safe.bareRepository=explicit (ADR-0080)`.
- The [Orchestrator](../reference/glossary.md#orchestrator) refuses a `file:` image that the last `jr2 up` did not
  build. Run `jr2 up` again:
  ``no Sandbox Image for <url> (context digest <digest>) — this instance's last converge built <n> image(s), none of them this one. Re-run `jr2 up`: it walks the registered Machines and builds every `file:` context they carry (ADR-0037/0049).``

## Read next

- [Workspaces](../concepts/workspaces.md): the pod, the Sandbox Image and the User Container.
- [Converge](../concepts/converge.md): how `jr2 up` builds and loads the images.
- [Look inside a Sandbox](look-inside-a-sandbox.md)
- Reference: [`workspace`](../reference/authoring-surface/workspace.md),
  [`SandboxOptions`](../reference/authoring-surface/type-sandboxoptions.md),
  [`UserContainer`](../reference/authoring-surface/type-usercontainer.md), [`jr2 up`](../reference/cli.md#up)
- [ADR-0037](../reference/decisions/0037-an-instance-builds-its-sandbox-images-jr2-injects-the-harness.md): the Instance
  builds its Sandbox Images, and jr2 injects the Harness.
- [ADR-0005](../reference/decisions/0005-sandbox-pod-composition.md): the containers of the Sandbox pod, and how you
  reach the User Container.
- [ADR-0049](../reference/decisions/0049-a-machine-carries-its-parts-and-composes-by-invoke.md): a Machine carries its
  images.
