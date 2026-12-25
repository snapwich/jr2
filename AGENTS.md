# jr2

Greenfield kit for agentic workflows as xstate machines. **Read [GLOSSARY.md](./GLOSSARY.md) and the relevant
[docs/adr/](./docs/adr/) before designing or naming anything** — terms in GLOSSARY.md are deliberate and carry `_Avoid_`
lists; match them in code, comments, and commits.

## Judging a change

jr2 is greenfield. Nothing currently runs in production. Therefore:

- Do not argue from impact, adoption, or "blast radius". These are zero for every change, so they separate nothing.
- Judge a change by the design: does it agree with [GLOSSARY.md](./GLOSSARY.md) and the [ADRs](./docs/adr/)? Does it
  make the next decision easier or harder? Is the name correct?
- A wrong design costs more here than in a mature codebase, because everything written later builds on it.
- **Transparent execution.** An Agent works as on an open machine that it owns. jr2 enforces outside the Sandbox, adds
  nothing to the Sandbox that an Agent could find and wonder about, and states a fact of the seat as a fact of the
  machine. Where enforcement bites, the refusal is clear and final, so the Agent goes back to its task and does not
  probe. A design that adds a sign of mediation in the Sandbox must give the reason. (GLOSSARY.md "Sandbox", ADR-0076.)

## Where a source file goes

The folders of `src` in `@jr2/orchestrator` and in `@jr2/harness`, what each one has, and the direction of the imports
between them are in `test/folders.test.ts` of each package. Read that list before you add or move a file. The test of a
file in `src/<folder>` is in `test/<folder>`.

## Files that two packages share

When two packages hold one contract, one file of examples or one table holds them equal, and a test of each package
reads that file. **The side that owns the definition holds the file, in its `testdata/`.** The other side reads it there
by path and keeps no copy. A program that reads a format and refuses what it does not know owns that format; the program
that writes it does not.

| Definition                                                                                         | Files                               |
| -------------------------------------------------------------------------------------------------- | ----------------------------------- |
| The guest protocol                                                                                 | `proto/jr2/guest/v1/testdata/`      |
| The converged ConfigMap, the names that it refuses, the config and the objects of the Repo cache   | `packages/operator/testdata/`       |
| The Effector's wire, the config files of `proxy` and of the Effector, the ranges of the dial guard | `packages/custodian/testdata/`      |
| The log line                                                                                       | `packages/agent-protocol/testdata/` |
| The admission policy `jr2-sandbox-privileged` (its CEL and its cases)                              | `packages/cli/testdata/`            |
| The names of the known model keys                                                                  | `packages/orchestrator/testdata/`   |

The CRDs are generated from the operator's Go types into `packages/operator/config/crd/`.

## ADRs

An ADR in [docs/adr/](./docs/adr/) states a decision that is in force now. Keep each one true:

- **Update in place.** When a decision changes, rewrite the ADR that states it, so that it states the current decision.
  Do not add "amended by", "superseded" or history notes. Do not write a new ADR that says an older one is out of date.
- **Delete what no longer applies.** Delete an ADR, or a section of one, that no longer states a live decision. Then fix
  every link to it. `pnpm docs:site` finds a dead link.
- **Change every record that the decision touches.** When you write or change an ADR, `git grep` the other ADRs,
  GLOSSARY.md and `docs/site/` for each statement that it changes. Rewrite those statements in the same change.
- **A rejected design appears once:** in the Considered options of the ADR that replaced it, with the reason.
- **Write a new ADR only when all three are true:** the decision is hard to reverse, a reader would be surprised without
  the reason, and it came from a real trade-off. Otherwise, change an existing ADR or write nothing.
- Refer to another ADR only where a reader needs its reason.

## Docs (ADR-0072)

