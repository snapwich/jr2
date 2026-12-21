# A runaway turn is ended by the Harness, rerolled once, then a fault

[ADR-0016](0016-agent-turn-mechanics-are-internal.md) absorbed turn mechanics behind one terminal
`agent.fault { reason }` and named two fault classes: **infra** (the turn broke — provider retries in the Harness, then
fault) and **no-signal** (the turn ended without a menu pick — budgeted nudge in `agentRun`, then fault). Both assume
the turn ends. Production found the third case: a turn that never does. Two live `task-with-review` runs degenerated — a
reviewer handed an empty diff collapsed into ~100 byte-identical `grep` calls; a coder rewrote the same README
indefinitely after committing real work. Nothing bounded either: `agentRun` awaits settlement, `nudgeBudget` covers only
turns that end, and neither jr2's Harness nor the retired flue runtime ever capped steps.

The investigation ruled the refactor out as the cause. Replays of both failure shapes against the live endpoint —
including the exact empty-diff reviewer state — terminated 13/13 with max 2 consecutive identical calls, in both the
current bare-instructions prompt and the flue-shaped one. The degeneration is stochastic model tail behavior,
concentrated where a task gives the model nothing real to do. That shapes the design: the guard is liveness insurance
against a tail event, not a correctness mechanism, and the recovery that works is a fresh roll of the dice.

**Runaway** names what jr2 observed — the turn ran past the point where jr2 stops believing it will conclude — on the
same principle as "no-signal": fault classes are named for the observation, not the model's inner pathology.
"Degeneration" is the behavior the guard usually catches; the budget trigger also ends honest dithering that never
collapses into repetition.

## Decision

- **Detection lives in the Harness turn loop** (`turn.ts`) — the one seat that watches steps as they happen; the
  Orchestrator only sees the settlement, and a runaway never settles. Two triggers, both jr2-owned defaults with **no
  author surface** (ADR-0016: budgets are defaulted knobs): a **step budget** (initial 256; healthy turns peaked at 53
  on a trivial task, and an honest live bug-hunt burned 161 steps before exhausting its context) as the unconditional
  backstop, and **K consecutive byte-identical tool calls** (initial K=4; healthy max observed 2, the production loop
  ~100) as the early exit. If a surface is ever demanded, note it would be a Dial question (ADR-0018) — how hard to run
  this one Turn — but no workflow has needed one. Both count tool calls alone. A step is a tool call that the engine
  takes up while the Turn is live: the Harness counts it at the engine's `tool_start` event
  ([ADR-0027](0027-the-harness-is-jr2s-own-server-flue-retires-the-wire-stays.md)), in the model's order, before the
  engine checks the tool or the arguments, and before any call of its model answer runs. So these calls are steps: a
  call that runs; a call of an unknown tool, or with arguments that do not validate, which gets the engine's own error;
  a pick that the Harness blocks as the second pick of its model answer
  ([ADR-0024](0024-an-agents-turn-ends-with-the-state-that-asked-for-it.md)); each call of a model answer that hit the
  output limit, which the engine answers with an error and does not run; and the tripping call itself, which is counted
  and does not run. A trip comes before any call of its model answer runs, so no call of that model answer runs. The
  tripping call and each call before it that `beforeToolCall` let through read `Operation aborted`. A call before it
  that `beforeToolCall` blocked reads the block's text, and a call of an unknown tool, or with invalid arguments, reads
  the engine's own error for it. A model that repeats any of them is a Runaway. Only one kind of call is not a step: a
  call that the engine takes up after the Turn is over. A trip comes before any pick of its model answer runs, so a trip
  cannot make an ended Turn a Runaway. A Turn part the Harness restates at a step boundary
  ([ADR-0029](0029-a-menu-is-fixed-for-a-conversation-and-a-turn-is-told-its-allowed-picks.md)) is not a step and
  neither breaks nor extends an identical-call streak. An outstanding pick
  ([ADR-0024](0024-an-agents-turn-ends-with-the-state-that-asked-for-it.md)) is one call however long the workflow runs
  it — the guard has no clock, so a held Turn is never a Runaway for waiting — and its answer **resets the
  identical-call streak**: the world moved, so the same pick again is a new question. Four `run_tests` in a row, each
  answered by a flaky suite, is a model reading answers, not a loop. A pick whose child replies inside the pick's own
  send resets it the same way. A guard straight back does not: it is answered, but nothing ran and the state is where it
  was, so the same pick four times is a Runaway.
