# A turn compacts its own context mid-flight

The retired flue runtime compacted a conversation automatically; the
[ADR-0027](0027-the-harness-is-jr2s-own-server-flue-retires-the-wire-stays.md) rewrite dropped it without recording the
loss. `packages/orchestrator/src/config/config.ts` kept declaring `contextWindow` for a reader that no longer existed.
This ADR is the unrecorded regression, decided.

The failure is live, not projected. Run `588b0f5e` (`task-with-review`, a real bug hunt on a 131k window) investigated
for 161 tool calls at ~800 tokens each, filled the window, and ended mid-sentence with no menu pick. The no-signal
nudges then continued the SAME conversation with zero headroom: nudge 1 produced 0 tokens, nudge 2 produced one token,
the budget went dry, and the run took the terminal `agent.fault` to a humanReview park. Once a context is full every
conversation-continuing recovery is structurally futile — [ADR-0016](0016-agent-turn-mechanics-are-internal.md)'s nudge
ladder cannot work there. The endpoint clamped its output rather than erroring, so the observable shape is a truncated
`stopReason`, not a 400.

A guest harness compacts its own context, and this ADR does not apply to it
([ADR-0086](0086-a-guest-harness-runs-in-the-sandbox-and-the-harness-drives-it-over-the-guest-agents-stream.md)).

**The window filled MID-turn**, and that decides the seat. jr2's shape is one long agentic turn per Submission
([ADR-0027](0027-the-harness-is-jr2s-own-server-flue-retires-the-wire-stays.md)), so context grows in the middle of a
Turn, not between Turns. pi-agent-core 1.x keeps no conversation on disk, so jr2 owns the engine part
([ADR-0031](0031-menu-only-agents-run-on-the-instance-harness.md), `engine/pi/transcript.jsonl`). pi's Compaction is in
`@earendil-works/pi-coding-agent` (MIT), at the exact pin that moves with pi-agent-core and pi-ai
([ADR-0027](0027-the-harness-is-jr2s-own-server-flue-retires-the-wire-stays.md)), and the Harness calls it over that
engine part. pi's loop gives the seat: its `prepareRequest` hook runs before each provider request, and the context it
returns is the context of that request and of the rest of the run.

**Compaction** enters the vocabulary as the cut itself, not the act of summarizing: what the model still sees, replaced
by a summary plus a retained tail.

## Decision

- **The seat is the engine's request hook, and the write goes to the engine part.** The hook is `beforeRequest` at the
  engine seam (ADR-0027), which the pi adapter runs from pi's `prepareRequest`. It fires before every provider request,
  the first one included, with the run's own abort signal. The engine part is complete at that moment: the Harness
  appends each message the loop completes before the loop goes on, and pi has appended the pending messages (the prompt,
  a steered message) before it calls the hook. Over the threshold the hook prepares the cut, asks for the summary,
  appends the compaction entry to the engine part, and returns the rebuilt context, so the request that noticed is
  already compacted. Firing on a turn's first request is what rescues the nudge ladder: a nudge is a fresh admission on
  the same conversation (`actor.ts`), so it compacts before it asks. `settleAbandonedMessage` runs in the seam's
  `convertToLlm` hook, over each array that is sent — including a rebuilt one, since the engine part stores an aborted
  assistant message verbatim.
- **The cut, the summary and the context rule are pi's.** `pi-compaction.ts` calls pi-coding-agent's `prepareCompaction`
  and `compact`, and builds the context with its `buildSessionProjection`. Where the cut goes, which messages the
  summary covers, the split turn, the file lists, the summary prompts, and the summary's user message (`convertToLlm`)
  are upstream's, so a pin bump can move them. jr2 adds one text to them (below). The package root does not export
  `prepareCompaction` or the projected estimate, so the module imports three files of its `dist` by a file URL; a unit
  test fails when a bump moves one. The root itself is not imported: it adds about 66 MB to the trusted process and
  signal-exit's `SIGINT` and `SIGTERM` listeners.
- **An adapter shows the engine part to pi as a linear session.** Each entry is a `SessionEntry` whose id is its index
  and whose parent is the index before it. A message is a message entry; a compaction entry keeps the index of its first
  kept entry as `firstKeptEntryId`; the mark where each Submission starts is a custom entry with no context. pi's cut
  moves back over such an entry, so a cut at a Submission's prompt is a split turn, whose prefix is the Submission
  before it. The engine part's format does not change.