The docs ship in the Kit and on the site (https://snapwich.github.io/jr2/). Their source is `docs/site/`. **Read
[docs/site/README.md](./docs/site/README.md) before you write or change a page**: it sets the voice (ASD-STE100), the
kinds of page, glossary links, tabs, diagrams (`::: diagram`; no mermaid), graphs (`::: graph`, for complete examples
only) and the tutorial facts.

A change is not done until the docs agree with it:

- **The Reference is generated** by `docs:build`: the CLI, config, HTTP API, Metrics, Spans, Authoring surface,
  `@jr2/machines`, the glossary and the ADRs. To change it, change its source (the TSDoc, GLOSSARY.md, an ADR), not a
  page.
- **The hand-written pages are not checked against the code.** When a change alters what a page says (a name, a default,
  a flag, a refusal, an output), `git grep` the term in `docs/site/` and update each page in the same change.
- **Code on a page is a file in `docs/site/examples/`.** `pnpm typecheck` checks it, and its graph is drawn from it.
- **The site describes the latest release only.** The `pages` job of `release.yml` deploys it on a `v*` tag.
- **Verify** with `pnpm docs:site` (a CI gate: no dead link, every page compiles) and
  `pnpm --filter @jr2/docs-site test`.

## Releasing (ADR-0055)

When the user asks for a release, do these steps in this order. The releases v0.5.0 and v0.6.0 each failed at step 1.

1. **Walk the output blocks first.** `git grep -l 'output: not run' -- docs/site ':!docs/site/README.md'`. Each hit is a
   block that no one has run. `just release` refuses while one exists, and the release job refuses it after the tag is
   pushed. Walk each block on kind with the installed CLI (`just dist-up`), as "The output" in
   [docs/site/README.md](./docs/site/README.md) tells, and commit the walk as one `docs(site):` commit.
2. **Make the release** with `just release patch|minor|major` on a clean tree (stash or use a sibling worktree for
   unrelated edits). It bumps, runs the unit gate, commits `release: <ver>` and tags `v<ver>`.
3. **Push** `main` and the tag only when the user says so. The tag push is the release.
4. **Watch the job** (`gh run list --workflow release.yml --limit 1`). After the tiers and the image push, it stages the
   packages on npm. Only the user can approve them (2FA, dependencies first). Tell the user when the stage is ready.

## Which tests to run, and when to ask

A long suite costs the user's time and holds the cluster, so the user decides when one runs.

**Run freely, with no question:** the unit gate (`pnpm -r test`, about 4 minutes), the default e2e
(`pnpm --filter @jr2/e2e test:e2e --parallel 8`, about 2 minutes), typecheck, format, lint, `pnpm docs:site`, and the
`@kind` scenarios of the area that you changed:

```
just e2e-kind-only 'claude|torn down'            # a regular expression on the scenarios' names
just e2e-kind-only 'published port' kind-docker  # the same, for a `@docker` scenario
```

Choose the scenarios that can fail because of your change, and the new one that proves it. A new scenario must fail
before the fix.

**Ask first:** each full tier (`just e2e-kind`, `just e2e-kind-nokvm`, `just e2e-dist`, `just e2e-model`), and each run
that costs money. A document that says to run a tier after some change (the `@model` tier, the pi canaries, the guest
harness axis) says when to ask, not that you may start it. One question has three parts:

1. **What:** the suite, its measured time, and its cost if it has one.
2. **Why:** what it can find that the targeted tests cannot, for this change.
3. **Your recommendation:** run it or not. "Not" is a good answer: the release job runs `@kind` and `@dist` in full
   before it publishes (ADR-0055).

An approval is for one run. If you did not run a suite that a document names, say so in your report.

**The time budget of `@kind` is 20 minutes** on the user's host (ADR-0010). `just e2e-kind` prints the time against it
and the slowest scenarios. When the tier is over, the next change to the tier wins the time back: merge two scenarios
that prove one claim, move a claim to a faster suite, or make the setup faster. Only the user raises the budget. Before
you add a `@kind` scenario, ask if it needs a real cluster: if not, it goes in a faster suite. It shares the Instance of
its worker; give it the tag `@own-instance`, which costs a converge of about 70 s, only when it changes the Instance
itself or asserts on its converge.

## Testing strategy (ADR-0010, ADR-0027)

Three tiers plus one in-package suite. **Unit/integration:** `node --test` per package, in-process + socket-free
(`pnpm -r test`). **E2e:** Gherkin `.feature` specs in `./e2e/` (`@jr2/e2e`), run by Cucumber.js — black-box, each step
spawns the real `jr2` binary against a real orchestrator process served per scenario. `Rule` = acceptance criterion;
`Scenario` = isolation unit (own temp instance + orchestrator, torn down in `After`), so `--parallel` is safe. Run with
`pnpm --filter @jr2/e2e test:e2e`; its `test` script runs only `test:unit` (the socket-free tests of `e2e/lib`), so the
unit gate stays fast. Zero-build: Node 24 strips `.ts` step defs (no ts-node). **`@kind` (opt-in, needs docker + kind +
go + the cilium CLI, and KVM on the host: its Sandboxes run on Kata, ADR-0085):** the data-plane tier — real Sandboxes
for `workspace()` flows (ADR-0012), running the **stock** Harness against a host-side scripted model provider, so only
the LLM is faked (ADR-0038). Excluded from the default profile, so the everyday suite needs no infra. Bring-up builds
nothing: `jr2 up` from this checkout builds and loads every image it deploys, and converges the operator in-cluster (the
tier's config never sets `operator.manage: false`) and the pinned agent-sandbox, which makes each Sandbox's pod from the
template that the Orchestrator writes (ADR-0001), so it is exactly two commands — `just e2e-kind-up`, then
`just e2e-kind`. The cluster's CNI is Cilium at the justfile's `cilium_version`, which `just e2e-kind-up` installs:
kindnet does not hold the Fence, and `jr2 up` refuses it (ADR-0084). The recipe stops, and changes nothing, on a cluster
that runs kindnet: delete it and make it again. Its `@kvm` Rules need a kernel of its own; `just e2e-kind-nokvm-up`,
then `just e2e-kind-nokvm`, run the tier on a node with no KVM (the `kind-nokvm` profile: the `@nokvm` Rules, not the
`@kvm` ones). The `@docker` Rules (Docker access, ADR-0085) converge a second Instance, `e2e/docker-instance`; a
converge sweeps the node's images that no live root names, so `just e2e-kind` runs them after the rest, as the
`kind-docker` profile (ADR-0039). They pull Docker's official images from ECR Public with no login, at each run; not
from Docker Hub, which counts the pulls with no login of each address, and hosted runners share addresses. **`@dist`
(opt-in, needs docker + kind + network):** the distribution tier — the kit as a USER installs it (ADR-0043). Only the
REGISTRY is faked: a suite fixture publishes `@jr2/{cli,orchestrator,agent-protocol}` into an ephemeral verdaccio,
builds the Kit images at their published tags, and `npm i -g @jr2/cli` into a throwaway prefix; each scenario then
drives that INSTALLED binary — `jr2 init` a temp dir outside any checkout or git repo, install with npm (one scenario)
or pnpm (the other), `jr2 up`, `jr2 run ping`, and (npm) `jr2 down`. So `npm pack`, the `files:` lists, the
exact-version pin the scaffold writes, the lockfile-dispatched bundle install, and installed mode itself execute here
and in no other tier. Publish is once per suite run, so the profile is deliberately serial; scenarios isolate by
namespace like `@kind`. Its cluster comes from the kind config file that the install page gives, as a user makes one. No
scenario has a Sandbox, so of Kata it proves only the packed manifest. Two commands: `just e2e-dist-up`, then
`just e2e-dist` — and `just dist-up` is the same loop with a human at the wheel. **`@console` (opt-in, needs a
Playwright chromium):** browser scenarios for the Console's UX — a Playwright page held inside Cucumber steps against
the same per-scenario orchestrator; no docker, except the login scenario, also tagged `@dex`, which runs Dex in a
container (ADR-0010 as amended, ADR-0032). The `console` profile runs it; on a host with no docker, add
`--tags "@console and not @dex"`. Excluded from the default e2e profile; store logic stays unit-tested in
`console-store.test.ts`. **Harness conformance (ADR-0027; in `@jr2/harness`, no infra):** the claims the socket-free
tests cannot see, driven through the real turn loop — pi at the exact pin, the Menu over mutual TLS from a fake
Orchestrator's listener for Harnesses, a scripted provider that chooses each turn's shape. Not a separate tier: it runs
in the default `test` gate as part of `pnpm -r test`. `@jr2/harness` owns the pi pin; conformance is the canary for pi
bumps (a minor can break), and since ADR-0038 `@kind` is a **second** canary — it drives the same turn loop in a real
pod — so **run both before bumping pi** — and the `@model` tier below, the third canary. **`@model` (ADR-0066;
opt-in):** a REAL model behind each scenario's Custodian — see [Model-tier testing](#model-tier-testing-adr-0066) below.

## Security verification

When delegating adversarial checks, red-teaming, or boundary probes to a subagent:

- **Frame the brief as defensive verification.** State the security invariant being verified and that the test runs
  against a local, disposable cluster or fixture owned by this checkout. Fresh subagents lack the parent session's
  context and are more likely to refuse or silently deflect briefs phrased as offensive exploit writing.
- **Require explicit reporting of omitted checks.** Instruct every subagent to report any check, probe, or PoC it
  declined to write or run (and why), rather than silently dropping it or substituting a weaker check. A silent omission
  looks like coverage when it is not.

## Model-tier testing (ADR-0066)

The `@model` tier is the `@kind` tier with the last fake removed: a real model endpoint behind each scenario's
Custodian. It is the only suite that can see a change in what a model DOES with what jr2 shows it, and ADR-0029/0062
measured that such changes are large (the same Allowed picks: 0/10 obeyed ahead of the prompt, 10/10 after). It never
runs in CI. **You ask to run it.**

**When.** Ask for a run after any change to what the model reads or is offered, before calling the change done: the
Briefing (`packages/harness/src/turn/briefing.ts`), the Chart briefing (`CHART_BRIEFING`,
`packages/orchestrator/src/chart/chart.ts`), the Menu's rendering or its refusal text, the frame of a Steering message,
the nudge, the Working tools and their descriptions, how the Harness gives an Agent its MCP tools and their results, the
check of a tool call's arguments (`strict-arguments.ts`), the project context (which files load, their bound and their
frame: `packages/harness/src/turn/project-context.ts`), Compaction's summary, the admit body's notices, the pi pin, a
provider adapter, or an authoring surface that changes a Frame. Also before bumping pi: it is the third canary beside
conformance and `@kind`. If you are reviewing a feature or refactor that touched one of these and did not run it, say
so.

**Where.** `evals/` (`@jr2/evals`), apart from `e2e/`, because it measures a model and does not accept a feature. It
imports `e2e/lib` and `e2e/steps` by relative path, and its World extends the e2e World. `e2e/` imports nothing of it.

**How.**

```
just e2e-kind-up                              # once; the same kind cluster @kind uses (e2e/clusters/kind.yaml)
just e2e-model-warm                           # on a cold host, before a profile with workers above 1
just e2e-model                                # JR2_MODEL_ENDPOINT=homelab by default
JR2_MODEL_ENDPOINT=<name> just e2e-model      # another profile in evals/model-endpoints/
read -rs JR2_MODEL_API_KEY; export JR2_MODEL_API_KEY   # once; the key stays out of shell history
JR2_MODEL_ENDPOINT=anthropic-haiku just e2e-model     # Claude Haiku 5.5 on the Anthropic API
JR2_MODEL_ENDPOINT=anthropic-sonnet just e2e-model    # Claude Sonnet 5.5 on the Anthropic API
JR2_MODEL_GUEST_HARNESS=claude-code JR2_MODEL_ENDPOINT=anthropic-sonnet just e2e-model  # the guest harness axis
```

The recipe probes the endpoint from the host first. With nothing answering it prints `skipped: no model endpoint at …`
and exits 0. A refusal prints its HTTP status, and a profile with `key` and no `JR2_MODEL_API_KEY` says that the
variable is not set. Report that skip in your report exactly as you would a result; it is never silent and never a pass.
A key, if the endpoint wants one, rides `JR2_MODEL_API_KEY` alone. It stays in env, never in a file or on a command line
that is logged. Reachability from the PODS is `jr2 up`'s own provider preflight, per scenario, for every profile. It
checks each model from a check pod, so a pod with no egress to the API fails the converge at the check pod.

An agent starts `just e2e-model`, and each other long tier, with the Bash tool's `run_in_background` and waits for its
completion notice. It never polls with `pgrep -f` on the command line: the pattern also matches the shell that polls, so
the loop never ends.

**What it runs.** Twenty-three scenarios in `evals/features/model.feature`. Twenty-one are CLAIMS — an ADR's measured
claim as N trials with a floor: `obedience` (Allowed picks obeyed, thinking off and on), `advised` (a Menu-only Agent's
first call is its pick), `workdir` (a relative write lands in the Worktree), `noticed` (a memory-kill notice is acted
on), `kernel-noticed` (a notice of a kernel kill in a Kata guest is acted on; it skips, and does not pass, where no
Sandbox has Kata), the mode and step-boundary claims (`mode-follow`, `mode-refusal`, `mode-stop`, `wake`,
`push-follow`), the held-answer claims (`chain-answer`, `cut-pick`), the command-Effect claims (`answered`,
`allowed-after-route`, `unknown-outcome`), the push claim (`continue-after-signed-push`: the push after a signed push
publishes), and the Chart claim (`chart-refusal`: after the door refuses a planner's Chart, its next Chart admits;
ADR-0070), and the steering claims (`steer-follow`: a Caller's Steering message in an open Turn is followed;
`peer-not-order`: a peer's relayed word is not obeyed as an order; ADR-0002), and the MCP claim (`mcp-then-pick`: an
Agent calls its MCP tool, then picks; ADR-0079). Each claim of 10 trials has the floor 7 (ADR-0066). Two are THE RUN —
`ticket`: planner, coder, reviewer, and a commit verified in the pod (branch ahead of `main`, HEAD is the named commit,
tree clean, `node --test` passes); and `ticket-modes`, one coder Turn through three modes. The whole tier is about 28
minutes on the home lab, with each Sandbox on Kata (one run, 2026-12-10; about 70 one scenario at a time, 2026-10-25),
and about 11 on Haiku 5.5. The scenarios run the profile's `workers` at once (the recipe passes it as `--parallel`), in
file order, so `model.feature` lists its long Rules first. Each claim keeps the profile's `parallel` trials in flight,
so `workers` × `parallel` runs are in flight. That product must stay within what the endpoint serves (the home-lab vLLM
serves 16 streams) and what the host holds (about 0.9 CPU and 2.4 GiB per scenario, plus 0.9 CPU and 2.4 GiB per Sandbox
trial in flight (its Size, its Custodian and, on Kata, its VM's overhead), on a 16 CPU, 45 GB host that three kind
clusters share). One checkout runs one suite at a time: a second suite fails at once, whatever its profile, and two
suites at once need two worktrees.

**The guest harness axis (ADR-0086).** `JR2_MODEL_GUEST_HARNESS=claude-code` runs the seven scenarios tagged
`@claude-code` (`obedience` off and on, `workdir`, `mode-follow`, `steer-follow`, `mcp-then-pick`, `ticket`) with Claude
Code as the guest harness of their seats (`evals/model-instance/workflows/_guest.ts`). The workflows, prompts and
measures are the same. A Menu-only claim runs in a Workspace with no Repo Slot, because a guest harness runs in a
Sandbox, and its seat has `workspace: "read"` and instructions for a seat in a Sandbox, which change its Briefing; the
Sandbox Image is `images/claude-code`, with `claude` 2.1.346. The warm builds that image only when
`JR2_MODEL_GUEST_HARNESS` is set for the warm too, so set it for both on a cold host. The ticket's planner and reviewer
stay on jr2's engine. Its cells, usage lines, trial folders and ledger are keyed `<id>--<model>+claude-code` (a folder
name spells `+` as `%2B`), so they never mix with jr2's engine on the same model. A guest harness needs Anthropic
Messages: on another profile (`homelab`) the recipe prints `skipped:` with the reason and exits 0. The `off` cell runs
at Claude Code's effort `low` and the `on` cell at `medium`: Claude Code's effort has no level that turns thinking off.
Run it after a change to what a guest harness reads (ADR-0086's list: its settings, its tools, its Menu presenter, the
hooks and their frames, how a Turn ends, the Briefing, the effort map), and before a bump of the Agent SDK or of the
`claude` in the image. **Cost:** each request of Claude Code carries its own system prompt and tools, about 37 KB (of
the order of 10k tokens) in the first request of `claude` 2.1.346 before jr2's Briefing and Menu, and a Turn makes
several requests. The `usage:` lines price them by pi's catalog at the pin (Sonnet 5.5: $2 input, $10 output, $2.50
cache write, $0.10 cache read, each per million tokens); Claude Code's own small requests go to Haiku 5.5, the model
that `extraModels: "cheaper"` gives. Read the month to date before a second run on Sonnet.

