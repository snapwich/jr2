# e2e: the acceptance tests (ADR-0010)

The root [AGENTS.md](../AGENTS.md) says which tests you run freely, and which you ask for first. Each path in this file
is from the root of the repo.

## The default suite

**E2e:** Gherkin `.feature` specs in `e2e/` (`@jr2/e2e`), run by Cucumber.js — black-box, each step spawns the real
`jr2` binary against a real orchestrator process served per scenario. `Rule` = acceptance criterion; `Scenario` =
isolation unit (own temp instance + orchestrator, torn down in `After`), so `--parallel` is safe. Run with
`pnpm --filter @jr2/e2e test:e2e`; its `test` script runs only `test:unit` (the socket-free tests of `e2e/lib`), so the
unit gate stays fast. Zero-build: Node 24 strips `.ts` step defs (no ts-node).

## `@kind`

**`@kind` (opt-in, needs docker + kind + go + the cilium CLI, and KVM on the host: its Sandboxes run on Kata,
ADR-0085):** the data-plane tier — real Sandboxes for `workspace()` flows (ADR-0012), running the **stock** Harness
against a host-side scripted model provider, so only the LLM is faked (ADR-0038). Excluded from the default profile, so
the everyday suite needs no infra.

Bring-up builds nothing: `jr2 up` from this checkout builds and loads every image it deploys, and converges the operator
in-cluster (the tier's config never sets `operator.manage: false`) and the pinned agent-sandbox, which makes each
Sandbox's pod from the template that the Orchestrator writes (ADR-0001), so it is exactly two commands —
`just e2e-kind-up`, then `just e2e-kind`.

The cluster's CNI is Cilium at the justfile's `cilium_version`, which `just e2e-kind-up` installs: kindnet does not hold
the Fence, and `jr2 up` refuses it (ADR-0084). The recipe stops, and changes nothing, on a cluster that runs kindnet:
delete it and make it again.

Its `@kvm` Rules need a kernel of its own; `just e2e-kind-nokvm-up`, then `just e2e-kind-nokvm`, run the tier on a node
with no KVM (the `kind-nokvm` profile: the `@nokvm` Rules, not the `@kvm` ones).

A runtime that jr2 did not install has a cluster and a profile of its own (ADR-0089): `just e2e-kind-gvisor-up`, then
`just e2e-kind-gvisor` (about 8 minutes), run the `@gvisor` scenarios of `e2e/features/foreign-runtime.feature`. The
cluster has two nodes, with gVisor on one. No other profile runs these scenarios, and `just e2e-kind-gvisor-down`
deletes the cluster. The Workflows that run there are of an Instance of its own, `e2e/scratch-instance`, whose
Workspaces have no Repo Slot: the runtime takes no default ACL, so it can hold no other. Run it after a change to a
Trial: it is the one cluster whose runtime is not runc or jr2's Kata. When a Trial needs a fact that this runtime does
not have, give the Trial a behaviour that shows the same property, never a weaker question. No file of `packages/` names
this runtime in its code.

The recipes that make the clusters accept the lower Levels that a cluster needs (ADR-0089). On amd64 `just e2e-kind-up`
accepts none: jr2's Kata has Cloud Hypervisor there, and each Trial passes. On arm64 it has QEMU, and the recipe accepts
`node-reach open`. The no-KVM cluster needs `node-reach open` and `kernel node`. No step accepts a Level. A step that
converges reads the cluster's record first and names the recipe when the record is not the tier's; run that recipe again
on a cluster that is there already.

An Instance with an Instance Custodian and no Workspace is `e2e/menu-instance`: the one scenario that converges it on
the tier's cluster is in the `kind-cluster` profile.

The `@docker` Rules (Docker access, ADR-0085) share a second Instance, `e2e/docker-instance`; a converge sweeps the
node's images that no live root names, so `just e2e-kind` runs them after the rest, as the `kind-docker` profile
(ADR-0039). They pull Docker's official images from ECR Public with no login, at each run; not from Docker Hub, which
counts the pulls with no login of each address, and hosted runners share addresses.

**The time budget of `@kind` is 24 minutes** on the user's host (ADR-0010). `just e2e-kind` prints the time against it,
each shared Instance that was thrown away, and the slowest scenarios. When the tier is over, the next change to the tier
wins the time back: merge two scenarios that prove one claim, move a claim to a faster suite, or make the setup faster.
Only the user raises the budget. Before you add a `@kind` scenario, ask if it needs a real cluster: if not, it goes in a
faster suite. It shares the Instance of its worker, so it deletes each object that it makes in the namespace
(`this.closers`); one that it leaves costs the wait for the rest and a converge, about two minutes. Give it the tag
`@own-instance`, which costs a converge of about 90 s (55 s of it are the Trials of ADR-0089), only when the next
scenario cannot use the Instance as it leaves it, or when it needs another converge than the shared one. Give a scenario
that changes a fact of the whole cluster, such as the cluster's record or a policy in `jr2-system`, the tag `@alone`
too: it runs with no other scenario beside it, and it puts the fact back (`this.closers`). `just e2e-kind` does not run
such a scenario, because its whole time would be time of the tier: `just e2e-kind-cluster` runs them on the tier's
cluster, one at a time (the `kind-cluster` profile, about 13 minutes), and the release job runs them as the shard
`cluster`. Run that recipe after a change to a Trial, to `jr2 cluster prove`, to `jr2 cluster remove` or to where the
Instance Custodian runs; it is not a full tier, and one scenario of it is `just e2e-kind-only '<name>' kind-cluster`.
The `kind-nokvm` profile runs its `@alone` scenarios after the others. A step that proves that some dials get no answer
makes them at once.

## `@dist`

**`@dist` (opt-in, needs docker + kind + network):** the distribution tier — the kit as a USER installs it (ADR-0043).
Only the REGISTRY is faked: a suite fixture publishes `@jr2/{cli,orchestrator,agent-protocol}` into an ephemeral
verdaccio, builds the Kit images at their published tags, and `npm i -g @jr2/cli` into a throwaway prefix; each scenario
then drives that INSTALLED binary — `jr2 init` a temp dir outside any checkout or git repo, install with npm (one
scenario) or pnpm (the other), `jr2 up`, `jr2 run ping`, and (npm) `jr2 down`.

So `npm pack`, the `files:` lists, the exact-version pin the scaffold writes, the lockfile-dispatched bundle install,
and installed mode itself execute here and in no other tier. Publish is once per suite run, so the profile is
deliberately serial; scenarios isolate by namespace like `@kind`.

Its cluster comes from the kind config file that the install page gives, as a user makes one. No scenario has a Sandbox,
so of Kata it proves only the packed manifest. Two commands: `just e2e-dist-up`, then `just e2e-dist` — and
`just dist-up` is the same loop with a human at the wheel.

## `@console`

**`@console` (opt-in, needs a Playwright chromium):** browser scenarios for the Console's UX — a Playwright page held
inside Cucumber steps against the same per-scenario orchestrator; no docker, except the login scenario, also tagged
`@dex`, which runs Dex in a container (ADR-0010 as amended, ADR-0032). The `console` profile runs it; on a host with no
docker, add `--tags "@console and not @dex"`. Excluded from the default e2e profile; store logic stays unit-tested in
`console-store.test.ts`.