- **A Turn of a guest harness has two more triggers**
  ([ADR-0086](0086-a-guest-harness-runs-in-the-sandbox-and-the-harness-drives-it-over-the-guest-agents-stream.md)). Its
  record comes from a stream that Workspace code can write into, so the Harness keeps at most 8 MiB of the record of one
  Turn ("kept more than 8 MiB of model answers and tool calls in one Turn") and 4096 tool calls and decisions ("kept
  more than 4096 tool calls and decisions in one Turn"). The largest of 1,879 Turns of Claude Code sessions kept 178 KB
  of model text, thinking and call arguments, so the bound is far above an honest Turn. It bounds what the Harness
  keeps, never what passes through. The Menu and MCP calls of such a Turn are counted where they reach the SDK MCP
  server, the one place that each of them passes, and Claude Code's own calls where the stream shows them.
- **Tripping settles the Submission `failed` with `SettlementError.type: "runaway"`** and a legible message ("repeated
  an identical tool call 4 times", "exceeded 256 steps"). A Runaway is a kind of failure, so it stays `failed`, and the
  typed error is what lets `agentRun` switch on the class without parsing prose. A Turn that its own pick ended is a
  different end, not a failure. So it has an outcome of its own, `ended`. `aborted` is a Turn that something else
  stopped ([ADR-0024](0024-an-agents-turn-ends-with-the-state-that-asked-for-it.md)). A Runaway is neither: the Harness
  ended a Turn that nothing had ended.
- **`agentRun` retries once, as a fresh conversation, with the identical prompt.** The degenerate context is poisoned —
  a model that just emitted a hundred identical calls conditions on them, so a nudge into the same conversation rerolls
  loaded dice; the fresh session is ADR-0016's fresh conversation applied as recovery. The prompt carries no annotation:
  mechanism must not bleed into the one thing the workflow authored, and the failure being stochastic means the fix is
  the reroll, not different instructions. Budget 1 (a defaulted knob): a runaway retry costs an entire turn, and two
  independent rolls both running away is evidence the task itself is pathological — that belongs with the workflow's
  fault routing, not a third attempt.
- **A `continue: true` invocation gets no retry — straight to the fault.** The one recovery jr2 knows is the identical
  prompt on a fresh conversation, and a continued Turn's prompt is meaningless fresh. The fault retires that
  conversation: jr2 bumps its epoch, so the next `continue` on the Agent lands on a virgin one (ADR-0057), and the fault
  routing decides what to brief it with.
- **Exhaustion emits the same single terminal `agent.fault { reason }`.** The workflow surface does not change; routing
  (park at a Gate, re-invoke at a higher Dial) stays workflow policy, and `task-with-review`'s existing `agent.fault`
  arm already handles it. Retry attempts surface as run-feed telemetry like nudge attempts.
- **The claims are proven in the ADR-0027 conformance suite** — a scripted provider that loops deterministically is the
  only tier that can produce a runaway on demand; it runs in the default `pnpm -r test` gate.

## Considered options

- **Windowed duplicate-fraction trigger** (catches A-B-A-B alternation early). Rejected for now: no observed instance,
  the step budget backstops it, and it is the only trigger with a plausible false positive — read → edit → read of the
  same path is an identical signature twice, legitimately.
- **Retry into the same conversation** (nudge-style). Rejected: the poisoned-context argument above; a nudge explains
  itself to a conversation that must continue, a runaway retry exists because the conversation must not.
- **Workflow-side detection.** Rejected: workflows speak vocabulary, not step counts (ADR-0015/0016), and the
  Orchestrator cannot see inside an unsettled turn without growing a new observation surface for mechanism.
- **A per-Agent or per-Turn knob now.** Rejected: greenfield, no evidence any turn needs a bound other than the default;
  adding surface first invites tuning before data exists.

## Consequences

- ADR-0016's taxonomy is three classes: infra, no-signal, runaway. Its "either budget exhausting emits the one terminal
  fault" sentence now reads across three budgets.
- A runaway that survives the reroll parks where `agent.fault` routes — for `task-with-review`, the `humanReview` Gate
  with the runaway reason in `meta`, Sandbox intact for inspection.
- The bound makes non-termination cost at most `(1 + retry) × step budget` instead of a context window; it does nothing
  for output quality — a no-op task still yields invented churn, which is task authoring, not mechanics.
