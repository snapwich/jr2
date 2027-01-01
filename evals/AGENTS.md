# evals: the `@model` tier (ADR-0066)

The root [AGENTS.md](../AGENTS.md) says which tests you run freely, and which you ask for first. Each path in this file
is from the root of the repo. "Model-tier testing" there says after which changes you ask for a run.

The `@model` tier is the `@kind` tier with the last fake removed: a real model endpoint behind each scenario's
Custodian. It is the only suite that can see a change in what a model DOES with what jr2 shows it, and ADR-0029/0062
measured that such changes are large (the same Allowed picks: 0/10 obeyed ahead of the prompt, 10/10 after). It never
runs in CI. **You ask to run it.**

**Where.** `evals/` (`@jr2/evals`), apart from `e2e/`, because it measures a model and does not accept a feature. It
imports `e2e/lib` and `e2e/steps` by relative path, and its World extends the e2e World. `e2e/` imports nothing of it.
One test of its `lib/` (`model-chart-borrow.test.ts`) also imports the test seams of `packages/orchestrator/test/`: it
runs the workflow of that claim in process, with no model.

**How.**

```
just e2e-kind-up                              # once; the same kind cluster @kind uses (e2e/clusters/kind.yaml)
just e2e-model-warm                           # on a cold host, before a profile with workers above 1
just e2e-model                                # JR2_MODEL_ENDPOINT=homelab by default
just e2e-model-only 'lent Query'              # the scenarios whose name matches a regular expression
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

`just e2e-model-only` is for a new claim, or for a change that one claim measures. It has the same probe, the same
scorecard and the same verdict as the whole tier, on the cells that it ran: an accepted run rolls these cells alone into
the ledger, and the other cells keep their windows. So run it on a clean commit, and commit the ledger.

**What it runs.** Twenty-four scenarios in `evals/features/model.feature`. Twenty-two are CLAIMS — an ADR's measured
claim as N trials with a floor: `obedience` (Allowed picks obeyed, thinking off and on), `advised` (a Menu-only Agent's
first call is its pick), `workdir` (a relative write lands in the Worktree), `noticed` (a memory-kill notice is acted
on), `kernel-noticed` (a notice of a kernel kill in a Kata guest is acted on; it skips, and does not pass, where no
Sandbox has Kata), the mode and step-boundary claims (`mode-follow`, `mode-refusal`, `mode-stop`, `wake`,
`push-follow`), the held-answer claims (`chain-answer`, `cut-pick`), the command-Effect claims (`answered`,
`allowed-after-route`, `unknown-outcome`), the push claim (`continue-after-signed-push`: the push after a signed push
publishes), the Chart claims (`chart-refusal`: after the door refuses a planner's Chart, its next Chart admits;
`chart-borrow`: a planner's Chart runs the Query that its Open body lends, and ends where the Query's outcome says;
ADR-0070, ADR-0090), and the steering claims (`steer-follow`: a Caller's Steering message in an open Turn is followed;
`peer-not-order`: a peer's relayed word is not obeyed as an order; ADR-0002), and the MCP claim (`mcp-then-pick`: an
Agent calls its MCP tool, then picks; ADR-0079). Each claim of 10 trials has the floor 7 (ADR-0066).

Two are THE RUN — `ticket`: planner, coder, reviewer, and a commit verified in the pod (branch ahead of `main`, HEAD is
the named commit, tree clean, `node --test` passes); and `ticket-modes`, one coder Turn through three modes.

The whole tier is about 28 minutes on the home lab, with each Sandbox on Kata (one run, 2026-12-10; about 70 one
scenario at a time, 2026-10-25), and about 11 on Haiku 5.5.

The scenarios run the profile's `workers` at once (the recipe passes it as `--parallel`), in file order, so
`model.feature` lists its long Rules first. Each claim keeps the profile's `parallel` trials in flight, so `workers` ×
`parallel` runs are in flight. That product must stay within what the endpoint serves (the home-lab vLLM serves 16
streams) and what the host holds (about 0.9 CPU and 2.4 GiB per scenario, plus 0.9 CPU and 2.4 GiB per Sandbox trial in
flight (its Size, its Custodian and, on Kata, its VM's overhead), on a 16 CPU, 45 GB host that three kind clusters
share). A `chart-borrow` trial starts two query pods, one after the other, and each lives for some seconds. Its Query
also makes each converge of the tier try a query pod, so the cluster must prove that one is closed (ADR-0089);
`just e2e-kind-up` makes such a cluster. One checkout runs one suite at a time: a second suite fails at once, whatever
its profile, and two suites at once need two worktrees.

**The guest harness axis (ADR-0086).** `JR2_MODEL_GUEST_HARNESS=claude-code` runs the seven scenarios tagged
`@claude-code` (`obedience` off and on, `workdir`, `mode-follow`, `steer-follow`, `mcp-then-pick`, `ticket`) with Claude
Code as the guest harness of their seats (`evals/model-instance/workflows/_guest.ts`). The workflows, prompts and
measures are the same. A Menu-only claim runs in a Workspace with no Repo Slot, because a guest harness runs in a
Sandbox, and its seat has `workspace: "read"` and instructions for a seat in a Sandbox, which change its Briefing; the
Sandbox Image is `evals/model-instance/images/claude-code`, with `claude` 2.1.346. The warm builds that image only when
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
and replaced, a bounded number of times; it is not a failure of the claim. A `chart-borrow` trial is also `void` when a
fault around its Query, and not the Chart, made it end wrong: jr2 lost the Query, no pod came for it, or the order
system failed. If many trials are void, read the setup first.

**What it is not.** Not a benchmark of the model, and not a gate in CI. A prompt in a claim workflow is fixed data:
tuning it to pass would measure the prompt. The `ticket` run never asserts the diff, the commit message or the Turn
count — those are the model's.
