---
title: Upgrade the Kit version
description: Move an Instance to a new Kit version. The install updates AGENTS.md, and jr2 up converges the cluster.
---

Move your [Instance](../reference/glossary.md#instance) to a new [Kit version](../reference/glossary.md#kit-version),
and converge it.

An Instance has one Kit version: the version of `@jr2/orchestrator` that it installs. `package.json` pins
`@jr2/orchestrator` and `@jr2/cli` to that one exact version. To upgrade, do these steps in this order:

1. Change the two pins to the new version, and install. A script of the Instance then updates the jr2 block in
   `AGENTS.md`, which your [Assistant](../reference/glossary.md#assistant) reads.
2. Have your Assistant change what the new version needs. It has the docs of the new version now.
3. Run [`jr2 up`](../reference/cli.md#up). It converges the cluster to the new version. Each upgrade ends in `jr2 up`.

In the commands on this page, `<version>` is the new Kit version, such as `0.4.1`, and `<old version>` is the version
that the Instance has now.

## Before you start

- An Instance that you made with `jr2 init`, with its dependencies installed with npm.
- The new version. To see the latest release, run `npm view @jr2/cli version`.
- If the Instance sets [`kitRegistry`](../reference/config.md#kitregistry), write access to that registry. See
  [Mirror the Kit images](mirror-the-kit-images.md).

## See the Kit version now

Run this command in the Instance folder:

```sh
jr2 version --local
```

```text
…
cli:       <old version>    <instance folder>/node_modules/@jr2/cli
global:    <global version>    <global folder>
kit:       <old version>    <instance folder>/node_modules/@jr2/orchestrator  ok
instance:  my-instance  <instance folder>  (installed kit → ghcr.io/snapwich)
node:      v24.18.0
```

- `cli` is the CLI that runs: the Instance's own `@jr2/cli`.
- `global` is your global `jr2`. In an Instance folder, it runs the Instance's own `@jr2/cli`. This is the
  [Forward](../reference/glossary.md#forward). Thus the version of the global `jr2` does not change what the Instance
  runs.
- `kit` is the Kit version. `ok` means that the CLI and the Instance use the same copy of `@jr2/orchestrator`, and that
  this copy has the version of the CLI.

`<global version>` is the version of your global `jr2`. `<instance folder>` and `<global folder>` are paths on your
computer, and `node` gives your version of Node.js. The first line (`…`) is the `.env` line, when `.env` sets a variable
that your shell does not set.

## Install the new version

Look at the `scripts` of `package.json`. `jr2 init` writes a `postinstall` script, which runs
[`jr2 agents-md`](../reference/cli.md#agents-md) when you run `npm install`. If your Instance does not have this line,
add it:

```json
"postinstall": "jr2 agents-md || exit 0",
```

When your Instance has a `postinstall` script of its own, write `<your script> && (jr2 agents-md || exit 0)`.

Keep the `|| exit 0`. An install with no devDependencies has no `jr2`, and `jr2 up` makes such an install for the
[Assembly](../reference/glossary.md#assembly). Without the `|| exit 0`, that install fails.

Then change the version of `@jr2/orchestrator` in `dependencies`, and of `@jr2/cli` in `devDependencies`. Write the
version with no range, as `jr2 init` does:

```json
"@jr2/orchestrator": "<version>",
"@jr2/cli": "<version>",
```

When the Instance also uses [`@jr2/machines`](../reference/machines.md), change it too. It must have the same version.
Then install:

```sh
npm install
```

The script writes the docs index of the new Kit version between the two `jr2-docs` markers in `AGENTS.md`. It prints
`AGENTS.md: jr2 block updated for <version>`.

::: warning

Do not upgrade one of the packages alone. If you upgrade only `@jr2/orchestrator`, npm shows
`npm warn ERESOLVE overriding peer dependency` and installs it. The CLI and the Kit then have different versions, and
each command that reads the Instance, other than `jr2 version` and `jr2 agents-md`, refuses. See the Rules.

:::

### Installs that do not run the script

These commands do not run the `postinstall` script of your Instance:

| Command                                                            | npm          | pnpm         |
| ------------------------------------------------------------------ | ------------ | ------------ |
| `npm install <package>@<version>`, or `pnpm add` with the same     | does not run | does not run |
| `npm update`, or `pnpm update`                                     | does not run | runs         |
| `npm install --ignore-scripts`, or `pnpm install --ignore-scripts` | does not run | does not run |

After one of them, run the command of the script yourself:

```sh
jr2 agents-md
```

It prints the same line. When the block is already correct, it prints nothing.

### Check the versions

Check the result:

```sh
jr2 version --local
```

```text
…
cli:       <version>    <instance folder>/node_modules/@jr2/cli
global:    <global version>    <global folder>
kit:       <version>    <instance folder>/node_modules/@jr2/orchestrator  ok
instance:  my-instance  <instance folder>  (installed kit → ghcr.io/snapwich)
node:      v24.18.0
```

The `cli` line and the `kit` line must show the same version, and the `kit` line must end in `ok`. When you upgraded
only `@jr2/orchestrator`, the `kit` line gives the version of the `jr2` that runs:

```text
kit:       <version>    <instance folder>/node_modules/@jr2/orchestrator  MISMATCH — this jr2 (<old version>) runs against <version> (<instance folder>/node_modules/@jr2/orchestrator)
```

Then set the two packages to one version, and run `npm install` again.

Your global `jr2` can stay at its version. Its version matters only for `jr2 init` and for commands outside an Instance.
In an Instance, it runs the Instance's own `@jr2/cli`. To upgrade it too, run `npm i -g @jr2/cli@<version>`.

## Have your Assistant do its work

Start your Assistant in the Instance folder after the install. It then reads the docs of the new version when it changes
your files. An Assistant that runs already must read `AGENTS.md` again. Ask it to run
[`jr2 check`](../reference/cli.md#check), which typechecks the Instance and loads each
[Workflow](../reference/glossary.md#workflow) against the new Kit, with no cluster. It changes the files until the check
passes.

Your Assistant can also do the upgrade itself. The block names its Kit version. When the installed `@jr2/orchestrator`
has another version, the block tells the Assistant to run `jr2 agents-md` and to read `AGENTS.md` again.

## Mirror the new images

Do this step only when the Instance sets `kitRegistry`. The mirror does not have the images of the new version yet, and
`jr2 up` never pushes them. In the Instance folder, run:

```sh
jr2 kit push <registry>
```

`<registry>` is the value of `kitRegistry`. The Instance's own `@jr2/cli` runs, so the command copies the images of the
new version. [Mirror the Kit images](mirror-the-kit-images.md) shows its output.

## Compare with the cluster

`jr2 version`, with no `--local`, also reads what the cluster runs. Before the converge, it tells you that the cluster
is at the old version:

```sh
jr2 version
```

```text
…
orchestrator:     <old version>  assembly 3e1e4b03d3ed  ghcr.io/snapwich/jr2-orchestrator:<old version>
operator:         <old version>  ghcr.io/snapwich/jr2-operator:<old version>
…
skew:             deployed <old version> predates this kit <version> — `jr2 up` converges it
```

`3e1e4b03d3ed` is the hash of the current Assembly, and your hash is different. The `orchestrator` line also gives the
image of the [Orchestrator](../reference/glossary.md#orchestrator) that runs in the cluster.

When the Orchestrator in the cluster is newer than the Kit version of the Instance, the `skew` line says
``deployed <deployed version> is newer than this kit <version> — `jr2 up` would roll the orchestrator back; the operator is never downgraded``.
`<deployed version>` is the version in the cluster.

`jr2 version` does not refuse a Kit version mismatch. It shows `MISMATCH` on the `kit` line. When `package.json` pins a
version that is not installed, the `kit` line ends in `; package.json pins <version> — reinstall`.

## Converge

```sh
jr2 up
```

```text
…
jr2 up — instance "my-instance" → context <context> / namespace my-instance
typecheck: tsc --noEmit (the instance's own compiler)
…
images: installed kit — the published v<version> Kit images orchestrator, operator, harness, proxy, effector, guest, sandbox, repo-cache, pulled from ghcr.io/snapwich
…
operator: applying v<version> (ghcr.io/snapwich/jr2-operator:<version>) over v<old version>
…
orchestrator: applying (image ghcr.io/snapwich/jr2-orchestrator:<version>)
converged: jr2-converged-3ed72cb25452 (2 container Secret(s))
orchestrator: waiting for rollout
orchestrator: verified — 1 pod(s) running ghcr.io/snapwich/jr2-orchestrator:<version>
…
assembly: publishing 3ed72cb25452 (no current Assembly)
assembly: 3ed72cb25452 is current — workflows: <workflows>
…
converged — `jr2 run <workflow>` when ready
```

`<context>` is the kubectl context of the cluster. `3ed72cb25452` is the hash of the Assembly for the new version, and
your hash is different. The new Orchestrator does not load the Assembly of the old version, so the publish line says
`no current Assembly`.

`jr2 up` does these things for the upgrade:

- **`AGENTS.md`.** Before the cluster work, it does what `jr2 agents-md` does. When the script already updated the
  block, it changes nothing and prints no line. When it must update the block and `package.json` has no such script, it
  also prints the line to add to `package.json`. A converge that fails still updates the block.
- **The typecheck.** It typechecks the Instance against the new Kit. A Workflow that the new version does not accept
  stops the converge before the cluster changes. See the Rules.
- **The images.** The nodes pull the [Kit images](../reference/glossary.md#kit-image) at the tag of the new version, the
  image of the Orchestrator too. The pod of the Orchestrator starts again on it. A
  [Sandbox Image](../reference/glossary.md#sandbox-image) does not change, because the runtime of jr2 is not in it.
- **The Assembly.** The Assembly records its Kit version, so the hash changes. `jr2 up` publishes the Assembly after the
  new Orchestrator runs. Until the publish, the new Orchestrator has no current Assembly, and it starts no run.
- **The operator.** All the Instances on the cluster share one operator. `jr2 up` upgrades an older operator, so the
  upgrade of one Instance upgrades the operator for each Instance on the cluster. `jr2 up` never downgrades the
  operator. When a different Instance upgraded the operator to a later version, `jr2 up` keeps it:
  `operator: leaving v<deployed version> (newer than this kit's v<version> — never downgraded)`. With
  [`operator.manage: false`](../reference/config.md#operator-manage), `jr2 up` does not apply the admission policies of
  the new version. The cluster's admin runs [`jr2 cluster init`](../reference/cli.md#cluster-init) of that version
  first.
- **agent-sandbox.** When a Machine has a Sandbox, `jr2 up` does the same with the agent-sandbox that jr2 installed, at
  the version that the new Kit pins, and with jr2's admission policy of it, `jr2-sandbox-created-once`. It does not ask.
  It never changes an agent-sandbox of another owner. When a different Instance installed a later version, `jr2 up`
  keeps it: `agent-sandbox: leaving <deployed version> (newer than this kit's <pinned version> — never downgraded)`.

## What happens to the runs

A live run holds the Assembly that it started under, and that Assembly is for the old Kit version. The new Orchestrator
cannot load it. Thus the publish of the new Assembly marks each live run `drifted`, also a run that waits at a
[Gate](../reference/glossary.md#gate). `jr2 status <run id>` gives the reason, with the hash of the Assembly and the two
versions:
`workflow "<workflow>": Assembly <hash> was published for Kit version <old version>; this Orchestrator is <version>`. To
keep the result of a run, let it end before you converge, or cancel it. See
[Machine shape and drift](../concepts/durable-runs.md#machine-shape-and-drift).

A [Workspace](../reference/glossary.md#workspace) that runs keeps its two pods, with the Kit images of the old version:
the [Sandbox](../reference/glossary.md#sandbox), with its [guest agent](../reference/glossary.md#guest-agent), and the
[Custodian](../reference/glossary.md#custodian), with its [Harness](../reference/glossary.md#harness). The operator
makes them from the Assembly of the run. `jr2 up` does not replace the Sandbox pod, because the new pod would lose the
commits that nobody pushed. A Workspace that starts after the converge uses the new version.

After the publish of the Assembly, `jr2 up` gives one line for each Kit image of the old version that such a Workspace
keeps. Here, one Workspace waits at its Gate:

```text
…
1 running workspace(s) keep `ghcr.io/snapwich/jr2-guest:<old version>` — delete those runs to re-image them
1 running workspace(s) keep `ghcr.io/snapwich/jr2-harness:<old version>` — delete those runs to re-image them
1 running workspace(s) keep `ghcr.io/snapwich/jr2-proxy:<old version>` — delete those runs to re-image them
1 running workspace(s) keep `ghcr.io/snapwich/jr2-effector:<old version>` — delete those runs to re-image them
  new workspaces use the refs this converge resolved
…
```

## Rules

- `jr2 agents-md` and `jr2 up` change nothing in `AGENTS.md` outside the two markers. They do not change an `AGENTS.md`
  that has no markers. When the markers are not a correct pair, or the file cannot be written, the command does not
  change the file, and it continues: `warning: AGENTS.md: <reason>, so the jr2 block was not updated`.
- `jr2 up` refuses an Instance that does not typecheck against the new Kit. It builds nothing and applies nothing. The
  lines after the refusal are the errors of the compiler:
  `refusing: this instance does not typecheck — nothing was built and nothing was applied`
- Each verb that reads the Instance, other than `jr2 version` and `jr2 agents-md`, refuses when the Instance and the CLI
  do not use the same copy of `@jr2/orchestrator`, or when that copy does not have the version of the CLI. The refusal
  gives the two copies, and its last line gives the fix:

  ```text
  error: Kit version mismatch — an Instance has one (ADR-0056):
    @jr2/orchestrator resolves to <instance kit version> (<path>)
    this jr2 (<cli version>) runs against <cli kit version> (<path>)
    pin "@jr2/orchestrator" and "@jr2/cli" at ONE exact version in <instance folder>/package.json and reinstall
  ```

  `<instance kit version>` is the version of `@jr2/orchestrator` that the Instance installs. `<cli version>` is the
  version of the `jr2` that runs, and `<cli kit version>` is the version of the `@jr2/orchestrator` beside that `jr2`.
  When the Instance has no `@jr2/cli` of its own, the last line is
  `add "@jr2/cli": "<instance kit version>" to devDependencies in <instance folder>/package.json and reinstall — the Instance's own jr2 then runs`.
  When nothing is installed, the refusal says `@jr2/orchestrator does not resolve from <instance folder>`.

## Read next

- [Converge](../concepts/converge.md)
- [Durable runs](../concepts/durable-runs.md)
- [ADR-0056](../reference/decisions/0056-a-global-jr2-forwards-to-the-instances-own-and-an-instance-has-one-kit-version.md):
  the Forward, and one Kit version for each Instance.
- [ADR-0072](../reference/decisions/0072-the-docs-ship-inside-the-kit-and-an-instances-agents-md-indexes-them.md): the
  docs in the Kit, and the block in `AGENTS.md`.
- [ADR-0069](../reference/decisions/0069-the-orchestrator-is-a-kit-image-and-an-instance-publishes-its-assembly.md): an
  Assembly names its Kit version, and the Orchestrator refuses any other.
- [ADR-0030](../reference/decisions/0030-a-snapshot-names-the-machine-it-was-written-under.md): a run whose Machine has
  a different shape.
- [Mirror the Kit images](mirror-the-kit-images.md)
