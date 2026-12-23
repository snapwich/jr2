---
title: Fix a failed converge
description: Read what jr2 up prints when it refuses or fails, and fix the cause.
---

Find the cause of a failed `jr2 up` in its output, and fix it.

The examples on this page use the [Get started](../get-started/install.md) names: the
[Instance](../reference/glossary.md#instance) `my-instance` and the kubectl context `kind-jr2`.

## Read the output

[`jr2 up`](../reference/cli.md#up) prints one line for each step. When it refuses, the line starts with `refusing:`.
When a step fails, the line starts with `error:`. In the two cases, `jr2 up` exits with the code 1, and the line tells
you what to change. Many lines end with the ADR that gives the rule.

For example, change `input.message` to `input.mesage` in the `context` line of `workflows/ping.ts`. Then run `jr2 up`:

```sh
jr2 up
```

```text
…
jr2 up — instance "my-instance" → context kind-jr2 / namespace my-instance
typecheck: tsc --noEmit (the instance's own compiler)
refusing: this instance does not typecheck — nothing was built and nothing was applied
  workflows/ping.ts(45,45): error TS2551: Property 'mesage' does not exist on type 'Input'. Did you mean 'message'?
```

The first line (`…`) is the `.env` line, when `.env` sets a variable that your shell does not set. The refusal comes
before `jr2 up` reads the cluster, so the cluster did not change. Each line after it is a line from the TypeScript
compiler of the Instance. To see the same errors without `jr2 up`, run [`jr2 check`](../reference/cli.md#check).

Correct the typo. Then run `jr2 up` again. You can run `jr2 up` again after each fix. It does not build an image again
when the inputs of the image did not change.

The checks of the config, the compiler and the [Machines](../reference/glossary.md#machine) come before `jr2 up` reads
the cluster. `jr2 check` runs these checks with the same code and no cluster, and gives the same `refusing:` and
`error:` lines. Thus you, or an Assistant that cannot run `jr2 up`, can fix them before a converge. The checks of the
context, the API server, the Kubernetes version and the namespace come before `jr2 up` changes the cluster. Thus these
refusals change nothing in the cluster. The pod-level resources refusal comes after `jr2 up` makes the namespace. Other
errors can come after `jr2 up` applied some parts. When you fix the cause, run `jr2 up` again. A converge that fails
removes no image. [Converge](../concepts/converge.md#what-jr2-up-does) gives the order of the steps.

## Fix a rollout that does not complete

After `jr2 up` applies each part, it waits for the rollout of that part. When a rollout does not complete in time,
`jr2 up` reads the pods and prints what they say. In this example, the
[`kitRegistry`](../reference/config.md#kitregistry) mirror does not hold the image of the Orchestrator:

```text
…
orchestrator: applying (image <registry>/jr2-orchestrator:<version>)
orchestrator: waiting for rollout
error: jr2-orchestrator: rollout did not complete in namespace my-instance — the pods say:

  pod jr2-orchestrator-5cd48ff77f-m7qhw (Pending) on node jr2-control-plane (amd64)
    container orchestrator: ImagePullBackOff
      image <registry>/jr2-orchestrator:<version>
      Back-off pulling image "<registry>/jr2-orchestrator:<version>": ErrImagePull: rpc error: code = NotFound desc = failed to pull and unpack image "<registry>/jr2-orchestrator:<version>": failed to resolve reference "<registry>/jr2-orchestrator:<version>": <registry>/jr2-orchestrator:<version>: not found
    event Warning Failed: Error: ImagePullBackOff
    event Normal Pulling: Pulling image "<registry>/jr2-orchestrator:<version>"
    event Warning Failed: Failed to pull image "<registry>/jr2-orchestrator:<version>": rpc error: code = NotFound desc = failed to pull and unpack image "<registry>/jr2-orchestrator:<version>": failed to resolve reference "<registry>/jr2-orchestrator:<version>": <registry>/jr2-orchestrator:<version>: not found
    event Warning Failed: Error: ErrImagePull

diagnosis: the kubelet could not pull <registry>/jr2-orchestrator:<version>.
  it resolves to <registry>/jr2-orchestrator:<version>
  check the push landed there and that this cluster may pull from it (credentials, network, mirror).

Command failed: kubectl --namespace my-instance rollout status deployment/jr2-orchestrator --timeout=180s
error: timed out waiting for the condition
```

`<registry>` is the value of `kitRegistry`, and `<version>` is the [Kit version](../reference/glossary.md#kit-version).
The pod name of your run is different. For each pod, `jr2 up` prints its phase, its node, the state of each container
and the last events. When a container has a log, the last lines of the log come after the events. The output ends with
the error of kubectl. Here, `jr2 up` waited 180 seconds for the rollout.

The first line names the part: `jr2-orchestrator`, `jr2-controller-manager` (the operator, in `jr2-system`),
`jr2-repo-cache` or `jr2-instance-custodian`. Read the reason, the events and the logs of the pod. When `jr2 up` knows
the cause, it adds a `diagnosis:` line. The diagnosis explains only the evidence above it.

| The diagnosis starts with                                      | The cause and the fix                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `diagnosis: <pod> carries an image built for another platform` | The image is for a different CPU architecture than the node. Run `jr2 up --force` to build the image again. Or set [`platforms`](../reference/config.md#platforms).                                                                                                                                      |
| `diagnosis: the kubelet could not pull <image>.`               | The node cannot get the image. The next line gives the full address. On kind, for an image that jr2 built, run `jr2 up --force` to build the image and load it again. With a [`registry`](../reference/config.md#registry), check that the push arrived and that the cluster can pull from the registry. |
| `diagnosis: <pod> starts and exits`                            | The container stops after it starts. The log lines above give the reason. When there are no log lines, run the `kubectl -n <namespace> logs <pod> --previous` command that the diagnosis gives, after the pod starts again.                                                                              |
| `diagnosis: the pod's env references <kind> "<name>"`          | The pod names a Secret or a ConfigMap that is not in the namespace. Make it. Then run `jr2 up` again.                                                                                                                                                                                                    |
| `diagnosis: the container's configuration cannot be built`     | The pod names an object that the namespace does not have. The message above names the object. Make it. Then run `jr2 up` again.                                                                                                                                                                          |

A [Kit image](../reference/glossary.md#kit-image) that the cluster cannot pull is at `ghcr.io/snapwich`, or at the
[`kitRegistry`](../reference/config.md#kitregistry) mirror. See [Mirror the Kit images](mirror-the-kit-images.md).

## Fix a failed jr2 cluster init

[`jr2 cluster init`](../reference/cli.md#cluster-init) installs Kata on each node with KVM, with the Jobs of kata-deploy
in `kube-system`. It waits for the dispatcher Job `kata-deploy-install-dispatcher`, which runs one Job on each node.
When the install does not complete, the command stops with the code 1. The install keeps its objects, and what it wrote
on each node.

The first three errors end with this line:
``The install leaves its objects and what it wrote on each node. Fix the cause, then run `jr2 cluster init` again: it asks, and applies the install again. `jr2 cluster remove` removes it.``

- A Job on a node failed: `error: kata: the install of Kata failed (ADR-0085):`. One line follows for each Job that
  failed: `<node>: the Job <job> failed in its step <step>: <the end of its log>`. The words `in its step <step>` are
  there only when a step of the Job failed. When the command finds no Job that failed, the next line is
  ``see `kubectl -n kube-system logs job/kata-deploy-install-dispatcher` ``. Fix the node from the log. Then run
  `jr2 cluster init` again.
- The dispatcher Job went before it ended:
  `error: kata: the dispatcher Job kube-system/kata-deploy-install-dispatcher of the install went before it ended: a person or a tool deleted it (ADR-0085):`.
  The next line is ``see the Jobs in kube-system: `kubectl -n kube-system get jobs` ``. Find what deleted the Job. Then
  run `jr2 cluster init` again.
- The install did not end in time: `error: kata: the install of Kata did not end in 900 s (ADR-0085):`. The next line is
  ``see `kubectl -n kube-system logs job/kata-deploy-install-dispatcher` ``. Read the log for the cause. Then run
  `jr2 cluster init` again.
- The install ended, and a node with KVM has no Kata:
  `error: kata: a Sandbox node has KVM and no Kata with jr2's handler after the install, and the node's-kernel case is only for a node with no KVM (ADR-0085):`.
  For more than one node, the line starts with `kata: <n> Sandbox nodes have KVM`. One line follows for each node:
  `<node>: the install of this converge ended, and the node has no label katacontainers.io/kata-runtime`, or
  `<node>: the node had the label katacontainers.io/kata-runtime when this converge read it, and has none now`. The last
  line gives the fix:
  ``kata-deploy puts the label katacontainers.io/kata-runtime on each node where its install passed. See its Jobs in kube-system (kubectl -n kube-system get jobs; kata-deploy deletes each one 10 minutes after it ends) and their logs. Fix the cause, then run `jr2 cluster init` again: it asks, and installs Kata on the node again. Or keep the node out of the Sandbox nodes with sandbox.nodeSelector (or the nodeSelector of its Node class) or a taint (ADR-0052).``

## Rules

The list gives the refusals and the errors in the order that `jr2 up` meets them. Each `refusing:` line and each
`error:` line makes `jr2 up` exit with the code 1. A `warning:` line does not stop the converge.
[Give the cluster git credentials](give-the-cluster-git-credentials.md) gives the refusals of `git.credentials` and of
the git ssh key. [Use a hosted provider](use-a-hosted-provider.md) gives the other refusals of `secrets` and
`harness.env`. [Run a command or call a URL with an Effect](run-a-command-or-call-a-url.md) gives the refusals of an
[Effect secret](../reference/glossary.md#effect-secret). [Write a Workflow](write-a-workflow.md) gives the refusals of a
[Workflow](../reference/glossary.md#workflow) module. [Push and sign a branch](push-and-sign-a-branch.md) gives the
refusals of a push. [Use a local model](use-a-local-model.md) gives the refusals of `caBundle`.
[Give a Workspace Docker access](give-a-workspace-docker-access.md#rules) gives the refusals of a Workspace with
[Docker access](../reference/glossary.md#docker-access): for its `docker` value, in the case of the node's kernel, for
the Pod Security level of the namespace, and for the admission policy `jr2-sandbox-privileged`.

- `jr2 up` runs only in an Instance folder:
  `error: not inside a jr2 instance — no jr2.config.ts found walking up from cwd`
- The Instance and the [jr2 CLI](../reference/glossary.md#jr2-cli) must use the same
  [Kit version](../reference/glossary.md#kit-version). If not, `jr2 up` prints
  `error: Kit version mismatch — an Instance has one (ADR-0056):`, then three lines. The third line is one of these
  fixes:
  - `install the Instance's dependencies (<folder>/package.json pins "@jr2/orchestrator" and "@jr2/cli" at one exact version)`.
    Run `npm install` in the Instance folder.
  - `pin "@jr2/orchestrator" and "@jr2/cli" at ONE exact version in <folder>/package.json and reinstall`. Give the two
    packages the same version. Then run `npm install`.
  - `add "@jr2/cli": "<version>" to devDependencies in <folder>/package.json and reinstall — the Instance's own jr2 then runs`
- `jr2.config.ts` must have a default export:
  ``error: <folder>/jr2.config.ts has no default export (use `export default defineConfig({…})`)``
- `jr2 up` checks the shape of `git`, `secrets`, `harness`, `sandbox` and `priorityClasses` when it loads
  `jr2.config.ts`. The error names the field, and then the problem:
  `error: <folder>/jr2.config.ts at <field>: <problem>`. See [`jr2.config.ts`](../reference/config.md).
- `jr2 up` needs a kubectl context:
  `` error: no kube context — `kind create cluster` (or point kubectl at one), then re-run `jr2 up` ``. See
  [Install](../get-started/install.md).
- The Instance must have the `tsconfig.json` that `jr2 init` writes:
  ``error: this instance has no tsconfig.json — `jr2 init` scaffolds one that extends `@jr2/orchestrator/tsconfig.instance.json`, and `jr2 up` typechecks the folder before it builds anything``
- The Instance must install its TypeScript compiler. Run `npm install`. The refusal starts with:
  ``error: this instance's TypeScript compiler is missing — install its dependencies (npm, pnpm, or bun), then re-run `jr2 up`.``
- The Instance must typecheck: `refusing: this instance does not typecheck — nothing was built and nothing was applied`
- A registered Machine with a door must be made by [`jr2Setup`](../reference/authoring-surface/jr2setup.md), because the
  `setup()` of [xstate](https://xstate.js.org) does not read the `input` of `createMachine`. See
  [Write a Workflow](write-a-workflow.md):
  ``refusing: workflow "<workflow>": machine "<id>" has a zod `input` on createMachine, but jr2Setup did not make this Machine, so no door reads that input: a run starts with any input, and the Console start form is only a field for JSON — make the Machine with jr2Setup in place of setup() or createMachine() (leave out `events` if it takes no workflow event) (ADR-0033)``
- A registered Machine must have no [Open](../reference/glossary.md#open) part. The refusal gives the
  [`customize()`](../reference/authoring-surface/customize.md) line that binds the part. Put it in
  `workflows/<workflow>.ts`. Replace `<import>` with the name that you import the Machine as. Give the values in the
  `<>`. See [Bind a shipped Machine's Open parts](bind-open-parts.md).
  - `refusing: workflow "<workflow>" leaves Repo Slot "<slot>" open — bind it where the Machine is registered: export const machine = customize(<import>, { repos: { <slot>: "<url>" } })  (ADR-0051)`
  - `refusing: workflow "<workflow>" leaves its Repo Slots open — bind it where the Machine is registered: export const machine = customize(<import>, { repos: { <slot>: "<url>" } })  (ADR-0051)`
  - `refusing: workflow "<workflow>" leaves Agent "<agent>" open — bind it where the Machine is registered: export const machine = customize(<import>, { agents: { <agent>: { model: "<provider>/<model>" } } })  (ADR-0054)`
  - An [Effect](../reference/glossary.md#effect). `<parts>` is `url`, `argv`, `secret`, `url and secret` or
    `argv and secret`. The binding object has one sample for each part, from `url: "https://<host>/<path>"`,
    `argv: ["<program>", "<arg>"]` and `secret: "<name>"`. For example:
    `refusing: workflow "<workflow>" leaves the url and secret of Effect "<effect>" open — bind it where the Machine is registered: export const machine = customize(<import>, { effects: { <effect>: { url: "https://<host>/<path>", secret: "<name>" } } })  (ADR-0054)`
  - When the part is on a Machine that a different Machine invokes, the refusal adds
    `(on the Machine composed as "<slot>")` after `open`. Its `customize()` line binds the part through `actors`, for
    example `customize(<import>, { actors: { <slot>: { repos: { <repo slot>: "<url>" } } } })`. At each deeper level,
    the parenthetical adds ` → "<slot>"`, and the `customize()` line adds one more `actors`.
  - When the Machine is invoked inline, no `customize()` line can reach it:
    `refusing: workflow "<workflow>" leaves <part> open on a Machine invoked inline — no customize() reaches an actor without a slot key; declare that Machine under setup({ actors }) and bind it there  (ADR-0049, <ADR>)`
- The [Size](../reference/glossary.md#size) of each [Workspace](../reference/glossary.md#workspace) must leave the
  `sandbox` container enough memory and cpu: `256Mi` of memory at least. It starts with
  `refusing: workflow "<workflow>": the Size leaves the sandbox container`. It gives the numbers that it subtracts and
  where each one comes from, and the field to make larger. See [Size a Workspace](size-a-workspace.md). It ends with
  this text:
  `; a composer retunes it where the Machine is registered: export const machine = customize(<import>, { resources: { limits: { memory: "<memory>" } } })`
  When the Machine is invoked inline, the refusal has no `customize()` line.
  - When the Size is on a Machine that a different Machine invokes, the refusal starts with
    `refusing: workflow "<workflow>" (on the Machine composed as "<slot>"): the Size leaves the sandbox container`. Its
    `customize()` line sets the memory of the Size through `actors`:
    `customize(<import>, { actors: { <slot>: { resources: { limits: { memory: "<memory>" } } } } })`. At each deeper
    level, the parenthetical adds ` → "<slot>"`, and the `customize()` line adds one more `actors`.
- An [Agent](../reference/glossary.md#agent) with a [guest harness](../reference/glossary.md#guest-harness) must have a
  Sandbox, and each of its models must be on the provider of its `model`, and on a provider whose API is Anthropic
  Messages. `jr2 up` reads the API of each model from the catalog of the Harness's pi. The refusals start with
  `refusing: workflow "<workflow>": Agent "<slot>"`:
  - `has guestHarness <value> — guestHarness is "claude-code" or { name: "claude-code", extraModels? }, …` The value is
    not of the type's shape. The same text follows `has guestHarness with the key "<key>"`,
    `has guestHarness named <name>`, `has guestHarness.extraModels <value>` and
    `has guestHarness.extraModels with the alias "<alias>"`. A model of a record that is not `<provider>/<modelId>`
    gives `has guestHarness.extraModels.<alias> <value>, which is not "<provider>/<modelId>" (ADR-0086)`.
  - `has workspace: "none" and a guest harness — a "none" Agent's Turns run on the Instance Harness, which has no Sandbox, and a guest harness runs in the Agent's Sandbox: drop it where the Machine is registered: export const machine = customize(<import>, { agents: { <slot>: { guestHarness: undefined } } }), or give the Agent a Workspace (ADR-0086, ADR-0031)`
  - `has a guest harness, and its model "<model>" is not a model of pi's catalog whose API is Anthropic Messages — a guest harness needs a model on a provider whose API is Anthropic Messages (anthropic-messages): give the Agent such a model, or no guest harness (ADR-0086)`.
    For a model of the custom provider, the text says
    `is on the custom provider "<id>" (harness.provider), whose API is openai-completions`.
  - `: guestHarness.extraModels.<alias> "<model>" is on the provider "<provider>", and the Agent's model "<model>" is on "<provider>": each model of a guest harness is on the provider of the Agent's model (ADR-0086)`
  - `: guestHarness.extraModels.<alias> "<model>" is not a model of pi's catalog whose API is Anthropic Messages — a guest harness needs a model on a provider whose API is Anthropic Messages (anthropic-messages) (ADR-0086)`

- `jr2 up` makes the [Assembly](../reference/glossary.md#assembly) before it reads the cluster. It installs the
  dependencies of the Instance with the package manager of its lockfile. The Instance folder must hold the lockfile of
  one package manager. `<folder>` is the path of the Instance folder:
  - Lockfiles of two managers:
    `error: <folder> holds lockfiles from more than one package manager (<manager>: <lockfile>; <manager>: <lockfile>) — delete the stale one, so the bundle installs the dependency graph the instance really uses`.
    Delete the lockfile of the manager that you do not use.
  - A `yarn.lock`: `error: <folder> has a yarn.lock, and yarn is not supported — use npm, pnpm, or bun`. Install with
    npm, pnpm or bun, and delete `yarn.lock`.
  - No lockfile:
    `error: <folder> has no lockfile — jr2 installs the instance's dependencies from npm (package-lock.json), pnpm (pnpm-lock.yaml), bun (bun.lock or bun.lockb); run your package manager's install and commit the lockfile it writes`.
    Run `npm install`, and commit `package-lock.json`.
- The Assembly must not hold a second copy of a Kit package, such as `@jr2/orchestrator`, `xstate` or `zod`:
  `error: cannot stage the Assembly: it would carry a second copy of a Kit package (ADR-0069)`. Each line after it names
  one copy:
  `<path> is a second copy of <package>, nested by <package>: the Orchestrator's image ships <package> for @jr2/orchestrator <version>, and an Assembly that carries its own copy loads Machines whose Menus are empty (ADR-0054) — align that dependency with the <package> @jr2/orchestrator uses, or remove it, and reinstall`.
  Give the dependency that nests the copy a version that uses the same `<package>` as `@jr2/orchestrator`. Then run
  `npm install`.
- A symlink in the Assembly must stay in the Assembly:
  `error: cannot seal the Assembly: the symlink <path> points outside the Assembly ("<target>") — an Assembly carries only what it holds; <fix>`.
  The fix is `install that dependency as a copy, not a link` for a link in `node_modules`, and
  `make the link relative, with a target inside the Instance` for a different link.
- A file in the Assembly must not hold the path where `jr2 up` makes the Assembly. The refusal starts with
  `error: cannot seal the Assembly: <file> holds the staging path (<path>)`. A `postinstall` step of a dependency is the
  usual cause.
- The folder of each [Sandbox Image](../reference/glossary.md#sandbox-image) that a
  [`workspace()`](../reference/authoring-surface/workspace.md) names must be in the Assembly:
  ``error: the Sandbox Image context <folder> is not in the staged Assembly — a `workspace()` names its image with `import.meta.resolve("./<dir>")`, so that directory must exist beside the Machine's own module and travel with it: check that it exists, and that the package's `files:` list keeps it (ADR-0037/0049, ADR-0069)``
  See [Add tools to the Sandbox](add-tools-to-the-sandbox.md).
- The Assembly must hold each Workflow of the folder. The refusal starts with
  `refusing: the staged Assembly does not hold the Workflows this folder holds (ADR-0069)`, and names each file. It ends
  with ``— the Assembly holds what the Instance's install keeps; check the `files:` list in package.json``.
- `jr2 up` must reach the API server of the context:
  `refusing: cannot reach the API server of <context> (<error>). Nothing was applied.` For example, with
  `--context nope`, the error is `error: context "nope" does not exist`. Check the context with
  `kubectl config current-context`. Check that the cluster runs.
- The cluster must run Kubernetes 1.30 or later:
  `refusing: <context> runs Kubernetes <version>; jr2 needs Kubernetes 1.30 or newer, where ValidatingAdmissionPolicy is stable (ADR-0037, ADR-0085). Nothing was applied.`
  For kind, install a newer kind release. Then make the cluster again.
- A [Workspace](../reference/glossary.md#workspace) and the
  [Instance Custodian](../reference/glossary.md#instance-custodian) need Kubernetes 1.33 or later. An Instance has the
  Instance Custodian when an Agent has `workspace: "none"`, or when an Effect or a Hook needs the Instance Effector:
  `refusing: <context> runs Kubernetes <version>; a Workspace or the Instance Custodian needs Kubernetes 1.33 or newer, where the ServiceCIDR object states the cluster's Service range, which the dial guards of each Custodian and of the Repo cache refuse (ADR-0084, ADR-0037). Run this Instance on a newer cluster, or with no workspace() and no Effect or Agent that the Instance Custodian serves. Nothing was applied.`
  When only an Effect or a Hook needs the Instance Custodian, the refusal comes after the secrets are read, and it ends
  with `No object of the Instance was applied.`
- The namespace must not belong to a different Instance:
  `refusing: namespace "<namespace>" on <context> belongs to another instance ("<owner>")`, then
  `  pick a different namespace (-n) or context (--context)`. Set [`name`](../reference/config.md#name) in
  `jr2.config.ts`, or add `-n <namespace>`.
- Before `jr2 up` uses a namespace for the first time, it asks:
  `first contact: deploy instance "<instance>" to context <context> (create namespace "<namespace>")? [y/N]`. For a
  namespace that exists but holds no Instance, it asks to `adopt existing namespace "<namespace>"`. When a Machine has a
  Sandbox and the cluster has no agent-sandbox, `jr2 up` first lists the parts of agent-sandbox, and the question also
  asks to `install agent-sandbox and its admission policies in the list above`. When a Workspace has Docker access and
  the cluster has no admission policy of it, the question asks to `apply the admission policy of Docker access above`.
  When the namespace is the Instance's, that question alone is `setup on context <context>: <what>? [y/N]`. When you do
  not type `y`, it prints `aborted — nothing was changed`. When no terminal is attached, it prints
  `<question> — not a tty; pass --yes to proceed non-interactively` first. In CI, add `--yes`.
- A Workspace whose User Container or Docker daemon has no split of the Size needs a cluster that keeps pod-level
  resources. A split gives both `memory` and `cpu`. On a cluster that does not keep them, `jr2 up` makes the namespace,
  and then it stops:
  `refusing: <context> (Kubernetes <version>) drops pod-level resources (the PodLevelResources feature gate is off), and these containers have no split of the Size, so only pod-level resources hold their Workspace's budget (ADR-0060): workflow "<workflow>": <containers>. State a split for each (its resources.limits.memory and resources.limits.cpu), or use a server that has the gate (on the API server and the kubelets; on by default from Kubernetes 1.34). The namespace was created; nothing else was applied.`
  `<containers>` is `the User Container`, `the Docker daemon`, or `the User Container and the Docker daemon`. The text
  has one `workflow "<workflow>": <containers>` part for each such Workspace, with `; ` between the parts. For a child
  Machine, `(on the Machine composed as "<slot>")` comes after the name of the Workflow. To fix it, give each container
  that the text names a split (see [Size a Workspace](size-a-workspace.md#how-jr2-divides-the-size-in-the-pod)), or use
  a cluster that keeps pod-level resources.
- When `jr2 up` cannot confirm pod-level resources for such a Workspace, it warns and continues:
  `warning: could not confirm pod-level resources on <context>: <error>`
- jr2 builds only for the platforms that the Kit releases images for:
  ``error: <what> — the kit releases images for <kit platforms> and nothing else, so an image built for anything else could not be joined by a Kit image in the same pod. Set `platforms` in jr2.config.ts (docker platform strings, e.g. "linux/arm64") to name the set to build for.``
  `<what>` is `` `platforms` names <platforms> ``, or `this cluster's schedulable nodes report <architectures>`. Set
  [`platforms`](../reference/config.md#platforms) to platforms from the list after `the kit releases images for`.
- Images for two or more platforms need a `registry`:
  `` error: this cluster needs a <platforms> build, which docker buildx delivers by PUSHING a manifest list (kind load cannot carry one) — set `registry` in jr2.config.ts, or name a single platform with `platforms` ``
- When a Machine has a Sandbox, `jr2 up` finds the [Isolation case](../reference/glossary.md#isolation-case) of the
  Instance. A short pod in `jr2-system` reads each [Sandbox node](../reference/glossary.md#sandbox-node), and a trial
  pod on jr2's RuntimeClass `kata-jr2` tries each node that has Kata. The two pods run the image of the operator.
  `jr2 up` installs no Kata: [`jr2 cluster init`](../reference/cli.md#cluster-init) installs it on each node with KVM.
  When no Sandbox node has Kata, `jr2 up` does not refuse. It prints this warning at each converge, then one line for
  each node with the reason:
  ``warning: isolation: the node's kernel — no Sandbox node has Kata with jr2's handler, so each Sandbox is a pod of regular containers that shares the kernel of its node, with no kernel boundary; the Fence still holds. `jr2 cluster init` gives each Sandbox a kernel of its own on a node with KVM (ADR-0085):``
  The line of a node that has KVM and no Kata ends with
  ``KVM and no Kata with jr2's handler: `jr2 cluster init` installs it``. Run `jr2 cluster init`, then run `jr2 up`
  again. See [Move from kind to a shared cluster](move-from-kind-to-a-shared-cluster.md#kata-on-the-sandbox-nodes).

  `jr2 up` refuses to converge in these cases. Each refusal names each node and why, and then gives the fix:
  - The trial pod cannot start on the node, or it runs on the kernel of the node:
    `error: kata: a Sandbox node has KVM, and jr2's Kata cannot run a pod there (ADR-0085):`. When the pod cannot start,
    the line of the node gives the event of the runtime. The kubelet tries again after a failure, so `jr2 up` refuses
    only when the runtime failed the pod two times. When the node cannot pull the image of the operator, the line gives
    `ImagePullBackOff`. On kind, make the cluster with the file `kind-jr2.yaml` of [Install](../get-started/install.md).
  - The trial pod runs in a VM, but the VM has a seccomp mode other than 2, or has an emptyDir that is not a disk of the
    VM: `error: kata: a Sandbox node runs jr2's Kata, and its guest lacks what a Sandbox needs (ADR-0085, ADR-0077):`.
    The settings of the node do not cause this, also on kind. The kernel of the VM and the configuration of the handler
    `kata-jr2` cause it. For a Kata of another owner, its owner sets `disable_guest_seccomp = false` under `[runtime]`
    and `emptydir_mode = "block-plain"` in that handler. For the Kata that jr2 installed, remove the label
    `katacontainers.io/kata-runtime` from the node, and `jr2 cluster init` asks to install there again. Or keep the node
    out of the Sandbox nodes with `sandbox.nodeSelector`, or with the `nodeSelector` of its Node class, or with a taint.
  - The `/dev/shm` of a node with KVM is smaller than the VM of one Sandbox of the largest Size that can run on that
    node. The VM keeps its memory in a file there:
    `error: kata: a Sandbox node has KVM, and a /dev/shm too small for the memory of one Sandbox's VM: jr2's Kata keeps the memory of each VM in a file there (ADR-0085):`.
    The line of the node gives the two sizes. On kind, the file `kind-jr2.yaml` gives the node the `/dev/shm` of your
    computer.
  - A node has the label of a Kata of another owner, but has no KVM:
    `error: kata: a Sandbox node has Kata and no KVM, so the RuntimeClass kata-jr2 places Sandboxes where they cannot start (ADR-0085):`.
    Or its containerd has no runtime handler `kata-jr2`:
    `error: kata: a Sandbox node has the label katacontainers.io/kata-runtime of a Kata that jr2 did not install, and its containerd lists no runtime handler kata-jr2 (ADR-0085):`.
    jr2 does not change that Kata. Its owner removes Kata from the node or installs it again there, or you keep the node
    out of the Sandbox nodes.
  - The short pod that reads a node did not answer:
    `error: kata: jr2 cannot read whether a Sandbox node has KVM, and it never takes a node that it cannot read for a node with no KVM (ADR-0085):`.
    A Pod Security level or a policy that refuses that pod in `jr2-system` causes this, or a node that cannot pull the
    image of the operator.
  - Before `jr2 up` asks or applies anything, a Kata of another owner with no RuntimeClass `kata-jr2`:
    `error: kata: the cluster has a Kata Containers that jr2 did not install (<what>), and no RuntimeClass kata-jr2. …`.
    The refusal prints the `customRuntimes` values that the owner of that Kata adds.

- When no node can hold a [Sandbox](../reference/glossary.md#sandbox), `jr2 up` warns and continues:
  `warning: no Sandbox node right now — a Sandbox stays Pending until one appears:`. Each line after it gives a node,
  and why a Sandbox cannot use it. For a [Node class](../reference/glossary.md#node-class), the line is
  `warning: no Sandbox node of the Node class "<class>" right now — a Sandbox of workflow "<workflow>" stays Pending until one appears:`.
  `jr2 up` also cannot check the Fence where there is no node, and says so with `warning: fence: not checked`. A Sandbox
  node can appear later. To admit a node with a taint or a label, set [`sandbox`](../reference/config.md#sandbox) in
  `jr2.config.ts`.
- `jr2 up` and `jr2 check` refuse a [Node class](../reference/glossary.md#node-class) that the config does not map:
  `refusing: workflow "<workflow>" has a workspace() of the Node class "<class>", and sandbox.nodeClasses of jr2.config.ts maps <classes> — …`.
  When the config maps no class, the text is `and jr2.config.ts maps none`. Add the class to
  [`sandbox.nodeClasses`](../reference/config.md#sandbox-nodeclasses), or name a mapped class with
  `customize(<import>, { nodeClass })`.
- When no Sandbox node has the memory and cpu for a Size, `jr2 up` warns and continues:
  `warning: no Sandbox node right now has the allocatable for a Size of <size> (workflow "<workflow>") — its Sandbox stays Pending until one does`.
  When each Sandbox runs in a VM, `<size>` ends with `, and the VM's memory <m> and cpu <c> on top`: the node holds the
  VM's overhead as well as the Size.
- A cluster that is not kind needs a [`registry`](../reference/config.md#registry) when `jr2 up` builds an image:
  ``error: context <context> is not a kind cluster and no `registry` is configured — set `registry` in jr2.config.ts (from env) so the image can be pushed (ADR-0019)``.
  jr2 knows a kind cluster by its context name, which starts with `kind-`. See
  [Move from kind to a shared cluster](move-from-kind-to-a-shared-cluster.md).
- To build for a different CPU architecture, docker needs qemu emulation. The refusal gives the command that installs
  it:
  `error: this host cannot build for <missing platforms>: a foreign architecture's RUN steps need qemu binfmt emulation, and none is registered (this builder targets <builder platforms>). Install it, then re-run:`,
  then `  docker run --privileged --rm tonistiigi/binfmt --install <arch>`
- Each Secret and each ConfigMap that [`harness.envFrom`](../reference/config.md#harness-envfrom) or
  [`sandbox.envFrom`](../reference/config.md#sandbox-envfrom) names must exist. `<tier>` is `harness` or `sandbox`:
  `error: <tier>.envFrom references Secret "<name>", which does not exist in namespace "<namespace>" — create it first: kubectl -n <namespace> create secret generic <name> --from-literal=KEY=...`,
  or for a ConfigMap:
  `error: <tier>.envFrom references ConfigMap "<name>", which does not exist in namespace "<namespace>" — create it first: kubectl -n <namespace> create configmap <name> --from-literal=KEY=...`
- Each [`secrets`](../reference/config.md#secrets) entry that a pod or an Effect uses needs one value. A variable that
  is not set in `.env` gives no value:
  `error: secrets[<i>] needs exactly one of value or valueFrom — <NAME> has neither, which is what an unset .env variable reads as: set <NAME> in .env, or reference a Secret with valueFrom: { secretKeyRef: { name, key } } (ADR-0059)`.
  Add the variable to `.env`. An entry with the two gives `not both` in place of the text after the dash.
- A value must not be empty: `error: secrets[<i>].value is empty — set <NAME> in .env (ADR-0059)`
- A value must hold only printable ASCII, with no space at its start or end:
  `error: secrets[<i>].value holds a character a header cannot carry (outside printable ASCII) or leading or trailing space — a pasted newline, most likely; the value itself is not shown (ADR-0059)`.
  Remove the newline or the space from the value in `.env`.
- The Secret that a `valueFrom` names must exist, with its key:
  `error: secrets[<i>].valueFrom names Secret "<name>", which does not exist in the instance's namespace — create it first: kubectl create secret generic <name> --from-literal=<key>=... (ADR-0019, ADR-0059)`,
  and `error: secrets[<i>].valueFrom names key "<key>" of Secret "<name>", which has no such key (ADR-0059)`
- `jr2 up` applies the NetworkPolicies of the namespace at each converge. When a Machine has a Sandbox, it then checks
  the [Fence](../reference/glossary.md#fence) with a short pod of the role of a Sandbox. When a target answers that pod,
  `jr2 up` refuses to converge. The refusal names what the pod reached and when, and the CNI of the cluster:
  `refusing: the Fence does not hold: a pod of the role sandbox, with no policy but the namespace's default deny, reached <targets>. …`.
  Run jr2 on a cluster whose CNI enforces NetworkPolicy from the first packet of a pod, such as Cilium. See
  [Move from kind to a shared cluster](move-from-kind-to-a-shared-cluster.md#prerequisites-of-the-fence).
  - On kind with its own network, kindnet, the refusal ends with
    `kindnet does not hold the Fence: make the kind cluster again from the kind config file that jr2 ships, which turns kindnet off, and install a CNI that enforces a pod's policy from its first packet, such as Cilium.`
    Delete the cluster. Then make it again, and install Cilium, as [Install](../get-started/install.md) tells.
- When the check pod of the Fence does not run to its end, `jr2 up` refuses to converge:
  `refusing: the check of the Fence did not run to its end: <why>. jr2 does not converge a Sandbox while the Fence is not shown to hold (ADR-0084).`
  `<why>` is one of these:
  - `the check pod <name> cannot start: <reason> <message>`: the node cannot pull the Harness image, or the pod names an
    object that the namespace does not have.
  - `the check pod <name> did not end in time`: for example, a quota or a node taint keeps the pod from a node.
  - `the check pod <name> ended <phase> and gave no line of the check`.
  - `the Service default/kubernetes gives no address`.

  Read the pod with `kubectl -n <namespace> describe pod <name>` while `jr2 up` waits. `jr2 up` deletes the pod at the
  end of the check.

- When [`harness.provider`](../reference/config.md#harness-provider) is set and an
  [Agent](../reference/glossary.md#agent) uses its models, a pod in the cluster asks the provider for one tool call for
  each model. When a call fails:
  `error: provider preflight failed for model "<model>" against <host> (from the check pod, as a Turn calls it): <error>`.
  Four lines follow, with the usual causes. A fifth line follows when `apiKey` is set: the key may be wrong.

  ```text
    - localhost never works from a pod; use a LAN address
    - the model id must be exactly what the endpoint serves (vLLM: GET /v1/models)
    - vLLM needs --enable-auto-tool-choice and a matching --tool-call-parser
    - stop reason "length" means the model ran out of tokens before the call (a thinking model reasons first)
  ```

  When the endpoint refused the key (a 401 or a 403), the endpoint answered. So three of the four usual lines are left
  out: the line about localhost, the line about vLLM tool calls, and the line about stop reason "length". Two lines
  follow: the line about the key, and the line about the model id. When `apiKey` is set, the line about the key says
  that the held secret may be wrong. When `apiKey` is not set, it says that the endpoint wants a key.

  ```text
    - the held secret <NAME> may be wrong (harness.provider.apiKey)
    - the model id must be exactly what the endpoint serves (vLLM: GET /v1/models)
  ```

  See [Use a local model](use-a-local-model.md).

- When an Agent uses a model of pi's catalog (for example `anthropic/claude-haiku-5-5`), a pod in the cluster asks the
  provider for one tool call for each model. The check pod is made as a [Custodian](../reference/glossary.md#custodian)
  is made, and it calls out through its own `proxy`, as a Turn calls out. When a call fails:
  `error: provider preflight failed for model "<model>" toward <host> (from the check pod, through its proxy, as a Turn calls it): <error>`.
  Each failed model has its own error. Lines with the usual causes follow:

  ```text
    - the pods may have no egress to <host> (a NetworkPolicy, a firewall, no route out of the cluster)
    - the held secret <NAME> may be empty, wrong, or without access to this model (`secrets` in jr2.config.ts)
    - a private CA on that path must be in harness.caBundle
  ```

  The egress of the check pod is open on the network of the cluster, as the egress of a Custodian is. Its dial guard
  refuses a private address, unless the config names that target exactly.

  When the Custodian says that the TLS handshake failed, a line about TLS comes first. For a certificate, it says that a
  private CA must be in `harness.caBundle`. Otherwise, it says that the host may not accept TLS 1.2 with an ECDHE cipher
  suite and AES-GCM or ChaCha20-Poly1305, which is all that the Custodian offers. Then put a TLS terminator, such as
  nginx, in front of the host. When the provider refused the key (a 401 or a 403), the line about the held secret comes
  first, and the line about egress is left out, because the provider answered. When no Harness holds a key of the
  provider, the line about the key says which key to add to `secrets`. With a
  [`harness.catalog`](../reference/config.md#harness-catalog) gateway for the provider, a line also says that the
  gateway may not answer, or may not serve the model. A 503 is an error: a gateway with no backend, or a server that
  still loads its model, answers 503.

  When the check pod cannot start, the error says why:
  - a node cannot pull an image;
  - a Secret or a key that `harness.envFrom` or a `harness.env` valueFrom names is missing. These reach the `harness`
    container of each Custodian and the check pod. `sandbox.env` and `sandbox.envFrom` reach the `sandbox` container of
    each Sandbox only, so the check pod does not need them;
  - the trust ConfigMap or the Stand-in Secret of the check pod is missing (a jr2 defect: run `jr2 up` again);
  - a container ran out of memory.

  While the check pod waits to start, `jr2 up` writes why, for example
  `provider: the check pod is not running yet — Unschedulable: …`. A provider that is busy after the retries (a 429, a
  529, an overload) is a warning, not an error. A model that answers the request of a Turn in text, not with a tool
  call, is a warning too. When a model of the custom provider, or behind a `harness.catalog` gateway, gives no answer in
  time (`no answer in 120 s`), the error adds that it can be a model that loads on first use: run `jr2 up` again once it
  has loaded. A provider that answers 429 and then never answers a retry is a warning; for Gemini and Vertex it is an
  error, because their tries are not seen. When the check pod stops before the end, the error says which model the check
  was on, and `not checked` for each model that it never reached.

  A check can fail when the model works, for example a model that loads for longer than the check waits. When you know
  that the models work, run `jr2 up --skip-provider-preflight`. No check pod runs, and the converge goes on. `jr2 up`
  writes one line:
  `warning: provider: preflight skipped (--skip-provider-preflight) — these models were not checked: <model>, …`. When
  an Agent names a remote MCP server, the line ends with
  `; these MCP servers' tool lists were not checked: <server>, …`. When an Agent has a guest harness, it ends with
  `; the models of the guest harness of <agents> were not resolved or checked, …`. A model that does not work then fails
  in a run, as `agent.fault`, and not at the converge. Remove the flag when the check works again.

- When an Agent has a [guest harness](../reference/glossary.md#guest-harness), the check pod also finds the models that
  its `extraModels` gives, with the catalog of the Harness, and checks each one as it checks the Agent's model. It
  writes `provider: the guest harness of "<slot>" of workflow "<workflow>" uses <model>, …`. When a model cannot run the
  guest harness, the error is
  `error: provider preflight refused the guest harness of "<slot>" of workflow "<workflow>": <why> — give the Agent a model that its guest harness can use, or no guest harness`.
  `<why>` says which model, and that a guest harness needs a model on a provider whose API is Anthropic Messages.

- When an Agent names a remote MCP server, the check pod also asks the server for its tools, through the Custodian. Each
  name in an allowlist must be a tool of the server:
  `error: mcp: workflow "<workflow>": Agent "<slot>" allowlists the tool "<tool>", which "<server>" does not list — it lists: <tools> (ADR-0079)`.
  A server that refuses the token (a 401 or a 403) is an error too:
  `error: mcp: "<server>" at <url> refused the request from the check pod (HTTP <status>) — a wrong or expired value of <NAME>, or a binding of it (hosts, headers, paths) that does not let its Stand-in through to the url; every call of an Agent that names it would fail (ADR-0079)`.
  A server that does not answer is a warning. [Give an Agent MCP tools](give-an-agent-mcp-tools.md#rules) gives each
  text.

- When a Machine has a Sandbox, `jr2 up` installs agent-sandbox, the lifecycle controller of each Sandbox, with jr2's
  admission policy `jr2-sandbox-created-once`, or uses an agent-sandbox of another owner (see
  [Converge](../concepts/converge.md#the-lifecycle-controller)). It refuses in these cases:
  - Before it applies anything, an agent-sandbox of another owner that does not serve what jr2 writes on each Sandbox:
    ``error: agent-sandbox: the cluster has the CRD sandboxes.agents.x-k8s.io of another owner (it has no annotation jr2.dev/agent-sandbox), and <reason>, which jr2 writes on each Sandbox (ADR-0001, ADR-0019). jr2 needs agent-sandbox <version> or newer. Ask the owner of the cluster to upgrade it, or remove it so that jr2 installs <version>; then run `jr2 up` again. Nothing was applied.``
    `<reason>` is `it does not serve agents.x-k8s.io/v1beta1`, or `its v1beta1 spec has no field <fields>`.
  - After every check of the converge, when the cluster refuses the policy. The error starts with
    `error: agent-sandbox: jr2 cannot apply its admission policies jr2-sandbox-created-once with their bindings (<reason>). They refuse a second pod for a Sandbox (ADR-0021).`
    Give the user of your kubectl context the right to create and update ValidatingAdmissionPolicies and
    ValidatingAdmissionPolicyBindings, or ask the owner of the cluster to run `jr2 up` once. Then run `jr2 up` again.
- The rollouts of the operator (`jr2-controller-manager`) and of the Orchestrator must complete. The error starts with
  `error: <part>: rollout did not complete in namespace <namespace> — the pods say:`. See
  [Fix a rollout that does not complete](#fix-a-rollout-that-does-not-complete). Every rollout comes after the provider
  check.
- When the rollout made no pod, the error says:
  `no pod matches <selector> — the ReplicaSet made none (check quota, node taints, and the selector)`.
- The rollouts of the StatefulSets of the Repo cache (`jr2-repo-cache`) and of the
  [Instance Custodian](../reference/glossary.md#instance-custodian) (`jr2-instance-custodian`) must complete in 300
  seconds. When one does not, the error is the error of `kubectl rollout status`. Read the pods of the StatefulSet with
  `kubectl -n <namespace> describe pod <name>-0`.
- After the rollouts of the operator and of the Orchestrator, the pods must run the image that `jr2 up` expected.
  `<layer>` is `operator` or `orchestrator`:
  ``error: <layer>: rollout reported success, but the running pod carries <images> — expected <image>. The cluster is serving code this converge did not deploy; `kubectl -n <namespace> rollout restart deploy` and re-run `jr2 up` to resolve it.``
- When the rollout completes but no pod matches, `jr2 up` cannot check the image. It continues:
  `<layer>: WARNING — rollout succeeded but no pod matched <selector> (nothing verified)`
- Before the publish, the Orchestrator must read the maps that `jr2 up` wrote, and the digests of the Caller tokens and
  the Hook secrets. With no publish, `jr2 up` waits for the digests only. When the Orchestrator does not read them in
  time, `jr2 up` stops with exit code 1:
  ``refusing: after <seconds>s the Orchestrator still reads an older <names> from its mount — the kubelet has not refreshed it; <what this means>. Run `jr2 up` again``
  `<what this means>` is `nothing was published, and the previous Assembly is still current`, or
  `a Caller token or Hook secret that this converge wrote does not work yet`, or both.
- The Orchestrator checks the Assembly again before it makes it current. It loads each Workflow and `jr2.config.ts`. It
  refuses an [Open](../reference/glossary.md#open) part that nobody bound, a secret that the config does not declare, a
  Kit version that is not its own, and a zod `input` that no door reads (a Machine that `jr2Setup` did not make). The
  refusal gives the status code and the reason, then one line for each problem:
  `refusing: the Orchestrator refused Assembly <hash> (HTTP <status>): <error> — the previous Assembly is still current`.
  Fix each problem. Then run `jr2 up` again.

## Read next

- [Converge](../concepts/converge.md)
- [ADR-0046](../reference/decisions/0046-a-converge-failure-carries-its-diagnosis.md): why a failed rollout prints the
  evidence of its pods.
- [ADR-0050](../reference/decisions/0050-what-code-names-config-declares-what-the-cli-names-discovery-finds.md): why
  `jr2 up` typechecks the Instance first.
- [ADR-0054](../reference/decisions/0054-the-kit-ships-machines-and-a-shipped-machine-leaves-its-parts-open.md): why
  `jr2 up` refuses an Open part.
- [ADR-0056](../reference/decisions/0056-a-global-jr2-forwards-to-the-instances-own-and-an-instance-has-one-kit-version.md):
  why an Instance has one Kit version.
- [ADR-0069](../reference/decisions/0069-the-orchestrator-is-a-kit-image-and-an-instance-publishes-its-assembly.md): why
  `jr2 up` makes an Assembly and publishes it.
- [ADR-0019](../reference/decisions/0019-one-converging-command-against-the-current-context.md): the current context and
  the namespace.
- [ADR-0045](../reference/decisions/0045-the-platform-joins-the-image-address-and-the-cluster-chooses-it.md): how
  `jr2 up` chooses the platforms.
- [`jr2 up`](../reference/cli.md#up), [`jr2.config.ts`](../reference/config.md)
- [Clean up](clean-up.md)