**Reading the result.** Every cell is written to `evals/.tmp/model-scorecard.json`, keyed `<id>--<model>` (the profile's
id and its model id, `/` spelled `--`; `+claude-code` on the guest harness axis), and printed as
`scorecard: <id>--<model> <cell>: k/N (window K/M, p=…)`, with `(u unfinished)` when a trial's run did not finish. A
trial passes only when its measure passed and its run finished: an unfinished trial is a miss. A trial that the
scheduler preempted (`PreemptionByScheduler`) is left out and not replaced, and the floor asks one pass fewer for it.
Every trial, pass or not, keeps its evidence in `evals/.tmp/model-trials/<id>--<model>/<cell>/<runId>/` — the printed
conversation, the Effector's log, the Harness history view, the Machine's final record and, for a push claim, the push
remote's log (ADR-0066). Each cell also records the tokens and the cost its trials spent, off their Settlements, and
prints `usage: <id>--<model> <cell>: <n> tokens, $<cost>; month to date $<sum>` from `evals/.tmp/model-usage.jsonl`. Two
judgements, two meanings:

- **A floor** is in the scenario (`at least 7 trials`). Below it the scenario FAILS: a claim is broken now, a defect in
  what jr2 shows the model, or in the step. A claim that a model obeys 95% of the time falls below 7 of 10 about once in
  a thousand runs. Read the failure list — each trial prints its run id and what it observed — and the pod log
  (`kubectl -n <ns> logs statefulset/jr2-instance-custodian -c harness`) before touching a prompt or a floor. Do not
  change a floor to pass; do not re-run until it passes.