- **The Harness decides when, by pi's rule, with jr2's setting for each model.** A cut is due when pi's projected
  estimate of the context (`estimateProjectedContextTokens`) is over `contextWindow − reserve` (`shouldCompact`), as
  pi's own session decides. When that estimate is the text of the messages alone (no provider usage since the newest
  cut), jr2 adds the system prompt's text by pi's heuristic (characters / 4). pi's own session puts the system prompt in
  the context as a message, which its estimate counts; the engine seam gives it apart, so pi's estimate does not see it.
  The system prompt holds the project context, up to 256 KiB
  ([ADR-0062](0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md)), so a first request or the request after a
  cut could otherwise pass the window with an estimate below the threshold. jr2 counts it and keeps the cap, because a
  lower cap would drop a repo's own rules to fit an estimate. A usage counts the whole request already, and jr2 adds
  nothing to it. The tool declarations stay uncounted in the text estimate; they are small beside the reserve. The
  setting is jr2's derivation, given to pi as its per-model setting, with no author surface:
  `reserve = max(16384, model.maxTokens)`, with flue's small-window floor
  (`reserve × 2 ≥ contextWindow → max(1024, contextWindow / 3)`); `keepRecentTokens` 20000. The derivation is
  deliberate: the threshold is checked BEFORE a request that may emit up to `maxTokens`, so a reserve smaller than one
  full response does not reserve anything. pi's flat 16384 relies on pi's own compact-and-retry after an overflow, which
  the engine seam does not have, and flue's `min(20000, maxTokens)` shrinks the reserve as the model gains room; both
  are wrong for the live rig's 32768. The derivation is in `compaction.ts`, and the unit tier proves it; `TurnDeps`
  carries test seams only, exactly like `stepBudget`. A model with no declared `contextWindow` resolves to 0 and
  **compaction is off** — said out loud here, because silently inert is how the original regression hid.
- **`contextWindow` is not a compaction knob.** It sits beside `maxTokens` in the provider spec as a fact about an
  endpoint jr2 cannot enumerate. Compaction reads it. It stops being inert without becoming an author surface, and no
  new config field appears.
- **The summarizer is the Turn's own model and the Turn's own thinking level.** The model because a Dial says how hard
  to run this Turn ([ADR-0018](0018-instance-agents-are-definitions-jr2-assembles-the-harness.md)) and mechanism
  inherits; a separate compaction model would need its own provider entry, its own boot validation, and its own
  unresolvable-model failure at the moment context is already full. The thinking level because overriding it would be
  half of that same argument, and no evidence says otherwise yet. **The summarizer carries the run's abort signal** —
  the hook's own — so a sweep does not wait on a summary jr2 no longer wants
  ([ADR-0024](0024-an-agents-turn-ends-with-the-state-that-asked-for-it.md)'s promotion ordering). The summary request
  goes through the Turn's model registry (`streamSimple`), with the payload rule of a model that has no limit
  (ADR-0018). **jr2 gives pi's summary call a retry policy (2 retries)**: the Turn's own stream `maxRetries` never
  reaches this call, and pi-ai's `retryAssistantCall` makes no retry without one. A compaction that fails after those
  retries settles the Submission `failed` as an ADR-0016 **infra** fault — no new fault class: a legible compaction
  failure beats walking into an overflow that surfaces as truncation. The failure words are pi's
  (`Summarization failed: …`). **An aborted summary appends nothing.** pi fails a summary that ended `error` or
  `length`, but stores one that an abort ended; when the run's signal aborted, the Harness throws and appends no
  compaction entry. **The summary's Usage is in the Usage of the Submission that compacted**
  ([ADR-0027](0027-the-harness-is-jr2s-own-server-flue-retires-the-wire-stays.md)), under the Turn's own model, so a
  run's Usage holds it ([ADR-0087](0087-jr2-tells-what-it-does.md)). Only a summary that the Harness keeps is counted:
  the Usage of a summary that failed or that an abort ended is not counted.
- **jr2 gives the summarizer a focus of its own.** pi adds `compact`'s `customInstructions` to its summary prompts as
  "Additional focus". jr2's text (`SUMMARY_FOCUS`, `compaction.ts`) tells the summarizer that the conversation is one
  Turn of an Agent in a workflow, and to keep, in their own words when they are short: the task of the Turn; each
  Steering message, with its author; each answer that a pick got, with the Gate answer or the output in it; each notice,
  such as a memory kill or a machine restart; each file path and symbol name that was changed; and the state of the
  tests and of the commits. It also tells the summarizer not to keep the Allowed picks or the working directory. pi's
  prompts are for a coding session with a user, and they name none of these facts. An Agent cannot find them again after
  a cut: a Steering message and a notice are heard once ([ADR-0002](0002-duplex-streaming-actor.md),
  [ADR-0062](0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md)), and a pick's answer is not on the machine.
  The Turn's last pick needs the state of the tests and the commits. The Allowed picks and the working directory are not
  kept because the Harness states the current ones after the summary (below), and an old list in the summary would
  contradict them. It is text that a model reads, so a change to it runs the `@model` tier
  ([ADR-0066](0066-a-model-tier-runs-a-real-model-and-a-change-to-what-it-reads-runs-the-tier.md)).
- **After a cut, the Harness states the Turn part again, as the newest message.** The summary can drop the Turn part
  ([ADR-0062](0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md)) that the model read: the working directory,
  the pick briefings and the Allowed picks. The step boundary would not restate them, because the list that the model
  last read ([ADR-0029](0029-a-menu-is-fixed-for-a-conversation-and-a-turn-is-told-its-allowed-picks.md)) did not
  change. So after the compaction entry the Harness reads the surface, as a step boundary reads it, and appends the Turn
  part to the engine part as a user message (`afterCut`, `between-steps.ts`). It is the Turn part's own text
  (`turnPart`): the working directory, each notice and Steering message that the read reserved, the pick briefings, and
  the Allowed picks last, because a model obeys what it read last (ADR-0062). It goes after every message of the
  retained tail, so a tool result still follows its call. The list that it states is recorded as read, so the next step
  boundary does not state it again when nothing changed. When the read fails, it states the list that the model last
  read, which is still the newest list that the model knows. It is not stated when the newest message after the cut is
  the Submission's own prompt (a cut on a Submission's first request): that prompt ends with its Turn part, read from
  the surface just before. The notices and the Steering messages in it are acknowledged, as at a step boundary.
