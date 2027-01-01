# jr2

Greenfield kit for agentic workflows as xstate machines. **Read [GLOSSARY.md](./GLOSSARY.md) and the relevant
[docs/adr/](./docs/adr/) before designing or naming anything** — terms in GLOSSARY.md are deliberate and carry `_Avoid_`
lists; match them in code, comments, and commits.

## The `AGENTS.md` of a folder

A folder that has rules of its own has an `AGENTS.md`. Read it before you change a file there, or run its tests.

- [e2e/AGENTS.md](./e2e/AGENTS.md): the default e2e suite, and the tiers `@kind`, `@dist` and `@console`.
- [evals/AGENTS.md](./evals/AGENTS.md): the `@model` tier.
- [packages/harness/AGENTS.md](./packages/harness/AGENTS.md): the conformance suite, and what runs before a bump of pi
  or of the Agent SDK.
- [packages/operator/AGENTS.md](./packages/operator/AGENTS.md): what is generated there, and the rules for a change of
  its types.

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

In `@jr2/cli`, `src/commands/` has one file for each verb, and `src/converge/` has the modules that state or apply what
`jr2 up` converges, also when another verb reads them. Each other module (the client, kubectl, the output, a report) is
at the root of `src`. No other folder of `src` imports from `src/commands/`, and at the root only `cli.ts` does. Each
test is directly in `test/`.

## Files that two packages share

When two packages hold one contract, one file of examples or one table holds them equal, and a test of each package
reads that file. **The side that owns the definition holds the file, in its `testdata/`.** The other side reads it there
by path and keeps no copy. A program that reads a format and refuses what it does not know owns that format; the program
that writes it does not.

| Definition                                                                                         | Files                               |
| -------------------------------------------------------------------------------------------------- | ----------------------------------- |
| The guest protocol                                                                                 | `proto/jr2/guest/v1/testdata/`      |
| The converged ConfigMap, the names that it refuses, the config and the objects of the Repo cache   | `packages/operator/testdata/`       |
| The cluster's record, and the Proofs of a node (their labels and their annotation)                 | `packages/operator/testdata/`       |
| The Function objects and the takes that the Orchestrator writes                                    | `packages/operator/testdata/`       |
| The label keys of a pair, and the form of its NetworkPolicies                                      | `packages/operator/testdata/`       |
| The labels and the fields of the pods of a function, and the NetworkPolicy that closes them        | `packages/operator/testdata/`       |
| The Effector's wire, the config files of `proxy` and of the Effector, the ranges of the dial guard | `packages/custodian/testdata/`      |
| The log line                                                                                       | `packages/agent-protocol/testdata/` |
| The calls of an exec, which the Harness serves                                                     | `packages/agent-protocol/testdata/` |
| The admission policy `jr2-sandbox-privileged` (its CEL and its cases)                              | `packages/cli/testdata/`            |
| The result lines of the Trials' programs                                                           | `packages/cli/testdata/`            |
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
3. **Push** `main` and the tag only when the user says so. The tag push is the release. A change that can behave
   differently on the 4-vCPU runner (a new `@kind` scenario, the VMM, a timing or a memory bound) is proven there first,
   with no tag: `gh workflow run release.yml --ref main -f shard=2/7` runs one `@kind` shard, and with no `shard` it
   runs each tier. It publishes nothing.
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
just e2e-kind-cluster                            # the scenarios that change a fact of the whole cluster (about 13 minutes)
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

An agent starts `just e2e-model`, and each other long tier, with the Bash tool's `run_in_background` and waits for its
completion notice. It never polls with `pgrep -f` on the command line: the pattern also matches the shell that polls, so
the loop never ends.

## Testing strategy (ADR-0010, ADR-0027)

Three tiers plus one in-package suite. **Unit/integration:** `node --test` per package, in-process + socket-free
(`pnpm -r test`).

- **E2e** ([e2e/AGENTS.md](./e2e/AGENTS.md)): the real `jr2` binary against a real orchestrator process, with no
  cluster.
- **`@kind`** (the same file): real Sandboxes in a kind cluster, with a scripted model.
- **`@dist`** (the same file): the kit as a user installs it, from a local registry.
- **`@console`** (the same file): the Console in a browser.
- **Harness conformance** ([packages/harness/AGENTS.md](./packages/harness/AGENTS.md)): the real turn loop, in
  `pnpm -r test`.
- **`@model`** ([evals/AGENTS.md](./evals/AGENTS.md)): the `@kind` tier with a real model.

## Security verification

When delegating adversarial checks, red-teaming, or boundary probes to a subagent:

- **Frame the brief as defensive verification.** State the security invariant being verified and that the test runs
  against a local, disposable cluster or fixture owned by this checkout. Fresh subagents lack the parent session's
  context and are more likely to refuse or silently deflect briefs phrased as offensive exploit writing.
- **Require explicit reporting of omitted checks.** Instruct every subagent to report any check, probe, or PoC it
  declined to write or run (and why), rather than silently dropping it or substituting a weaker check. A silent omission
  looks like coverage when it is not.

## Model-tier testing (ADR-0066)

**When.** Ask for a run after any change to what the model reads or is offered, before calling the change done: the
Briefing (`packages/harness/src/turn/briefing.ts`), the Chart briefing (`CHART_BRIEFING`,
`packages/orchestrator/src/chart/chart.ts`), the Menu's rendering or its refusal text, the frame of a Steering message,
the nudge, the Working tools and their descriptions, how the Harness gives an Agent its MCP tools and their results, the
check of a tool call's arguments (`strict-arguments.ts`), the project context (which files load, their bound and their
frame: `packages/harness/src/turn/project-context.ts`), Compaction's summary, the admit body's notices, the pi pin, a
provider adapter, or an authoring surface that changes a Frame. Also before bumping pi: it is the third canary beside
conformance and `@kind`. If you are reviewing a feature or refactor that touched one of these and did not run it, say
so.

How to run the tier, what it costs, how to read its result and how to add a claim: [evals/AGENTS.md](./evals/AGENTS.md).
A change to what a guest harness reads has a run of its own, "The guest harness axis" there.