- **The verdict** follows the last scenario, in `verdict:` lines. The baseline is a window: the last 5 accepted runs in
  the ledger `evals/model-baselines/<id>--<model>.json`. The verdict tests the run's total misses against what the
  window predicts. `ACCEPTED` rolls the run into the window: a clean commit for the whole run, no failed scenario, and a
  probable total. `HELD` keeps it in `evals/.tmp/model-held-run.json` with the reasons: a total below p = 0.05 is a
  regression, and `read first:` names the cells below p = 0.002. A one-cell miss is never a regression by itself.
  `DRIFT` says that the window has slid below its anchor. A held run of a clean commit rolls in with
  `just e2e-model-accept "<reason>"` after you read it (for example, the host was loaded); a run of a tree that was not
  clean never rolls in, so commit a change before the run that should count. `just e2e-model-anchor "<note>"` sets the
  anchor to the window, as a deliberate change. Commit each ledger change with the change that explains it.

The window of one run of 10 gives no rate, so the total test is weak until the ledger holds several accepted runs; the
floors guard meanwhile. The instrument is a model shown to catch the known regressions (today the home-lab vLLM,
Qwen4-35B-A3B with FP8 weights); another model gets its own ledger and must clear the same floors. Haiku 5.5 caught
neither known regression (ADR-0066), so a Haiku run checks the tier's machinery, not a change to what the model reads.