- **The retained tail is NOT stored on the compaction entry** — the index of its first kept entry (`firstKept`) alone;
  that is the engine part's format, and pi's. The rebuilt context is `[summary, ...tail, ...after]`, and the next cut
  starts at the tail, so it summarizes the previous cut's tail with the previous summary, and does not delete it. jr2's
  mid-turn regime cuts repeatedly on one conversation, so this matters at every cut past the first. Only the newest
  summary is in the context: an older compaction entry in the kept range gives no message.
- **Visible in the pod log, invisible on the wire.** The printer gets one line
  ([ADR-0023](0023-the-harness-prints-the-conversation.md)) — a reader of 161 tool calls needs the point where the agent
  stopped being able to see the first 120, or an agent that forgets what it read at step 20 reads as a defect. Nothing
  else: no `StreamEvent` type (the durable stream's one consumer is `wait`, and a compaction settles nothing), no
  history entry, nothing on the ADR-0014 open band. The Turn part that the Harness states after the cut is a message
  that the model reads, so it prints as a prompt after that line and is in the history, as a step boundary's restatement
  is. The asymmetry is the point — mechanics narrate, they do not surface. jr2's history is unaffected by construction:
  it records what was said, while compaction changes only what the model sees, and the engine part's compaction entry is
  the durable record of the cut.
- **ADR-0035's runaway counters do not reset on compaction, and the compaction call is not a step.** The watch counts
  tool calls per Submission; compaction is a fact about tokens. A turn that compacts and continues is still spending its
  one step budget.
- **A tripped watch ends the run at the step boundary (the seam's `endsRun`, which the pi adapter runs from pi's
  `finishTurn`), so no request follows and no cut is taken.** A cut there would run a full summarization on a full
  window for a request that is never sent: real tokens, an unbounded wait against the very liveness ADR-0035 exists to
  guarantee, and a `[compacted]` line that makes a killed turn read as a healthy one. The hook also asks for no summary
  when the run's signal has aborted or the watch has tripped.
- **The claims are proven in the ADR-0027 conformance suite**, where a scripted provider fabricates usage to cross the
  threshold without burning a real window; it runs in the default `pnpm -r test` gate.

## Considered options

- **Threshold at turn boundaries plus overflow-retry only** (flue's exact split: `checkCompaction` after each completed
  assistant message, and one compact-and-retry when a turn actually overflows). Rejected: it would not have saved run
  `588b0f5e`, whose window filled at step ~161 of a single turn. It rescues the nudges after the failure, not the
  failure.
- **A pure transform in the request hook, never touching the engine part.** Rejected: no compaction record for the
  printer or the engine part, and the summary would have to be cached jr2-side anyway to avoid an LLM call per request —
  which is the compaction entry reimplemented worse.
- **Leave the Turn part to the summary, or to the next step boundary.** Rejected: pi's summary prompt does not ask for
  it, and a summary that keeps it keeps a list that can be old. The step boundary compares with the list that the model
  last read, which did not change at the cut, so it says nothing. An Agent that lost its Allowed picks to a cut picks
  from the whole Menu, or stops.
- **Put the Turn part into the summary's text.** Rejected: the summary is not the newest message, because the retained
  tail follows it, and the next cut summarizes the summary again with the old list in it.
- **jr2's own summary prompt in place of pi's.** Rejected for the reason of the port below: it is a second copy of
  upstream's texts. jr2's facts go in as pi's "Additional focus", which is the surface that pi gives for them.
- **Keep jr2's port of pi 0.82.1's Compaction** (the algorithm and texts in jr2's code, pinned by replay fixtures, so
  that a pin bump cannot move when or how a cut occurs). Rejected: it is a second copy of code that upstream maintains
  and fixes (the summary budget of pi #9512, the projected estimate), and it ages from the day it is ported. A pin bump
  that moves compaction is seen in the conformance suite and the `@model` tier, which are the canaries for every pi bump
  (ADR-0027).
- **pi's whole session (`SessionManager`) as the engine part.** Rejected: it owns its own file format and directory, and
  jr2's transcript is the record's engine part (ADR-0031). The adapter gives pi the linear chain that it needs.
- **A compaction Dial, or a definition override** (flue accepted `reserveTokens`/`keepRecentTokens`/`model` per agent).
  Rejected: compaction is neither identity nor how-hard-to-run, so it is not a Dial (ADR-0018), and ADR-0016 puts
  budgets in jr2's hands. Greenfield: no workflow has needed one.
- **A headroom check before each no-signal nudge** (fault fast when the window is full). Rejected: it needs a new wire
  field carrying token counts to a consumer that would use it for one branch, to guard a state compaction now prevents.
  The nudge's own first request compacts.

## Consequences

- `contextWindow` in the instance spec becomes live for the first time since ADR-0027.
- **ADR-0035's step budget of 256 is now the only bound on a productive turn.** Its justification weakened: it was set
  above an honest 161-step bug hunt that exhausted its context, and context exhaustion was the real ceiling. The number
  does not move here — there is no data from the far side of compaction — but the next reader raising it should know the
  backing changed.
- Compaction can make an agent re-read what it already read. That is duplicated work, not a runaway: K counts
  CONSECUTIVE identical calls, and a re-read after a summary is one call, not four. The two guards do not fight; a
  compacted turn is just less efficient than its transcript suggests.
- Inheriting the Turn's thinking level carries a known risk, recorded rather than designed against: pi sets no
  `maxTokens` on the summary request, so its budget is the model's output limit, and the model spends reasoning tokens
  from that same budget. pi-ai also makes that budget no larger than the room that the summary request leaves in the
  model's `contextWindow`, less a fixed margin of its own. That clamp, not the thinking level, is why a summary on a
  window of a few thousand tokens ends `length` (a live check on a window of 3000 tokens did). A summary that stops at
  the limit (`length`) fails the compaction with pi's words. The trigger is named; if it is observed on a real window,
  the fix is a stated divergence, not a knob.
- ADR-0016's no-signal ladder assumed a turn that ends with room left. That was silently false at a full window and is
  now true by construction — so a nudge ladder observed dying with a full context again is evidence compaction failed,
  not evidence the ladder needs a gate.
- The degenerate edges resolve the same way: a tool result larger than the reserve leaves nothing worth cutting, and a
  `continue: true` invocation can arrive on a conversation already at the ceiling. Both compact, and if the context is
  still over, the turn fails as infra.
- The Turn part that a cut states again is a user message, so pi reads it as the start of a turn. A later cut in the
  same Submission that keeps less than the whole of that turn is a split turn: pi summarizes the history before it and
  the turn's prefix in two summary requests. The two requests read the same messages that one request would read.
- A cut RETAINS recent assistant messages, and so the usage that triggered it. When the request after a cut ends `error`
  or `aborted` it contributes no usage of its own, and an estimate from that old usage would cut again on a context
  nothing has grown. pi's projected estimate does not trust a usage from before the newest compaction entry: it then
  estimates the text of the context, which the cut made small. When that text estimate is still over
  `contextWindow − reserve` (for example, the retained tail holds large tool results), the next request cuts again by
  pi's rule: the context is then really over.
- **The pi surface is the `prepareRequest` hook, behind the engine seam (`pi-engine.ts`), pi-ai's message types, and
  pi-coding-agent's compaction, session and message files (`pi-compaction.ts`).** The hook's rule that its context
  "replaces the runtime values for this and later requests" is documented in pi's types, not promised as a caller
  contract, and pi-coding-agent's SDK breaks in minors. A pin bump can move when a cut occurs and what the summarizer
  reads. The conformance suite is the canary (ADR-0027): it asserts the mid-turn cut, the SECOND cut's retention, the
  nudge's rescue, no second cut on the reading that crossed, no summary for an ended run, jr2's focus in the summary
  request, and the Turn part stated again last after a cut, not just the threshold arithmetic. The `@model` tier is the
  canary for what a model does with pi's summary.
