# @jr2/harness: the conformance suite and the pi pin

**Harness conformance (ADR-0027; in `@jr2/harness`, no infra):** the claims the socket-free tests cannot see, driven
through the real turn loop — pi at the exact pin, the Menu over mutual TLS from a fake Orchestrator's listener for
Harnesses, a scripted provider that chooses each turn's shape. Not a separate tier: it runs in the default `test` gate
as part of `pnpm -r test`. `@jr2/harness` owns the pi pin; conformance is the canary for pi bumps (a minor can break),
and since ADR-0038 `@kind` is a **second** canary — it drives the same turn loop in a real pod — so **run both before
bumping pi** — and the `@model` tier ([evals/AGENTS.md](../../evals/AGENTS.md)), the third canary.

Before a bump of the Agent SDK (`@anthropic-ai/claude-agent-sdk`), or of the `claude` in the image of the evals, ask for
a run of the guest harness axis of `@model` ("The guest harness axis" in [evals/AGENTS.md](../../evals/AGENTS.md)).

The root [AGENTS.md](../../AGENTS.md) says which of these suites you ask for first, and after which changes of the
Harness you ask for a run of `@model`.