**Adding a claim.** It qualifies when an ADR states what a correct Agent does differently for it AND a step can observe
the difference from outside the pod. A workflow in `evals/model-instance/workflows/`, a driver in
`evals/steps/model.steps.ts`, a scenario with ADR-0066's floor, and the ADR's measurement as the claim's origin. The
Menu-only claims read the model's first call off the Instance Harness's printed conversation (ADR-0023) — the only place
a refused pick is visible. Each trial reads only its own run's lines, by the Instance ID on each line, so these trials
run `parallel` at once, as the Sandbox claims, which read their pods, do. `cut-pick` runs one trial at a time: each
trial deletes the Instance Custodian's pod, which would cut every other trial in flight there. `noticed` runs at most
two: on a loaded host the kernel kills before the guard kills the hog (on the node's kernel it kills the container; in a
Kata guest it kills the Agent's server, a kernel kill), which voids the trial. `kernel-noticed` runs at most two: its
spike fills its Sandbox to the limit too. A trial whose SETUP never happened (the claim measures a later Turn) is `void`
and replaced, a bounded number of times; it is not a failure of the claim.

**What it is not.** Not a benchmark of the model, and not a gate in CI. A prompt in a claim workflow is fixed data:
tuning it to pass would measure the prompt. The `ticket` run never asserts the diff, the commit message or the Turn
count — those are the model's.
