---
title: Iterate on a Machine on kind
description: Change a Machine, converge the change into your kind cluster, and run it again.
---

Change a [Machine](../reference/glossary.md#machine), converge the change into your kind cluster, and run it again.

kind runs a Kubernetes cluster on your computer, and jr2 uses it as its local cluster. The loop has three steps: edit
the file, run [`jr2 up`](../reference/cli.md#up), and run the [Workflow](../reference/glossary.md#workflow). The
[Orchestrator](../reference/glossary.md#orchestrator) runs only the Machines that the last `jr2 up` gave it. Thus a
change that you save does nothing until you converge it.

The examples on this page use the kind cluster `jr2` and the [Instance](../reference/glossary.md#instance) `my-instance`
from [Get started](../get-started/install.md). They change `ping`, the Workflow that `jr2 init` writes. It needs no
model.

## Change the Machine

Open `workflows/ping.ts`. In the line of the `respond` actor, change `` `pong: ${input.message}` `` to
`` `pong, again: ${input.message}` ``. Save the file.

To find the errors before you converge, run [`jr2 check`](../reference/cli.md#check). `jr2 up` runs the same check
first:

```sh
jr2 check
```

It typechecks the Instance, loads each Workflow and walks its Machine, with no cluster. It prints the typecheck, the
`effects:` lines, the `seats:` lines and the `failures:` lines, and then `check: passed`. When it refuses, it gives the
line that `jr2 up` gives, and exits with `1`. `npm run typecheck` runs only the compiler, so it does not find a refusal
that occurs when a module loads. The checks of `git.credentials` and of the images need the cluster, so only `jr2 up`
does them.

## Converge the change

Run `jr2 up` in the Instance folder:

```sh
jr2 up
```

For an Instance that has only `ping`, the output is:

```text
jr2 up — instance "my-instance" → context kind-jr2 / namespace my-instance
typecheck: tsc --noEmit (the instance's own compiler)
agents: (none) (carried by 1 workflow machine(s))
assembly: staging
assembly: 7a644f4d7318 (kit v<version>; 1 workflow(s): ping)
…
sandbox images: skipped (no registered Machine composes a Sandbox)
…
orchestrator: applying (image ghcr.io/snapwich/jr2-orchestrator:<version>)
orchestrator: waiting for rollout
orchestrator: verified — 1 pod(s) running ghcr.io/snapwich/jr2-orchestrator:<version>
Instance Effector: none (no Effect is placed there, and no Hook needs it)
assembly: publishing 7a644f4d7318 (current is f569187c42ee)
assembly: 7a644f4d7318 is current — workflows: ping
swept nothing — every labeled image is named by a live root
converged — `jr2 run <workflow>` when ready
```

`7a644f4d7318` is the hash of the new [Assembly](../reference/glossary.md#assembly), and `f569187c42ee` is the hash of
the Assembly that was current. Your hashes can be different. `<version>` is the
[Kit version](../reference/glossary.md#kit-version). The hash changed, because the Workflow changed. Thus `jr2 up`
published the new Assembly to the [Orchestrator](../reference/glossary.md#orchestrator). The image of the Orchestrator
did not change, so its pod did not start again. Your output has more lines when your Machines use a model, a
[Sandbox](../reference/glossary.md#sandbox) or an [Effect](../reference/glossary.md#effect).

`jr2 up` says `converged` only when the Orchestrator made the new Assembly current. When it stops with `refusing:`, the
Assembly that was current stays current. In both cases, fix the cause, then run `jr2 up` again.
[Fix a failed converge](fix-a-failed-converge.md) gives each refusal and its fix.

## Run it again

Run the Workflow:

```sh
jr2 run ping --input '{"message":"hi"}'
```

```text
→ context kind-jr2 / namespace my-instance
run 8591e003-d162-4d3a-ab99-7023af7eace1 (ping) — attached
  → done "done"
{"runId":"8591e003-d162-4d3a-ab99-7023af7eace1","workflow":"ping","instanceId":"b6bdc280-beef-42f1-9eec-df0e8d1cbd7d","startedAt":"2026-12-10T04:42:22.562Z","status":"done","value":"done","context":{"message":"hi","reply":"pong, again: hi"},"children":[],"waiting":[],"held":[],"assembly":"7a644f4d7318","startedBy":{"kind":"caller","via":"token","name":"instance","onBehalfOf":"kubernetes-admin"}}
```

Your run id and your instance id are different. The `reply` comes from the new Machine, and `assembly` is the hash of
the new Assembly.

The pod of the Orchestrator did not start again, so the port forward of the [Console](../reference/glossary.md#console)
stays open. Load the page again. Then the Console draws the new Machine. [Open the Console](open-the-console.md) gives
the command for the port forward.

## Why a repeated jr2 up is fast

`jr2 up` does the full converge each time, but it builds a Sandbox Image only when its folder changed, and it publishes
the Assembly only when its hash changed. It never builds a Kit image, such as the image of the Orchestrator: the cluster
pulls each one at the Kit version. [Converge](../concepts/converge.md#the-images) tells why. You see it in these lines:

- `(fresh — build skipped; --force to rebuild anyway)`: the tag of a
  [Sandbox Image](../reference/glossary.md#sandbox-image) did not change, so `jr2 up` did not build it.
- `(host-built — build skipped; --force to rebuild)`: your computer holds the Sandbox Image with that tag, so `jr2 up`
  did not build it.
- `(current — publish skipped)`: the Orchestrator already has the Assembly with this hash.

A second `jr2 up` with no change builds nothing and publishes nothing:

```text
…
assembly: 7a644f4d7318 (current — publish skipped)
swept nothing — every labeled image is named by a live root
converged — `jr2 run <workflow>` when ready
```

To build all the images again, run `jr2 up --force`. It builds an image again also when its tag did not change. It also
sends the Assembly again, and the Orchestrator answers that the Assembly did not change.

## The runs that are live when you converge

A publish does not start the pod of the Orchestrator again. A run that is live keeps the Assembly that it started under.
Thus it continues on the old Machine, to its end, also after a restart. A run that waits at a
[Gate](../reference/glossary.md#gate) still waits there, and its Sandbox stays. A `jr2 run` that is attached stays
attached. Each new run uses the new Machine.

[`jr2 status`](../reference/cli.md#status), with no run id, shows each Assembly that a live run holds:

```sh
jr2 status
```

In this output, a run of the Workflow `rollout` from [Write a Workflow](write-a-workflow.md) waits at its Gate. It
started before the last `jr2 up`:

<!-- output: not run -->

```text
…
→ context kind-jr2 / namespace my-instance
assembly: 4ec0c2259c0b (kit v<version>, current), 0 live runs hold it
assembly: 3d0f74c1c219 (kit v<version>), 1 live run holds it
requirements of the last converge, 2026-12-26T10:00:00.000Z (jr2 up tries them again):
requirements: 1 Sandbox node, RuntimeClass kata-jr2
  fence       proven       1 of 1 node
  kernel      proven       1 of 1 node
  node reach  proven       1 of 1 node
  limits      proven       1 of 1 node
  work        proven       1 of 1 node
  operator    proven
operator: ready, v<version>
Instance Custodian: ready
repo cache: 1 Repo
  repo github.com/<you>/jr2 (https://github.com/<you>/jr2.git)  bound: known, not yet fetched
```

The Orchestrator removes the old Assembly when the last run that holds it ends. After the Assembly lines, `jr2 status`
gives what the last converge found of each [Requirement](../reference/glossary.md#requirement). Then it gives what the
cluster has: the operator, the [Instance Custodian](../reference/glossary.md#instance-custodian) and the Repo cache.

A live run cannot continue when the Orchestrator cannot read its Assembly: the volume lost it, or it is for a different
Kit version. Then the Orchestrator keeps the run with the status `drifted`, and `jr2 status <run id>` gives the reason.
[Upgrade the Kit version](upgrade-the-kit-version.md) tells when this occurs.

## Rules

- `jr2 up` changes nothing in the cluster when the Instance does not typecheck:
  `refusing: this instance does not typecheck — nothing was built and nothing was applied`. The output of the compiler
  follows, one line for each error.
- `jr2 up` changes nothing in the cluster when a registered Machine has an [Open](../reference/glossary.md#open) part
  that nobody bound. It prints the line that binds it:
  `refusing: workflow "<name>" leaves <part> open — bind it where the Machine is registered: export const machine = customize(<import>, <binding>)  (<adr>)`.
  [Bind a shipped Machine's Open parts](bind-open-parts.md) tells how.
- `jr2 up` prints an error in a Workflow module as `error: <message>`, and exits with `1`. It changes nothing in the
  cluster. [Write a Workflow](write-a-workflow.md) gives each error.
- `jr2 up` refuses when kubectl has no current context:
  ``error: no kube context — `kind create cluster` (or point kubectl at one), then re-run `jr2 up` ``
- `jr2 up` loads the Sandbox Images into the nodes only on a kind cluster: a context whose name starts with `kind-`. For
  a different context with no [`registry`](../reference/config.md#registry), it builds nothing:
  ``error: context <context> is not a kind cluster and no `registry` is configured — set `registry` in jr2.config.ts (from env) so the image can be pushed (ADR-0019)``
- The Orchestrator refuses an Assembly that fails its checks. `jr2 up` prints the reason and the lines of the report,
  and the Assembly that was current stays current:
  `refusing: the Orchestrator refused Assembly <hash> (HTTP <status>): <error> — the previous Assembly is still current`

## Read next

- [Converge](../concepts/converge.md)
- [Durable runs](../concepts/durable-runs.md): the Machine shape and drift.
- [ADR-0019](../reference/decisions/0019-one-converging-command-against-the-current-context.md): one converging command
  against the current context.
- [ADR-0069](../reference/decisions/0069-the-orchestrator-is-a-kit-image-and-an-instance-publishes-its-assembly.md): a
  publish loads the Assembly with no restart, and a run keeps its Assembly.
- [ADR-0038](../reference/decisions/0038-jr2-up-builds-every-image-it-deploys.md): `jr2 up` builds each image that the
  cluster runs, with a content hash as its tag.
- [ADR-0041](../reference/decisions/0041-a-build-the-host-already-holds-is-not-spent-again.md): a build that your
  computer holds is not done again.
- [ADR-0050](../reference/decisions/0050-what-code-names-config-declares-what-the-cli-names-discovery-finds.md): the
  typecheck is the first step of `jr2 up`.
- [Write a Workflow](write-a-workflow.md)
- [Move from kind to a shared cluster](move-from-kind-to-a-shared-cluster.md)
- Reference: [`jr2 up`](../reference/cli.md#up), [`jr2 run`](../reference/cli.md#run),
  [`jr2 status`](../reference/cli.md#status)
